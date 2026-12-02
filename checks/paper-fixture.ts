import { readFileSync } from 'node:fs';
import { jsPDF } from 'jspdf';
import { letterheadCheck, letterheadIdentity } from '../src/documents/paper-layouts.ts';
import type { PaperDescription } from '../src/documents/paper.ts';
import { renderPaper } from '../src/documents/render-paper.ts';

export const sampleBusiness = {
  name: 'Example Paper Works', address: '100 Sample Way\nTest City, WA 00000',
  phone: '555-0100', email: 'paper@example.invalid', website: 'example.invalid',
  signerName: 'Avery Example', signerTitle: 'Owner',
};

const font = readFileSync(new URL('../src/documents/fonts/AlexBrush-Regular.ttf', import.meta.url));
export const identity = { creationDate: '2026-01-02T03:04:05Z', id: '0123456789ABCDEF0123456789ABCDEF' };

export function make(paper: PaperDescription) {
  return renderPaper(jsPDF, paper, identity, font);
}

export function makeGolden() {
  const paper = letterheadCheck(sampleBusiness);
  return renderPaper(jsPDF, paper, letterheadIdentity(paper), font);
}
