/** Keep the active row exposed and keep a panel edge from showing half an amount. */
export function watchSheetOverlay(frame: HTMLElement, pane: HTMLElement, rowKey: string, firstFigure: string) {
  const slot = frame.querySelector(`.cell-slot[data-row="${CSS.escape(rowKey)}"][data-column="${CSS.escape(firstFigure)}"]`);
  const holder = slot?.closest<HTMLElement>('.tabulator-tableholder');
  const page = holder?.closest<HTMLElement>('.app-content');
  if (!slot || !holder || !page) return;

  const header = holder.previousElementSibling;
  let covered: Element[] = [];
  let markedField: string | null = null;
  const overlay = () => frame.dataset.helperPlacement === 'over' && window.innerWidth >= 1200 && !pane.hidden;
  const clear = () => {
    for (const cell of covered) cell.removeAttribute('data-overlay-amount');
    covered = [];
  };
  const markAmount = () => {
    const edge = pane.getBoundingClientRect().left;
    const boundary = overlay() && [...(header?.querySelectorAll('.tabulator-col[tabulator-field]') ?? [])].find((column) => {
      const bounds = column.getBoundingClientRect();
      return bounds.left < edge && bounds.right > edge;
    });
    const field = boundary ? boundary.getAttribute('tabulator-field') : null;
    if (field === markedField) return;
    markedField = field;
    clear();
    if (field) {
      covered = [...holder.querySelectorAll(`.tabulator-cell[tabulator-field="${CSS.escape(field)}"]`)];
      for (const cell of covered) cell.setAttribute('data-overlay-amount', '');
    }
  };

  const showFigure = (cell: HTMLElement) => {
    const pinned = '.tabulator-frozen:not(.tabulator-frozen-right)';
    if (cell.matches(pinned)) return;
    const row = cell.closest('.tabulator-row');
    const sheet = holder.getBoundingClientRect();
    const left = [...(row?.querySelectorAll(pinned) ?? [])].reduce((edge, column) =>
      Math.max(edge, column.getBoundingClientRect().right), sheet.left);
    const right = Math.min(sheet.right, pane.getBoundingClientRect().left);
    const figure = cell.getBoundingClientRect();
    if (figure.left < left) holder.scrollLeft -= left - figure.left;
    else if (figure.right > right && right - left >= figure.width) holder.scrollLeft += Math.ceil(figure.right - right);
  };

  const reveal = () => {
    markAmount();
    if (!overlay()) return;
    const cell = slot.closest<HTMLElement>('.tabulator-cell');
    const row = cell?.closest<HTMLElement>('.tabulator-row');
    if (!cell || !row) return;
    const pageBounds = page.getBoundingClientRect();
    const rowBounds = row.getBoundingClientRect();
    const top = Math.max(pageBounds.top, header?.getBoundingClientRect().bottom ?? 0);
    if (rowBounds.top < top) page.scrollTop += rowBounds.top - top;
    else if (rowBounds.bottom > pageBounds.bottom) page.scrollTop += rowBounds.bottom - pageBounds.bottom;

    const focused = frame.ownerDocument.activeElement?.closest<HTMLElement>('.tabulator-cell:not(.tabulator-frozen)');
    showFigure(focused && row.contains(focused) ? focused : cell);
  };
  const followFocus = (event: FocusEvent) => {
    if (!overlay() || !(event.target instanceof Element)) return;
    const cell = event.target.closest<HTMLElement>('.tabulator-cell');
    if (cell) showFigure(cell);
  };
  const placement = new MutationObserver(reveal);
  placement.observe(frame, { attributes: true, attributeFilter: ['data-helper-placement'] });
  const rows = new MutationObserver(() => {
    markedField = null;
    clear();
    markAmount();
  });
  rows.observe(holder.querySelector('.tabulator-table') ?? holder, { childList: true });
  const size = new ResizeObserver(markAmount);
  size.observe(pane);
  size.observe(holder);
  holder.addEventListener('scroll', markAmount);
  holder.addEventListener('focusin', followFocus);
  reveal();
  return () => {
    placement.disconnect();
    rows.disconnect();
    size.disconnect();
    holder.removeEventListener('scroll', markAmount);
    holder.removeEventListener('focusin', followFocus);
    clear();
  };
}
/** A partially exposed money column is blank until scrolled fully into view. */
export function watchMoneyEdges(holder: HTMLElement, header: Element, frame: HTMLElement | null, fields: ReadonlySet<string>) {
  let marked: Element[] = [];
  const clear = () => {
    for (const cell of marked) cell.removeAttribute('data-money-edge');
    marked = [];
  };
  const measure = () => {
    const bounds = holder.getBoundingClientRect();
    const pane = frame?.dataset.helper === 'open' && frame.dataset.helperPlacement === 'over' && window.innerWidth >= 1200
      ? frame.querySelector('.helper-pane:not([hidden])') : null;
    const right = Math.min(bounds.left + holder.clientWidth, pane?.getBoundingClientRect().left ?? Infinity);
    const columns = [...header.querySelectorAll('.tabulator-col[tabulator-field]')];
    const left = columns.reduce((edge, column) => column.matches('.tabulator-frozen:not(.tabulator-frozen-right)')
      ? Math.max(edge, column.getBoundingClientRect().right) : edge, bounds.left);
    clear();
    for (const column of columns) {
      const field = column.getAttribute('tabulator-field')!;
      if (!fields.has(field)) continue;
      const cell = column.getBoundingClientRect();
      if ((cell.left < left - 0.5 && cell.right > left) || (cell.left < right && cell.right > right + 0.5)) {
        marked.push(...holder.querySelectorAll(`.tabulator-cell[tabulator-field="${CSS.escape(field)}"]`));
      }
    }
    for (const cell of marked) cell.setAttribute('data-money-edge', '');
  };
  holder.addEventListener('scroll', measure, { passive: true });
  return { measure, stop: () => { holder.removeEventListener('scroll', measure); clear(); } };
}
