export const maxDocumentBytes = 8 * 1024 * 1024;
export const documentRequestLimit = 12_000_000;

export const emptyDocumentMessage = 'File is empty (0 bytes). Choose a non-empty file.';
export const oversizeDocumentMessage = 'This file is over 8 MB. It was not added.';

/** Why a file cannot be attached, or null. Checked before the file is stored or added to the job, so it never reaches the sync queue. */
export function documentSizeError(size: number): string | null {
  if (!(size > 0)) return emptyDocumentMessage;
  if (size > maxDocumentBytes) return oversizeDocumentMessage;
  return null;
}
