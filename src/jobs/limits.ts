export const maxDocumentBytes = 8 * 1024 * 1024;
export const documentRequestLimit = 12_000_000;

/** Longest customer name, phone or site address, in characters. The app's fields and every write share it. */
export const maxDetailLength = 500;
/** Longest document name or media type, in characters. */
export const maxDocumentNameLength = 255;
/** Most documents one job may list. */
export const maxDocumentsPerJob = 200;
/** Largest saved job snapshot, as JSON. Every write checks it, so no job outgrows the app's sync request. */
export const maxSnapshotJsonBytes = 512_000;
/** Body limit of the app's create and sync routes. It is larger than any snapshot a write may save. */
export const appRequestLimit = 1_000_000;

export const emptyDocumentMessage = 'File is empty (0 bytes). Choose a non-empty file.';
export const oversizeDocumentMessage = 'This file is over 8 MB. It was not added.';

/** Why a file cannot be attached, or null. Checked before the file is stored or added to the job, so it never reaches the sync queue. */
export function documentSizeError(size: number): string | null {
  if (!(size > 0)) return emptyDocumentMessage;
  if (size > maxDocumentBytes) return oversizeDocumentMessage;
  return null;
}
