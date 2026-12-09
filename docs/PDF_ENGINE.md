# PDF engine decision

The document kit uses jsPDF 4.2.1 with standard Helvetica and [Alex Brush](https://github.com/google/fonts/tree/3f9fd6d69e4159a8aa05055539ed1acc1b3986a3/ofl/alexbrush) under the [SIL Open Font License](../src/documents/fonts/AlexBrush-OFL.txt). It converts logos to grayscale with the locked fast-png package and the [jpeg-js 0.4.4 decoder](https://www.npmjs.com/package/jpeg-js/v/0.4.4), vendored with its [license](../src/documents/vendor/jpeg-js-LICENSE.txt).

Adopt **jsPDF 4.2.1** for the synthetic proof. It accepts the caller's file ID through a public API, produced identical Node and browser bytes, and requested 129,396 gzipped bytes of JavaScript on demand in the proof. PDFKit was faster in the BrowserOS Neo comparison, but needed a private field for the exact file ID and requested 235,724 gzipped bytes of JavaScript. The pick is for lead confirmation before a document kit is built.

| Acceptance | jsPDF 4.2.1 | PDFKit 0.21.0 | pdf-lib 1.17.1 | pdfmake 0.3.15 |
| --- | --- | --- | --- | --- |
| Node and production Vite build | Passed with package exports for each environment | Passed with package exports and explicit Helvetica registration | Current release reviewed | Current release reviewed |
| Existing CSP and local assets | Zero new violation events during generation and download offer. TTF, PNG and JPEG fetched from the preview origin | Same result | Browser execution not checked | Browser execution not checked |
| Script font, both logos, three Letter pages and layout | Passed. 66 rows, repeated headings, both right-aligned money columns, bold paragraph spans, ruled blank, script signature and gray watermark | Same shared fixture passed | Custom-font embedding requires the additional `@pdf-lib/fontkit` package | Higher-level layout and table rules sit above PDFKit |
| Gray ink and readable text | PDF text and line operators use DeviceGray. Both images are DeviceGray. Allura's ToUnicode map reads back the signer | Vector colors use equal RGB channels. Both images are DeviceGray. Independent text extraction reads back the signer | Output not made | Output not made |
| Identity and byte repeatability | Public setters for the caller's date and ID. Matched twice in one process, across two processes, and between Node and browser. 64,741 bytes | Caller date and exact trailer ID tested. The ID assignment uses private `_id`. Matched twice in one process, across two processes, and between Node and browser. 57,221 bytes | Output not made | Output not made |
| Ten pages, median of five warm runs | Node 24.3 ms. Browser 28.3 ms at 1280 px light | Node 34.5 ms. Browser 21.8 ms | Not measured | Not measured |
| On-demand JavaScript, gzipped bytes | 128,948 engine chunk plus 448 shared runtime, measured from the requests made by the proof | 235,724 including the two standard fonts | Not measured | Not measured |
| App first-load delta | **0 bytes** in the normal build. The two-entry proof build adds less than 1 kB gzip to the app entry | Less than 1 kB gzip in the two-entry proof build | Not measured | Not measured |
| License and dependency count, excluding the engine | MIT. Six required packages and 16 additional optional packages | MIT. Eleven required packages | MIT. Four required packages for the library alone | MIT. Fifteen packages in the resolved graph |
| Latest npm release / last default-branch commit | 2026-03-17 / 2026-09-13 | 2026-11-20 / 2026-12-01 | 2021-11-06 / 2021-11-12 | 2026-11-20 / 2026-11-28 |
| Disclosed advisories affecting this version | None found. Two recent advisories fixed in 4.2.1 | None found | None found | None found |
| Upkeep and exit | Keep the drawing calls behind the writer interface. If upkeep stops, replace the adapter and rerun the fixture for future files | The same replacement path. The private trailer-ID field would need an upstream API or a maintained patch | Set aside for its older release and extra font package | Set aside because it adds a layout layer and dependencies over the PDFKit version already tested |

Both downloadable files were opened in Neo's PDFium viewer and rendered with MuPDF. Each had three 612 × 792 pt pages. Independent extraction saw all 66 sample rows and the script signer, and both money columns' right edges were within 1 pt of the fixed positions. The checked-in Node test verifies text, font embedding, image color spaces, gray drawing operators, the date and trailer ID, and hashes from separate Node invocations. The font is [Allura Regular](https://github.com/google/fonts/tree/fffdadf0f0c9cc1ec8b407063424a8bfbee05611/ofl/allura), redistributed with [SIL OFL 1.1](../src/documents/fonts/OFL.txt) alongside it. The logo images were generated for this fixture in grayscale.

The browser and Node SHA-256 values matched for each engine.

| Engine | Node | Browser download |
| --- | --- | --- |
| jsPDF | `b7c4029578c416ca658a2bea08882820add6369f885b9f9875c7413a030c964f` | `b7c4029578c416ca658a2bea08882820add6369f885b9f9875c7413a030c964f` |
| PDFKit | `cdfff01cef10132d95b255b94d5157d695777b7963aed9fbee9c3eb9bb6d3329` | `cdfff01cef10132d95b255b94d5157d695777b7963aed9fbee9c3eb9bb6d3329` |

The normal app's initial HTML, JavaScript and CSS including the existing grid files totaled **360,178 bytes gzipped before and after**, using Node zlib's default settings. The separate two-entry proof build measured 360,601 bytes for the app entry, a 423-byte difference from Vite's shared chunks. The PDF engine, 246.63 kB raw TTF, and 3.57 kB raw logos are fetched by the separate proof only after activation. jsPDF also emits chunks for its optional HTML renderer, DOM sanitizer and SVG conversion. The resource trace did not request them. Both candidate previews used the same `public/_headers`. Before either engine was imported, Neo injected two overlay elements with inline styles and the browser blocked those styles. Generating and offering the files added zero CSP events. Only loopback requests for the app's files were used.

## Opt-in local text fallback

The block paper frame has a `latin-han-core-v1` text mode. The default frame, the Draw and waiver sections, and current document callers retain their existing font and byte behavior. The opt-in is a render argument and never changes a saved paper description or stored text.

- Pass `textMode="latin-han-core-v1"` to `PaperPreview` and the same mode as the third argument to `renderBrowserPaper`.
- For the synchronous Node writer, pass `{ textMode: 'latin-han-core-v1', readFallbackFont }` after the Alex Brush bytes in `renderPaper`. Use `paperFallbackFonts[id].file` to read the requested local asset from `src/documents/fonts`. The writer calls the loader once per used face in that render. The browser fetches local hashed assets only for the weights and packs present on the paper.
- This mode covers the Helvetica text in block papers. It uses Base 14 Helvetica for printable WinAnsi, apart from no-break space and soft hyphen. Latin and Han fallback runs use the exact advances of the installed faces for fitting, wrapping and SVG/PDF positions. Alex Brush signature runs keep their existing font and measurements. In opt-in papers, a signature scalar must be a printable character mapped by the existing Alex Brush asset, with no fallback to Latin or Han.
- A scalar outside the repertoire throws `UnsupportedPaperText` with its numeric `codePoint`. The wrapper supports ASCII spaces and tabs and LF or CRLF for line breaks. It does not normalize, transliterate, or substitute unsupported characters. Combining sequences, emoji, supplementary Han (such as U+20BB7), kana, Hangul, shaping-dependent scripts and variation selectors are outside this mode. The Han face uses Simplified Chinese regional outline forms.
- Local asset availability on first offline use depends on the installation and cache. This change adds assets to the Vite build and does not change the service worker or installed packages.

The pinned repertoire adds 584 mappings from U+00A0–024F and U+1E00–1EFF where both static Noto Sans weights cover the scalar and Helvetica does not. Han adds 8,836 unified ideographs and 15 punctuation scalars. The exact Han set is the intersection of the Noto Sans SC cmap and the GB2312 B0–F7 and Big5 A4–C6 decoder selections in the recipe, plus U+3001/U+3002/U+3008/U+3009/U+300A/U+300B/U+300C/U+300D/U+3010/U+3011/U+FF01/U+FF0C/U+FF1A/U+FF1B/U+FF1F. U+00A0 and U+00AD are explicitly refused because their formatting behavior would need a shared rule across both renderers. The packed tables are generated from the saved regular and bold cmaps and advances. The recipe checks that each cmap entry maps to a distinct glyph ID so [jsPDF's ToUnicode map](https://github.com/parallax/jsPDF/blob/v4.2.1/src/modules/utf8.js) preserves the original scalar.

### Reproduce the fallback assets

Use Python 3.14 and FontTools 4.68.0. Download the two static Noto Sans TTFs and that directory's OFL as `Latin-OFL.txt`. Download `NotoSansSC[wght].ttf` and its OFL as `SC-OFL.txt` into the same input directory. All five official inputs are pinned to Google Fonts commit `2894aab31764f10f29c421bdfd2340d3b382d384` and the recipe verifies their SHA-256 values before building the renamed derivatives. [Pinned Noto Sans](https://github.com/google/fonts/tree/2894aab31764f10f29c421bdfd2340d3b382d384/ofl/notosans) · [Pinned Noto Sans SC](https://github.com/google/fonts/tree/2894aab31764f10f29c421bdfd2340d3b382d384/ofl/notosanssc)

```sh
python src/documents/fonts/prepare-text-fallback.py <pinned-input-directory> <output-project-root>
```

| File | Raw bytes | gzip-9 bytes | SHA-256 |
| --- | ---: | ---: | --- |
| ProjectsLatin-Regular.ttf | 47,556 | 22,408 | `ea92dd131a5df9fac5da81c598c9acd83c477555db0bada8e6aa011e08821904` |
| ProjectsLatin-Bold.ttf | 47,536 | 22,494 | `2b560737ce0361722aa8b44d478ff34e6161a46360582dc2c8852a0227261e77` |
| ProjectsHanCore-Regular.ttf | 2,919,524 | 1,841,942 | `36e4539a93648f4a355543cb71fa0801c280da69b3be34f4dbe0c827495dfd0e` |
| ProjectsHanCore-Bold.ttf | 2,915,636 | 1,866,286 | `747779e6a4792bcd39da047ebb0d7b74ed51d0cf06dbb5a0826f049a2cf69f3d` |
| fallback-metrics.ts | 16,235 | 6,221 | `35470f2ba6581c60d38828af6ec4235cc78f4cf8b5870085faf583c43444a335` |
| [ProjectsLatin-OFL.txt](../public/licenses/ProjectsLatin-OFL.txt) | 4,357 | 1,946 | `3a579abd469a5b75b779f244e4cebcb74451e32154503fce2c8e004d15bc7e98` |
| [ProjectsHanCore-OFL.txt](../public/licenses/ProjectsHanCore-OFL.txt) | 4,388 | 1,958 | `1c05c68c34f9708415aada51f17e1b0092d2cea709bf4a94cd38114f9e73d7d9` |

## Package records

Counts and advisories checked 2026-12-01. Downloads are for the week ending 2026-11-30. Installed sizes sum files for the pinned engine and its resolved dependency graph on the test machine.

| Package | npm maintainers | Weekly downloads | Unpacked engine / installed graph | Install behavior |
| --- | --- | ---: | ---: | --- |
| [jsPDF](https://github.com/parallax/jsPDF) | mrjameshall | 19,822,407 | 30,192,058 / 42,627,927 bytes | No engine install hook. Optional `core-js@3.51.0` declares a donation-banner postinstall. Local npm reported the hook uncovered by allowScripts. No approval was added. |
| [PDFKit](https://github.com/foliojs/pdfkit) | blikblum-dev, devongovett, diegomura, liborm85 | 18,260,684 | 4,832,337 / 10,635,779 bytes | No install hook in the resolved graph. |
| [pdf-lib](https://github.com/Hopding/pdf-lib) | hopding | 32,076,675 | 19,461,112 bytes / not measured | Registry package declares no install hook. |
| [pdfmake](https://github.com/bpampuch/pdfmake) | bpampuch, danawoodman, miltador, liborm85 | 4,885,890 | 11,972,832 bytes / not measured | Registry package declares no install hook. |

jsPDF's required graph is `@babel/runtime`, `@types/pako`, `fast-png`, `fflate`, `iobuffer` and `pako`. Its optional graph is `@types/raf`, `@types/trusted-types`, `base64-arraybuffer`, `canvg`, `core-js`, `css-line-break`, `dompurify`, `html2canvas`, `performance-now`, `raf`, `regenerator-runtime`, `rgbcolor`, `stackblur-canvas`, `svg-pathdata`, `text-segmentation` and `utrie`. Exact versions and licenses are in the lockfile. PDFKit resolves `@noble/ciphers`, `@noble/hashes`, `brotli`, `dfa`, `fflate`, `fontkit`, `linebreak`, `png-js`, `restructure`, `unicode-properties` and `unicode-trie`.

Sources were [npm registry metadata](https://registry.npmjs.org/), [public npm downloads](https://api.npmjs.org/downloads/point/last-week/jspdf), npm's audit of the resolved graphs, upstream packages, license files and release records read through GitHub CLI, and published library docs. The ecosyste.ms endpoint returned Payment Required in the initial catalog pass and was skipped for the resumed research. [jsPDF 4.2.1 release](https://github.com/parallax/jsPDF/releases/tag/v4.2.1), [PDFKit 0.21.0 release](https://github.com/foliojs/pdfkit/releases/tag/v0.21.0), [pdf-lib release](https://github.com/Hopding/pdf-lib/releases/tag/v1.17.1), [pdfmake release](https://github.com/bpampuch/pdfmake/releases/tag/0.3.15).

Existing users include html2pdf.js, which declares jsPDF 4.x, and pdfmake 0.3.15, which declares PDFKit 0.21.x. The upstream issue check found an open jsPDF custom-font report and open PDFKit CSP and Vite reports. The pinned releases were tested with the exact assets and CSP used here. [html2pdf.js package](https://github.com/eKoopmans/html2pdf.js/blob/main/package.json), [pdfmake package](https://github.com/bpampuch/pdfmake/blob/0.3.15/package.json), [jsPDF font report](https://github.com/parallax/jsPDF/issues/2778), [PDFKit CSP report](https://github.com/foliojs/pdfkit/issues/1104), [PDFKit Vite report](https://github.com/foliojs/pdfkit/issues/1413), [jsPDF advisories fixed in 4.2.1](https://github.com/parallax/jsPDF/releases/tag/v4.2.1).

The proof measures one Windows machine, Node 24, and one Chromium build in Neo. Browser timings cover generation after asset and module loading, with a warm-up from the three-page render. It does not qualify different scripts and glyph coverage, large or unusual customer-supplied images, accessibility tagging, archival PDF modes, or a real form. The [proof reproduction steps](../checks/pdf-proof/README.md) cover the tested workflow.

## Inline Working Contract viewer

The connected Contract preview draws the server's verified working PDF in the page with [PDF.js](https://github.com/mozilla/pdf.js) `pdfjs-dist@6.5.438`, because the shipping policy (`public/_headers`) refuses a `blob:` frame. The viewer is `src/ui/HostedContractPdf.tsx`; the preview screen passes it the exact `paper` the Worker returned, and the download button hands out those same bytes under the same file name. The policy is unchanged: the worker is a same-origin module file under `script-src 'self'`.

- **Engine use.** One module Worker per document from the emitted `assets/pdf.worker.min-*.mjs`, with no WebAssembly, worker fetch, XFA, annotation drawing or scripting, and `stopAtErrors`. The input is bounded to 16 MiB, 150 pages, a 1,600 px canvas side and 15 s per document or page. Each page draws on a detached canvas that replaces the visible one only after it finishes. Changing page, closing the preview or a failure cancels the render, destroys the loading task and terminates the worker. A failure shows an alert and leaves the download button working.
- **Package record (checked 2026-12-08).** Apache-2.0, published from `mozilla/pdf.js` by GitHub Actions with a SLSA provenance attestation, five Mozilla maintainers, 68,062,070 downloads for the week ending 2026-12-07, 37,616,588 bytes unpacked, no install script, Node `>=22.13`. `npm audit` of the lockfile reports no advisories. The optional `@napi-rs/canvas@1.2.1` (MIT) and its platform binaries enter the lockfile for Node-side rendering and are not bundled into the app. Vite emits the engine chunk and the 1.27 MB worker as separate assets; the app loads them only when a Contract preview is opened. `public/licenses/PDFjs-Apache-2.0.txt` is the package's `LICENSE` byte for byte (`-text` in `public/licenses/.gitattributes`).
- **Tests.** `src/ui/hosted-contract-pdf-assembly.test.ts` builds the app and checks the headers, the single same-origin worker file, no data-URL scripts, no `.wasm`, no `eval` or `new Function`, the license bytes and the viewer's engine options. `src/ui/original-contract-preview.test.ts` mounts the ordinary Preview screen and checks it passes the verified bytes to the viewer. `cloudflare/hosted-contract-browser-fixture.test.ts` keeps the synthetic workspace behind the browser check working.

### Assembled browser check

Pixels, the worker and the download need a real browser. After `npm run build`, run `node --experimental-strip-types checks/prove-inline-contract-viewer.mjs`. It serves `dist/` over loopback with the verbatim `dist/_headers`, and answers `/api/*` from an in-process synthetic hosted workspace (`checks/hosted-contract-browser-fixture.ts`) that runs the Worker's own request handler, owner check, approved-source custody and Contract verifier with invented data, an in-memory database and bucket, and a converter that returns invented evidence. Nothing reaches the network, a real workspace or a real document.

In BrowserOS neo, open the printed URL with `?check=pixels` at 1440 px and at 360 px, then with `?check=failure`. The page drives the ordinary Jobs, Preview, Contract flow, picks the approved template and types the explicit entries. Then `#inline-proof-result` must read `"passed":true`. For two pages it requires draft ink at the top and bottom and document body ink on the canvas, a canvas inside the viewport, a held page request whose late reply does not replace the newer page, no new policy violation, only same-origin requests, the module worker file loaded, and a download whose name ends `-draft.pdf` and whose SHA-256 equals the one the Worker reported. In failure mode `Worker` throws on construction and the alert and the same download must remain. POST to `/__finish-proof` at the same origin when done. `PROJECTS_INLINE_BROWSER_ASSETS` can point at another build's `dist` for a before-and-after comparison; it skips the three required results.

Limits: one Windows machine and one Chromium build in neo. The test browser's own injected overlay trips the style policy and is not counted. Other engines, devices and slow or very large documents are not covered. Phone width is a 360 px viewport override, not a physical device. The synthetic PDF has five pages; the original agreement and the notice are invented.
