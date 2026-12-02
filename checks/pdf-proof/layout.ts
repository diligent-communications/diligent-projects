export const letter = { width: 612, height: 792 };
export const business = 'Example Quill Works';
export const signer = 'Sample Avery';
export const heading = 'Scope of work';
export const fixedIdentity = {
  creationDate: '2026-01-02T03:04:05Z',
  id: '0123456789ABCDEF0123456789ABCDEF',
};

export type ProofInput = {
  creationDate: string;
  id: string;
  font: Uint8Array;
  png: Uint8Array;
  jpeg: Uint8Array;
  pages: number;
};

export type Face = 'plain' | 'bold' | 'script';
export type TextStyle = {
  face?: Face;
  size?: number;
  gray?: number;
  right?: boolean;
  angle?: number;
};

export type ProofWriter = {
  addPage(): void;
  text(value: string, x: number, y: number, style?: TextStyle): void;
  measure(value: string, size: number, face: Face): number;
  line(x1: number, y1: number, x2: number, y2: number, gray: number): void;
  logo(format: 'PNG' | 'JPEG', x: number, y: number, width: number, height: number): void;
};

const rowsPerPage = 22;
const left = 48;
const right = 564;

export function drawProof(writer: ProofWriter, pageCount: number): void {
  const { text, measure, line, logo, addPage } = writer;
  for (let page = 1; page <= pageCount; page += 1) {
    addPage();
    if (page === 2) text('VOID', 125, 542, { face: 'bold', size: 116, gray: 230, angle: 34 });

    const hasLogo = page <= 2;
    if (hasLogo) logo(page === 1 ? 'PNG' : 'JPEG', left, 43, 70, 38.5);
    const letterheadX = hasLogo ? 132 : left;
    text(business, letterheadX, 56, { face: 'bold', size: 18 });
    text('100 Sample Way, Test City', letterheadX, 72);
    text('Contact proof@example.invalid', letterheadX, 86);
    line(left, 101, right, 101, 128);

    text(heading, left, 129, { face: 'bold' });
    text('Unit price', 466, 129, { face: 'bold', right: true });
    text('Amount', right, 129, { face: 'bold', right: true });
    line(left, 137, right, 137, 128);

    for (let row = 1; row <= rowsPerPage; row += 1) {
      const index = (page - 1) * rowsPerPage + row;
      const y = 137 + row * 18;
      text(`Sample item ${String(index).padStart(2, '0')}`, left, y - 5);
      text(formatCents(1250), 466, y - 5, { right: true });
      text(formatCents(index * 1250), right, y - 5, { right: true });
      line(left, y, right, y, 205);
    }

    if (page === pageCount) {
      const y = 573;
      let x = left;
      for (const part of [
        { value: 'This proof names ', face: 'plain' as const },
        { value: business, face: 'bold' as const },
        { value: ' for reference ', face: 'plain' as const },
        { value: '', face: 'plain' as const },
        { value: ' on ', face: 'plain' as const },
        { value: 'sample work', face: 'bold' as const },
        { value: '.', face: 'plain' as const },
      ]) {
        if (part.value) {
          text(part.value, x, y, { face: part.face });
          x += measure(part.value, 10, part.face);
        } else {
          line(x, y + 1, x + 54, y + 1, 65);
          x += 54;
        }
      }
      text(signer, left + 6, 643, { face: 'script', size: 24 });
      line(left, 648, 253, 648, 65);
      text('Signature', left, 662, { size: 9 });
    }

    line(left, 730, right, 730, 128);
    text(`Page ${page} of ${pageCount}`, right, 745, { size: 9, right: true });
  }
}

function formatCents(cents: number): string {
  const dollars = Math.trunc(cents / 100);
  return `$${dollars}.${String(cents % 100).padStart(2, '0')}`;
}
