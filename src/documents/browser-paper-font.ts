import fontUrl from './fonts/AlexBrush-Regular.ttf?url';
import hanRegularUrl from './fonts/ProjectsHan-Regular.ttf?url&no-inline';
import hanBoldUrl from './fonts/ProjectsHan-Bold.ttf?url&no-inline';
import { paperHanFamily } from './invoice-text.ts';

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

async function fetchHan(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('The invoice fallback typeface could not be loaded.');
  return new Uint8Array(await response.arrayBuffer());
}

let hanBytes: Promise<{ regular: Uint8Array<ArrayBuffer>; bold: Uint8Array<ArrayBuffer> }> | undefined;
export function readPaperHanFonts() {
  return hanBytes ??= Promise.all([fetchHan(hanRegularUrl), fetchHan(hanBoldUrl)])
    .then(([regular, bold]) => ({ regular, bold }))
    .catch((error: unknown) => { hanBytes = undefined; throw error; });
}

let hanFaces: Promise<void> | undefined;
export function loadPreviewHan() {
  return hanFaces ??= readPaperHanFonts().then(async ({ regular, bold }) => {
    const faces = await Promise.all([
      new FontFace(paperHanFamily, regular, { weight: '400' }).load(),
      new FontFace(paperHanFamily, bold, { weight: '700' }).load(),
    ]);
    for (const face of faces) document.fonts.add(face);
  }).catch((error: unknown) => { hanFaces = undefined; throw error; });
}
