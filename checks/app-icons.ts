/**
 * The installed app's icons, drawn from the shell's home mark (`.home-mark` in src/design/ui.css): a semibold "P"
 * in the window colour on a small rounded square in the text colour, using the GitHub light theme's values. One
 * geometry gives the SVG and both PNG sizes, so the files in public/icons can be checked and drawn again.
 *
 *   node --experimental-strip-types checks/app-icons.ts   # writes public/icons
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

/** `--theme-text` and `--theme-window` of the default (GitHub light) theme, src/theme/theme.css. */
export const markColour = '#1f2328';
export const letterColour = '#ffffff';
export const pngSizes = [192, 512] as const;

// The drawing grid is 512 units. The square's corner is the mark's radius (3 px on its 20 px square).
const grid = 512;
const corner = Math.round((3 / 20) * grid);
// The letter: a stem, two bars and a half ring for the bowl, all one stroke wide.
const stroke = 56;
const top = 112;
const bottom = 400;
const left = 168;
const bowlRadius = 88;
const bowlX = 256;
const bowlY = top + bowlRadius;

export function iconSvg() {
  const inner = bowlRadius - stroke;
  const letter = [
    `M${left} ${top}H${bowlX}A${bowlRadius} ${bowlRadius} 0 0 1 ${bowlX} ${bowlY + bowlRadius}H${left + stroke}V${bottom}H${left}Z`,
    `M${left + stroke} ${top + stroke}V${bowlY + inner}H${bowlX}A${inner} ${inner} 0 0 0 ${bowlX} ${top + stroke}Z`,
  ].join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${grid} ${grid}">`
    + `<rect width="${grid}" height="${grid}" rx="${corner}" fill="${markColour}"/>`
    + `<path fill="${letterColour}" fill-rule="evenodd" d="${letter}"/></svg>\n`;
}

function insideSquare(x: number, y: number) {
  const dx = Math.max(corner - x, 0, x - (grid - corner));
  const dy = Math.max(corner - y, 0, y - (grid - corner));
  return dx * dx + dy * dy <= corner * corner;
}

function insideLetter(x: number, y: number) {
  if (x >= left && x <= left + stroke && y >= top && y <= bottom) return true;
  if (y < top || y > bowlY + bowlRadius) return false;
  if (x < bowlX) return x >= left && (y <= top + stroke || y >= bowlY + bowlRadius - stroke);
  const distance = Math.hypot(x - bowlX, y - bowlY);
  return distance <= bowlRadius && distance >= bowlRadius - stroke;
}

const channels = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

/** RGBA pixels, four by four samples a pixel: the square's coverage is its alpha, the letter's blends over it. */
export function iconPixels(size: number) {
  const samples = 4;
  const scale = grid / size;
  const mark = channels(markColour);
  const letter = channels(letterColour);
  const pixels = new Uint8Array(size * size * 4);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      let square = 0;
      let ink = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = (column + (sx + 0.5) / samples) * scale;
          const y = (row + (sy + 0.5) / samples) * scale;
          if (!insideSquare(x, y)) continue;
          square++;
          if (insideLetter(x, y)) ink++;
        }
      }
      const at = (row * size + column) * 4;
      const share = square ? ink / square : 0;
      for (let channel = 0; channel < 3; channel++) {
        pixels[at + channel] = Math.round(mark[channel]! + (letter[channel]! - mark[channel]!) * share);
      }
      pixels[at + 3] = Math.round((255 * square) / (samples * samples));
    }
  }
  return pixels;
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
export function iconPng(size: number) {
  const pixels = iconPixels(size);
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row++) {
    Buffer.from(pixels.buffer, row * size * 4, size * 4).copy(rows, row * (size * 4 + 1) + 1);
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

if (import.meta.main) {
  const folder = new URL('../public/icons/', import.meta.url);
  mkdirSync(folder, { recursive: true });
  writeFileSync(new URL('projects.svg', folder), iconSvg());
  for (const size of pngSizes) writeFileSync(new URL(`projects-${size}.png`, folder), iconPng(size));
}
