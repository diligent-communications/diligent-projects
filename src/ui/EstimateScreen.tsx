import { useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { DrawBook, OwnerItemAdjustment } from '../draws/model.ts';
import { OwnerContractFacts, OwnerItemReview } from '../draws/OwnerItemAdjustment.tsx';
import { ownerContractAmounts } from '../draws/owner-items.ts';
import { groupedEstimateRowId } from '../jobs/packet.ts';
import { starterTemplate as template } from '../estimate/templates';
import {
  calculationText,
  estimatePendingTotal,
  estimateProjectCost,
  estimateRows,
  EstimateInputError,
  formatCents,
  formatMarkup,
  formatMarkupMicroPercent,
  formatQuantity,
  manualCostBaseline,
  manualCostTextUnapplied,
  parseManualCostCents,
  readEstimateDraft,
  reconnect,
  setManualCost,
  setQuantityThousandths,
  type EstimateDraft,
  type LineTableRow,
} from '../estimate/model';
import { commitQuantityText, pendingQuantityCommits, quantityEditUnresolved, quantityFieldAfterTyping, reconcileManualCostField, reconcileQuantityField, refusedQuantityField, savePendingQuantities, visiblePendingEdits, withoutPendingLines, type PendingQuantitySave, type ManualCostField, type PendingEstimateEdits, type QuantityField } from '../estimate/quantity-input';
import { applyEstimateEdit, estimateEditMessage, parseEstimateLineMarkup, parseEstimatePercent, parseEstimateUnitCost, siblingPosition, type EstimateEdit } from '../estimate/estimate-input';
import { CellInput, CellMessage, RowEndButton, SheetKeysContext } from '../grid/cells';
import { RefusalRevertMessage, TypedRevertMessage } from './TypedRevertMessage';
import { keyAction } from '../grid/keys';
import { openRowsStore } from '../grid/open-rows';
import { RowToggle } from '../grid/RowToggle';
import { SheetChoice, SheetChoices, SheetCount, SheetFilter } from '../grid/SheetBar';
import { SheetGrid, useNarrowScreen, type SheetRow } from '../grid/SheetGrid';
import { HelperPane } from '../shell/HelperPane';
import { removeStatusItem, setStatusItem } from '../shell/status';
import { maxProposalDetailLength, maxProposalTextLength, proposalContent, ProposalInputError, setProposalOverview, setProposalPlans, setProposalScheduleTemplate } from '../estimate/proposal';
import { findScheduleTemplate, scheduleTemplates } from '../schedule/templates';
import type { JobDocument } from '../jobs/revision';
import { chooseEstimateSort, contractOrder, editProposalRow, estimateAddKey, estimateColumns, estimateNarrow, estimatePhoneColumns, estimatePhoneValue, estimateSheetRows, estimateShowOptions, estimateSortOptions, keepPendingItems, lineIdOfKey, lineKey, type EstimateSheetRow, type EstimateShow, type EstimateSort, type ProposalField, type ProposalSheetRow } from './estimate-sheet';
import { ProposalPane, ProposalPlans } from './ProposalPane';

/** The line's own markup as text, with every decimal place an exact line rate has, or '' when it follows the default. */
function lineOwnMarkup(row: { lineMarkupBps: number | null; lineMarkupMicroPercent?: number }): string {
  if (row.lineMarkupMicroPercent !== undefined) return formatMarkupMicroPercent(row.lineMarkupMicroPercent);
  return row.lineMarkupBps === null ? '' : formatMarkup(row.lineMarkupBps);
}

function money(cents: number | null, status?: string) {
  if (status === 'out_of_range') return <span>Out of range</span>;
  if (cents == null) return <span className="money-missing">—</span>;
  return <span>{formatCents(cents)}</span>;
}

/** The Helper column's one word, and the pane's: Calculated, or Manual cost in the red tone. */
function HelperWord({ overridden, manualLabel = 'Manual cost', quiet = false }: { overridden: boolean; manualLabel?: string; quiet?: boolean }) {
  return overridden ? <span className="status-word tone-red">{manualLabel}</span> : <span className={quiet ? "visually-hidden" : "helper-word"}>Calculated</span>;
}

export function EstimateHeaderFacts({ draft, locked, billingHeld = false, previouslyAccepted = false, onChange }: {
  draft: EstimateDraft;
  locked: boolean;
  billingHeld?: boolean;
  previouslyAccepted?: boolean;
  onChange: (recipe: (draft: EstimateDraft) => EstimateDraft) => void;
}) {
  const structured = readEstimateDraft(draft);
  const { defaultMarkupBps, taxRateBps, items } = structured;
  const { amounts, incompleteCount } = estimatePendingTotal(estimateRows(template, draft), structured);
  const figures = [
    ['Cost', amounts.costCents],
    ['After markup', amounts.afterMarkupCents],
    ['Tax', amounts.taxCents],
    ['Total', amounts.totalCents],
  ] as const;
  const markupLabel = `Markup ${new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 2 }).format(defaultMarkupBps / 100)}%`;
  return <>
    <EstimatePercentFact label={markupLabel} inputLabel="Default markup" bps={defaultMarkupBps} locked={locked} saveValue={(value) => {
      if (value === null) throw new EstimateInputError('Enter a default markup, including 0.');
      onChange((current) => applyEstimateEdit(current, { kind: 'defaultMarkup', value }));
    }} />
    <EstimatePercentFact label={taxRateBps === null ? 'Tax rate not set' : `Tax ${formatMarkup(taxRateBps)}`}
      inputLabel="Tax rate" bps={taxRateBps} locked={locked}
      saveValue={(value) => onChange((current) => applyEstimateEdit(current, { kind: 'taxRate', value }))} />
    {billingHeld && locked ? <a href="#/settings/estimates">Historic estimate · billing held</a>
      : billingHeld && previouslyAccepted ? <span>Unlocked · billing held</span>
      : locked ? <a href="#/settings/estimates">Accepted, locked</a>
      : previouslyAccepted ? <span>Unlocked</span> : null}
    <span className="estimate-item-count">{items.length} {items.length === 1 ? 'item' : 'items'}</span>
    <span className="estimate-head-figures head-figure" role="group" aria-label={incompleteCount ? 'Partial estimate amounts' : 'Estimate amounts'}>
      {figures.map(([label, cents]) => <span key={label}>{label} <strong className="money">{formatCents(cents)}</strong></span>)}
    </span>
  </>;
}

function EstimatePercentFact({ label, inputLabel, bps, locked, saveValue }: {
  label: string; inputLabel: string; bps: number | null; locked: boolean; saveValue: (value: number | null) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const toggle = useRef<HTMLButtonElement>(null);
  const errorId = useId();
  function close() {
    setText(null);
    setError('');
    requestAnimationFrame(() => toggle.current?.focus());
  }
  function save() {
    if (text === null) return;
    try {
      const value = parseEstimatePercent(text);
      if (value !== bps) saveValue(value);
      close();
    } catch (error) {
      setError(estimateEditMessage(error));
    }
  }
  return locked ? <span>{label}</span> : <span className="estimate-percent-fact">
      {text === null ? <button type="button" ref={toggle} className="button button-plain"
        onClick={(event) => { event.stopPropagation(); setText(bps === null ? '' : String(bps / 100)); }}>{label}</button>
      : <form onSubmit={(event) => { event.preventDefault(); save(); }} onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}>
        <input aria-label={inputLabel} inputMode="decimal" aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined}
          value={text} autoFocus onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => { setText(event.target.value); setError(''); }} />
        <button type="submit" className="button button-plain">Save</button>
        {error ? <span className="estimate-percent-error" id={errorId}><CellMessage onRevert={close}>{error}</CellMessage></span> : null}
      </form>}
    </span>;
}

function EstimateTaxTick({ row, label, checked, locked, toggle, item = false }: {
  row?: string; label: string; checked: boolean | 'mixed'; locked: boolean; toggle: () => void; item?: boolean;
}) {
  const keys = useContext(SheetKeysContext);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const action = keyAction(event);
    if (!row || action === null) return;
    if (action === 'revert') {
      keys?.idleEscape(row);
    } else {
      const moved = keys?.move(row, 'tax', action);
      if (!moved && (action === 'prev' || action === 'next')) return;
    }
    event.preventDefault();
    if (event.key === 'Enter') event.stopPropagation();
  };
  const tick = <input type="checkbox" className="estimate-tax-tick" aria-label={label} data-cell-input={row ? '' : undefined}
    ref={(box) => { if (box) box.indeterminate = checked === 'mixed'; }}
    checked={checked === true} disabled={locked} onChange={toggle} onKeyDown={onKeyDown} />;
  if (locked) return <span aria-label={label}>{checked === 'mixed' ? 'Mixed' : checked ? 'Yes' : 'No'}</span>;
  return item ? <span className="estimate-tax-item">
    {tick}
    <span aria-hidden="true">{checked === 'mixed' ? 'Some' : checked ? '✓' : ''}</span>
  </span> : tick;
}

type EditableRow = Extract<EstimateSheetRow, { kind: 'category' | 'item' | 'line' }>;
type EditColumn = 'code' | 'item' | 'unit' | 'unitCost' | 'markup';
type AddRow = Extract<EstimateSheetRow, { kind: 'add' }>;

function EstimateSortMenu({ sort, onChange }: { sort: EstimateSort; onChange: (sort: EstimateSort) => void }) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  return <>
    <button type="button" className="button sheet-sort" popoverTarget={id}>
      Sort: {sort.by}
      {sort.by !== 'Contract order' ? <>
        <span aria-hidden="true">{sort.direction === 'ascending' ? '↑' : '↓'}</span>
        <span className="visually-hidden">, {sort.direction}</span>
      </> : null}
    </button>
    <div id={id} ref={menu} popover="auto" className="sheet-choices-menu sheet-sort-menu" role="group" aria-label="Sort estimate items">
      {estimateSortOptions.map((by) => <button key={by} type="button" className="button button-plain"
        aria-pressed={sort.by === by} onClick={() => {
          onChange(chooseEstimateSort(sort, by));
          menu.current?.hidePopover();
        }}>{by}</button>)}
    </div>
  </>;
}

/**
 * Each refused Manual cost message shown on this page gets its own number, across every mount of the Estimate screen,
 * so a Revert read for one showing never removes a later one in the same words, even after the person leaves and
 * comes back.
 */
let manualErrorShowings = 0;

export function EstimateScreen({
  draft,
  amountLocked = false,
  acceptedProjectCostCents,
  drawBook,
  onChange,
  pending,
  onPendingChange,
  documents,
  onCustomerFurnishedEdit,
  onOwnerItem,
  onOwnerAdjusted,
}: {
  draft: EstimateDraft;
  amountLocked?: boolean;
  acceptedProjectCostCents?: number | null;
  drawBook?: DrawBook;
  onChange: (recipe: (draft: EstimateDraft) => EstimateDraft) => void;
  /** Typed quantity and manual cost text not yet in the draft. The job screen holds it so it survives switching screens. */
  pending: PendingEstimateEdits;
  onPendingChange: (recipe: (pending: PendingEstimateEdits) => PendingEstimateEdits) => void;
  documents: readonly JobDocument[];
  /**
   * Applies a Customer to furnish edit over the rows saved at this copy's revision, reading them first when this copy
   * does not have them. Resolves to a refusal message when nothing changed.
   */
  onCustomerFurnishedEdit?: (recipe: (draft: EstimateDraft) => EstimateDraft) => Promise<string | null>;
  onOwnerItem?: (target: { lineId?: string; itemId?: string; ownerSupplied: boolean }) => Promise<string | null>;
  onOwnerAdjusted?: () => void;
}) {
  const [ownerAdjustment, setOwnerAdjustment] = useState<{ lineId: string; action: OwnerItemAdjustment['action'] } | null>(null);
  const narrow = useNarrowScreen();
  // The line whose row has focus (a wide screen's pane follows it), and on a phone the line opened by a tap.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [openedId, setOpenedId] = useState<string | null>(null);
  // Escape closed the pane on this line; it opens again when another line takes focus.
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<EstimateSort>(contractOrder);
  const [show, setShow] = useState<EstimateShow>('All');
  const narrowed = Boolean(filter.trim()) || show !== 'All';
  const sorted = sort.by !== 'Contract order';
  const [addPicker, setAddPicker] = useState(false);
  const [activeAdd, setActiveAdd] = useState<string | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [categoryEditor, setCategoryEditor] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ key: string; place: 'sheet' | 'pane'; step: 'actions' | 'destination' | 'remove'; error?: string } | null>(null);
  const [ownerItemBusy, setOwnerItemBusy] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ key: string; column?: string; scroll?: boolean; pane?: boolean } | null>(null);
  const screen = useRef<HTMLElement>(null);
  const [proposalFields, setProposalFields] = useState<Record<string, ProposalField>>({});
  /** Customer to furnish fields whose submission is still being read and applied. */
  const furnishedSubmissions = useRef(new Set<string>());
  // Why a manual cost was refused, per line, against the manual cost and link it was refused over. It stays on the
  // line's row whichever line the pane is on, until that line's manual cost or link changes.
  const [manualErrors, setManualErrors] = useState<Record<string, { message: string; baseline: number | null; link: string; shown: number }>>({});
  // The messages as last rendered, and whether the screen is still mounted, for a paired page's agent Revert.
  const manualErrorsRendered = useRef(manualErrors);
  manualErrorsRendered.current = manualErrors;
  const screenMounted = useRef(true);
  useEffect(() => {
    screenMounted.current = true;
    return () => { screenMounted.current = false; };
  }, []);
  const setQuantityFields = (recipe: (fields: Record<string, QuantityField>) => Record<string, QuantityField>) => {
    onPendingChange((current) => ({ ...current, quantityFields: recipe(current.quantityFields) }));
  };
  const rows = useMemo(() => estimateRows(template, draft), [draft]);
  const structured = useMemo(() => readEstimateDraft(draft), [draft]);
  const openStore = useMemo(() => openRowsStore(`estimate:${draft.jobId}`), [draft.jobId]);
  const [openItems, setOpenItems] = useState(() => openStore.load());
  const itemIds = useMemo(() => new Set(structured.items.map(({ itemId }) => itemId)), [structured]);
  const visible = useMemo(() => amountLocked ? { quantityFields: {}, manualCostFields: {} } : visiblePendingEdits(pending, template, draft), [pending, draft, amountLocked]);
  const visibleQuantities = visible.quantityFields;
  const expandedItems = useMemo(() => keepPendingItems(structured, openItems, visibleQuantities), [structured, openItems, visibleQuantities]);
  const visibleRef = useRef(visibleQuantities);
  visibleRef.current = visibleQuantities;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onPendingChangeRef = useRef(onPendingChange);
  onPendingChangeRef.current = onPendingChange;

  useEffect(() => {
    const host = screen.current;
    if (!host || !focusRequest) return;
    const { key, column, scroll, pane } = focusRequest;
    const row = `.cell-slot[data-row="${CSS.escape(key)}"]`;
    const root = pane ? host.closest('.app-shell') ?? host : host;
    const selector = pane ? '.helper-pane [data-estimate-pane-quantity] input'
      : column ? `${row}[data-column="${column}"] input`
        : `${row} button[data-estimate-row-focus], ${row}[data-column="item"] .estimate-edit-field input`;
    function focus() {
      const input = root.querySelector<HTMLElement>(selector);
      if (!input?.getClientRects().length) return false;
      input.focus({ preventScroll: true });
      if (scroll) input.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      setFocusRequest(null);
      return true;
    }
    let frame = 0;
    const afterDraw = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (focus()) observer.disconnect();
      });
    };
    const observer = new MutationObserver(afterDraw);
    observer.observe(root, { childList: true, subtree: true, attributes: pane });
    afterDraw();
    const deadline = window.setTimeout(() => { observer.disconnect(); setFocusRequest(null); }, 1500);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); window.clearTimeout(deadline); };
  }, [focusRequest]);

  // A valid typed quantity is saved when the user leaves without Enter or blur: pagehide, a hidden tab, Back or another screen.
  useEffect(() => {
    const savePending = () => {
      const commits = pendingQuantityCommits(visibleRef.current);
      if (commits.length === 0) return;
      const typed = visibleRef.current;
      let outcome: PendingQuantitySave | undefined;
      onChangeRef.current((current) => {
        outcome = savePendingQuantities(current, commits);
        return outcome.draft;
      });
      if (!outcome) return;
      const { applied, refused } = outcome;
      // Saved text is gone from pending state, so it cannot come back if the draft later returns to its old value.
      // A refused out-of-range quantity keeps its text and error, so it still reads as unsaved and blocks a preview.
      onPendingChangeRef.current((current) => {
        const quantityFields = { ...withoutPendingLines(current.quantityFields, applied) };
        for (const [lineId, field] of Object.entries(refused)) {
          quantityFields[lineId] = { ...field, text: typed[lineId]?.text ?? field.text };
        }
        return { ...current, quantityFields };
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') savePending();
    };
    window.addEventListener('pagehide', savePending);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', savePending);
      document.removeEventListener('visibilitychange', onVisibility);
      savePending();
    };
  }, []);

  function setManualError(row: LineTableRow, message: string) {
    const shown = message ? ++manualErrorShowings : 0;
    setManualErrors((current) => {
      const next = { ...current };
      if (message) next[row.lineId] = { message, baseline: manualCostBaseline(row.projection), link: row.projection.link, shown };
      else delete next[row.lineId];
      return next;
    });
  }

  function manualErrorEntry(row: LineTableRow) {
    const entry = manualErrors[row.lineId];
    return entry && entry.baseline === manualCostBaseline(row.projection) && entry.link === row.projection.link ? entry : undefined;
  }

  function manualErrorFor(row: LineTableRow): string {
    return manualErrorEntry(row)?.message ?? '';
  }

  /** An agent's Revert of a refused Manual cost action: removes the line's message only while it is that showing. */
  function dismissManualError(lineId: string, shown: number) {
    setManualErrors((current) => {
      if (current[lineId]?.shown !== shown) return current;
      const next = { ...current };
      delete next[lineId];
      return next;
    });
  }

  function renderedManualError(lineId: string) {
    if (!screenMounted.current) return null;
    const entry = manualErrorsRendered.current[lineId];
    return entry && { message: entry.message, shown: entry.shown };
  }

  /** Revert under a line. With `expected` (an agent's Revert), only while the box still holds that text. */
  function revertManual(row: LineTableRow, expected?: string) {
    onPendingChange((current) => expected === undefined || current.manualCostFields[row.lineId]?.text === expected
      ? { ...current, manualCostFields: withoutPendingLines(current.manualCostFields, [row.lineId]) }
      : current);
    setManualError(row, '');
  }

  function changeManualText(lineId: string, text: string, baseline: number | null) {
    onPendingChange((current) => ({ ...current, manualCostFields: { ...current.manualCostFields, [lineId]: { text, baseline } } }));
  }

  function lineQuantity(lineId: string) {
    const committed = rows.find((row) => row.kind === 'line' && row.lineId === lineId);
    return committed && committed.kind === 'line' ? committed.projection.quantityThousandths : null;
  }

  function changeQuantity(lineId: string, raw: string) {
    setQuantityFields((fields) => ({ ...fields, [lineId]: quantityFieldAfterTyping(lineQuantity(lineId), raw) }));
  }

  function commitQuantity(lineId: string, raw: string) {
    const currentQuantity = lineQuantity(lineId);
    const next = commitQuantityText(currentQuantity, raw);
    if (!next.accepted) {
      setQuantityFields((fields) => ({ ...fields, [lineId]: next }));
      return false;
    }
    if (typeof next.quantity === 'string' || next.quantity === currentQuantity) {
      setQuantityFields((fields) => withoutPendingLines(fields, [lineId]));
      return;
    }
    const quantity = next.quantity;
    try {
      onChange((current) => setQuantityThousandths(current, lineId, quantity));
      setQuantityFields((fields) => withoutPendingLines(fields, [lineId]));
    } catch (error) {
      setQuantityFields((fields) => ({ ...fields, [lineId]: refusedQuantityField(currentQuantity, raw, error) }));
      return false;
    }
  }

  function revertQuantity(lineId: string, expected?: string) {
    setQuantityFields((fields) => expected === undefined || fields[lineId]?.text === expected ? withoutPendingLines(fields, [lineId]) : fields);
  }

  function applyManual(lineId: string, raw: string) {
    const cents = parseManualCostCents(raw);
    if (cents == null) return;
    onChange((current) => setManualCost(current, lineId, cents));
    dropManualText(lineId);
  }

  function dropManualText(lineId: string) {
    onPendingChange((current) => ({ ...current, manualCostFields: withoutPendingLines(current.manualCostFields, [lineId]) }));
  }

  function reconnectLine(lineId: string) {
    // Throws, changing nothing, when the calculated cost is outside the stored range; the pane shows why.
    onChange((current) => reconnect(current, lineId));
    dropManualText(lineId);
  }

  const proposal = proposalContent(draft);
  const sheet = useMemo(() => estimateSheetRows(rows, structured, { open: expandedItems, locked: amountLocked, filter, sort, show, activeAdd }),
    [rows, structured, expandedItems, amountLocked, filter, sort, show, activeAdd]);
  const shownItems = sheet.filter((row) => row.kind === 'item').length;

  function saveEdit(edit: EstimateEdit) {
    onChange((current) => applyEstimateEdit(current, edit));
  }

  function saveTaxTick(row: string, ids: readonly string[], value: boolean) {
    const key = fieldKey(row, 'tax');
    try {
      saveEdit({ kind: 'taxable', ids, value });
      if (pending.sheetFields?.[key]) setField(key);
    } catch (error) {
      setField(key, { text: '', error: estimateEditMessage(error) });
    }
  }

  function setField(key: string, data?: { text: string; error?: string }) {
    onPendingChange((current) => ({
      ...current,
      sheetFields: data ? { ...current.sheetFields, [key]: data } : withoutPendingLines(current.sheetFields ?? {}, [key]),
    }));
  }

  function fieldEdit(row: EditableRow, column: EditColumn, text: string): EstimateEdit {
    if (row.kind === 'category') return column === 'code'
      ? { kind: 'putCategory', entry: { categoryId: row.categoryId, code: text } }
      : { kind: 'renameCategory', id: row.categoryId, name: text };
    if (row.kind === 'item') return column === 'code'
      ? { kind: 'putItem', entry: { itemId: row.itemId, code: text } }
      : { kind: 'renameItem', id: row.itemId, name: text };
    const { lineId } = row.line;
    if (column === 'item') return { kind: 'renameLine', id: lineId, name: text };
    const field = column === 'unit' ? { unit: text }
      : column === 'unitCost' ? { unitCostCents: parseEstimateUnitCost(text) }
        : parseEstimateLineMarkup(text);
    return { kind: 'putLine', entry: { lineId, ...field } };
  }

  const fieldKey = (row: string, column: string) => `${row}#${column}`;
  function fieldMessage(row: string, column: string) {
    const key = fieldKey(row, column);
    const error = pending.sheetFields?.[key]?.error;
    return error ? <CellMessage key={key} onRevert={() => setField(key)}>{error}</CellMessage> : null;
  }

  function editField(row: EditableRow, column: EditColumn, label: string, saved: string, fallback?: string, wrapName = false) {
    const key = fieldKey(row.key, column);
    const field = pending.sheetFields?.[key];
    const decimal = column === 'unitCost' || column === 'markup';
    return <span className={`estimate-edit-field${wrapName ? ' estimate-helper-name' : ''}`}>
      {wrapName ? <span className="estimate-helper-name-text" aria-hidden="true">{field?.text ?? saved}</span> : null}
      <CellInput row={row.key} column={column} label={label} text={field?.text ?? saved} saved={saved}
        inputMode={decimal ? 'decimal' : 'text'} state={field?.error ? 'refused' : field ? 'pending' : 'saved'}
        onText={(text) => setField(key, text === saved ? undefined : { text })}
        onCommit={(text) => {
          if (text === saved) return;
          try {
            saveEdit(fieldEdit(row, column, text));
            setField(key);
          } catch (error) {
            setField(key, { text, error: estimateEditMessage(error) });
            return false;
          }
        }}
        onRevert={() => setField(key)} />
      {fallback && !(field?.text ?? saved) ? <span className="estimate-muted-value" aria-hidden="true">{fallback}</span> : null}
    </span>;
  }

  function quantityInput(row: Extract<EditableRow, { kind: 'line' }>) {
    const { line } = row;
    const field = visibleQuantities[line.lineId] ?? reconcileQuantityField(undefined, line.projection.quantityThousandths);
    return <CellInput row={row.key} column="quantity" label={`${line.name} quantity`} inputMode="decimal"
      text={field.text} saved={formatQuantity(line.projection.quantityThousandths)}
      state={field.error ? 'refused' : quantityEditUnresolved(field) ? 'pending' : 'saved'}
      onText={(text) => changeQuantity(line.lineId, text)} onCommit={(text) => commitQuantity(line.lineId, text)}
      onRevert={() => revertQuantity(line.lineId)} />;
  }

  function openItem(itemId: string, expanded: boolean) {
    const next = new Set(expandedItems);
    if (expanded) next.add(itemId);
    else next.delete(itemId);
    setExpandedItems(next);
  }

  function addEntry(row: AddRow) {
    const nameKey = fieldKey(row.key, 'item');
    const codeKey = fieldKey(row.key, 'code');
    const name = pending.sheetFields?.[nameKey]?.text ?? '';
    if (!name.trim()) return;
    const code = pending.sheetFields?.[codeKey]?.text ?? '';
    const id = crypto.randomUUID();
    try {
      if (row.entry === 'category') {
        saveEdit({ kind: 'putCategory', entry: { categoryId: id, name, code } });
        setFocusRequest({ key: estimateAddKey('item', id), column: 'item', scroll: true });
      } else if (row.entry === 'item') {
        saveEdit({ kind: 'putItem', entry: { itemId: id, categoryId: row.parentId!, name } });
        const next = new Set(expandedItems).add(id);
        setOpenItems(next);
        openStore.save(next, new Set(itemIds).add(id));
        setFocusRequest({ key: estimateAddKey('line', id), column: 'item', scroll: true });
      } else {
        saveEdit({ kind: 'putLine', entry: { lineId: id, itemId: row.parentId!, name } });
        if (narrow) {
          setOpenedId(id);
          setDismissedId(null);
          setFocusRequest({ key: lineKey(id), pane: true });
        } else setFocusRequest({ key: lineKey(id), column: 'quantity', scroll: true });
      }
      setField(nameKey);
      setField(codeKey);
      if (row.key === activeAdd) {
        setActiveAdd(null);
        if (narrowed) {
          setFocusRequest(null);
          addButton.current?.focus();
        }
      }
    } catch (error) {
      setField(nameKey, { text: name, error: estimateEditMessage(error) });
    }
  }

  function addRow(row: AddRow): SheetRow {
    const label = `New ${row.entry}`;
    function box(column: 'item' | 'code') {
      const key = fieldKey(row.key, column);
      const field = pending.sheetFields?.[key];
      const title = column === 'code' ? 'New category code' : label;
      return <input className="form-input" data-cell-input="" aria-label={title} placeholder={column === 'code' ? 'Code' : label}
        value={field?.text ?? ''} aria-invalid={Boolean(field?.error)}
        onChange={(event) => setField(key, event.target.value ? { text: event.target.value } : undefined)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.repeat) { event.preventDefault(); addEntry(row); }
          if (event.key === 'Escape') {
            event.preventDefault();
            setField(key);
            if (row.key === activeAdd) {
              event.stopPropagation();
              setActiveAdd(null);
              setFocusRequest(null);
              addButton.current?.focus();
            }
          }
        }} />;
    }
    return {
      key: row.key, className: `${row.className}${narrow ? ' row-item' : ''}${pending.sheetFields?.[fieldKey(row.key, 'item')]?.error ? ' has-cell-message' : ''}`,
      values: {}, editable: narrow || row.entry !== 'category' ? ['item'] : ['code', 'item'],
      cells: {
        code: !narrow && row.entry === 'category' ? <div className="cell">{box('code')}</div> : undefined,
        item: <div className="cell cell-main estimate-add-fields">
          {narrow && row.entry === 'category' ? box('code') : null}
          {box('item')}
          {fieldMessage(row.key, 'item')}
        </div>,
        [narrow ? estimateNarrow.side : 'helper']: narrow
          ? <div className="cell cell-side"><button type="button" className="button" onClick={() => addEntry(row)}>Add {row.entry}</button></div>
          : undefined,
      },
      fallback: label,
    };
  }

  function siblingKeys(row: EditableRow) {
    if (row.kind === 'category') return structured.categories.map(({ categoryId }) => ({ id: categoryId, key: `band:${categoryId}` }));
    if (row.kind === 'item') {
      return structured.items.filter(({ categoryId }) => categoryId === row.categoryId).map(({ itemId }) => ({ id: itemId, key: `item:${itemId}` }));
    }
    return structured.lines.filter(({ itemId }) => itemId === row.itemId).map(({ lineId }) => ({ id: lineId, key: lineKey(lineId) }));
  }

  function rowId(row: EditableRow) {
    return row.kind === 'category' ? row.categoryId : row.kind === 'item' ? row.itemId : row.line.lineId;
  }

  function parentRowKey(row: EditableRow) {
    return row.kind === 'line' ? `item:${row.itemId}` : row.kind === 'item' ? `band:${row.categoryId}` : estimateAddKey('category');
  }

  function relativePosition(row: EditableRow, direction: -1 | 1) {
    return siblingPosition(siblingKeys(row).map(({ id }) => id), rowId(row), direction);
  }

  function moveRow(row: EditableRow, before: string | null, parent?: string) {
    if (row.kind === 'item' && sorted) return;
    const id = rowId(row);
    try {
      if (row.kind === 'category') saveEdit({ kind: 'moveCategory', id, before });
      else if (row.kind === 'item') saveEdit({ kind: 'moveItem', id, before, parent });
      else {
        saveEdit({ kind: 'moveLine', id, before, parent });
        if (parent) openItem(parent, true);
      }
      setMenu(null);
      if (narrow) setOpenedId(null);
      setFocusRequest({ key: row.key });
    } catch (error) {
      setMenu((current) => ({ key: row.key, place: current?.place ?? 'sheet', step: current?.step ?? 'actions', error: estimateEditMessage(error) }));
    }
  }

  function removeRow(row: EditableRow) {
    const siblings = siblingKeys(row);
    const index = siblings.findIndex(({ key }) => key === row.key);
    const key = siblings[index + 1]?.key ?? siblings[index - 1]?.key ?? parentRowKey(row);
    try {
      const id = rowId(row);
      const removed = new Set([row.key]);
      if (row.kind === 'category') {
        saveEdit({ kind: 'removeCategory', id });
        removed.add(estimateAddKey('item', id));
      } else if (row.kind === 'item') {
        for (const { lineId, itemId } of structured.lines) if (itemId === id) removed.add(lineKey(lineId));
        removed.add(estimateAddKey('line', id));
        saveEdit({ kind: 'removeItem', id });
      } else saveEdit({ kind: 'removeLine', id });
      onPendingChange((current) => ({
        ...current,
        sheetFields: withoutPendingLines(current.sheetFields ?? {},
          Object.keys(current.sheetFields ?? {}).filter((field) => removed.has(field.split('#')[0]!))),
      }));
      setMenu(null);
      setOpenedId(null);
      setFocusRequest(key.startsWith('add:') ? { key, column: 'item' } : { key });
    } catch (error) {
      setMenu((current) => ({ key: row.key, place: current?.place ?? 'sheet', step: 'remove', error: estimateEditMessage(error) }));
    }
  }

  function rowName(row: EditableRow) {
    return row.kind === 'line' ? row.line.name : row.name;
  }

  function rowActions(row: EditableRow, place: 'sheet' | 'pane') {
    if (amountLocked || menu?.key !== row.key || menu.place !== place) return null;
    const up = relativePosition(row, -1);
    const down = relativePosition(row, 1);
    const moveBlocked = row.kind === 'item' && sorted;
    const removable = row.kind !== 'category' || row.empty;
    const destinations = row.kind === 'category' ? structured.categories
      .filter(({ categoryId }) => categoryId !== row.categoryId)
      .map(({ categoryId, name }) => ({ id: categoryId, name: `Before ${name}` }))
      : row.kind === 'item' ? structured.categories.filter(({ categoryId }) => categoryId !== row.categoryId)
        .map(({ categoryId, name }) => ({ id: categoryId, name }))
        : structured.items.filter(({ itemId }) => itemId !== row.itemId)
          .map(({ itemId, name, code }) => ({ id: itemId, name: code ? `${code} — ${name}` : name }));
    const name = rowName(row);
    const ownerTarget = row.kind === 'item' && row.grouped && row.lineCount > 0 ? { itemId: row.itemId, ownerSupplied: !row.ownerSupplied }
      : row.kind === 'item' && row.lineCount === 1 ? { lineId: row.lineIds[0]!, ownerSupplied: !row.ownerSupplied }
      : row.kind === 'line' && !structured.items.find(({ itemId }) => itemId === row.itemId)?.grouped
        ? { lineId: row.line.lineId, ownerSupplied: !row.line.ownerSupplied }
        : null;
    const button = (label: string, action: () => void, disabled = false) =>
      <button type="button" className="button" onClick={action} disabled={disabled}>{label}</button>;
    return <div className="estimate-row-actions inline-confirm" role="group" aria-label={menu.step === 'remove' ? `Remove ${name}?` : `${name} row actions`}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        setMenu(null);
        setFocusRequest({ key: row.key });
      }}>
      {menu.step === 'remove' ? <>
        <span>{row.kind === 'item' ? `Remove ${name} and its ${row.lineCount} ${row.lineCount === 1 ? 'line' : 'lines'}?` : `Remove ${name}?`}</span>
        {button('Remove', () => removeRow(row))}
        {button('Cancel', () => setMenu({ ...menu, step: 'actions' }))}
      </> : menu.step === 'destination' ? <>
        {destinations.map(({ id, name }) => <button key={id} type="button" className="button" disabled={moveBlocked} onClick={() =>
          row.kind === 'category' ? moveRow(row, id) : moveRow(row, null, id)}>{name}</button>)}
        {row.kind === 'category' ? button('End', () => moveRow(row, null), down === undefined) : null}
        {button('Back', () => setMenu({ ...menu, step: 'actions' }))}
      </> : <>
        {onOwnerItem && ownerTarget ? button(ownerTarget.ownerSupplied ? 'Mark as owner item' : 'Return to billing', () => {
          setOwnerItemBusy(true);
          void onOwnerItem(ownerTarget).then((error) => {
            setOwnerItemBusy(false);
            setMenu((current) => current?.key === row.key ? error ? { ...current, error } : null : current);
            if (!error) setFocusRequest({ key: row.key });
          });
        }, ownerItemBusy) : null}
        {button('Move up', () => { if (up !== undefined) moveRow(row, up); }, moveBlocked || up === undefined)}
        {button('Move down', () => { if (down !== undefined) moveRow(row, down); }, moveBlocked || down === undefined)}
        {button('Move to…', () => setMenu({ ...menu, step: 'destination' }), moveBlocked || !destinations.length)}
        {removable ? button('Remove…', () => setMenu({ ...menu, step: 'remove' })) : null}
      </>}
      {menu.error ? <span className="field-error" role="alert">{menu.error}</span> : null}
    </div>;
  }

  function ownerAdjustmentTarget(row: EditableRow) {
    if (!amountLocked || !onOwnerAdjusted || !drawBook || row.kind === 'category') return null;
    if (row.kind === 'line' && structured.items.some(({ itemId, grouped }) => itemId === row.itemId && grouped)) return null;
    const lineId = row.kind === 'line' ? row.line.lineId : row.grouped ? groupedEstimateRowId(row.itemId)
      : row.lineCount === 1 ? row.lineIds[0] : undefined;
    if (!lineId) return null;
    const action = drawBook.ownerItems?.some((item) => item.lineId === lineId) ? 'return'
      : drawBook.lines.some((line) => line.lineId === lineId) ? 'mark' : null;
    return action ? { lineId, action } as const : null;
  }

  function workingOwnerItem(lineId: string, original = false) {
    if (!amountLocked || !drawBook?.ownerItemAdjustments?.length) return original;
    return Boolean(drawBook.ownerItems?.some((item) => item.lineId === lineId
      || item.children.some((child) => child.lineId === lineId)));
  }

  function menuButton(row: EditableRow, place: 'sheet' | 'pane') {
    if (amountLocked) {
      if (place === 'sheet' && narrow) return null;
      const target = ownerAdjustmentTarget(row);
      if (!target) return null;
      const label = target.action === 'return' ? 'Return to billing' : 'Mark as owner item';
      const onClick = () => setOwnerAdjustment(target);
      return place === 'sheet' ? <RowEndButton row={row.key} className="button button-plain estimate-row-menu"
        aria-label={`${label}: ${rowName(row)}`} title={label} onClick={onClick}>⋯</RowEndButton>
        : <button type="button" className="button" onClick={onClick}>{label}</button>;
    }
    const active = menu?.key === row.key && menu.place === place;
    const onClick = () => {
      setMenu(active ? null : { key: row.key, place, step: 'actions' });
      if (!active) requestAnimationFrame(() => {
        const root = place === 'sheet' ? screen.current : document.querySelector('.helper-pane');
        root?.querySelector<HTMLButtonElement>('.estimate-row-actions button:not([disabled])')?.focus({ preventScroll: true });
      });
    };
    return place === 'sheet' ? <RowEndButton row={row.key} className="button button-plain estimate-row-menu"
      aria-label={`${rowName(row)} row menu`} aria-expanded={active} onClick={onClick}>⋯</RowEndButton>
      : <button type="button" className="button" aria-expanded={active} onClick={onClick}>{onOwnerItem ? 'Item actions' : 'Move or remove'}</button>;
  }

  function openPane(row: EditableRow) {
    const id = row.kind === 'line' ? row.line.lineId : row.key;
    setFocusedId(id);
    setOpenedId(id);
    setDismissedId(null);
  }

  function addLineFor(itemId: string) {
    openItem(itemId, true);
    if (narrow) setOpenedId(null);
    const key = estimateAddKey('line', itemId);
    if (narrowed) setActiveAdd(key);
    setFocusRequest({ key, column: 'item', scroll: true });
  }

  function addItemIn(categoryId: string) {
    setAddPicker(false);
    if (narrow) setOpenedId(null);
    const key = estimateAddKey('item', categoryId);
    if (narrowed) setActiveAdd(key);
    setFocusRequest({ key, column: 'item', scroll: true });
  }

  function moveByKey(event: KeyboardEvent<HTMLElement>) {
    if (amountLocked || !event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    const key = (event.target as HTMLElement).closest<HTMLElement>('.cell-slot')?.dataset.row;
    const row = sheet.find((entry) => entry.key === key);
    if (row?.kind !== 'item' && row?.kind !== 'line') return;
    event.preventDefault();
    event.stopPropagation();
    const before = relativePosition(row, event.key === 'ArrowUp' ? -1 : 1);
    if (before !== undefined) moveRow(row, before);
  }

  function setExpandedItems(requested: ReadonlySet<string>) {
    const next = keepPendingItems(structured, requested, visibleQuantities);
    setOpenItems(next);
    openStore.save(next, itemIds);
  }
  const proposalPending = !amountLocked && Object.keys(proposalFields).length > 0;
  useEffect(() => {
    if (amountLocked) setProposalFields({});
    onPendingChange((current) => {
      const fields = current.sheetFields ?? {};
      const obsolete = Object.keys(fields).filter((key) => key === 'proposal:overview' ? amountLocked
        : key.startsWith('specification:') && (amountLocked || !itemIds.has(key.slice('specification:'.length))));
      return obsolete.length ? { ...current, sheetFields: withoutPendingLines(fields, obsolete) } : current;
    });
  }, [amountLocked, itemIds, onPendingChange]);
  useEffect(() => {
    if (!proposalPending) return;
    setStatusItem({ key: 'proposal', name: 'Proposal', short: 'Not saved', detail: 'Apply or clear the unfinished proposal rows.', tone: 'attention', state: 'unsaved' });
    return () => removeStatusItem('proposal');
  }, [proposalPending]);

  function revertProposal(key: string) {
    setProposalFields((fields) => withoutPendingLines(fields, [key]));
  }

  function setProposalField(key: string, field: ProposalField) {
    setProposalFields((fields) => ({ ...fields, [key]: field }));
  }

  function proposalSaveError(error: unknown) {
    return error instanceof ProposalInputError ? error.message
      : error instanceof EstimateInputError ? 'Enter an amount with up to two decimals.' : 'The proposal row could not be saved.';
  }

  function saveProposal(row: Extract<ProposalSheetRow, { kind: 'proposal-add' | 'proposal-row' }>, field: ProposalField) {
    if (amountLocked) return;
    const id = row.kind === 'proposal-row' ? row.row.id : crypto.randomUUID();
    const recipe = (current: EstimateDraft) => editProposalRow(current, amountLocked, { kind: 'put', list: row.list, id, field });
    if (row.list === 'customer_furnished' && onCustomerFurnishedEdit) {
      // One submission per field until it settles: a second Enter, Add or Save cannot add the row twice.
      if (furnishedSubmissions.current.has(row.key)) return;
      furnishedSubmissions.current.add(row.key);
      const submitted = (current: ProposalField | undefined) => current?.text === field.text && current.amount === field.amount;
      // The field keeps whatever is typed while the edit is read and applied. A saved edit clears the field only when
      // it still holds the submitted text, and a field reverted or left meanwhile is never brought back.
      const settle = (problem: string | null) => setProposalFields((fields) => {
        const current = fields[row.key];
        if (!current) return fields;
        if (problem) return { ...fields, [row.key]: { ...current, error: problem } };
        return submitted(current) ? withoutPendingLines(fields, [row.key]) : fields;
      });
      onCustomerFurnishedEdit(recipe).then(settle, (error: unknown) => settle(proposalSaveError(error)))
        .finally(() => furnishedSubmissions.current.delete(row.key));
      return;
    }
    try {
      onChange(recipe);
      revertProposal(row.key);
    } catch (error) {
      setProposalField(row.key, { ...field, error: proposalSaveError(error) });
    }
  }

  function proposalGridRow(row: ProposalSheetRow): SheetRow {
    const { key, className, label } = row;
    if (row.kind === 'proposal-add') {
      const field = proposalFields[key] ?? { text: '', amount: '' };
      const addLabel = `New ${label.toLowerCase()}`;
      const input = (name: 'text' | 'amount', title: string) => (
        <span className="cell-edit" data-cell-state={field.error ? 'refused' : proposalFields[key] ? 'pending' : 'saved'}>
          <input aria-label={title} placeholder={title} value={field[name]} aria-invalid={Boolean(field.error)}
            inputMode={name === 'amount' ? 'decimal' : 'text'} maxLength={name === 'text' ? maxProposalTextLength : undefined}
            onChange={(event) => {
              const next = { text: field.text, amount: field.amount, [name]: event.target.value };
              if (next.text || next.amount) setProposalField(key, next);
              else revertProposal(key);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== 'Escape') return;
              event.preventDefault();
              if (event.key === 'Enter') saveProposal(row, field);
              else revertProposal(key);
            }} />
        </span>
      );
      const add = <button type="button" className="button proposal-action" aria-label={`Add ${label.toLowerCase()}`}
        onClick={() => saveProposal(row, field)} onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          revertProposal(key);
        }}>Add</button>;
      return {
        key, className: field.error ? `${className} has-cell-message` : className, values: {},
        cells: {
          item: <div className="cell cell-main proposal-item">{input('text', addLabel)}
            {narrow && row.hasCost ? input('amount', 'Amount') : null}
            {field.error ? <CellMessage onRevert={() => revertProposal(key)}>{field.error}</CellMessage> : null}
          </div>,
          quantity: narrow ? <div className="cell cell-side">{add}</div> : undefined,
          cost: !narrow && row.hasCost ? <div className="cell">{input('amount', 'Amount')}</div> : undefined,
          helper: !narrow ? <div className="cell">{add}</div> : undefined,
        },
        fallback: addLabel,
      };
    }
    if (row.kind === 'proposal-schedule') {
      const title = proposal.scheduleTemplateId ? findScheduleTemplate(proposal.scheduleTemplateId)?.name ?? proposal.scheduleTemplateId : 'None';
      const picker = amountLocked ? <span>{title}</span> : (
        <select aria-label={label} value={proposal.scheduleTemplateId ?? ''} onChange={(event) => {
          const id = event.target.value || null;
          onChange((current) => setProposalScheduleTemplate(current, id));
        }}>
          <option value="">None</option>
          {scheduleTemplates.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      );
      return {
        key, className, values: {},
        cells: {
          item: <div className="cell cell-main proposal-item"><span className="row-title">{label}</span>{narrow ? picker : null}</div>,
          cost: !narrow ? <div className="cell proposal-schedule-picker">{picker}</div> : undefined,
        },
        fallback: <>{label} · {title}</>,
      };
    }
    const plans = row.kind === 'proposal-plans';
    const field = proposalFields[key] ?? pending.sheetFields?.[key];
    const title = row.kind === 'proposal-row' ? row.row.text : label;
    const detail = plans ? `${proposal.planDocumentIds.length} of ${documents.length}`
      : row.kind === 'proposal-row' && 'costCents' in row.row ? formatCents(row.row.costCents) : null;
    return {
      key, className, values: {},
      cells: {
        item: <div className="cell cell-main proposal-item">
          <button type="button" className="row-title row-open" onClick={() => {
            setFocusedId(key);
            setOpenedId(key);
            setDismissedId(null);
          }}>{title}</button>
          <span className="row-narrow">{detail ?? label}
            {field && !amountLocked ? ' · Not saved' : ''}</span>
        </div>,
        cost: detail ? <div className={plans ? 'cell' : 'cell cell-money'}>{detail}</div> : undefined,
        helper: field && !amountLocked ? (
          <div className="cell"><span className="cell-flag" data-cell-state={field.error ? 'refused' : 'pending'}>Not saved</span></div>
        ) : undefined,
      },
      fallback: <>{title}{detail ? ` · ${detail}` : ''}</>,
    };
  }

  const titleColumn = narrow ? estimateNarrow.main : 'code';
  const sheetRows: SheetRow[] = sheet.map((row) => {
    const sideValue = estimatePhoneValue(row);
    const totalColumn = narrow && sideValue === 'charge' ? estimateNarrow.side : 'charge';
    if (row.kind === 'add') return addRow(row);
    if (row.kind === 'project-cost' || row.kind === 'proposal-estimate-owner') {
      const total = row.kind === 'project-cost';
      return { key: row.key, className: row.className, values: {}, cells: {
        [total ? titleColumn : 'item']: <div className={total ? 'cell cell-main estimate-total-label' : 'cell cell-main'}><span className="row-title">{row.label}</span></div>,
        [narrow ? estimateNarrow.side : 'cost']: <div className="cell cell-money">{money(row.costCents)}</div>,
      }, fallback: <>{row.label} · {money(row.costCents)}</> };
    }
    if (row.kind === 'category') {
      const editing = !narrow && categoryEditor === row.key;
      const title = row.code ? `${row.code} — ${row.name}` : row.name;
      const errors = fieldMessage(row.key, 'code') || fieldMessage(row.key, 'item');
      const menuOpen = menu?.key === row.key && menu.place === 'sheet';
      return {
        key: row.key, values: {}, rowEnd: !amountLocked && !narrow ? 'helper' : undefined,
        className: `${row.className} estimate-category${errors || menuOpen ? ' has-cell-message' : ''}`,
        editable: editing ? amountLocked ? ['item'] : ['code', 'item'] : [],
        cells: {
          [titleColumn]: editing ? <div className="cell estimate-category-code">{amountLocked ? row.code : editField(row, 'code', `${row.name} code`, row.code)}</div>
            : <div className="cell band-title estimate-category-title">
              <button type="button" className="button button-plain" data-estimate-row-focus=""
                onClick={() => {
                  if (narrow) { openPane(row); return; }
                  setCategoryEditor(row.key);
                  setFocusRequest({ key: row.key, column: amountLocked ? 'item' : 'code' });
                }}>{title}{row.partial && row.totalCents !== null ? ' (partial)' : ''}</button>
              {narrow && !amountLocked ? <button type="button" className="button" onClick={() => addItemIn(row.categoryId)}>Add item</button> : null}
            </div>,
          ...(!narrow ? { item: editing || errors || menuOpen ? <div className="cell cell-main estimate-category-editor"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.defaultPrevented) setCategoryEditor(null);
            }}>
            {editing ? editField(row, 'item', `${row.name} name`, row.name) : null}
            {fieldMessage(row.key, 'code')}{fieldMessage(row.key, 'item')}{rowActions(row, 'sheet')}
          </div> : undefined } : {}),
          [totalColumn]: <div className="cell cell-money estimate-band-total">{money(row.totalCents)}</div>,
          helper: !narrow ? <div className="cell estimate-menu-cell">{menuButton(row, 'sheet')}</div> : undefined,
        },
        fallback: <strong>{title}</strong>,
      };
    }
    if (row.kind === 'band') {
      return {
        key: row.key,
        className: row.className,
        values: {},
        cells: {
          [titleColumn]: <div className="cell band-title">{row.name}</div>,
          [totalColumn]: row.chargeCents === undefined ? undefined : <div className="cell cell-money estimate-band-total">{money(row.chargeCents)}</div>,
        },
        fallback: <strong>{row.name}</strong>,
      };
    }
    if (row.kind === 'item') {
      const { itemId } = row;
      const lineLabel = `${row.lineCount} ${row.lineCount === 1 ? 'line' : 'lines'}`;
      const code = row.code && <span className="estimate-code">{row.code}</span>;
      const total = !row.ownerSupplied && row.pricePending && row.totalCents === null ? <span className="status-text tone-yellow">Price pending</span> : money(row.totalCents);
      const partial = row.pricePending && row.totalCents !== null;
      const status = <span className={row.manualCount ? 'status-text tone-red' : !partial && row.helperLabel === 'Calculated' ? 'visually-hidden' : 'helper-word'}>{partial ? 'Partial' : row.helperLabel}</span>;
      const nameField = editField(row, 'item', `${row.name} name`, row.name);
      const messages = [fieldMessage(row.key, 'code'), fieldMessage(row.key, 'item'), fieldMessage(row.key, 'tax'), rowActions(row, 'sheet')];
      return {
        key: row.key, className: messages.some(Boolean) ? `${row.className} has-cell-message` : row.className, values: {},
        editable: narrow ? [] : amountLocked ? ['item'] : row.lineCount > 0 && !row.ownerSupplied ? ['code', 'item', 'tax'] : ['code', 'item'],
        rowEnd: !narrow && (!amountLocked || ownerAdjustmentTarget(row)) ? 'helper' : undefined,
        cells: {
          code: <div className="cell cell-text estimate-code">{amountLocked ? code : editField(row, 'code', `${row.name} code`, row.code)}</div>,
          item: <div className="cell cell-main">
            <div className="estimate-item-label">
              <RowToggle name={row.name} expanded={row.expanded} fixedOpen={row.forcedOpen} onToggle={(expanded) => openItem(itemId, expanded)} />
              {narrow ? <button type="button" className="row-title row-open" data-estimate-row-focus="" onClick={() => openPane(row)}>{row.name}</button>
                : nameField}
              {row.grouped ? <span className="helper-word estimate-grouped-word">Grouped</span> : null}
              {row.lineIds.length > 0 && row.lineIds.every((lineId) => workingOwnerItem(lineId, row.ownerSupplied)) ? <span className="helper-word estimate-owner-word">Owner item</span> : null}
              {row.allowance ? <span className="helper-word estimate-allowance-word">Allowance</span> : null}
            </div>
            <span className="row-narrow">{narrow && code ? <>{code} · </> : null}{lineLabel}{(partial || row.manualCount > 0) && <> · {status}</>}</span>
            {messages}
          </div>,
          lines: <div className="cell cell-money">{row.lineCount}</div>,
          cost: <div className="cell cell-money">{money(row.costCents)}</div>,
          markup: <div className="cell cell-money">{money(row.markupCents)}</div>,
          tax: row.lineCount > 0 && !row.ownerSupplied ? <div className="cell estimate-tax-cell">
            <EstimateTaxTick row={row.key} label={`Tax for ${row.name} lines`} locked={amountLocked} item
              checked={row.taxableLineCount === 0 ? false : row.taxableLineCount === row.contractorLineIds.length ? true : 'mixed'}
              toggle={() => saveTaxTick(row.key, row.contractorLineIds, row.taxableLineCount !== row.contractorLineIds.length)} />
          </div> : undefined,
          [totalColumn]: <div className="cell cell-money cell-side">{total}</div>,
          helper: <div className="cell estimate-menu-cell">{status}{menuButton(row, 'sheet')}</div>,
        },
        fallback: <><strong>{row.code ? `${row.code} · ` : ''}{row.name}</strong><span>{lineLabel} · {status}</span>{total}</>,
      };
    }
    if (row.kind === 'total') {
      return {
        key: row.key,
        className: row.className,
        values: {},
        cells: {
          [titleColumn]: (
            <div className="cell cell-main estimate-total-label" data-estimate-total={row.totalCents ?? 'unknown'} data-estimate-total-label={row.label}>
              <span className="row-title">{drawBook?.ownerItemAdjustments?.length && amountLocked ? 'Accepted estimate total' : row.label}</span>
              <span className="row-narrow">Cost {row.costCents == null ? '—' : formatCents(row.costCents)}</span>
            </div>
          ),
          cost: <div className="cell cell-money" data-estimate-cost-total={row.costCents ?? 'unknown'}>{money(row.costCents)}</div>,
          markup: <div className="cell cell-money">{money(row.markupCents)}</div>,
          [totalColumn]: <div className="cell cell-money cell-side">{money(row.totalCents)}</div>,
        },
        fallback: <><strong>{row.label}</strong><span className="money">{formatCents(row.totalCents)}</span></>,
      };
    }
    if (row.kind !== 'line') return proposalGridRow(row);
    const line = row.line;
    const field = visibleQuantities[line.lineId] ?? reconcileQuantityField(undefined, line.projection.quantityThousandths);
    const saved = formatQuantity(line.projection.quantityThousandths);
    const nameField = editField(row, 'item', `${line.name} name`, line.name);
    const editMessages = ['item', 'unit', 'unitCost', 'markup', 'tax'].map((column) => fieldMessage(row.key, column));
    const actions = rowActions(row, 'sheet');
    const unitCost = line.unitCostCents === null ? '' : formatCents(line.unitCostCents);
    const markup = lineOwnMarkup(row);
    const effectiveMarkup = formatMarkup(row.defaultMarkupBps);
    // A manual cost typed in the pane and not applied, or refused, shows on its own row too, whichever line the pane
    // is on: the mark on the Helper cell, and the message with Revert under the item name.
    const manualField = visible.manualCostFields[line.lineId] ?? reconcileManualCostField(undefined, manualCostBaseline(line.projection));
    const manualError = manualErrorFor(line);
    const manualText = manualField.text.trim();
    const manualMessage = manualError || (manualCostTextUnapplied(manualField.text, manualField.baseline)
      ? manualText === '' ? 'Manual cost cleared and not applied' : `Manual cost ${manualText} not applied`
      : '');
    return {
      key: row.key,
      // A row showing a refused value's line is taller; the class makes the grid lay the row out again.
      className: field.error || manualMessage || editMessages.some(Boolean) || actions ? `${row.className} has-cell-message` : row.className,
      values: {},
      editable: narrow ? amountLocked ? [] : ['quantity'] : amountLocked ? ['item'] : ['item', 'quantity', 'unit', 'unitCost',
        ...(line.ownerSupplied ? [] : ['markup', 'tax'])],
      rowEnd: !narrow && (!amountLocked || ownerAdjustmentTarget(row)) ? 'helper' : undefined,
      cells: {
        item: (
          <div className="cell cell-main cell-indent" data-line-id={line.lineId}>
            {narrow ? <button type="button" className="row-title row-open" data-estimate-row-focus="" onClick={() => openPane(row)}>{line.name}</button>
              : nameField}
            {workingOwnerItem(line.lineId, line.ownerSupplied) ? <span className="helper-word estimate-owner-word">Owner item</span> : null}
            <span className="row-narrow">{manualMessage
              ? <span className="cell-flag" data-cell-state={manualError ? 'refused' : 'pending'}><HelperWord overridden={row.overridden} manualLabel="Manual" /></span>
              : <HelperWord overridden={row.overridden} manualLabel="Manual" />} · {line.unit} · {money(line.projection.totalCents, line.projection.chargeStatus)}</span>
            {field.error ? <TypedRevertMessage target={{ field: 'quantity', lineId: line.lineId, text: field.text, applied: saved, message: field.error }}
              onRevert={(expected) => revertQuantity(line.lineId, expected)}>{field.error}</TypedRevertMessage> : null}
            {manualMessage && manualCostTextUnapplied(manualField.text, manualField.baseline)
              ? <TypedRevertMessage target={{ field: 'manual_cost', lineId: line.lineId, text: manualField.text, applied: manualField.baseline, message: manualMessage }}
                onRevert={(expected) => revertManual(line, expected)}>{manualMessage}</TypedRevertMessage>
              : manualMessage && manualErrorEntry(line) ? <RefusalRevertMessage
                target={{ field: 'manual_cost_refusal', lineId: line.lineId, text: manualField.text, applied: manualField.baseline, message: manualMessage, shown: manualErrorEntry(line)!.shown }}
                onRevert={() => revertManual(line)} onDismiss={(shown) => dismissManualError(line.lineId, shown)}
                rendered={() => renderedManualError(line.lineId)}>{manualMessage}</RefusalRevertMessage>
              : manualMessage ? <CellMessage onRevert={() => revertManual(line)}>{manualMessage}</CellMessage> : null}
            {editMessages}{actions}
          </div>
        ),
        [narrow && sideValue === 'quantity' ? estimateNarrow.side : 'quantity']: (
          <div className="cell cell-money cell-side">
            {amountLocked ? <span>{saved || '—'}</span> : quantityInput(row)}
          </div>
        ),
        unit: <div className="cell cell-text">{amountLocked ? line.unit : editField(row, 'unit', `${line.name} unit`, line.unit)}</div>,
        unitCost: <div className="cell cell-money">{amountLocked ? money(line.unitCostCents) : editField(row, 'unitCost', `${line.name} unit cost`, unitCost)}</div>,
        cost: <div className="cell cell-money">{money(line.projection.usedCostCents)}</div>,
        markup: line.ownerSupplied ? undefined : <div className="cell cell-money">{amountLocked
          ? <span className={markup === '' ? 'helper-word' : undefined}>{markup || effectiveMarkup}</span>
          : editField(row, 'markup', `${line.name} markup`, markup, effectiveMarkup)}</div>,
        tax: line.ownerSupplied ? undefined : <div className="cell estimate-tax-cell"><EstimateTaxTick row={row.key} label={`${line.name} Tax`} checked={line.taxable}
          locked={amountLocked} toggle={() => saveTaxTick(row.key, [line.lineId], !line.taxable)} /></div>,
        charge: <div className="cell cell-money">{money(line.projection.totalCents, line.projection.chargeStatus)}</div>,
        helper: (
          <div className="cell estimate-menu-cell">
            {manualMessage
              ? <span className="cell-flag" data-cell-state={manualError ? 'refused' : 'pending'}><HelperWord overridden={row.overridden} manualLabel="Manual" quiet /></span>
              : <HelperWord overridden={row.overridden} manualLabel="Manual" quiet />}
            {menuButton(row, 'sheet')}
          </div>
        ),
      },
      fallback: (
        <>
          <span>{line.name}</span>
          <span className="money">{field.text || '—'} {line.unit}</span>
          <span className="money">{formatCents(line.projection.totalCents)}</span>
        </>
      ),
    };
  });

  // The pane follows the focused row on a wide screen. On a phone, the title opens it.
  const paneId = narrow ? openedId : focusedId;
  const paneLine = paneId && paneId !== dismissedId ? sheet.find((row): row is Extract<EditableRow, { kind: 'line' }> => row.kind === 'line' && row.line.lineId === paneId) : undefined;
  const paneItem = paneId !== dismissedId ? sheet.find((row): row is Extract<EditableRow, { kind: 'item' }> => row.kind === 'item' && row.key === paneId) : undefined;
  const paneDrawLines = paneItem && drawBook ? drawBook.lines.filter((line) =>
    line.itemId === paneItem.itemId || paneItem.lineIds.includes(line.lineId)) : [];
  const showGrouping = drawBook?.pricing !== 'cost_plus' && !paneDrawLines.some((line) => line.pricing === 'cost_plus');
  const paneItemBilled = paneItem && drawBook?.draws.some((draw) => draw.entries.some((entry) => entry.currentCents > 0
    && (paneItem.lineIds.includes(entry.lineId) || paneDrawLines.some((line) => line.lineId === entry.lineId))));
  const paneCategory = narrow && paneId !== dismissedId ? sheet.find((row): row is Extract<EditableRow, { kind: 'category' }> => row.kind === 'category' && row.key === paneId) : undefined;
  const paneProposal = paneId !== dismissedId ? sheet.find((row) => row.key === paneId
    && (row.kind === 'proposal-row' || row.kind === 'proposal-plans' || row.kind === 'proposal-overview')) : undefined;

  function proposalDetailField(key: string, label: string, saved: string | null | undefined, apply: (text: string | null) => void) {
    const field = pending.sheetFields?.[key];
    const text = field?.text ?? saved ?? '';
    return <div>
      <label className="helper-field">{label}
        <textarea rows={3} maxLength={maxProposalDetailLength} value={amountLocked ? saved ?? '' : text}
          readOnly={amountLocked} aria-invalid={Boolean(field?.error)}
          onChange={(event) => {
            const next = event.target.value;
            setField(key, next === (saved ?? '') ? undefined : { text: next });
          }} />
      </label>
      {!amountLocked && field ? <div className="helper-actions">
        <button type="button" className="button" onClick={() => {
          try {
            apply(text.trim() || null);
            setField(key);
          } catch (error) {
            setField(key, { ...field, error: error instanceof ProposalInputError ? error.message : estimateEditMessage(error) });
          }
        }}>Save</button>
        <button type="button" className="button" onClick={() => setField(key)}>Revert</button>
      </div> : null}
      {field?.error && !amountLocked ? <p className="field-error" role="alert">{field.error}</p> : null}
    </div>;
  }

  function paneField(row: EditableRow, column: EditColumn, label: string, saved: string, fallback?: string) {
    return <div>
      <label className="helper-field">{label}{editField(row, column, `${rowName(row)} ${label.toLowerCase()}`, saved, fallback, column === 'item')}</label>
      {fieldMessage(row.key, column)}
    </div>;
  }

  const ownerAmounts = drawBook?.ownerItemAdjustments?.length ? ownerContractAmounts(drawBook) : null;
  return (
    <section className="estimate-screen" ref={screen} onKeyDownCapture={moveByKey}>
      {ownerAmounts && <OwnerContractFacts amounts={ownerAmounts} projectCost={acceptedProjectCostCents !== undefined
        ? acceptedProjectCostCents : estimateProjectCost(estimateRows(template, draft), structured).cents} />}
      {ownerAdjustment && drawBook && onOwnerAdjusted && <OwnerItemReview jobId={drawBook.jobId} {...ownerAdjustment}
        onSaved={onOwnerAdjusted} onClose={() => setOwnerAdjustment(null)} />}
      <SheetGrid
        table="estimate"
        label="Estimate lines"
        columns={narrow ? estimatePhoneColumns : estimateColumns}
        narrow={estimateNarrow}
        rows={sheetRows}
        rowNoun="lines"
        empty="This estimate has no lines."
        toolbarActions={<>
          <SheetFilter label="Filter items" value={filter} onChange={setFilter} />
          <SheetChoices narrow={narrow}>
            <EstimateSortMenu sort={sort} onChange={setSort} />
            <SheetChoice label="Show" value={show} options={estimateShowOptions} onChange={setShow} />
          </SheetChoices>
          <SheetCount shown={shownItems} total={structured.items.length} noun="items" />
          <button type="button" className="button" onClick={() => setExpandedItems(itemIds)}>Open all</button>
          <button type="button" className="button" onClick={() => setExpandedItems(new Set())}>Close all</button>
          {!amountLocked ? <div className="estimate-add-picker" onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); setAddPicker(false); }
          }}>
            <button ref={addButton} type="button" className="button" aria-expanded={addPicker} disabled={!structured.categories.length}
              onClick={() => setAddPicker(!addPicker)}>Add item</button>
            {addPicker ? <div className="estimate-category-picker" role="group" aria-label="Choose a category">
              {structured.categories.map(({ categoryId, name }) => <button key={categoryId} className="button" type="button" onClick={() => addItemIn(categoryId)}>{name}</button>)}
            </div> : null}
          </div> : null}
          {sorted ? <span className="sheet-bar-status" role="status">Sorted by {sort.by}. Choose Contract order to move items.</span> : null}
        </>}
        onFocusRow={(key) => {
          const id = key ? lineIdOfKey(key) ?? key : null;
          if (id !== focusedId) setDismissedId(null);
          setFocusedId(id);
          if (id === null) setOpenedId(null);
          if (key !== categoryEditor) setCategoryEditor(null);
        }}
        onEscape={(key) => {
          if (categoryEditor === key) {
            setCategoryEditor(null);
            setFocusRequest({ key });
          } else setDismissedId(lineIdOfKey(key) ?? key);
        }}
      />
      <HelperPane
        open={Boolean(paneLine || paneItem || paneCategory || paneProposal)}
        rowKey={paneLine?.key ?? paneItem?.key}
        firstFigure={paneLine ? 'unitCost' : 'cost'}
        keepFocusedEditorVisible
        title={<span className="estimate-helper-title">{paneLine ? 'Line' : paneItem ? 'Item' : paneCategory ? 'Category'
          : paneProposal?.kind === 'proposal-overview' ? 'Project overview'
          : paneProposal?.kind === 'proposal-row' ? paneProposal.row.text : 'Plans'}</span>}
        onClose={() => {
          setDismissedId(paneId);
          setOpenedId(null);
          setMenu(null);
          // Back to the line's quantity, so the keyboard carries on down the column.
          const quantity = paneLine ? screen.current?.querySelector<HTMLInputElement>(`.cell-slot[data-row="${CSS.escape(paneLine.key)}"][data-column="quantity"] [data-cell-input]`) : null;
          if (quantity?.isConnected && !narrow) quantity.focus();
        }}
      >
        {paneLine ? (
          <EstimateHelper
            key={paneLine.line.lineId}
            row={paneLine.line}
            amountLocked={amountLocked}
            fields={<>
              {paneField(paneLine, 'item', 'Line name', paneLine.line.name)}
              {!amountLocked ? <>
                <label className="helper-field" data-estimate-pane-quantity="">Qty{quantityInput(paneLine)}</label>
                {visibleQuantities[paneLine.line.lineId]?.error ? <TypedRevertMessage target={{
                  field: 'quantity', lineId: paneLine.line.lineId, text: visibleQuantities[paneLine.line.lineId]!.text,
                  applied: formatQuantity(paneLine.line.projection.quantityThousandths), message: visibleQuantities[paneLine.line.lineId]!.error,
                }} onRevert={(expected) => revertQuantity(paneLine.line.lineId, expected)}>
                  {visibleQuantities[paneLine.line.lineId]?.error}
                </TypedRevertMessage> : null}
                {paneField(paneLine, 'unit', 'Unit', paneLine.line.unit)}
                {paneField(paneLine, 'unitCost', 'Unit cost', paneLine.line.unitCostCents === null ? '' : formatCents(paneLine.line.unitCostCents))}
                {!paneLine.line.ownerSupplied && <>
                  {paneField(paneLine, 'markup', 'Markup', lineOwnMarkup(paneLine), formatMarkup(paneLine.defaultMarkupBps))}
                  <button type="button" className="button" aria-pressed={lineOwnMarkup(paneLine) === ''} onClick={() => {
                    const key = fieldKey(paneLine.key, 'markup');
                    try {
                      if (lineOwnMarkup(paneLine) !== '') saveEdit(fieldEdit(paneLine, 'markup', ''));
                      setField(key);
                    } catch (error) { setField(key, { text: '', error: estimateEditMessage(error) }); }
                  }}>Follow the default</button>
                </>}
              </> : null}
              {narrow && !paneLine.line.ownerSupplied && <><label className="helper-field estimate-tax-panel">Tax
                <EstimateTaxTick label="Tax" checked={paneLine.line.taxable} locked={amountLocked}
                  toggle={() => saveTaxTick(paneLine.key, [paneLine.line.lineId], !paneLine.line.taxable)} />
              </label>{fieldMessage(paneLine.key, 'tax')}</>}
            </>}
            actions={<>{menuButton(paneLine, 'pane')}{rowActions(paneLine, 'pane')}</>}
            manualField={visible.manualCostFields[paneLine.line.lineId] ?? reconcileManualCostField(undefined, manualCostBaseline(paneLine.line.projection))}
            manualError={manualErrorFor(paneLine.line)}
            onManualError={(message) => setManualError(paneLine.line, message)}
            onManual={applyManual}
            onManualText={changeManualText}
            onReconnect={reconnectLine}
          />
        ) : paneItem ? (
          <div className="estimate-helper">
            {amountLocked ? <dl className="helper-rows"><div><dt>Code</dt><dd>{paneItem.code || '—'}</dd></div></dl>
              : paneField(paneItem, 'code', 'Code', paneItem.code)}
            {paneField(paneItem, 'item', 'Item name', paneItem.name)}
            {proposalDetailField(`specification:${paneItem.itemId}`, 'Item specification', paneItem.specification,
              (specification) => saveEdit({ kind: 'putItem', entry: { itemId: paneItem.itemId, specification } }))}
            {showGrouping ? <label className="helper-check" title={paneItemBilled ? `${paneItem.name} already has Draw billing.` : undefined}>
              <input type="checkbox" checked={paneItem.grouped ?? false} disabled={amountLocked || paneItemBilled}
                onChange={(event) => {
                  const key = fieldKey(paneItem.key, 'grouped');
                  try {
                    saveEdit({ kind: 'putItem', entry: { itemId: paneItem.itemId, grouped: event.target.checked } });
                    if (pending.sheetFields?.[key]) setField(key);
                  } catch (error) {
                    setField(key, { text: '', error: estimateEditMessage(error) });
                  }
                }} />
              Grouped
            </label> : null}
            {fieldMessage(paneItem.key, 'grouped')}
            <label className="helper-check">
              <input type="checkbox" checked={paneItem.allowance ?? false} disabled={amountLocked}
                onChange={(event) => {
                  const key = fieldKey(paneItem.key, 'allowance');
                  try {
                    saveEdit({ kind: 'putItem', entry: { itemId: paneItem.itemId, allowance: event.target.checked } });
                    if (pending.sheetFields?.[key]) setField(key);
                  } catch (error) {
                    setField(key, { text: '', error: estimateEditMessage(error) });
                  }
                }} />
              Allowance
            </label>
            {fieldMessage(paneItem.key, 'allowance')}
            <dl className="helper-rows">
              <div><dt>Lines</dt><dd>{paneItem.lineCount}</dd></div>
              <div><dt>My cost</dt><dd>{money(paneItem.costCents)}</dd></div>
              <div><dt>Markup</dt><dd>{money(paneItem.markupCents)}</dd></div>
              <div><dt>Price</dt><dd>{money(paneItem.afterMarkupCents)}</dd></div>
              <div><dt>Tax</dt><dd>{money(paneItem.taxCents)}</dd></div>
              <div><dt>{paneItem.pricePending && paneItem.totalCents !== null ? 'Partial total' : 'Total'}</dt>
                <dd>{paneItem.pricePending && paneItem.totalCents === null ? 'Price pending' : money(paneItem.totalCents)}</dd></div>
            </dl>
            {!amountLocked ? <div className="helper-actions">
              <button type="button" className="button" onClick={() => addLineFor(paneItem.itemId)}>Add line</button>
              {menuButton(paneItem, 'pane')}
            </div> : null}
            {rowActions(paneItem, 'pane')}
          </div>
        ) : paneCategory ? (
          <div className="estimate-helper">
            {!amountLocked ? paneField(paneCategory, 'code', 'Code', paneCategory.code) : null}
            {paneField(paneCategory, 'item', 'Category name', paneCategory.name)}
            {!amountLocked ? <div className="helper-actions">
              <button type="button" className="button" onClick={() => addItemIn(paneCategory.categoryId)}>Add item</button>
              {menuButton(paneCategory, 'pane')}
            </div> : null}
            {rowActions(paneCategory, 'pane')}
          </div>
        ) : paneProposal?.kind === 'proposal-overview' ? (
          <div className="estimate-helper">{proposalDetailField(paneProposal.key, paneProposal.label, proposal.overview,
            (overview) => onChange((current) => setProposalOverview(current, overview)))}</div>
        ) : paneProposal?.kind === 'proposal-row' ? (
          <ProposalPane key={paneProposal.key} row={paneProposal} locked={amountLocked}
            field={proposalFields[paneProposal.key]} onField={(field) => setProposalField(paneProposal.key, field)}
            onSave={(field) => saveProposal(paneProposal, field)} onRevert={() => revertProposal(paneProposal.key)}
            onRemove={() => {
              onChange((current) => editProposalRow(current, amountLocked, { kind: 'remove', list: paneProposal.list, id: paneProposal.row.id }));
              revertProposal(paneProposal.key);
              setOpenedId(null);
            }} />
        ) : paneProposal?.kind === 'proposal-plans' ? (
          <ProposalPlans documents={documents} selected={proposal.planDocumentIds} locked={amountLocked} onToggle={(id, checked) => {
            if (amountLocked) return;
            onChange((current) => {
              const selected = proposalContent(current).planDocumentIds;
              const next = checked ? [...new Set([...selected, id])] : selected.filter((item) => item !== id);
              return setProposalPlans(current, next, new Set(documents.map((document) => document.id)));
            });
          }} />
        ) : null}
      </HelperPane>
    </section>
  );
}

function EstimateHelper({
  row,
  amountLocked,
  fields,
  actions,
  manualField,
  manualError,
  onManualError,
  onManual,
  onManualText,
  onReconnect,
}: {
  row: LineTableRow;
  amountLocked: boolean;
  fields: ReactNode;
  actions: ReactNode;
  manualField: ManualCostField;
  manualError: string;
  onManualError: (message: string) => void;
  onManual: (lineId: string, raw: string) => void;
  onManualText: (lineId: string, text: string, baseline: number | null) => void;
  onReconnect: (lineId: string) => void;
}) {
  const setManualError = onManualError;
  const overridden = row.projection.link === 'overridden';
  const manualText = manualField.text;
  const baseline = manualField.baseline;
  const unapplied = manualCostTextUnapplied(manualText, baseline);
  function commit() {
    try {
      onManual(row.lineId, manualText);
      if (manualText.trim() === '') setManualError('Enter a cost, including 0, to override the calculation.');
      else setManualError('');
    } catch (error) {
      setManualError(error instanceof EstimateInputError && error.code === 'amount_out_of_range'
        ? 'That amount is outside the range this estimate can store. The draft was not changed.'
        : error instanceof EstimateInputError ? 'Enter a dollar amount with up to two decimals.' : 'The manual cost was not applied.');
    }
  }

  function reconnectClick() {
    try {
      onReconnect(row.lineId);
      setManualError('');
    } catch (error) {
      setManualError(error instanceof EstimateInputError && error.code === 'amount_out_of_range'
        ? 'The calculated cost is outside the range this estimate can store. The line keeps its manual cost.'
        : 'The line was not reconnected.');
    }
  }

  return (
    <div className="estimate-helper" data-helper-for={row.lineId} data-link={row.projection.link}>
      {fields}
      <p className="helper-status"><HelperWord overridden={overridden} /></p>
      <p className="calculation" data-markup-step="">{calculationText(row)}</p>
      <dl className="helper-rows">
        <div>
          <dt>Calculated cost</dt>
          <dd>{formatCents(row.projection.proposedCostCents)}</dd>
        </div>
        <div>
          <dt>Cost used</dt>
          <dd>{formatCents(row.projection.usedCostCents)}</dd>
        </div>
        <div>
          <dt>Price</dt>
          <dd>{row.projection.chargeStatus === 'out_of_range' ? 'Out of range' : formatCents(row.projection.chargeBeforeTaxCents)}</dd>
        </div>
        <div><dt>Tax</dt><dd>{formatCents(row.projection.taxCents)}</dd></div>
        <div><dt>Total</dt><dd>{money(row.projection.totalCents, row.projection.chargeStatus)}</dd></div>
      </dl>
      <details className="helper-detail">
        <summary>Detail</summary>
        <p className="line-note" data-rounding-rule="">Rounded to nearest cent</p>
        <p className="line-note">{row.note}</p>
      </details>
      {!amountLocked ? <>
      <label className="helper-field">
        Manual cost
        <input
          aria-label={`${row.name} manual cost`}
          inputMode="decimal"
          value={manualText}
          onChange={(event) => {
            setManualError('');
            onManualText(row.lineId, event.target.value, baseline);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            commit();
          }}
        />
      </label>
      {unapplied && !manualError ? <p className="field-pending" role="status">Not applied yet.</p> : null}
      <div className="helper-actions">
        <button type="button" className="button" onClick={commit}>Use manual cost</button>
        <button type="button" className="button" onClick={reconnectClick} disabled={!overridden}>
          Reconnect
        </button>
      </div>
      {manualError ? <p className="field-error" role="alert">{manualError}</p> : null}
      {actions}
      </> : null}
    </div>
  );
}
