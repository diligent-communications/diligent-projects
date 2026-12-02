import type { SheetColumn } from './layout.ts';

/** Measure the actual cell font, including both cell insets and the column rule. */
export function sheetTextWidths(
  root: HTMLElement,
  columns: readonly SheetColumn[],
  rows: readonly { values: Record<string, string | number | null> }[],
) {
  const widths = new Map<string, number>();
  for (const { key, fitText } of columns) {
    if (!fitText) continue;
    const cell = root.querySelector<HTMLElement>(`.tabulator-cell[tabulator-field="_b_${CSS.escape(key)}"]`);
    const text = cell?.querySelector<HTMLElement>('.row-title, .cell-text > span');
    const canvas = root.ownerDocument.createElement('canvas').getContext('2d');
    if (!cell || !text || !canvas) continue;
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

const BAND_TITLE = ':is(.row-band-category, .row-band-sub) .band-title';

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
          const line = root.ownerDocument.createElement('span');
          line.className = 'sheet-column-subtitle';
          line.textContent = column.subtitle;
          title.append(line);
        }
      }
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
