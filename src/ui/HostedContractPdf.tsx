import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, PDFWorker, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PaperFile } from '../documents/paper.ts';
import './hosted-contract-pdf.css';

const maxPdfBytes = 16 * 1024 * 1024;
const maxPages = 150;
const maxCanvasSide = 1600;
const workTimeoutMs = 15_000;

type LoadedPdf = {
  document: PDFDocumentProxy;
  annotationMode: number;
  close: () => void;
};

export function HostedContractPdf({ paper }: { paper: PaperFile }) {
  return <WorkingPdfPages key={paper.sha256} bytesBase64={paper.bytesBase64} />;
}

function WorkingPdfPages({ bytesBase64 }: { bytesBase64: string }) {
  const [pdf, setPdf] = useState<LoadedPdf | null>(null);
  const [page, setPage] = useState(1);
  const [drawnPage, setDrawnPage] = useState(0);
  const [failed, setFailed] = useState(false);
  const pageSurface = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let closed = false;
    let port: Worker | undefined;
    let worker: PDFWorker | undefined;
    let loading: PDFDocumentLoadingTask | undefined;
    function close() {
      if (closed) return;
      closed = true;
      window.clearTimeout(timeout);
      function terminate() {
        worker?.destroy();
        port?.terminate();
      }
      if (!loading) {
        terminate();
        return;
      }
      const grace = window.setTimeout(terminate, 250);
      void loading.destroy().catch(() => {}).finally(() => {
        window.clearTimeout(grace);
        terminate();
      });
    }
    function fail() {
      if (closed) return;
      close();
      setFailed(true);
    }

    const timeout = window.setTimeout(fail, workTimeoutMs);
    void (async () => {
      if (bytesBase64.length > 4 * Math.ceil(maxPdfBytes / 3)) throw new Error('PDF is too large');
      const { getDocument, PDFWorker, AnnotationMode } = await import('pdfjs-dist');
      if (closed) return;
      const bytes = Uint8Array.from(atob(bytesBase64), char => char.charCodeAt(0));
      if (bytes.length > maxPdfBytes) throw new Error('PDF is too large');

      // A same-origin module worker keeps parsing off the page and avoids PDF.js's blob/fake worker fallbacks.
      port = new Worker(workerUrl, { type: 'module' });
      port.addEventListener('error', fail, { once: true });
      worker = PDFWorker.create({ port });
      loading = getDocument({
        data: bytes, worker, useWasm: false, useWorkerFetch: false, enableXfa: false,
        maxImageSize: 4096 * 4096, canvasMaxAreaInBytes: 16 * 1024 * 1024, stopAtErrors: true,
      });
      const document = await loading.promise;
      if (closed) return;
      if (document.numPages < 1 || document.numPages > maxPages) throw new Error('Unsupported page count');
      window.clearTimeout(timeout);
      setPdf({ document, annotationMode: AnnotationMode.DISABLE, close });
    })().catch(fail);

    return close;
  }, [bytesBase64]);

  useEffect(() => {
    const surface = pageSurface.current;
    if (!pdf || !surface || failed) return;
    let cancelled = false;
    let render: RenderTask | undefined;
    let pdfPage: PDFPageProxy | undefined;
    const canvas = document.createElement('canvas');
    function cancel() {
      cancelled = true;
      window.clearTimeout(timeout);
      render?.cancel();
      canvas.remove();
      canvas.width = canvas.height = 0;
    }
    function fail() {
      if (cancelled) return;
      cancel();
      pdf?.close();
      setFailed(true);
    }
    const timeout = window.setTimeout(fail, workTimeoutMs);

    void (async () => {
      pdfPage = await pdf.document.getPage(page);
      if (cancelled) return;
      const natural = pdfPage.getViewport({ scale: 1 });
      const longest = Math.max(natural.width, natural.height);
      if (!Number.isFinite(longest) || !(natural.width > 0 && natural.height > 0)) throw new Error('Invalid PDF page size');
      const viewport = pdfPage.getViewport({ scale: maxCanvasSide / longest });
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `Working Contract PDF page ${page} of ${pdf.document.numPages}`);
      // The canvas stays detached until the current page has finished drawing.
      render = pdfPage.render({ canvas, viewport, annotationMode: pdf.annotationMode });
      await render.promise;
      if (cancelled) return;
      window.clearTimeout(timeout);
      surface.replaceChildren(canvas);
      setDrawnPage(page);
    })().catch(fail).finally(() => { pdfPage?.cleanup(); });

    return cancel;
  }, [pdf, page, failed]);

  const pageReady = !failed && drawnPage === page;
  function turnPage(offset: number) {
    if (!pdf || page + offset < 1 || page + offset > pdf.document.numPages) return;
    setDrawnPage(0);
    setPage(page + offset);
  }
  return (
    <section className="hosted-contract-pdf" aria-label="Working Contract PDF" data-contract-preview="" data-contract-kept="false">
      {failed ? <p role="alert">The inline PDF could not be displayed. You can still download the working PDF.</p> : (
        <>
          {pdf && <nav className="hosted-contract-pdf__pages" aria-label="PDF pages">
            <button type="button" className="button" disabled={page <= 1} onClick={() => turnPage(-1)}>Previous page</button>
            <span>Page {page} of {pdf.document.numPages}</span>
            <button type="button" className="button" disabled={page >= pdf.document.numPages} onClick={() => turnPage(1)}>Next page</button>
          </nav>}
          {!pageReady && <p role="status">{pdf ? 'Drawing the PDF page…' : 'Opening the working PDF…'}</p>}
        </>
      )}
      <div hidden={!pageReady} ref={pageSurface} />
    </section>
  );
}
