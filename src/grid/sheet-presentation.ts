import type { SheetColumn } from './layout.ts';

/** Measure the actual cell font, including both cell insets and the column rule. */
export function sheetTextWidths(
  root: HTMLElement,
  columns: readonly SheetColumn[],
  rows: readonly { values: Record<string, string | number | null> }[],
) {
  const widths = new Map<string, number>();
  const canvas = root.ownerDocument.createElement('canvas').getContext('2d');
  if (!canvas) return widths;
  for (const { key, fitText, type } of columns) {
    if (!fitText) continue;
    const selector = `.tabulator-cell[tabulator-field="_b_${CSS.escape(key)}"]`;
    const cell = root.querySelector<HTMLElement>(selector);
    if (cell && type === 'cents') {
      widths.set(key, moneyWidth(root, selector, cell, canvas));
      continue;
    }
    const text = cell?.querySelector<HTMLElement>('.row-title, .cell-text > span');
    if (!cell || !text) continue;
    const style = getComputedStyle(cell);
    const font = getComputedStyle(text);
    canvas.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
    const insets = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth);
    const longest = rows.reduce((width, row) => {
      const name = row.values[key];
      return typeof name === 'string' ? Math.max(width, canvas.measureText(name).width) : width;
    }, 0);
    widths.set(key, Math.ceil(longest + insets));
  }
  return widths;
}

function horizontalInsets(style: CSSStyleDeclaration) {
  return parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) +
    parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
}

function moneyWidth(root: HTMLElement, selector: string, cell: HTMLElement, canvas: CanvasRenderingContext2D) {
  const measure = (selector: string, text: (element: HTMLElement) => string, extra: (element: HTMLElement) => number) => {
    const elements = [...root.querySelectorAll<HTMLElement>(selector)];
    if (!elements.length) return 0;
    const font = getComputedStyle(elements[0]!);
    canvas.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
    return elements.reduce((longest, element) => Math.max(longest, canvas.measureText(text(element)).width + extra(element)), 0);
  };
  const amount = measure(`${selector} .money`, (element) => element.textContent ?? '', () => 0);
  const input = root.querySelector<HTMLInputElement>(`${selector} .cell-money input[data-cell-input]`);
  const inputInsets = input ? horizontalInsets(getComputedStyle(input)) : 0;
  const editable = measure(`${selector} .cell-money input[data-cell-input]`,
    (element) => (element as HTMLInputElement).value,
    (element) => inputInsets + ((element.closest('.cell-edit')?.nextElementSibling as HTMLElement | null)?.offsetWidth ?? 0));
  return Math.ceil(Math.max(amount, editable) + horizontalInsets(getComputedStyle(cell)) + 2);
}

const BAND_TITLE = ':is(.row-band-category, .row-band-sub) .band-title';

/** Each " · " part stays whole, so a heading wraps between facts and never inside an invoice number. */
function subtitleLine(document: Document, subtitle: string) {
  const line = document.createElement('span');
  line.className = 'sheet-column-subtitle';
  const parts = subtitle.split(' · ');
  parts.forEach((text, index) => {
    const part = document.createElement('span');
    part.className = 'sheet-column-subtitle-part';
    part.textContent = index < parts.length - 1 ? `${text} ·` : text;
    line.append(part);
    if (index < parts.length - 1) line.append(' ');
  });
  return line;
}

/** Decorate the DOM the pinned grid owns. Its own layout controls can replace the headers and rows. */
export function watchSheetPresentation(root: HTMLElement, columns: readonly SheetColumn[]) {
  const byField = new Map(columns.filter((column) => column.subtitle || column.className).map((column) => [`_b_${column.key}`, column]));

  function decorate() {
    if (byField.size) {
      for (const element of root.querySelectorAll<HTMLElement>('.tabulator-col[tabulator-field], .tabulator-cell[tabulator-field]')) {
        const column = byField.get(element.getAttribute('tabulator-field')!);
        if (!column) continue;
        for (const name of column.className?.split(/\s+/).filter(Boolean) ?? []) element.classList.add(name);
        const title = element.querySelector('.tabulator-col-title');
        if (title && column.subtitle && !title.querySelector('.sheet-column-subtitle')) {
          title.append(subtitleLine(root.ownerDocument, column.subtitle));
        }
      }
      // A long heading such as "Final · Issued · SYB-3043" takes a second line instead of being cut off.
      const parts = [...root.querySelectorAll<HTMLElement>('.sheet-column-subtitle')]
        .map((line) => line.querySelectorAll<HTMLElement>('.sheet-column-subtitle-part'))
        .filter((line) => line.length > 1);
      root.toggleAttribute('data-subtitle-wraps', parts.some((line) => line[line.length - 1]!.offsetTop > line[0]!.offsetTop));
    }
    fitBandTitles();
  }

  function fitBandTitles() {
    for (const title of root.querySelectorAll<HTMLElement>(BAND_TITLE)) {
      let cell = title.closest('.tabulator-cell')?.nextElementSibling;
      while (cell && (!cell.getClientRects().length || !cell.querySelector('.cell-slot')?.hasChildNodes())) cell = cell.nextElementSibling;
      if (cell) {
        const width = Math.max(0, cell.getBoundingClientRect().left - title.getBoundingClientRect().left);
        title.style.setProperty('--sheet-band-width', `${width}px`);
      } else {
        title.style.removeProperty('--sheet-band-width');
      }
      title.toggleAttribute('data-band-width', !!cell);
    }
  }

  const observer = new MutationObserver((changes) => {
    if (changes.some(({ target, type }) => target instanceof Element && target.closest('[data-grid-host]') &&
      (type === 'childList' || target.matches('.tabulator-col, .tabulator-cell')))) decorate();
  });
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] });
  root.addEventListener('scroll', fitBandTitles, true);
  decorate();
  return () => {
    observer.disconnect();
    root.removeEventListener('scroll', fitBandTitles, true);
  };
}
