import { readFile } from 'node:fs/promises';
import { fixedIdentity, type ProofInput } from './layout.ts';

export async function readFixture(pages = 3): Promise<ProofInput> {
  const [font, png, jpeg] = await Promise.all([
    readFile(new URL('../../src/documents/fonts/Allura-Regular.ttf', import.meta.url)),
    readFile(new URL('./logo.png', import.meta.url)),
    readFile(new URL('./logo.jpg', import.meta.url)),
  ]);
  return { ...fixedIdentity, font, png, jpeg, pages };
}
