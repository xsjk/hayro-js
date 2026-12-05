//! Standalone PDF rasterization and coordinate transforms.
#![forbid(unsafe_code)]

use std::error::Error;
use std::fmt;

use hayro::hayro_interpret::{InterpreterSettings, RectExt, TransformExt};
use hayro::hayro_syntax::Pdf;
use hayro::hayro_syntax::page::{Page, Rotation};
use hayro::kurbo::Affine;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::vello_cpu::peniko::ImageAlphaType;
use hayro::vello_cpu::{Pixmap, RasterizerSettings, RenderContext, Resources, TargetInit};
use hayro::{RenderCache, RenderSettings};
use self_cell::self_cell;

#[cfg(target_arch = "wasm32")]
mod wasm;

// Keep the owner alive for caches that borrow resources from parsed pages.
self_cell! {
    struct CachedDocument {
        owner: Pdf,
        #[not_covariant]
        dependent: RenderCache,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenderError {
    InvalidPdf,
    InvalidPage,
    InvalidScale,
    InvalidDimensions,
}

impl fmt::Display for RenderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::InvalidPdf => "The PDF could not be opened",
            Self::InvalidPage => "Page index is out of range",
            Self::InvalidScale => "Scale and device pixel ratio must be positive and finite",
            Self::InvalidDimensions => "The requested raster size is out of range",
        };
        f.write_str(message)
    }
}

impl Error for RenderError {}

#[derive(Debug, Clone, Copy)]
pub struct RenderOptions {
    pub scale: f64,
    pub dpr: f64,
    pub pixel_size: Option<[u16; 2]>,
}

impl Default for RenderOptions {
    fn default() -> Self {
        Self {
            scale: 1.0,
            dpr: 1.0,
            pixel_size: None,
        }
    }
}

/// Page geometry and affine matrices. CSS coordinates have a top-left origin.
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(target_arch = "wasm32", derive(serde::Serialize))]
#[cfg_attr(target_arch = "wasm32", serde(rename_all = "camelCase"))]
pub struct Viewport {
    pub page_index: usize,
    pub view_box: [f64; 4],
    pub rotation: u16,
    pub width: f64,
    pub height: f64,
    pub pixel_width: u16,
    pub pixel_height: u16,
    pub pdf_to_css: [f64; 6],
    pub css_to_pdf: [f64; 6],
}

#[derive(Debug)]
pub struct Bitmap {
    pub viewport: Viewport,
    /// Opaque, row-major RGBA bytes.
    pub rgba: Vec<u8>,
}

pub struct Document {
    inner: CachedDocument,
}

impl Document {
    pub fn open(bytes: Vec<u8>) -> Result<Self, RenderError> {
        let pdf = Pdf::new(bytes).map_err(|_| RenderError::InvalidPdf)?;
        Ok(Self {
            inner: CachedDocument::new(pdf, |_| RenderCache::new()),
        })
    }

    pub fn page_count(&self) -> usize {
        self.inner.borrow_owner().pages().len()
    }

    pub fn get_viewport(
        &self,
        page_index: usize,
        options: RenderOptions,
    ) -> Result<Viewport, RenderError> {
        let page = self
            .inner
            .borrow_owner()
            .pages()
            .get(page_index)
            .ok_or(RenderError::InvalidPage)?;
        viewport(page, page_index, options)
    }

    pub fn render_page(
        &self,
        page_index: usize,
        options: RenderOptions,
    ) -> Result<Bitmap, RenderError> {
        self.render_with(page_index, options, None, || {})
            .map(|(bitmap, _)| bitmap)
    }

    fn render_with<T>(
        &self,
        page_index: usize,
        options: RenderOptions,
        origin: Option<[u32; 2]>,
        measure: impl Fn() -> T,
    ) -> Result<(Bitmap, [T; 2]), RenderError> {
        self.inner.with_dependent(|pdf, cache| {
            let page = pdf
                .pages()
                .get(page_index)
                .ok_or(RenderError::InvalidPage)?;
            let viewport = viewport(page, page_index, options)?;
            let raster_transform = if let Some([x, y]) = origin {
                let width = (viewport.width * options.dpr).ceil();
                let height = (viewport.height * options.dpr).ceil();
                if !width.is_finite()
                    || !height.is_finite()
                    || f64::from(x) + f64::from(viewport.pixel_width) > width
                    || f64::from(y) + f64::from(viewport.pixel_height) > height
                {
                    return Err(RenderError::InvalidDimensions);
                }
                Affine::translate((-f64::from(x), -f64::from(y))) * Affine::scale(options.dpr)
            } else {
                Affine::scale_non_uniform(
                    f64::from(viewport.pixel_width) / viewport.width,
                    f64::from(viewport.pixel_height) / viewport.height,
                )
            };
            let mut context = RenderContext::new_with(
                viewport.pixel_width,
                viewport.pixel_height,
                hayro::vello_cpu::RenderSettings {
                    num_threads: 0,
                    ..Default::default()
                },
            );
            hayro::render_into(
                page,
                cache,
                &InterpreterSettings::default(),
                &RenderSettings::default(),
                &mut context,
                raster_transform * Affine::new(viewport.pdf_to_css),
            );
            let prepared_at = measure();

            let mut pixmap = Pixmap::new(viewport.pixel_width, viewport.pixel_height);
            context.render_with(
                &mut pixmap,
                &mut Resources::default(),
                RasterizerSettings {
                    target_init: TargetInit::Clear(WHITE),
                    ..Default::default()
                },
            );
            let rasterized_at = measure();
            let bitmap = Bitmap {
                viewport,
                // The page is composited on white, so these pixels are already opaque.
                rgba: pixmap.take_rgba8(ImageAlphaType::AlphaPremultiplied),
            };
            Ok((bitmap, [prepared_at, rasterized_at]))
        })
    }
}

fn viewport(
    page: &Page<'_>,
    page_index: usize,
    RenderOptions {
        scale,
        dpr,
        pixel_size,
    }: RenderOptions,
) -> Result<Viewport, RenderError> {
    if !scale.is_finite() || !dpr.is_finite() || scale <= 0.0 || dpr <= 0.0 {
        return Err(RenderError::InvalidScale);
    }
    let (page_width, page_height) = page.render_dimensions();
    let width = f64::from(page_width) * scale;
    let height = f64::from(page_height) * scale;
    let [pixel_width, pixel_height] = match pixel_size {
        Some(size) => size,
        None => [pixel_dimension(width, dpr)?, pixel_dimension(height, dpr)?],
    };
    // Bound a single RGBA allocation to 128 MiB before constructing a rasterizer.
    if pixel_width == 0
        || pixel_height == 0
        || !width.is_finite()
        || !height.is_finite()
        || width <= 0.0
        || height <= 0.0
        || u32::from(pixel_width) * u32::from(pixel_height) > 32 * 1024 * 1024
    {
        return Err(RenderError::InvalidDimensions);
    }

    let crop = page.intersected_crop_box().to_kurbo();
    let transform = Affine::scale(scale) * page.initial_transform(true).to_kurbo();
    let inverse = transform.inverse();
    if !inverse.as_coeffs().into_iter().all(f64::is_finite) {
        return Err(RenderError::InvalidScale);
    }
    let rotation = match page.rotation() {
        Rotation::None => 0,
        Rotation::Horizontal => 90,
        Rotation::Flipped => 180,
        Rotation::FlippedHorizontal => 270,
    };
    Ok(Viewport {
        page_index,
        view_box: [crop.x0, crop.y0, crop.x1, crop.y1],
        rotation,
        width,
        height,
        pixel_width,
        pixel_height,
        pdf_to_css: transform.as_coeffs(),
        css_to_pdf: inverse.as_coeffs(),
    })
}

fn pixel_dimension(css: f64, dpr: f64) -> Result<u16, RenderError> {
    let pixels = (css * dpr).ceil();
    if !(1.0..=f64::from(u16::MAX)).contains(&pixels) {
        return Err(RenderError::InvalidDimensions);
    }
    Ok(pixels as u16)
}
