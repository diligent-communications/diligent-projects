import fontUrl from './fonts/AlexBrush-Regular.ttf?url';
import latinBold from './fonts/ProjectsLatin-Bold.ttf?url&no-inline';
import latinRegular from './fonts/ProjectsLatin-Regular.ttf?url&no-inline';
import hanBold from './fonts/ProjectsHanCore-Bold.ttf?url&no-inline';
import hanRegular from './fonts/ProjectsHanCore-Regular.ttf?url&no-inline';
import { paperFallbackFonts, type PaperFallbackFont } from './paper-text.ts';

let fontBytes: Uint8Array<ArrayBuffer> | undefined;

export async function readPaperFont() {
  if (fontBytes) return fontBytes;
  const response = await fetch(fontUrl);
  if (!response.ok) throw new Error('The signature typeface could not be loaded.');
  fontBytes = new Uint8Array(await response.arrayBuffer());
  return fontBytes;
}

let previewFace: FontFace | undefined;

export async function loadPreviewFace() {
  if (previewFace) return;
  const bytes = await readPaperFont();
  // The local asset was fetched under connect-src. Register the bytes without a CSS font URL.
  const face = await new FontFace('Paper Alex Brush', bytes).load();
  document.fonts.add(face);
  previewFace = face;
}

const fallbackUrls: Record<PaperFallbackFont, string> = {
  'latin-regular': latinRegular, 'latin-bold': latinBold, 'han-regular': hanRegular, 'han-bold': hanBold,
};
const fallbackBytes = new Map<PaperFallbackFont, Promise<Uint8Array<ArrayBuffer>>>();
const previewFallback = new Map<PaperFallbackFont, Promise<void>>();

export function readPaperFallbackFont(font: PaperFallbackFont) {
  let pending = fallbackBytes.get(font);
  if (!pending) {
    pending = fetch(fallbackUrls[font]).then(async (response) => {
      if (!response.ok) throw new Error(`The paper typeface ${paperFallbackFonts[font].file} could not be loaded.`);
      return new Uint8Array(await response.arrayBuffer());
    }).catch((error: unknown) => {
      fallbackBytes.delete(font);
      throw error;
    });
    fallbackBytes.set(font, pending);
  }
  return pending;
}

export function loadPreviewFallbackFont(font: PaperFallbackFont) {
  let pending = previewFallback.get(font);
  if (!pending) {
    const { family, weight } = paperFallbackFonts[font];
    pending = readPaperFallbackFont(font).then(async (bytes) => {
      document.fonts.add(await new FontFace(family, bytes, { weight }).load());
    }).catch((error: unknown) => {
      previewFallback.delete(font);
      fallbackBytes.delete(font);
      throw error;
    });
    previewFallback.set(font, pending);
  }
  return pending;
}
