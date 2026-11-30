export const maxDocumentBytes = 8 * 1024 * 1024;
export const documentRequestLimit = 12_000_000;

/** Longest customer name, phone or site address, in characters. The app's fields and every write share it. */
export const maxDetailLength = 500;
/** Longest document name or media type, in characters. */
export const maxDocumentNameLength = 255;

/** A document name every write accepts: a string with at least one non-space character, at most 255 characters. Shared by document.attach, the app's upload and /draft. */
export function isDocumentName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maxDocumentNameLength;
}

/** Longest document media type, in characters (RFC 6838 caps each part at 127). */
export const maxMediaTypeLength = 127;
/**
 * A media type the local API can send back as a Content-Type header: type/subtype in RFC 6838 token characters only,
 * so no spaces, parameters, control characters, CR/LF or non-ASCII text. The same pattern is the catalog's schema.
 */
export const mediaTypePattern = "^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$";
const mediaTypeExpression = new RegExp(mediaTypePattern);

export function isMediaType(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxMediaTypeLength && mediaTypeExpression.test(value);
}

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

/**
 * Where the first number JSON cannot carry (NaN or ±Infinity) sits in a request body, such as `input.quantity`, or null
 * when there is none. JSON.stringify would send such a number as null, and a nullable field such as a quantity would
 * then save "unknown" in place of the saved value. Every client route checks its body with this before sending it.
 */
export function nonFiniteNumberPath(value: unknown, path = 'input'): string | null {
  if (typeof value === 'number') return Number.isFinite(value) ? null : path;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = nonFiniteNumberPath(value[index], `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      const found = nonFiniteNumberPath(item, `${path}.${key}`);
      if (found) return found;
    }
  }
  return null;
}
