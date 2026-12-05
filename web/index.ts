import type {
  Matrix,
  OpenedDocument,
  Operation,
  PageViewport,
  Point,
  RenderedPage,
  RenderOptions,
  Reply,
  Request,
} from './protocol.js'

export type { Matrix, PageViewport, Point, RenderedPage, RenderOptions }

export type PdfPage = {
  getViewport(options?: Omit<RenderOptions, 'region'>): Promise<PageViewport>
  render(options?: RenderOptions): Promise<RenderedPage>
}

export type PdfDocument = {
  readonly pageCount: number
  getPage(pageIndex: number): PdfPage
  close(): void
}

export function transformPoint(matrix: Matrix, { x, y }: Point): Point {
  const [a, b, c, d, e, f] = matrix
  return { x: a * x + c * y + e, y: b * x + d * y + f }
}

type Client = ReturnType<typeof connect>
const clients = new Set<Client>()
let nextDocumentId = 0

function connect() {
  const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
  type Pending = { documentId: number; resolve: (value: unknown) => void; reject: (error: Error) => void }
  const pending = new Map<number, Pending>()
  const documents = new Set<number>()
  let requestId = 0

  function shutdown(error: Error) {
    clients.delete(client)
    worker.terminate()
    documents.clear()
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }

  worker.onmessage = ({ data }: MessageEvent<Reply>) => {
    const request = pending.get(data.id)
    if (!request) {
      if ('value' in data && 'bitmap' in data.value) data.value.bitmap.close()
      return
    }
    pending.delete(data.id)
    if ('error' in data) request.reject(new Error(data.error))
    else request.resolve(data.value)
  }
  worker.onerror = (event) => shutdown(new Error(event.message || 'PDF worker failed'))
  worker.onmessageerror = () => shutdown(new Error('Invalid PDF worker message'))

  async function send<T>(documentId: number, operation: Operation, transfer: Transferable[] = []): Promise<T> {
    if (!documents.has(documentId)) throw new Error('The PDF document is closed')
    const id = ++requestId
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { documentId, resolve, reject })
      try {
        worker.postMessage({ id, documentId, ...operation } satisfies Request, transfer)
      } catch (error) {
        pending.delete(id)
        reject(error)
      }
    }) as Promise<T>
  }

  function close(documentId: number) {
    if (!documents.delete(documentId)) return
    const error = new Error('The PDF document is closed')
    if (documents.size === 0) {
      shutdown(error)
      return
    }
    for (const [id, request] of pending) {
      if (request.documentId === documentId) {
        pending.delete(id)
        request.reject(error)
      }
    }
    worker.postMessage({ id: 0, documentId, kind: 'close' } satisfies Request)
  }

  const client = { documents, send, close, rendering: 0 }
  clients.add(client)
  return client
}

function selectWorker(documentId: number): Client {
  let best: Client | undefined
  for (const client of clients) {
    if (!best || client.rendering < best.rendering ||
        (client.rendering === best.rendering && client.documents.has(documentId))) {
      best = client
    }
  }
  if (!best) return connect()
  if (best.rendering > 0 && clients.size < Math.min(navigator.hardwareConcurrency || 1, 2)) {
    try {
      return connect()
    } catch {
      // A render can still run on an existing Worker.
    }
  }
  return best
}

/** Opens a complete PDF and transfers ownership of its input buffer. */
export async function openPdf(bytes: ArrayBuffer): Promise<PdfDocument> {
  const documentId = ++nextDocumentId
  const primary = selectWorker(documentId)
  const opened = new WeakMap<Client, Promise<void>>()
  async function openIn(client: Client, input: ArrayBuffer) {
    client.documents.add(documentId)
    try {
      return await client.send<OpenedDocument>(documentId, { kind: 'open', bytes: input }, [input])
    } catch (error) {
      opened.delete(client)
      client.close(documentId)
      throw error
    }
  }

  const { pageCount, bytes: returned } = await openIn(primary, bytes)
  let source: ArrayBuffer | undefined = returned
  opened.set(primary, Promise.resolve())

  async function request<T>(operation: Extract<Operation, { kind: 'viewport' | 'render' }>): Promise<T> {
    if (!source) throw new Error('The PDF document is closed')
    const rendering = operation.kind === 'render'
    const client = rendering || !clients.has(primary) ? selectWorker(documentId) : primary
    if (rendering) client.rendering++
    try {
      let ready = opened.get(client)
      if (!ready) {
        ready = openIn(client, source.slice(0)).then(() => undefined)
        opened.set(client, ready)
      }
      await ready
      return await client.send<T>(documentId, operation)
    } finally {
      if (rendering) client.rendering--
    }
  }

  return {
    pageCount,
    getPage(pageIndex) {
      if (!source) throw new Error('The PDF document is closed')
      if (!Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
        throw new Error('Page index is out of range')
      }
      return {
        getViewport: ({ scale = 1, dpr = 1, pixelSize } = {}) =>
          request({ kind: 'viewport', index: pageIndex, scale, dpr, pixelSize }),
        render: ({ scale = 1, dpr = 1, pixelSize, region } = {}) =>
          request({ kind: 'render', index: pageIndex, scale, dpr, pixelSize, region }),
      }
    },
    close() {
      source = undefined
      for (const client of clients) client.close(documentId)
    },
  }
}
