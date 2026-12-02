import { decode, encode } from 'fast-png';
import type { PaperLogo } from './paper.ts';
import decodeJpeg from './vendor/jpeg-decoder.mjs';

const maxPixels = 16_000_000;

function luminance(r: number, g: number, b: number) {
  return Math.round((299 * r + 587 * g + 114 * b) / 1000);
}

/** Decode without a browser canvas so logo ink and file bytes agree in both runtimes. */
export function grayscaleLogo(logo: PaperLogo): Uint8Array {
  const { width, height } = logo;
  if (!width || !height || width * height > maxPixels) throw new Error('The logo is too large to render on paper.');
  const bytes = Uint8Array.from(atob(logo.bytesBase64), (byte) => byte.charCodeAt(0));
  const gray = new Uint8Array(width * height);
  if (logo.mediaType === 'image/jpeg') {
    const image = decodeJpeg(bytes, {
      useTArray: true, formatAsRGBA: false, tolerantDecoding: false, maxResolutionInMP: 16, maxMemoryUsageInMB: 128,
    });
    if (image.width !== width || image.height !== height) throw new Error('The logo dimensions changed.');
    for (let pixel = 0; pixel < gray.length; pixel += 1) {
      const offset = pixel * 3;
      gray[pixel] = luminance(image.data[offset]!, image.data[offset + 1]!, image.data[offset + 2]!);
    }
  } else {
    const image = decode(bytes, { checkCrc: true });
    if (image.width !== width || image.height !== height) throw new Error('The logo dimensions changed.');
    const { channels, depth, data, palette, transparency } = image;
    const max = 2 ** depth - 1;
    for (let pixel = 0; pixel < gray.length; pixel += 1) {
      const offset = pixel * channels;
      const bit = (pixel % width) * depth;
      const stride = Math.ceil(width * depth / 8);
      const sample = depth < 8
        ? (data[Math.floor(pixel / width) * stride + (bit >> 3)]! >> (8 - depth - (bit % 8))) & max
        : data[offset]!;
      const scaled = (value: number) => Math.round(value * 255 / max);
      const swatch = palette?.[sample];
      const color = channels >= 3;
      const shade = swatch
        ? luminance(swatch[0]!, swatch[1]!, swatch[2]!)
        : color ? luminance(scaled(sample), scaled(data[offset + 1]!), scaled(data[offset + 2]!)) : scaled(sample);
      const alpha = swatch ? swatch[3] ?? transparency?.[sample] ?? 255
        : channels === 2 || channels === 4 ? scaled(data[offset + channels - 1]!)
        : transparency?.[0] === sample && (!color || (transparency[1] === data[offset + 1] && transparency[2] === data[offset + 2])) ? 0 : 255;
      gray[pixel] = Math.round((shade * alpha + 255 * (255 - alpha)) / 255);
    }
  }
  return encode({ width, height, depth: 8, channels: 1, data: gray });
}
