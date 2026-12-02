# Run the PDF engine proof

Run the chosen engine through the project's normal Node type stripping.

```sh
npm ci
npm test
node --experimental-strip-types checks/pdf-proof/measure.mjs jspdf output.pdf
```

The same module runs in the production Vite build. Make a fresh scratch directory, use it as the output path, and choose a free loopback port. The proof Vite config takes its preview headers from the Projects config, which reads `public/_headers`. Open the proof directly at `/checks/pdf-proof/` in the preview.

```sh
npm exec -- vite build --config checks/pdf-proof/vite.config.ts --outDir <scratch-output>
npm exec -- vite preview --config checks/pdf-proof/vite.config.ts --outDir <scratch-output> --port <free-port> --strictPort
```

Select **Make proof PDF**, compare the displayed SHA-256 with the Node runner, and download the file. Inspect the devtools console or the proof's event count for CSP violations during generation. Reload and check that the engine, font and logo requests appear only after activation. The Projects app entry at `/` does not import any proof files. See the [engine decision](../../docs/PDF_ENGINE.md) for the result and the overlay messages observed before generation.

For the PDFKit comparison, install `pdfkit@0.21.0` in a separate scratch npm project. Copy this proof directory and `src/documents/fonts` into it at the same relative paths, then run the Node command from there with `pdfkit` in place of `jspdf`. Run the Vite build from the repository with `PROJECTS_PDFKIT_BROWSER_MODULE` pointing to the scratch package's `pdfkit/js/pdfkit.browser.mjs`. That build uses the comparison adapter and the same proof page and fixture.
