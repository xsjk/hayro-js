import type { PageViewport, RenderedPage, Reply, Request } from './protocol.js'

interface NativeBitmap {
  readonly prepareMs: number
  readonly rasterMs: number
  viewport(): PageViewport
  readonly pixelsOffset: number
  free(): void
}

interface NativeDocument {
  readonly pageCount: number
  getViewport(page: number, scale: number, dpr: number, width: number, height: number): PageViewport
  renderPage(page: number, scale: number, dpr: number, width: number, height: number, x?: number, y?: number): NativeBitmap
  free(): void
}

interface WasmModule {
  default(): Promise<{ memory: WebAssembly.Memory }>
  WasmDocument: new (bytes: Uint8Array<ArrayBuffer>) => NativeDocument
}

type NativeRuntime = Pick<WasmModule, 'WasmDocument'> & { memory: WebAssembly.Memory }
type OpenDocument = { pdf: NativeDocument; memory: WebAssembly.Memory }

const scope = globalThis as unknown as DedicatedWorkerGlobalScope
const documents = new Map<number, Promise<OpenDocument>>()
let runtime: Promise<NativeRuntime> | undefined

function supportsSimd(): boolean {
  // (module (func (result v128) v128.const i32x4 0 0 0 0))
  const probe = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 96, 0, 1, 123,
    3, 2, 1, 0,
    10, 22, 1, 20, 0, 253, 12,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11,
  ])
  return WebAssembly.validate(probe)
}

async function loadModule(): Promise<NativeRuntime> {
  const url = supportsSimd()
    ? new URL('./wasm/simd/hayro_js.js', import.meta.url)
    : new URL('./wasm/standard/hayro_js.js', import.meta.url)
  const module = await import(url.href) as WasmModule
  const { memory } = await module.default()
  return { WasmDocument: module.WasmDocument, memory }
}

function render(page: NativeBitmap, memory: WebAssembly.Memory): Promise<RenderedPage> {
  const start = performance.now()
  try {
    const viewport = page.viewport()
    const { prepareMs, rasterMs, pixelsOffset } = page
    const { pixelWidth, pixelHeight } = viewport
    const pixels = new Uint8ClampedArray(memory.buffer, pixelsOffset, pixelWidth * pixelHeight * 4)
    // createImageBitmap snapshots ImageData before returning its promise.
    return createImageBitmap(new ImageData(pixels, pixelWidth, pixelHeight), {
      premultiplyAlpha: 'none',
    }).then(bitmap => ({
      viewport,
      bitmap,
      timings: { prepareMs, rasterMs, bitmapMs: performance.now() - start },
    }))
  } finally {
    page.free()
  }
}

function reply(message: Reply, transfer: Transferable[] = []) {
  scope.postMessage(message, transfer)
}

function isIntegerInRange(value: number | undefined, min: number, max: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

scope.onmessage = async ({ data }: MessageEvent<Request>) => {
  const { id, documentId } = data
  try {
    if (data.kind === 'open') {
      const module = runtime ??= loadModule().catch((error) => {
        runtime = undefined
        throw error
      })
      const bytes = data.bytes
      const pending = module.then(({ WasmDocument, memory }) => ({
        pdf: new WasmDocument(new Uint8Array(bytes)),
        memory,
      }))
      documents.set(documentId, pending)
      try {
        const { pdf } = await pending
        if (documents.has(documentId)) {
          reply({ id, value: { pageCount: pdf.pageCount, bytes } }, [bytes])
        }
      } catch (error) {
        documents.delete(documentId)
        throw error
      }
      return
    }
    const pending = documents.get(documentId)
    if (data.kind === 'close') {
      documents.delete(documentId)
      if (pending) (await pending).pdf.free()
      return
    }
    if (!pending) throw new Error('The PDF document is not open')
    const { pdf, memory } = await pending
    if (!documents.has(documentId)) return
    if (!Number.isSafeInteger(data.index) || data.index < 0 || data.index >= pdf.pageCount) {
      throw new Error('Page index is out of range')
    }

    const region = data.kind === 'render' ? data.region : undefined
    const [x, y, regionWidth, regionHeight] = region ?? []
    if (region && (data.pixelSize || region.length !== 4 ||
        !isIntegerInRange(x, 0, 0xffffffff) || !isIntegerInRange(y, 0, 0xffffffff))) {
      throw new Error('A render region requires nonnegative integer offsets and cannot be combined with pixelSize')
    }
    const size = region ? [regionWidth, regionHeight] : data.pixelSize
    const [width = 0, height = 0] = size ?? []
    if (size && (size.length !== 2 ||
        !isIntegerInRange(width, 1, 65535) || !isIntegerInRange(height, 1, 65535))) {
      throw new Error('Pixel dimensions must be integers from 1 to 65535')
    }
    if (data.kind === 'viewport') {
      const value = pdf.getViewport(data.index, data.scale, data.dpr, width, height)
      reply({ id, value })
    } else {
      const value = await render(pdf.renderPage(data.index, data.scale, data.dpr, width, height, x, y), memory)
      reply({ id, value }, [value.bitmap])
    }
  } catch (error) {
    reply({ id, error: error instanceof Error ? error.message : String(error) })
  }
}
