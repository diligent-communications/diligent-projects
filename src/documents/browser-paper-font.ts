import fontUrl from './fonts/AlexBrush-Regular.ttf?url';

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
