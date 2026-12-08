/**
 * Shared ESM PDF renderer decoupled from `node:fs` and `createRequire`.
 * Used by both local Node (`server/paper-operations.ts`) and Cloudflare Workers (`cloudflare/hosted-operations.ts`)
 * over an injected `PaperFontPort` so PDF bytes and digests are identical across runtimes.
 */
import { jsPDF } from 'jspdf';
import { drawPaperUnsupportedTextMessage, renderDrawPaper } from '../src/documents/draw-paper.ts';
import type { PaperDescription, PaperFile, PaperIdentity } from '../src/documents/paper.ts';
import type { PaperTextMode } from '../src/documents/paper-text.ts';
import { UnsupportedPaperText } from '../src/documents/paper-text.ts';
import { proposalTextMode, renderProposalPaper, type ProposalPaperDocument } from '../src/documents/proposal-paper.ts';
import { renderPaper } from '../src/documents/render-paper.ts';
import { OperationFailure } from './catalog.ts';
import { hashBytes } from './job-store-types.ts';
import type { PaperFontPort, PaperPreviewSource } from './runtime-ports.ts';

/** Convert bytes to standard base64 without depending on Node Buffer globals alone. */
export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  }
  return btoa(binary);
}

/** Deterministic SHA-256 digest of a kept paper preview source JSON, matching `server/paper-store.ts`. */
export function previewDigest(preview: PaperPreviewSource): string {
  return hashBytes(new TextEncoder().encode(JSON.stringify(preview)));
}

function unsupportedInvoiceText(error: unknown): void {
  if (error instanceof UnsupportedPaperText) {
    const hex = error.codePoint.toString(16).toUpperCase().padStart(4, '0');
    throw new OperationFailure(
      'invoice_text_unsupported',
      `The invoice PDF cannot print Unicode U+${hex}. The source text is still saved.`,
      { codePoint: error.codePoint, unicode: `U+${hex}` },
    );
  }
}

function unsupportedProposalText(error: unknown): void {
  if (error instanceof UnsupportedPaperText) {
    const hex = error.codePoint.toString(16).toUpperCase().padStart(4, '0');
    throw new OperationFailure(
      'proposal_text_unsupported',
      `The proposal PDF cannot print Unicode U+${hex}. The source text is still saved.`,
      { ...(error.field ? { field: error.field } : {}), codePoint: error.codePoint, unicode: `U+${hex}` },
    );
  }
}

function unsupportedDrawText(error: unknown): void {
  if (error instanceof UnsupportedPaperText) {
    const hex = error.codePoint.toString(16).toUpperCase().padStart(4, '0');
    throw new OperationFailure(
      'draw_text_unsupported',
      drawPaperUnsupportedTextMessage(error),
      { ...(error.field ? { field: error.field } : {}), codePoint: error.codePoint, unicode: `U+${hex}` },
    );
  }
}

/** Render a working Draw packet PDF (`draw-packet` v1) with injected fonts and fallback text mode. */
export function renderDrawPaperFile(
  paper: PaperDescription,
  fileName: string,
  identity: PaperIdentity,
  fonts: PaperFontPort,
  textMode?: PaperTextMode,
): PaperFile {
  try {
    const font = fonts.signatureFont();
    const options = textMode ? { textMode, readFallbackFont: fonts.fallbackFont } : undefined;
    const bytes = renderDrawPaper(jsPDF, paper, identity, font, options);
    return {
      fileName,
      mediaType: 'application/pdf',
      byteLength: bytes.byteLength,
      sha256: hashBytes(bytes),
      bytesBase64: bytesToBase64(bytes),
      layout: paper.layout,
    };
  } catch (error) {
    unsupportedDrawText(error);
    throw new OperationFailure('paper_render_failed', error instanceof Error ? error.message : 'The PDF could not be made.');
  }
}

/** Render a `PaperDescription` (Draw packet, invoice, letterhead) with injected fonts. */
export function renderPaperFile(
  paper: PaperDescription,
  fileName: string,
  identity: PaperIdentity,
  fonts: PaperFontPort,
  textMode?: PaperTextMode,
): PaperFile {
  try {
    const font = fonts.signatureFont();
    const options = textMode ? { textMode, readFallbackFont: fonts.fallbackFont } : undefined;
    const bytes = renderPaper(jsPDF, paper, identity, font, options);
    return {
      fileName,
      mediaType: 'application/pdf',
      byteLength: bytes.byteLength,
      sha256: hashBytes(bytes),
      bytesBase64: bytesToBase64(bytes),
      layout: paper.layout,
    };
  } catch (error) {
    unsupportedInvoiceText(error);
    throw new OperationFailure('paper_render_failed', error instanceof Error ? error.message : 'The PDF could not be made.');
  }
}

/** Render a Condensed proposal PDF (`proposal-condensed` v1) with injected fonts. */
export function renderProposalPaperFile(
  paper: ProposalPaperDocument,
  fileName: string,
  identity: PaperIdentity,
  fonts: PaperFontPort,
): PaperFile {
  try {
    const font = fonts.signatureFont();
    const textMode = proposalTextMode(paper);
    const bytes = renderProposalPaper(jsPDF, paper, identity, font, {
      textMode,
      readFallbackFont: fonts.fallbackFont,
    });
    return {
      fileName,
      mediaType: 'application/pdf',
      byteLength: bytes.byteLength,
      sha256: hashBytes(bytes),
      bytesBase64: bytesToBase64(bytes),
      layout: paper.layout,
    };
  } catch (error) {
    unsupportedProposalText(error);
    throw new OperationFailure('paper_render_failed', error instanceof Error ? error.message : 'The PDF could not be made.');
  }
}
