import { deflateRawSync, inflateRawSync, inflateSync } from 'node:zlib';
import { maxDocxPartUncompressedBytes } from '../src/documents/docx-zip.ts';
import { checkApprovedFormShape, type ApprovedForm } from '../src/documents/notice-form.ts';
import { importPdfPage, maxPdfStreamUncompressedBytes, PdfImportError } from '../src/documents/pdf-page-import.ts';

export const nodeDocxCodecs = {
  inflateRaw: (bytes: Uint8Array, maxOutputLength = maxDocxPartUncompressedBytes) =>
    new Uint8Array(inflateRawSync(bytes, { maxOutputLength: Math.min(maxOutputLength, maxDocxPartUncompressedBytes) })),
  deflateRaw: (bytes: Uint8Array) => new Uint8Array(deflateRawSync(bytes)),
};

export const inflatePdf = (bytes: Uint8Array, maxOutputLength = maxPdfStreamUncompressedBytes) =>
  new Uint8Array(inflateSync(bytes, { maxOutputLength: Math.min(maxOutputLength, maxPdfStreamUncompressedBytes) }));

export function verifyApprovedFormPage(form: ApprovedForm, bytes: Uint8Array) {
  const page = importPdfPage(bytes, inflatePdf);
  const problem = checkApprovedFormShape(form, page);
  if (problem) throw new PdfImportError(problem);
  return page;
}
