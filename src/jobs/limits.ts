export const maxDocumentBytes = 8 * 1024 * 1024;
export const documentRequestLimit = 12_000_000;

/** Longest customer name, email, phone or site address, in characters. */
export const maxDetailLength = 500;
export const maxJobNotesLength = 10_000;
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

const jsonNumberToken = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * The first number in raw JSON text that is not a plain whole number from -9007199254740991 to 9007199254740991,
 * such as `1.5`, `1.0`, `1e3`, `1e-400` or `2.0000000000000001`, or null when every number is one. Every number in
 * these requests is a whole number, and JSON.parse would silently turn `1e-400` into 0 or `2.0000000000000001` into 2,
 * so the CLI's `--input`, MCP stdio and the local API's JSON routes check the text with this before parsing it. Text
 * inside strings is skipped. It does not check that the text is valid JSON; JSON.parse does that afterwards.
 */
export function refusedJsonNumber(text: string): string | null {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x22) {
      // A string: skip to its closing quote, stepping over escapes such as \" and \\.
      index += 1;
      while (index < text.length && text.charCodeAt(index) !== 0x22) index += text.charCodeAt(index) === 0x5c ? 2 : 1;
      continue;
    }
    if (code !== 0x2d && (code < 0x30 || code > 0x39)) continue;
    jsonNumberToken.lastIndex = index;
    const literal = jsonNumberToken.exec(text)?.[0];
    if (!literal) continue;
    if (!/^-?\d+$/.test(literal) || !Number.isSafeInteger(Number(literal))) return literal;
    index += literal.length - 1;
  }
  return null;
}

/** The refusal for a number found by `refusedJsonNumber`. */
export function refusedJsonNumberMessage(literal: string): string {
  const shown = literal.length > 40 ? `${literal.slice(0, 40)}...` : literal;
  return `Every number must be a whole number from ${Number.MIN_SAFE_INTEGER} to ${Number.MAX_SAFE_INTEGER} written as plain digits, with no fraction or exponent. ${shown} is not, so the request was refused before it was read. Nothing was saved.`;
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
