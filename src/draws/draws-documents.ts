import { maxBillDocumentBytes, messageForCode, type BillDocument } from './model.ts';
import { sha256HexBytes } from './packet.ts';

export type ChosenFile = { document: BillDocument; bytes: Uint8Array };
export type DocumentStore = Map<string, { bytes: Uint8Array; document: BillDocument }>;

/** Read a chosen file with the same size limits the server applies. Returns the file or the message to show. */
export async function readChosenFile(chosen: File | undefined, fallbackName = 'bill'): Promise<ChosenFile | string | null> {
  if (!chosen) return null;
  if (chosen.size <= 0) return messageForCode('document_empty');
  if (chosen.size > maxBillDocumentBytes) return messageForCode('document_too_large');
  const bytes = new Uint8Array(await chosen.arrayBuffer());
  const sha256 = sha256HexBytes(bytes);
  return { bytes, document: { fileName: chosen.name || fallbackName, mediaType: chosen.type || 'application/octet-stream', byteLength: bytes.byteLength, sha256 } };
}

/**
 * Show a stored bill file. A PDF or plain image opens in a tab; anything that could run script in the
 * app's origin (SVG, HTML, XML, or an unknown type) is only downloaded, as bytes with no active type.
 */
export function showDocument(bytes: Uint8Array, fileName: string, mode: 'open' | 'download', blobType: string) {
  const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: mode === 'open' ? blobType : 'application/octet-stream' }));
  if (mode === 'open') {
    window.open(url, '_blank', 'noopener');
  } else {
    const link = window.document.createElement('a');
    link.href = url;
    link.download = fileName || 'bill';
    link.rel = 'noopener';
    window.document.body.appendChild(link);
    link.click();
    link.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
