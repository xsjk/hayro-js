# hayro-js

Render PDF pages in a browser Worker using Vello CPU and a [Hayro fork with image, form and color conversion optimizations](https://github.com/xsjk/hayro/tree/repeated-content-perf).

## Build and install

Use the pinned Rust toolchain and Node.js 24 or later. Run these commands in the renderer checkout.

```sh
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm ci
npm run build
npm pack
```

Use `npm install @xsjk/hayro` in your app, or install the archive produced by
`npm pack` for a local build.
Without a bundler, serve the package's entire `dist/` directory and import
`index.js` by URL.

## Browser API

```js
import { openPdf } from '@xsjk/hayro'

const pdf = await openPdf(await file.arrayBuffer())
const page = pdf.getPage(0)
const { bitmap, viewport } = await page.render({ dpr: window.devicePixelRatio })
canvas.width = bitmap.width
canvas.height = bitmap.height
canvas.style.width = `${viewport.width}px`
canvas.style.height = `${viewport.height}px`
canvas.getContext('2d').drawImage(bitmap, 0, 0)
bitmap.close()
pdf.close()
```

Page indices start at zero and `pdf.pageCount` gives the number of pages.
`openPdf` transfers the input buffer to the Worker.
Reuse the same page handle to render at different `scale`, `dpr`, or `pixelSize`
values. Set `pixelSize` to request exact raster dimensions. Use
`page.getViewport()` and `transformPoint()` to map PDF and CSS
coordinates. Call `pdf.close()` to release the document and invalidate its page
handles.

Use `page.render({ scale, dpr, region: [x, y, width, height] })` to render part of
the scaled page at the given `dpr`. The region is in device pixels and replaces
`pixelSize`. The returned CSS viewport still describes the full page.

## Browser workers

Each page renders in one Worker. Concurrent requests can use a second Worker
on browsers that report at least two cores. The renderer selects SIMD WASM
where supported and falls back to standard WASM.

## License

hayro-js is licensed under MIT. [LICENSE](LICENSE)

Bundled dependency licenses and credits are in `dist/THIRD-PARTY-NOTICES.txt`.
