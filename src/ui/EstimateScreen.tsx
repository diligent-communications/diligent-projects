import { useEffect, useMemo, useRef, useState } from 'react';
import templateData from '../estimate/template.json';
import {
  calculationText,
  estimateRows,
  EstimateInputError,
  formatCents,
  formatMarkup,
  freezeTemplate,
  maxEstimateLineNameLength,
  manualCostBaseline,
  manualCostTextUnapplied,
  parseManualCostCents,
  readEstimateDraft,
  reconnect,
  renameEstimateLine,
  setManualCost,
  setQuantity,
  type EstimateDraft,
  type EstimateTemplate,
  type LineTableRow,
} from '../estimate/model';
import { commitQuantityText, pendingQuantityCommits, quantityEditUnresolved, quantityFieldAfterTyping, reconcileManualCostField, reconcileQuantityField, refusedQuantityField, savePendingQuantities, visiblePendingEdits, withoutPendingLines, type PendingQuantitySave, type ManualCostField, type PendingEstimateEdits, type QuantityField } from '../estimate/quantity-input';
import { CellInput, CellMessage } from '../grid/cells';
import { openRowsStore } from '../grid/open-rows';
import { RowToggle } from '../grid/RowToggle';
import { SheetBar } from '../grid/SheetBar';
import { SheetGrid, useNarrowScreen, type SheetRow } from '../grid/SheetGrid';
import { HelperPane } from '../shell/HelperPane';
import { removeStatusItem, setStatusItem } from '../shell/status';
import { maxProposalTextLength, proposalContent, ProposalInputError, setProposalPlans, setProposalScheduleTemplate } from '../estimate/proposal';
import { findScheduleTemplate, scheduleTemplates } from '../schedule/templates';
import type { JobDocument } from '../jobs/revision';
import { editProposalRow, estimateColumns, estimateNarrow, estimatePhoneColumns, estimatePhoneValue, estimateSheetRows, keepPendingItems, lineIdOfKey, lineKey, type ProposalField, type ProposalSheetRow } from './estimate-sheet';
import { ProposalPane, ProposalPlans } from './ProposalPane';

const template = freezeTemplate(templateData as EstimateTemplate);

function money(cents: number | null, status?: string) {
  if (status === 'out_of_range') return <span>Out of range</span>;
  if (cents == null) return <span className="money-missing">—</span>;
  return <span>{formatCents(cents)}</span>;
}

/** The Helper column's one word, and the pane's: Calculated, or Manual cost in the red tone. */
function HelperWord({ overridden, manualLabel = 'Manual cost' }: { overridden: boolean; manualLabel?: string }) {
  return overridden ? <span className="status-word tone-red">{manualLabel}</span> : <span className="helper-word">Calculated</span>;
}

export function EstimateScreen({
  draft,
  amountLocked = false,
  onChange,
  pending,
  onPendingChange,
  documents,
}: {
  draft: EstimateDraft;
  amountLocked?: boolean;
  onChange: (recipe: (draft: EstimateDraft) => EstimateDraft) => void;
  /** Typed quantity and manual cost text not yet in the draft. The job screen holds it so it survives switching screens. */
  pending: PendingEstimateEdits;
  onPendingChange: (recipe: (pending: PendingEstimateEdits) => PendingEstimateEdits) => void;
  documents: readonly JobDocument[];
}) {
  const narrow = useNarrowScreen();
  // The line whose row has focus (a wide screen's pane follows it), and on a phone the line opened by a tap.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [openedId, setOpenedId] = useState<string | null>(null);
  // Escape closed the pane on this line; it opens again when another line takes focus.
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const [proposalFields, setProposalFields] = useState<Record<string, ProposalField>>({});
  // Why a manual cost was refused, per line, against the manual cost and link it was refused over. It stays on the
  // line's row whichever line the pane is on, until that line's manual cost or link changes.
  const [manualErrors, setManualErrors] = useState<Record<string, { message: string; baseline: number | null; link: string }>>({});
  const setQuantityFields = (recipe: (fields: Record<string, QuantityField>) => Record<string, QuantityField>) => {
    onPendingChange((current) => ({ ...current, quantityFields: recipe(current.quantityFields) }));
  };
  const rows = useMemo(() => estimateRows(template, draft), [draft]);
  const structured = useMemo(() => readEstimateDraft(draft, template), [draft]);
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
    setManualErrors((current) => {
      const next = { ...current };
      if (message) next[row.lineId] = { message, baseline: manualCostBaseline(row.projection), link: row.projection.link };
      else delete next[row.lineId];
      return next;
    });
  }

  function manualErrorFor(row: LineTableRow): string {
    const entry = manualErrors[row.lineId];
    return entry && entry.baseline === manualCostBaseline(row.projection) && entry.link === row.projection.link ? entry.message : '';
  }

  function revertManual(row: LineTableRow) {
    dropManualText(row.lineId);
    setManualError(row, '');
  }

  function changeManualText(lineId: string, text: string, baseline: number | null) {
    onPendingChange((current) => ({ ...current, manualCostFields: { ...current.manualCostFields, [lineId]: { text, baseline } } }));
  }

  function lineQuantity(lineId: string) {
    const committed = rows.find((row) => row.kind === 'line' && row.lineId === lineId);
    return committed && committed.kind === 'line' ? committed.projection.quantity : null;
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
    if (next.quantity === currentQuantity) {
      setQuantityFields((fields) => withoutPendingLines(fields, [lineId]));
      return;
    }
    try {
      onChange((current) => setQuantity(current, lineId, next.quantity));
      setQuantityFields((fields) => withoutPendingLines(fields, [lineId]));
    } catch (error) {
      setQuantityFields((fields) => ({ ...fields, [lineId]: refusedQuantityField(currentQuantity, raw, error) }));
      return false;
    }
  }

  function revertQuantity(lineId: string) {
    setQuantityFields((fields) => withoutPendingLines(fields, [lineId]));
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
  const sheet = useMemo(() => estimateSheetRows(rows, structured, { open: expandedItems, locked: amountLocked }), [rows, structured, expandedItems, amountLocked]);

  function setExpandedItems(requested: ReadonlySet<string>) {
    const next = keepPendingItems(structured, requested, visibleQuantities);
    setOpenItems(next);
    openStore.save(next, itemIds);
  }
  const proposalPending = !amountLocked && Object.keys(proposalFields).length > 0;
  useEffect(() => {
    if (amountLocked) setProposalFields({});
  }, [amountLocked]);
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

  function saveProposal(row: Extract<ProposalSheetRow, { kind: 'proposal-add' | 'proposal-row' }>, field: ProposalField) {
    if (amountLocked) return;
    try {
      const id = row.kind === 'proposal-row' ? row.row.id : crypto.randomUUID();
      onChange((current) => editProposalRow(current, amountLocked, { kind: 'put', list: row.list, id, field }));
      revertProposal(row.key);
    } catch (error) {
      setProposalField(row.key, { ...field, error: error instanceof ProposalInputError ? error.message
        : error instanceof EstimateInputError ? 'Enter an amount with up to two decimals.' : 'The proposal row could not be saved.' });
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
            {proposalFields[key] && !amountLocked ? ' · Not saved' : ''}</span>
        </div>,
        cost: detail ? <div className={plans ? 'cell' : 'cell cell-money'}>{detail}</div> : undefined,
        helper: proposalFields[key] && !amountLocked ? (
          <div className="cell"><span className="cell-flag" data-cell-state={proposalFields[key].error ? 'refused' : 'pending'}>Not saved</span></div>
        ) : undefined,
      },
      fallback: <>{title}{detail ? ` · ${detail}` : ''}</>,
    };
  }

  const titleColumn = narrow ? estimateNarrow.main : 'code';
  const sheetRows: SheetRow[] = sheet.map((row) => {
    const sideValue = estimatePhoneValue(row);
    const totalColumn = narrow && sideValue === 'charge' ? estimateNarrow.side : 'charge';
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
      const total = row.pricePending ? <span className="status-text tone-yellow">Price pending</span> : money(row.chargeCents);
      const status = <span className={row.manualCount ? 'status-text tone-red' : 'helper-word'}>{row.helperLabel}</span>;
      function toggle(expanded: boolean) {
        const next = new Set(expandedItems);
        if (expanded) next.add(itemId);
        else next.delete(itemId);
        setExpandedItems(next);
      }
      return {
        key: row.key, className: row.className, values: {},
        cells: {
          code: <div className="cell cell-text">{code}</div>,
          item: <div className="cell cell-main">
            <div className="estimate-item-label">
              {narrow ? code : null}
              <RowToggle name={row.name} expanded={row.expanded} onToggle={toggle} />
            </div>
            <span className="row-narrow">{lineLabel}{row.manualCount > 0 && <> · {status}</>}</span>
          </div>,
          lines: <div className="cell cell-money">{row.lineCount}</div>,
          cost: <div className="cell cell-money">{money(row.costCents)}</div>,
          markup: <div className="cell cell-money">{money(row.markupCents)}</div>,
          [totalColumn]: <div className="cell cell-money cell-side">{total}</div>,
          helper: <div className="cell">{status}</div>,
        },
        fallback: <><strong>{row.code ? `${row.code} · ` : ''}{row.name}</strong><span>{lineLabel} · {row.helperLabel}</span>{total}</>,
      };
    }
    if (row.kind === 'total') {
      return {
        key: row.key,
        className: row.className,
        values: {},
        cells: {
          [titleColumn]: (
            <div className="cell cell-main estimate-total-label" data-estimate-total={row.chargeCents ?? 'unknown'} data-estimate-total-label={row.label}>
              <span className="row-title" title={row.label}>{row.label}</span>
              <span className="row-narrow">Cost {row.costCents == null ? '—' : formatCents(row.costCents)}</span>
            </div>
          ),
          cost: <div className="cell cell-money" data-estimate-cost-total={row.costCents ?? 'unknown'}>{money(row.costCents)}</div>,
          markup: <div className="cell cell-money">{money(row.markupCents)}</div>,
          [totalColumn]: <div className="cell cell-money cell-side">{money(row.chargeCents)}</div>,
        },
        fallback: <><strong>{row.label}</strong><span className="money">{row.chargeCents == null ? '—' : formatCents(row.chargeCents)}</span></>,
      };
    }
    if (row.kind !== 'line') return proposalGridRow(row);
    const line = row.line;
    const field = visibleQuantities[line.lineId] ?? reconcileQuantityField(undefined, line.projection.quantity);
    const saved = line.projection.quantity == null ? '' : String(line.projection.quantity);
    const state = field.error ? 'refused' : quantityEditUnresolved(field) ? 'pending' : 'saved';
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
      className: field.error || manualMessage ? `${row.className} has-cell-message` : row.className,
      values: {},
      editable: amountLocked ? [] : ['quantity'],
      cells: {
        item: (
          <div className="cell cell-main cell-indent" data-line-id={line.lineId}>
            <button type="button" className="row-title row-open" onClick={() => {
              setFocusedId(line.lineId);
              setOpenedId(line.lineId);
              setDismissedId(null);
            }}>{line.name}</button>
            <span className="row-narrow">{manualMessage
              ? <span className="cell-flag" data-cell-state={manualError ? 'refused' : 'pending'}><HelperWord overridden={row.overridden} manualLabel="Manual" /></span>
              : <HelperWord overridden={row.overridden} manualLabel="Manual" />} · {line.unit} · {line.projection.chargeStatus === 'out_of_range' ? 'Out of range' : formatCents(line.projection.chargeBeforeTaxCents)}</span>
            {field.error ? <CellMessage onRevert={() => revertQuantity(line.lineId)}>{field.error}</CellMessage> : null}
            {manualMessage ? <CellMessage onRevert={() => revertManual(line)}>{manualMessage}</CellMessage> : null}
          </div>
        ),
        [narrow && sideValue === 'quantity' ? estimateNarrow.side : 'quantity']: (
          <div className="cell cell-money cell-side">
            {amountLocked ? <span>{saved || '—'}</span> : <CellInput
              row={row.key}
              column="quantity"
              label={`${line.name} quantity`}
              inputMode="numeric"
              text={field.text}
              saved={saved}
              state={state}
              onText={(text) => changeQuantity(line.lineId, text)}
              onCommit={(text) => commitQuantity(line.lineId, text)}
              onRevert={() => revertQuantity(line.lineId)}
            />}
          </div>
        ),
        unit: <div className="cell cell-text"><span>{line.unit}</span></div>,
        unitCost: <div className="cell cell-money">{money(line.unitCostCents)}</div>,
        cost: <div className="cell cell-money">{money(line.projection.usedCostCents)}</div>,
        markup: <div className="cell cell-money">{formatMarkup(line.markupBps)}</div>,
        charge: <div className="cell cell-money">{money(line.projection.chargeBeforeTaxCents, line.projection.chargeStatus)}</div>,
        helper: (
          <div className="cell">
            {manualMessage
              ? <span className="cell-flag" data-cell-state={manualError ? 'refused' : 'pending'}><HelperWord overridden={row.overridden} manualLabel="Manual" /></span>
              : <HelperWord overridden={row.overridden} manualLabel="Manual" />}
          </div>
        ),
      },
      fallback: (
        <>
          <span>{line.name}</span>
          <span className="money">{field.text || '—'} {line.unit}</span>
          <span className="money">{line.projection.chargeBeforeTaxCents == null ? '—' : formatCents(line.projection.chargeBeforeTaxCents)}</span>
        </>
      ),
    };
  });

  // The pane follows the focused line on a wide screen; on a phone it opens when a line is tapped.
  const paneId = narrow ? openedId : focusedId;
  const paneLine = paneId && paneId !== dismissedId ? rows.find((one): one is LineTableRow => one.kind === 'line' && one.lineId === paneId) ?? null : null;
  const paneProposal = paneId !== dismissedId ? sheet.find((row) => row.key === paneId && (row.kind === 'proposal-row' || row.kind === 'proposal-plans')) : undefined;

  return (
    <section className="estimate-screen">
      <SheetBar>
        <button type="button" className="button" onClick={() => setExpandedItems(itemIds)}>Open all</button>
        <button type="button" className="button" onClick={() => setExpandedItems(new Set())}>Close all</button>
      </SheetBar>
      <SheetGrid
        table="estimate"
        label="Estimate lines"
        columns={narrow ? estimatePhoneColumns : estimateColumns}
        narrow={estimateNarrow}
        rows={sheetRows}
        rowNoun="lines"
        empty="This estimate has no lines."
        onFocusRow={(key) => {
          if (key?.startsWith('item:')) return;
          const id = key ? lineIdOfKey(key) ?? key : null;
          if (id !== focusedId) setDismissedId(null);
          setFocusedId(id);
          if (id === null) setOpenedId(null);
        }}
        onEscape={(key) => setDismissedId(lineIdOfKey(key) ?? key)}
      />
      <HelperPane
        open={paneLine !== null || paneProposal !== undefined}
        title={paneLine?.name ?? (paneProposal?.kind === 'proposal-row' ? paneProposal.row.text : 'Plans')}
        onClose={() => {
          setDismissedId(paneId);
          setOpenedId(null);
          // Back to the line's quantity, so the keyboard carries on down the column.
          const quantity = paneLine ? document.querySelector<HTMLInputElement>(`.cell-slot[data-row="${lineKey(paneLine.lineId)}"][data-column="quantity"] [data-cell-input]`) : null;
          if (quantity?.isConnected && !narrow) quantity.focus();
        }}
      >
        {paneLine ? (
          <EstimateHelper
            key={paneLine.lineId}
            row={paneLine}
            amountLocked={amountLocked}
            onRename={(name) => onChange((current) => renameEstimateLine(current, paneLine.lineId, name))}
            quantityError={visibleQuantities[paneLine.lineId]?.error ?? ''}
            manualField={visible.manualCostFields[paneLine.lineId] ?? reconcileManualCostField(undefined, manualCostBaseline(paneLine.projection))}
            manualError={manualErrorFor(paneLine)}
            onManualError={(message) => setManualError(paneLine, message)}
            onManual={applyManual}
            onManualText={changeManualText}
            onReconnect={reconnectLine}
          />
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
  onRename,
  quantityError,
  manualField,
  manualError,
  onManualError,
  onManual,
  onManualText,
  onReconnect,
}: {
  row: LineTableRow;
  amountLocked: boolean;
  onRename: (name: string) => void;
  quantityError: string;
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
  const [name, setName] = useState(row.name);
  useEffect(() => setName(row.name), [row.name]);

  function commitName() {
    const next = name.trim();
    if (next && next !== row.name) onRename(next);
    else setName(row.name);
  }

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
      <label className="helper-field">
        Line name
        <input value={name} maxLength={maxEstimateLineNameLength} onChange={(event) => setName(event.target.value)} onBlur={commitName} onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
        }} />
      </label>
      <p className="helper-status"><HelperWord overridden={overridden} /></p>
      {quantityError ? <p className="field-error" role="alert">{quantityError}</p> : null}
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
          <dt>Charge before tax</dt>
          <dd>{row.projection.chargeStatus === 'out_of_range' ? 'Out of range' : formatCents(row.projection.chargeBeforeTaxCents)}</dd>
        </div>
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
      </> : null}
    </div>
  );
}
