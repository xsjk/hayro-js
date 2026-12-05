use wasm_bindgen::prelude::*;

use crate::{Bitmap, Document, RenderError, RenderOptions};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = performance, js_name = now)]
    fn now() -> f64;
}

#[wasm_bindgen]
pub struct WasmDocument(Document);

#[wasm_bindgen]
impl WasmDocument {
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>) -> Result<WasmDocument, JsValue> {
        Document::open(bytes).map(Self).map_err(js_error)
    }

    #[wasm_bindgen(getter, js_name = pageCount)]
    pub fn page_count(&self) -> usize {
        self.0.page_count()
    }

    #[wasm_bindgen(js_name = getViewport)]
    pub fn get_viewport(
        &self,
        page: usize,
        scale: f64,
        dpr: f64,
        width: u16,
        height: u16,
    ) -> Result<JsValue, JsValue> {
        let viewport = self
            .0
            .get_viewport(page, options(scale, dpr, width, height))
            .map_err(js_error)?;
        serde_wasm_bindgen::to_value(&viewport).map_err(|error| error.into())
    }

    #[wasm_bindgen(js_name = renderPage)]
    pub fn render_page(
        &self,
        page: usize,
        scale: f64,
        dpr: f64,
        width: u16,
        height: u16,
        x: Option<u32>,
        y: Option<u32>,
    ) -> Result<WasmBitmap, JsValue> {
        let started_at = now();
        let origin = x.zip(y).map(|(x, y)| [x, y]);
        let (bitmap, [prepared_at, rasterized_at]) = self
            .0
            .render_with(page, options(scale, dpr, width, height), origin, now)
            .map_err(js_error)?;
        Ok(WasmBitmap {
            bitmap,
            prepare_ms: prepared_at - started_at,
            raster_ms: rasterized_at - prepared_at,
        })
    }
}

#[wasm_bindgen]
pub struct WasmBitmap {
    bitmap: Bitmap,
    #[wasm_bindgen(readonly, js_name = prepareMs)]
    pub prepare_ms: f64,
    #[wasm_bindgen(readonly, js_name = rasterMs)]
    pub raster_ms: f64,
}

#[wasm_bindgen]
impl WasmBitmap {
    pub fn viewport(&self) -> Result<JsValue, JsValue> {
        serde_wasm_bindgen::to_value(&self.bitmap.viewport).map_err(|error| error.into())
    }

    #[wasm_bindgen(getter, js_name = pixelsOffset)]
    pub fn pixels_offset(&self) -> usize {
        self.bitmap.rgba.as_ptr() as usize
    }
}

fn js_error(error: RenderError) -> JsValue {
    JsValue::from_str(&error.to_string())
}

fn options(scale: f64, dpr: f64, width: u16, height: u16) -> RenderOptions {
    RenderOptions {
        scale,
        dpr,
        pixel_size: (width != 0 || height != 0).then_some([width, height]),
    }
}
