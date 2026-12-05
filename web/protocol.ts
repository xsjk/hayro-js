export type Point = { x: number; y: number }
export type Matrix = readonly [number, number, number, number, number, number]

export type PageViewport = {
  pageIndex: number
  viewBox: readonly [number, number, number, number]
  rotation: 0 | 90 | 180 | 270
  width: number
  height: number
  pixelWidth: number
  pixelHeight: number
  pdfToCss: Matrix
  cssToPdf: Matrix
}

export type RenderOptions = {
  scale?: number
  dpr?: number
  /** Exact raster dimensions. The CSS viewport is unchanged. */
  pixelSize?: readonly [width: number, height: number]
  /** Render a region in device pixels from the top-left of the scaled page. */
  region?: readonly [x: number, y: number, width: number, height: number]
}

export type RenderedPage = {
  bitmap: ImageBitmap
  viewport: PageViewport
  timings: { prepareMs: number; rasterMs: number; bitmapMs: number }
}

type PageRequest = { index: number; scale: number; dpr: number; pixelSize?: RenderOptions['pixelSize'] }

export type Operation =
  | { kind: 'open'; bytes: ArrayBuffer }
  | { kind: 'close' }
  | ({ kind: 'viewport' } & PageRequest)
  | ({ kind: 'render'; region?: RenderOptions['region'] } & PageRequest)

export type Request = Operation & { id: number; documentId: number }

export type OpenedDocument = { pageCount: number; bytes: ArrayBuffer }

export type Reply =
  | { id: number; value: OpenedDocument | PageViewport | RenderedPage }
  | { id: number; error: string }
