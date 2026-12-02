# PDF engine decision

## Invoice text coverage

Invoice layout version 2 uses Helvetica for printable WinAnsi Latin and punctuation, with two selectable Han characters in a local TrueType subset. The subset covers 李 (U+674E) and 門 (U+9580) in regular and bold. Preview and PDF use the same line lengths and positioned runs. Other Han characters, kana, Hangul, Greek, Cyrillic, right-to-left or shaping-dependent scripts, combining sequences and emoji are outside this coverage. New invoice PDF requests identify the first unsupported code point. The source remains saved and an issue refusal leaves the draft and numbering intact. Earlier paper layouts and kept PDFs retain their original rendering.

The subset comes from [Noto Sans SC 2.004-H2 at Google Fonts commit 2894aab](https://github.com/google/fonts/tree/2894aab31764f10f29c421bdfd2340d3b382d384/ofl/notosanssc). It was made with FontTools 4.68.0 by instantiating the 400 and 700 weights, keeping only the two Unicode mappings and their outlines, dropping layout features, and naming the derivative Projects Han. Both glyphs advance exactly 1,000 units per 1,000-unit em. The original [SIL OFL 1.1 and copyright notice](../public/licenses/ProjectsHan-OFL.txt) ship with the app.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| Upstream `NotoSansSC[wght].ttf` | 17,772,300 | `a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da` |
| `ProjectsHan-Regular.ttf` | 2,364 | `567ad83891beb98db16c2188ca7f40c351690e261cbf111aef5d60f9152086e1` |
| `ProjectsHan-Bold.ttf` | 2,340 | `8b807d41613b8ab48b03205e9162de279ace96be5b28424dfa7059195a3d37bc` |
| `ProjectsHan-OFL.txt` | 4,388 | `1c05c68c34f9708415aada51f17e1b0092d2cea709bf4a94cd38114f9e73d7d9` |

## Renderer comparison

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
