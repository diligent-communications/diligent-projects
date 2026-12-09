/**
 * The installed app's icons, drawn from the approved red-cape and calendar pigeon (a 512 px square, the artwork
 * the product avatar uses). The source stays outside the repository: this script reads it, checks its digest and
 * derives every export from it, so the files in public/icons can be checked and drawn again.
 *
 *   node --experimental-strip-types checks/app-icons.ts <path to avatar.png>   # writes public/icons
 *
 * Derivations, and nothing else: the rounded square the earlier icons used, a padded maskable variant, a crop and a
 * stroke thickening for the small sizes, and a box-filter scale. No new detail is drawn, traced or added.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync, inflateSync } from 'node:zlib';

export const sourceSha256 = '752898974620c9a6f8ebed3a3a9f0ec44d227f3f880a0ae7cd43cd665d5160bf';
/** Launcher sizes (manifest `any` icons) and the maskable size. */
export const anySizes = [192, 512] as const;
export const maskableSize = 512;
/** Small sizes: the tab favicon and the mark beside the product name. */
export const smallSizes = [16, 32, 48] as const;

export type Raster = { size: number; pixels: Uint8Array };

/** Corner of the rounded square tile, the radius the earlier icons and the shell's mark use (3 of 20). */
const cornerShare = 3 / 20;
/** A maskable icon keeps its artwork inside the centre circle of this share of its width (W3C safe zone). */
const safeRadiusShare = 0.4;
/** Small sizes crop the 512 px artwork to this square, which holds all of it with a thin margin. */
const crop = { x: 0, y: 24, size: 478 };

function paeth(a: number, b: number, c: number) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decodes an 8-bit RGBA, non-interlaced PNG, the form the source has. */
export function decodePng(file: Buffer): Raster {
  if (file.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  const size = file.readUInt32BE(16);
  if (file.readUInt32BE(20) !== size || file[24] !== 8 || file[25] !== 6 || file[28] !== 0) throw new Error('expected a square 8-bit RGBA PNG');
  const parts: Buffer[] = [];
  for (let at = 8; at < file.length;) {
    const length = file.readUInt32BE(at);
    if (file.subarray(at + 4, at + 8).toString('latin1') === 'IDAT') parts.push(file.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const rows = inflateSync(Buffer.concat(parts));
  const stride = size * 4;
  const pixels = new Uint8Array(size * stride);
  for (let y = 0; y < size; y++) {
    const filter = rows[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? pixels[y * stride + x - 4]! : 0;
      const b = y ? pixels[(y - 1) * stride + x]! : 0;
      const c = x >= 4 && y ? pixels[(y - 1) * stride + x - 4]! : 0;
      let value = rows[y * (stride + 1) + 1 + x]!;
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) value += paeth(a, b, c);
      pixels[y * stride + x] = value & 255;
    }
  }
  return { size, pixels };
}

function chunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, check]);
}

/** An 8-bit RGBA PNG, every row unfiltered. */
export function encodePng({ size, pixels }: Raster) {
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row++) {
    Buffer.from(pixels.buffer, pixels.byteOffset + row * size * 4, size * 4).copy(rows, row * (size * 4 + 1) + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const luminance = (pixels: Uint8Array, at: number) => (pixels[at]! * 3 + pixels[at + 1]! * 6 + pixels[at + 2]!) / 10;

/**
 * Samples the source over a square window, scaled to `size`: a box filter in linear-light-free 8-bit space
 * (premultiplied by nothing, since the source is opaque). `window` is in source pixels; areas outside the source
 * read as its black ground. `inside` decides which output pixels belong to the icon (the rest are transparent).
 */
function scale(source: Raster, size: number, window: { x: number; y: number; size: number }, thickenSource = 0) {
  const { pixels: from, size: side } = source;
  let working = from;
  if (thickenSource > 0) working = thicken(source, thickenSource);
  const out = new Uint8Array(size * size * 4);
  const step = window.size / size;
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const x0 = window.x + column * step;
      const y0 = window.y + row * step;
      let r = 0;
      let g = 0;
      let b = 0;
      let weight = 0;
      for (let y = Math.floor(y0); y < Math.ceil(y0 + step); y++) {
        const wy = Math.min(y + 1, y0 + step) - Math.max(y, y0);
        for (let x = Math.floor(x0); x < Math.ceil(x0 + step); x++) {
          const wx = Math.min(x + 1, x0 + step) - Math.max(x, x0);
          const w = wx * wy;
          weight += w;
          if (x < 0 || y < 0 || x >= side || y >= side) continue; // outside: black, adds weight only
          const at = (y * side + x) * 4;
          r += working[at]! * w;
          g += working[at + 1]! * w;
          b += working[at + 2]! * w;
        }
      }
      const at = (row * size + column) * 4;
      out[at] = Math.round(r / weight);
      out[at + 1] = Math.round(g / weight);
      out[at + 2] = Math.round(b / weight);
      out[at + 3] = 255;
    }
  }
  return out;
}

/**
 * Small-size stroke treatment: every pixel that is not ground takes the brightest value within `radius` source
 * pixels (a grey dilation), so the cream outline and the red cape keep a stroke the size of a few output pixels.
 */
function thicken(source: Raster, radius: number) {
  const { pixels, size } = source;
  const out = new Uint8Array(pixels.length);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let best = -1;
      let bestAt = (y * size + x) * 4;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          if (dx * dx + dy * dy > radius * radius) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
          const at = (ny * size + nx) * 4;
          const l = luminance(pixels, at);
          if (l > best) {
            best = l;
            bestAt = at;
          }
        }
      }
      const at = (y * size + x) * 4;
      out[at] = pixels[bestAt]!;
      out[at + 1] = pixels[bestAt + 1]!;
      out[at + 2] = pixels[bestAt + 2]!;
      out[at + 3] = 255;
    }
  }
  return out;
}

/** Coverage of the rounded square in one output pixel, four by four samples. */
function tileCoverage(size: number, row: number, column: number) {
  const corner = size * cornerShare;
  let hits = 0;
  for (let sy = 0; sy < 4; sy++) {
    for (let sx = 0; sx < 4; sx++) {
      const x = column + (sx + 0.5) / 4;
      const y = row + (sy + 0.5) / 4;
      const dx = Math.max(corner - x, 0, x - (size - corner));
      const dy = Math.max(corner - y, 0, y - (size - corner));
      if (dx * dx + dy * dy <= corner * corner) hits++;
    }
  }
  return hits / 16;
}

function roundTile(pixels: Uint8Array, size: number) {
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) pixels[(row * size + column) * 4 + 3] = Math.round(255 * tileCoverage(size, row, column));
  }
  return pixels;
}

/** The launcher icon at `size`: the artwork as drawn, on the rounded square the earlier icons used. */
export function anyIcon(source: Raster, size: number): Raster {
  const pixels = scale(source, size, { x: 0, y: 0, size: source.size });
  return { size, pixels: roundTile(pixels, size) };
}

/** Thickening radius in source pixels for an output size: about one pixel of stroke in the output. */
function strokeRadius(size: number, windowSize: number) {
  const stroke = windowSize / size;
  return Math.min(5, Math.max(0, Math.round((stroke - 12) / 2)));
}

/** The small mark: the artwork cropped to its own extent, strokes thickened for the size, on the rounded square. */
export function smallIcon(source: Raster, size: number): Raster {
  const pixels = scale(source, size, crop, strokeRadius(size, crop.size));
  return { size, pixels: roundTile(pixels, size) };
}

/** The same crop at `size` with no thickening, for the comparison sheet. */
export function plainSmallIcon(source: Raster, size: number): Raster {
  return { size, pixels: roundTile(scale(source, size, crop), size) };
}

/** Distance from the source's centre to its farthest artwork pixel (the cape's tip), in source pixels. */
export function artworkReach(source: Raster) {
  let reach = 0;
  const centre = (source.size - 1) / 2;
  for (let y = 0; y < source.size; y++) {
    for (let x = 0; x < source.size; x++) {
      if (luminance(source.pixels, (y * source.size + x) * 4) > 30) reach = Math.max(reach, Math.hypot(x - centre, y - centre));
    }
  }
  return reach;
}

/** Maskable icon: a full-bleed ground with the whole artwork scaled inside the safe circle, no rounded corners. */
export function maskableIcon(source: Raster, size: number): Raster {
  // The artwork reaches `reach` source pixels from the centre, which must land at `safeRadiusShare * size` output
  // pixels, so one output pixel spans reach / (safeRadiusShare * size) source pixels.
  const reach = artworkReach(source) + 2;
  const side = (reach / (safeRadiusShare * size)) * size;
  const origin = source.size / 2 - side / 2;
  return { size, pixels: scale(source, size, { x: origin, y: origin, size: side }) };
}

export function readSource(path: string) {
  const file = readFileSync(path);
  const digest = createHash('sha256').update(file).digest('hex');
  if (digest !== sourceSha256) throw new Error(`avatar.png digest ${digest} is not the approved ${sourceSha256}`);
  return decodePng(file);
}

export const files = (source: Raster) => ({
  ...Object.fromEntries(anySizes.map((size) => [`projects-${size}.png`, encodePng(anyIcon(source, size))])),
  [`projects-maskable-${maskableSize}.png`]: encodePng(maskableIcon(source, maskableSize)),
  ...Object.fromEntries(smallSizes.map((size) => [`projects-${size}.png`, encodePng(smallIcon(source, size))])),
});

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) throw new Error('usage: node --experimental-strip-types checks/app-icons.ts <path to avatar.png>');
  const folder = new URL('../public/icons/', import.meta.url);
  mkdirSync(folder, { recursive: true });
  for (const [name, bytes] of Object.entries(files(readSource(path)))) writeFileSync(new URL(name, folder), bytes);
}
