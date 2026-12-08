/**
 * A narrow reader that lifts one page of an existing PDF, unchanged, into a Form XObject the paper writer can place.
 *
 * It exists for approved agency originals (for example the Washington L&I Notice to Customer). The page's own content
 * stream bytes, fonts, images and colour spaces are copied verbatim; only object numbers are renumbered. The form's
 * interactive widgets are not copied: designated field values are drawn by the caller at the widget rectangles.
 *
 * Supported input: unencrypted PDF 1.x with classic xref tables or xref streams (Flate with PNG predictors), object
 * streams and incremental updates. Anything else is refused with `PdfImportError` rather than guessed.
 */

export type PdfName = { kind: 'name'; value: string };
export type PdfRef = { kind: 'ref'; num: number; gen: number };
export type PdfValue =
  | { kind: 'number'; text: string; value: number }
  | { kind: 'string'; bytes: Uint8Array }
  | PdfName
  | PdfRef
  | { kind: 'array'; items: PdfValue[] }
  | { kind: 'dict'; entries: Map<string, PdfValue> }
  | { kind: 'bool'; value: boolean }
  | { kind: 'null' };
type PdfDict = Extract<PdfValue, { kind: 'dict' }>;

export class PdfImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfImportError';
  }
}

export const maxPdfStreamUncompressedBytes = 16 * 1024 * 1024;
export const maxPdfTotalUncompressedBytes = 32 * 1024 * 1024;

export type PdfExpansionLimits = {
  maxStreamUncompressedBytes?: number;
  maxTotalUncompressedBytes?: number;
};

export type Inflate = (bytes: Uint8Array, maxOutputLength?: number) => Uint8Array;

export type PdfFormField = {
  /** Fully qualified field name (parent names joined by '.'). */
  name: string;
  /** Field type: Tx, Btn, Ch or Sig. */
  type: string;
  /** Widget rectangle in PDF user space [x1, y1, x2, y2], normalized so x1 <= x2 and y1 <= y2. */
  rect: [number, number, number, number];
  /** Annotation flags (/F); bit 3 (4) is Print. */
  flags: number;
  /** Default appearance string (/DA), inherited from the field or AcroForm. */
  appearance: string;
  /** 0-based page index for multi-page imports when resolvable via /P or page /Annots. */
  pageIndex?: number;
};

export type CopiedObject = { num: number; value: PdfValue; stream?: Uint8Array };

export type ImportedPdfPage = {
  /** Page box [0 0 width height]. */
  box: [number, number, number, number];
  /** Page resources dictionary (references point at `objects`). */
  resources: PdfValue;
  /** Page content: the single original encoded stream (raw bytes plus its filter keys) or decoded concatenation. */
  content: { bytes: Uint8Array; filter?: PdfValue; decodeParms?: PdfValue };
  /** Optional page transparency group carried verbatim onto the Form XObject when enabled. */
  group?: PdfValue;
  /** Objects reachable from the page resources (and group), in ascending original object number. */
  objects: CopiedObject[];
  fields: PdfFormField[];
};

export type ImportedPdfDocumentPage = Omit<ImportedPdfPage, 'objects' | 'fields'> & {
  /** 0-based page index in the source PDF. */
  pageIndex: number;
};

/**
 * Multi-page lossless PDF import: every page carries its verbatim content stream, resources, and optional transparency
 * group, while all reachable indirect objects (embedded fonts, images, ExtGStates) are deduplicated once across pages.
 */
export type ImportedPdfDocument = {
  pages: ImportedPdfDocumentPage[];
  objects: CopiedObject[];
  fields: PdfFormField[];
};

const whitespace = new Set([0, 9, 10, 12, 13, 32]);
const delimiters = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);
const latin1 = new TextDecoder('latin1');

function ascii(bytes: Uint8Array, start: number, end: number) {
  return latin1.decode(bytes.subarray(start, end));
}

class Lexer {
  readonly bytes: Uint8Array;
  pos: number;

  constructor(bytes: Uint8Array, pos = 0) {
    this.bytes = bytes;
    this.pos = pos;
  }

  skip() {
    const { bytes } = this;
    while (this.pos < bytes.length) {
      const byte = bytes[this.pos]!;
      if (whitespace.has(byte)) this.pos += 1;
      else if (byte === 37) {
        while (this.pos < bytes.length && bytes[this.pos] !== 10 && bytes[this.pos] !== 13) this.pos += 1;
      } else break;
    }
  }

  word() {
    this.skip();
    const start = this.pos;
    while (this.pos < this.bytes.length && !whitespace.has(this.bytes[this.pos]!) && !delimiters.has(this.bytes[this.pos]!)) this.pos += 1;
    return ascii(this.bytes, start, this.pos);
  }

  expect(keyword: string) {
    const found = this.word();
    if (found !== keyword) throw new PdfImportError(`Expected ${keyword} at byte ${this.pos}, found ${found || 'nothing'}.`);
  }

  value(depth = 0): PdfValue {
    if (depth > 64) throw new PdfImportError('PDF object nesting is too deep.');
    this.skip();
    const { bytes } = this;
    const byte = bytes[this.pos];
    if (byte === undefined) throw new PdfImportError('Unexpected end of PDF data.');
    if (byte === 47) return this.name();
    if (byte === 60 && bytes[this.pos + 1] === 60) {
      this.pos += 2;
      const entries = new Map<string, PdfValue>();
      for (;;) {
        this.skip();
        if (bytes[this.pos] === 62 && bytes[this.pos + 1] === 62) {
          this.pos += 2;
          return { kind: 'dict', entries };
        }
        const key = this.value(depth + 1);
        if (key.kind !== 'name') throw new PdfImportError(`Dictionary key at byte ${this.pos} is not a name.`);
        entries.set(key.value, this.value(depth + 1));
      }
    }
    if (byte === 60) return this.hexString();
    if (byte === 40) return this.literalString();
    if (byte === 91) {
      this.pos += 1;
      const items: PdfValue[] = [];
      for (;;) {
        this.skip();
        if (bytes[this.pos] === 93) {
          this.pos += 1;
          return { kind: 'array', items };
        }
        items.push(this.value(depth + 1));
      }
    }
    const word = this.word();
    if (word === 'true' || word === 'false') return { kind: 'bool', value: word === 'true' };
    if (word === 'null') return { kind: 'null' };
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) throw new PdfImportError(`Unexpected PDF token ${JSON.stringify(word)} at byte ${this.pos}.`);
    if (/^\d+$/.test(word)) {
      const mark = this.pos;
      const generation = this.word();
      if (/^\d+$/.test(generation) && this.word() === 'R') return { kind: 'ref', num: Number(word), gen: Number(generation) };
      this.pos = mark;
    }
    return { kind: 'number', text: word, value: Number(word) };
  }

  private name(): PdfName {
    this.pos += 1;
    const start = this.pos;
    while (this.pos < this.bytes.length && !whitespace.has(this.bytes[this.pos]!) && !delimiters.has(this.bytes[this.pos]!)) this.pos += 1;
    const raw = ascii(this.bytes, start, this.pos);
    return { kind: 'name', value: raw.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) };
  }

  private hexString(): PdfValue {
    this.pos += 1;
    const digits: string[] = [];
    while (this.pos < this.bytes.length && this.bytes[this.pos] !== 62) {
      const char = String.fromCharCode(this.bytes[this.pos]!);
      if (/[0-9A-Fa-f]/.test(char)) digits.push(char);
      else if (!whitespace.has(this.bytes[this.pos]!)) throw new PdfImportError(`Invalid hex string at byte ${this.pos}.`);
      this.pos += 1;
    }
    this.pos += 1;
    if (digits.length % 2) digits.push('0');
    const out = new Uint8Array(digits.length / 2);
    for (let index = 0; index < out.length; index += 1) out[index] = parseInt(digits[index * 2]! + digits[index * 2 + 1]!, 16);
    return { kind: 'string', bytes: out };
  }

  private literalString(): PdfValue {
    const { bytes } = this;
    this.pos += 1;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < bytes.length) {
      const byte = bytes[this.pos++]!;
      if (byte === 92) {
        const next = bytes[this.pos++];
        if (next === undefined) break;
        const simple: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12, 40: 40, 41: 41, 92: 92 };
        if (next in simple) out.push(simple[next]!);
        else if (next >= 48 && next <= 55) {
          let octal = next - 48;
          for (let count = 0; count < 2 && bytes[this.pos]! >= 48 && bytes[this.pos]! <= 55; count += 1) octal = octal * 8 + bytes[this.pos++]! - 48;
          out.push(octal & 0xff);
        } else if (next === 13) {
          if (bytes[this.pos] === 10) this.pos += 1;
        } else if (next !== 10) out.push(next);
        continue;
      }
      if (byte === 40) depth += 1;
      if (byte === 41 && --depth === 0) return { kind: 'string', bytes: Uint8Array.from(out) };
      out.push(byte);
    }
    throw new PdfImportError('Unterminated PDF string.');
  }
}

function lastIndexOf(bytes: Uint8Array, text: string, from = bytes.length) {
  const codes = Array.from(text, (char) => char.charCodeAt(0));
  outer: for (let index = Math.min(from, bytes.length - codes.length); index >= 0; index -= 1) {
    for (let offset = 0; offset < codes.length; offset += 1) if (bytes[index + offset] !== codes[offset]) continue outer;
    return index;
  }
  return -1;
}

const get = (dict: PdfValue | undefined, key: string) => (dict?.kind === 'dict' ? dict.entries.get(key) : undefined);
const nameOf = (value: PdfValue | undefined) => (value?.kind === 'name' ? value.value : undefined);
const integer = (value: PdfValue | undefined, label: string) => {
  if (value?.kind !== 'number' || !Number.isSafeInteger(value.value)) throw new PdfImportError(`${label} must be an integer.`);
  return value.value;
};

function unpredict(data: Uint8Array, parms: PdfValue | undefined): Uint8Array {
  const predictor = get(parms, 'Predictor');
  const value = predictor ? integer(predictor, 'Predictor') : 1;
  if (value === 1) return data;
  if (value < 10) throw new PdfImportError(`PDF predictor ${value} is not supported.`);
  const columns = get(parms, 'Columns') ? integer(get(parms, 'Columns'), 'Columns') : 1;
  const colors = get(parms, 'Colors') ? integer(get(parms, 'Colors'), 'Colors') : 1;
  const bits = get(parms, 'BitsPerComponent') ? integer(get(parms, 'BitsPerComponent'), 'BitsPerComponent') : 8;
  const pixel = Math.max(1, Math.ceil((colors * bits) / 8));
  const row = Math.ceil((columns * colors * bits) / 8);
  if (data.length % (row + 1)) throw new PdfImportError('PNG-predicted PDF stream has a partial row.');
  const rows = data.length / (row + 1);
  const out = new Uint8Array(rows * row);
  for (let r = 0; r < rows; r += 1) {
    const type = data[r * (row + 1)]!;
    const source = data.subarray(r * (row + 1) + 1, (r + 1) * (row + 1));
    const target = out.subarray(r * row, (r + 1) * row);
    const above = r > 0 ? out.subarray((r - 1) * row, r * row) : new Uint8Array(row);
    for (let i = 0; i < row; i += 1) {
      const left = i >= pixel ? target[i - pixel]! : 0;
      const up = above[i]!;
      const corner = i >= pixel ? above[i - pixel]! : 0;
      let add: number;
      switch (type) {
        case 0: add = 0; break;
        case 1: add = left; break;
        case 2: add = up; break;
        case 3: add = (left + up) >> 1; break;
        case 4: {
          const estimate = left + up - corner;
          const a = Math.abs(estimate - left);
          const b = Math.abs(estimate - up);
          const c = Math.abs(estimate - corner);
          add = a <= b && a <= c ? left : b <= c ? up : corner;
          break;
        }
        default: throw new PdfImportError(`PNG predictor row type ${type} is not supported.`);
      }
      target[i] = (source[i]! + add) & 0xff;
    }
  }
  return out;
}

type Entry = { type: 'free' } | { type: 'offset'; offset: number } | { type: 'packed'; stream: number; index: number };

/** A read-only view of one PDF file. */
export class PdfFile {
  private readonly entries = new Map<number, Entry>();
  private readonly cache = new Map<number, { value: PdfValue; stream?: Uint8Array }>();
  private readonly packed = new Map<number, { data: Uint8Array; offsets: Map<number, number>; first: number }>();
  readonly trailer: PdfDict;
  readonly bytes: Uint8Array;
  private readonly inflate: Inflate;
  private readonly maxStreamUncompressedBytes: number;
  private readonly maxTotalUncompressedBytes: number;
  private totalDecodedBytes = 0;

  constructor(bytes: Uint8Array, inflate: Inflate, limits?: PdfExpansionLimits) {
    this.bytes = bytes;
    this.inflate = inflate;
    this.maxStreamUncompressedBytes = limits?.maxStreamUncompressedBytes ?? maxPdfStreamUncompressedBytes;
    this.maxTotalUncompressedBytes = limits?.maxTotalUncompressedBytes ?? maxPdfTotalUncompressedBytes;
    if (ascii(bytes, 0, 5) !== '%PDF-') throw new PdfImportError('The file is not a PDF.');
    const marker = lastIndexOf(bytes, 'startxref');
    if (marker < 0) throw new PdfImportError('The PDF has no startxref.');
    const lexer = new Lexer(bytes, marker + 'startxref'.length);
    let offset: number | undefined = integer(lexer.value(), 'startxref');
    let trailer: PdfDict | undefined;
    const seen = new Set<number>();
    while (offset !== undefined) {
      if (seen.has(offset) || seen.size > 64) throw new PdfImportError('The PDF xref chain loops.');
      seen.add(offset);
      const section = this.readXref(offset);
      trailer ??= section;
      const previous = get(section, 'Prev');
      offset = previous ? integer(previous, 'Prev') : undefined;
    }
    this.trailer = trailer!;
    if (get(this.trailer, 'Encrypt')) throw new PdfImportError('Encrypted PDFs are not supported.');
  }

  private remember(num: number, entry: Entry) {
    if (!this.entries.has(num)) this.entries.set(num, entry);
  }

  private readXref(offset: number): PdfDict {
    const lexer = new Lexer(this.bytes, offset);
    const mark = lexer.pos;
    if (lexer.word() === 'xref') {
      for (;;) {
        const start = lexer.word();
        if (start === 'trailer') break;
        const count = Number(lexer.word());
        if (!/^\d+$/.test(start) || !Number.isSafeInteger(count)) throw new PdfImportError('Damaged xref table.');
        for (let index = 0; index < count; index += 1) {
          const position = Number(lexer.word());
          lexer.word();
          const kind = lexer.word();
          this.remember(Number(start) + index, kind === 'n' ? { type: 'offset', offset: position } : { type: 'free' });
        }
      }
      const trailer = lexer.value();
      if (trailer.kind !== 'dict') throw new PdfImportError('Damaged PDF trailer.');
      return trailer;
    }
    lexer.pos = mark;
    const { value, stream } = this.parseIndirect(offset);
    if (nameOf(get(value, 'Type')) !== 'XRef' || !stream || value.kind !== 'dict') throw new PdfImportError('Damaged xref stream.');
    const data = this.decode(value, stream);
    const widths = get(value, 'W');
    if (widths?.kind !== 'array' || widths.items.length !== 3) throw new PdfImportError('Damaged xref stream widths.');
    const [w0, w1, w2] = widths.items.map((item) => integer(item, 'W')) as [number, number, number];
    const size = integer(get(value, 'Size'), 'Size');
    const index = get(value, 'Index');
    const ranges = index?.kind === 'array' ? index.items.map((item) => integer(item, 'Index')) : [0, size];
    let cursor = 0;
    const field = (width: number, fallback: number) => {
      if (width === 0) return fallback;
      let out = 0;
      for (let i = 0; i < width; i += 1) out = out * 256 + data[cursor++]!;
      return out;
    };
    for (let range = 0; range < ranges.length; range += 2) {
      for (let n = 0; n < ranges[range + 1]!; n += 1) {
        if (cursor + w0 + w1 + w2 > data.length) throw new PdfImportError('Xref stream is shorter than its index.');
        const type = field(w0, 1);
        const second = field(w1, 0);
        const third = field(w2, 0);
        const num = ranges[range]! + n;
        if (type === 1) this.remember(num, { type: 'offset', offset: second });
        else if (type === 2) this.remember(num, { type: 'packed', stream: second, index: third });
        else this.remember(num, { type: 'free' });
      }
    }
    return value;
  }

  private parseIndirect(offset: number, expected?: number): { value: PdfValue; stream?: Uint8Array } {
    const lexer = new Lexer(this.bytes, offset);
    const num = Number(lexer.word());
    lexer.word();
    lexer.expect('obj');
    if (expected !== undefined && num !== expected) throw new PdfImportError(`Xref points object ${expected} at object ${num}.`);
    const value = lexer.value();
    lexer.skip();
    if (ascii(this.bytes, lexer.pos, lexer.pos + 6) !== 'stream') return { value };
    let start = lexer.pos + 6;
    if (this.bytes[start] === 13) start += 1;
    if (this.bytes[start] === 10) start += 1;
    const lengthValue = get(value, 'Length');
    const length = lengthValue?.kind === 'ref' ? integer(this.resolve(lengthValue), 'Length') : integer(lengthValue, 'Length');
    const end = start + length;
    const after = new Lexer(this.bytes, end);
    if (end > this.bytes.length || after.word() !== 'endstream') throw new PdfImportError(`Stream of object ${num} does not match its Length.`);
    return { value, stream: this.bytes.subarray(start, end) };
  }

  decode(dict: PdfValue, raw: Uint8Array): Uint8Array {
    const filter = get(dict, 'Filter');
    const filters = filter === undefined ? [] : filter.kind === 'array' ? filter.items : [filter];
    const parmsValue = get(dict, 'DecodeParms');
    const parms = parmsValue?.kind === 'array' ? parmsValue.items : [parmsValue];
    let data = raw;
    if (filters.length === 0) {
      if (data.length > this.maxStreamUncompressedBytes || this.totalDecodedBytes + data.length > this.maxTotalUncompressedBytes) {
        throw new PdfImportError('PDF stream exceeds the decoded size limit.');
      }
      this.totalDecodedBytes += data.length;
      return data;
    }
    filters.forEach((item, index) => {
      if (nameOf(item) !== 'FlateDecode') throw new PdfImportError(`PDF filter ${nameOf(item) ?? '?'} cannot be decoded here.`);
      const remaining = this.maxTotalUncompressedBytes - this.totalDecodedBytes;
      const cap = Math.min(this.maxStreamUncompressedBytes, remaining);
      if (cap < 0) throw new PdfImportError('PDF decoded streams exceed the total expansion limit.');
      let inflated: Uint8Array;
      try {
        inflated = this.inflate(data, cap);
      } catch {
        throw new PdfImportError('PDF stream could not be decoded within expansion limits.');
      }
      if (inflated.length > cap) {
        throw new PdfImportError('PDF decoded stream exceeds the expansion limit.');
      }
      data = unpredict(inflated, parms[index]?.kind === 'null' ? undefined : parms[index]);
      if (data.length > cap) {
        throw new PdfImportError('PDF predicted stream exceeds the expansion limit.');
      }
    });
    this.totalDecodedBytes += data.length;
    if (this.totalDecodedBytes > this.maxTotalUncompressedBytes) {
      throw new PdfImportError('PDF decoded streams exceed the total expansion limit.');
    }
    return data;
  }

  object(num: number): { value: PdfValue; stream?: Uint8Array } {
    const cached = this.cache.get(num);
    if (cached) return cached;
    const entry = this.entries.get(num);
    let found: { value: PdfValue; stream?: Uint8Array };
    if (!entry || entry.type === 'free') found = { value: { kind: 'null' } };
    else if (entry.type === 'offset') found = this.parseIndirect(entry.offset, num);
    else {
      let container = this.packed.get(entry.stream);
      if (!container) {
        const holder = this.object(entry.stream);
        if (nameOf(get(holder.value, 'Type')) !== 'ObjStm' || !holder.stream) throw new PdfImportError(`Object ${entry.stream} is not an object stream.`);
        const data = this.decode(holder.value, holder.stream);
        const count = integer(get(holder.value, 'N'), 'N');
        const first = integer(get(holder.value, 'First'), 'First');
        const header = new Lexer(data);
        const offsets = new Map<number, number>();
        for (let index = 0; index < count; index += 1) {
          const objectNumber = integer(header.value(), 'object number');
          offsets.set(objectNumber, integer(header.value(), 'object offset'));
        }
        container = { data, offsets, first };
        this.packed.set(entry.stream, container);
      }
      const at = container.offsets.get(num);
      if (at === undefined) throw new PdfImportError(`Object ${num} is missing from object stream ${entry.stream}.`);
      found = { value: new Lexer(container.data, container.first + at).value() };
    }
    this.cache.set(num, found);
    return found;
  }

  resolve(value: PdfValue | undefined, depth = 0): PdfValue | undefined {
    if (value?.kind !== 'ref') return value;
    if (depth > 32) throw new PdfImportError('PDF reference chain is too deep.');
    return this.resolve(this.object(value.num).value, depth + 1);
  }

  dict(value: PdfValue | undefined, label: string): PdfDict {
    const resolved = this.resolve(value);
    if (resolved?.kind !== 'dict') throw new PdfImportError(`${label} is not a dictionary.`);
    return resolved;
  }
}

function numbers(file: PdfFile, value: PdfValue | undefined, label: string): number[] {
  const resolved = file.resolve(value);
  if (resolved?.kind !== 'array') throw new PdfImportError(`${label} is not an array.`);
  return resolved.items.map((item) => {
    const number = file.resolve(item);
    if (number?.kind !== 'number') throw new PdfImportError(`${label} must hold numbers.`);
    return number.value;
  });
}

function text(value: PdfValue | undefined) {
  if (value?.kind !== 'string') return undefined;
  const { bytes } = value;
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let index = 2; index + 1 < bytes.length; index += 2) out += String.fromCharCode((bytes[index]! << 8) | bytes[index + 1]!);
    return out;
  }
  return latin1.decode(bytes);
}

const pageKeysAllowed = new Set([
  'Type', 'Parent', 'Resources', 'MediaBox', 'CropBox', 'Contents', 'Annots', 'Rotate', 'StructParents', 'Tabs', 'Group',
  'BleedBox', 'TrimBox', 'ArtBox', 'Metadata', 'PieceInfo', 'LastModified',
]);

/**
 * Read all pages of an unencrypted PDF into a shared-object document, refusing anything the import cannot carry
 * exactly: zero pages, rotated or cropped pages, non-origin boxes, disallowed page entries, or (unless `allowGroup`
 * is true) page transparency groups.
 */
export function importPdfDocument(
  bytes: Uint8Array,
  inflate: Inflate,
  options: { allowGroup?: boolean; maxPages?: number } & PdfExpansionLimits = {},
): ImportedPdfDocument {
  const allowGroup = options.allowGroup ?? true;
  const maxPages = options.maxPages ?? 100;
  const maxStreamBytes = options.maxStreamUncompressedBytes ?? maxPdfStreamUncompressedBytes;
  const file = new PdfFile(bytes, inflate, options);
  const catalog = file.dict(get(file.trailer, 'Root'), 'Catalog');
  const pages: { dict: PdfDict; objectNum?: number; inherited: Map<string, PdfValue> }[] = [];
  const walk = (node: PdfValue | undefined, carried: Map<string, PdfValue>, depth: number) => {
    if (depth > 16) throw new PdfImportError('PDF page tree is too deep.');
    const objectNum = node?.kind === 'ref' ? node.num : undefined;
    const dict = file.dict(node, 'Page tree node');
    const next = new Map(carried);
    for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
      const own = dict.entries.get(key);
      if (own !== undefined) next.set(key, own);
    }
    if (nameOf(dict.entries.get('Type')) === 'Page') {
      pages.push({ dict, ...(objectNum !== undefined ? { objectNum } : {}), inherited: next });
      return;
    }
    const kids = file.resolve(dict.entries.get('Kids'));
    if (kids?.kind !== 'array') throw new PdfImportError('PDF page tree node has no Kids.');
    for (const kid of kids.items) walk(kid, next, depth + 1);
  };
  walk(get(catalog, 'Pages'), new Map(), 0);
  if (pages.length < 1) throw new PdfImportError('The PDF has no pages.');
  if (pages.length > maxPages) throw new PdfImportError(`The PDF has ${pages.length} pages, exceeding the ${maxPages}-page import limit.`);

  const objects = new Map<number, CopiedObject>();
  const visit = (value: PdfValue | undefined, depth: number) => {
    if (!value) return;
    if (depth > 256) throw new PdfImportError('PDF resources nest too deeply.');
    if (value.kind === 'ref') {
      if (objects.has(value.num)) return;
      const object = file.object(value.num);
      const type = nameOf(get(object.value, 'Type'));
      if (type === 'Page' || type === 'Pages' || type === 'Catalog' || type === 'Annot') {
        throw new PdfImportError(`Page resources reach a /${type} object.`);
      }
      objects.set(value.num, { num: value.num, value: object.value, ...(object.stream ? { stream: object.stream } : {}) });
      visit(object.value, depth + 1);
      return;
    }
    if (value.kind === 'array') for (const item of value.items) visit(item, depth + 1);
    if (value.kind === 'dict') {
      for (const [key, item] of value.entries) if (key !== 'Length') visit(item, depth + 1);
    }
  };

  const pageNumToIndex = new Map<number, number>();
  const annotNumToPageIndex = new Map<number, number>();
  const importedPages: ImportedPdfDocumentPage[] = pages.map(({ dict: page, objectNum, inherited: attributes }, pageIndex) => {
    if (objectNum !== undefined) pageNumToIndex.set(objectNum, pageIndex);
    for (const key of page.entries.keys()) {
      if (!pageKeysAllowed.has(key)) throw new PdfImportError(`Page entry /${key} cannot be carried by the import.`);
    }
    const group = page.entries.get('Group');
    if (group && !allowGroup) throw new PdfImportError('A page transparency group cannot be carried by the import.');
    const rotate = attributes.get('Rotate');
    if (rotate && file.resolve(rotate)?.kind === 'number' && (file.resolve(rotate) as { value: number }).value % 360 !== 0) {
      throw new PdfImportError('A rotated page cannot be carried by the import.');
    }
    const box = numbers(file, attributes.get('MediaBox'), 'MediaBox');
    if (box.length !== 4 || box[0] !== 0 || box[1] !== 0) throw new PdfImportError('The page box must start at the origin.');
    const crop = attributes.get('CropBox');
    if (crop && numbers(file, crop, 'CropBox').some((value, index) => value !== box[index])) {
      throw new PdfImportError('A cropped page cannot be carried by the import.');
    }

    const annots = file.resolve(page.entries.get('Annots'));
    if (annots?.kind === 'array') {
      for (const annot of annots.items) {
        if (annot.kind === 'ref') annotNumToPageIndex.set(annot.num, pageIndex);
      }
    }

    // Content: copy the single stream's encoded bytes verbatim; decode and join several streams.
    const contentsValue = page.entries.get('Contents');
    const contentRefs = contentsValue?.kind === 'array' ? contentsValue.items : contentsValue ? [contentsValue] : [];
    const resolvedContents = contentsValue?.kind === 'ref' ? file.resolve(contentsValue) : undefined;
    const streams = resolvedContents?.kind === 'array' ? resolvedContents.items : contentRefs;
    const parts = streams.map((item) => {
      if (item.kind !== 'ref') throw new PdfImportError('Page content must be an indirect stream.');
      const object = file.object(item.num);
      if (!object.stream) throw new PdfImportError('Page content is not a stream.');
      return object;
    });
    let content: ImportedPdfPage['content'];
    if (parts.length === 1) {
      const only = parts[0]!;
      const filter = get(only.value, 'Filter');
      const decodeParms = get(only.value, 'DecodeParms');
      if (filter?.kind === 'ref' || decodeParms?.kind === 'ref') throw new PdfImportError('Indirect content filters are not supported.');
      // Verify single FlateDecode page stream fits inside expansion limits while still preserving encoded bytes verbatim.
      const singleFilters = filter === undefined ? [] : filter.kind === 'array' ? filter.items : [filter];
      if (singleFilters.length > 0 && singleFilters.every((item) => nameOf(item) === 'FlateDecode')) {
        file.decode(only.value, only.stream!);
      }
      content = { bytes: only.stream!, ...(filter ? { filter } : {}), ...(decodeParms ? { decodeParms } : {}) };
    } else {
      const decoded = parts.map((part) => file.decode(part.value, part.stream!));
      const total = decoded.reduce((sum, part) => sum + part.length + 1, 0);
      if (total > maxStreamBytes) {
        throw new PdfImportError('Combined PDF page content exceeds the decoded size limit.');
      }
      const joined = new Uint8Array(total);
      let at = 0;
      for (const part of decoded) {
        joined.set(part, at);
        at += part.length;
        joined[at++] = 10;
      }
      content = { bytes: joined };
    }

    const resources = attributes.get('Resources');
    if (!resources) throw new PdfImportError('The page has no resources.');
    visit(resources, 0);
    if (group) visit(group, 0);
    for (const item of [content.filter, content.decodeParms]) visit(item, 0);

    return {
      pageIndex,
      box: box as ImportedPdfPage['box'],
      resources,
      content,
      ...(group ? { group } : {}),
    };
  });

  // Form fields (widgets across pages).
  const fields: PdfFormField[] = [];
  const acroForm = file.resolve(get(catalog, 'AcroForm'));
  const formAppearance = text(file.resolve(get(acroForm, 'DA'))) ?? '';
  const collect = (node: PdfValue | undefined, prefix: string, inheritedType: string | undefined, inheritedDa: string, depth: number) => {
    if (depth > 16) throw new PdfImportError('Form field tree is too deep.');
    const widgetNum = node?.kind === 'ref' ? node.num : undefined;
    const dict = file.dict(node, 'Form field');
    const partial = text(file.resolve(dict.entries.get('T')));
    const name = partial === undefined ? prefix : prefix ? `${prefix}.${partial}` : partial;
    const type = nameOf(file.resolve(dict.entries.get('FT'))) ?? inheritedType;
    const da = text(file.resolve(dict.entries.get('DA'))) ?? inheritedDa;
    const kids = file.resolve(dict.entries.get('Kids'));
    if (kids?.kind === 'array') {
      for (const kid of kids.items) collect(kid, name, type, da, depth + 1);
      return;
    }
    const rect = numbers(file, dict.entries.get('Rect'), `Rect of field ${name}`);
    if (rect.length !== 4) throw new PdfImportError(`Field ${name} has an invalid Rect.`);
    const flagsValue = file.resolve(dict.entries.get('F'));
    const pRef = dict.entries.get('P');
    const pageIndex = pRef?.kind === 'ref'
      ? pageNumToIndex.get(pRef.num)
      : widgetNum !== undefined
        ? annotNumToPageIndex.get(widgetNum)
        : undefined;
    fields.push({
      name,
      type: type ?? '',
      rect: [Math.min(rect[0]!, rect[2]!), Math.min(rect[1]!, rect[3]!), Math.max(rect[0]!, rect[2]!), Math.max(rect[1]!, rect[3]!)],
      flags: flagsValue?.kind === 'number' ? flagsValue.value : 0,
      appearance: da,
      ...(pageIndex !== undefined ? { pageIndex } : {}),
    });
  };
  const fieldList = file.resolve(get(acroForm, 'Fields'));
  if (fieldList?.kind === 'array') for (const field of fieldList.items) collect(field, '', undefined, formAppearance, 0);

  return {
    pages: importedPages,
    objects: [...objects.values()].sort((a, b) => a.num - b.num),
    fields,
  };
}

/**
 * Read the one page of a single-page PDF, refusing anything the import cannot carry exactly: more than one page,
 * a rotated or scaled page, a page group, or a page box that does not start at the origin.
 */
export function importPdfPage(bytes: Uint8Array, inflate: Inflate): ImportedPdfPage {
  const doc = importPdfDocument(bytes, inflate, { allowGroup: false });
  if (doc.pages.length !== 1) throw new PdfImportError(`Expected exactly one page, found ${doc.pages.length}.`);
  const only = doc.pages[0]!;
  return {
    box: only.box,
    resources: only.resources,
    content: only.content,
    objects: doc.objects,
    fields: doc.fields.map(({ pageIndex: _pageIndex, ...field }) => field),
  };
}

function nameToken(value: string) {
  let out = '/';
  for (const char of value) {
    const code = char.charCodeAt(0);
    out += code < 0x21 || code > 0x7e || '()<>[]{}/%#'.includes(char) ? `#${code.toString(16).padStart(2, '0')}` : char;
  }
  return out;
}

/** Serialize a value with every reference renumbered through `map`. */
export function serializePdfValue(value: PdfValue, map: (num: number) => number): string {
  switch (value.kind) {
    case 'number': return value.text;
    case 'string': return `<${Array.from(value.bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}>`;
    case 'name': return nameToken(value.value);
    case 'ref': return `${map(value.num)} 0 R`;
    case 'array': return `[${value.items.map((item) => serializePdfValue(item, map)).join(' ')}]`;
    case 'dict': return `<<${[...value.entries].map(([key, item]) => `${nameToken(key)} ${serializePdfValue(item, map)}`).join(' ')}>>`;
    case 'bool': return value.value ? 'true' : 'false';
    case 'null': return 'null';
  }
}

/** Serialize a copied stream object's dictionary with a direct /Length for its verbatim bytes. */
export function serializeStreamDict(value: PdfValue, length: number, map: (num: number) => number): string {
  if (value.kind !== 'dict') throw new PdfImportError('A stream must have a dictionary.');
  const entries = new Map(value.entries);
  entries.set('Length', { kind: 'number', text: String(length), value: length });
  return serializePdfValue({ kind: 'dict', entries }, map);
}
