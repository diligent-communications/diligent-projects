import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import templateData from '../estimate/template.json';
import {
  calculationText,
  estimateRows,
  estimateTotalLabel,
  EstimateInputError,
  formatCents,
  formatMarkup,
  freezeTemplate,
  manualCostBaseline,
  manualCostTextUnapplied,
  parseManualCostCents,
  reconnect,
  setManualCost,
  setQuantity,
  type EstimateDraft,
  type EstimateTemplate,
  type LineTableRow,
} from '../estimate/model';
import { commitQuantityText, pendingQuantityCommits, quantityEditUnresolved, quantityFieldAfterTyping, reconcileManualCostField, reconcileQuantityField, refusedQuantityField, savePendingQuantities, visiblePendingEdits, withoutPendingLines, type PendingQuantitySave, type ManualCostField, type PendingEstimateEdits, type QuantityField } from '../estimate/quantity-input';

const template = freezeTemplate(templateData as EstimateTemplate);

function money(cents: number | null, status?: string) {
  if (status === 'out_of_range') return 'Out of range';
  return formatCents(cents);
}

export function EstimateScreen({
  draft,
  onChange,
  pending,
  onPendingChange,
}: {
  draft: EstimateDraft;
  onChange: (recipe: (draft: EstimateDraft) => EstimateDraft) => void;
  /** Typed quantity and manual cost text not yet in the draft. The job screen holds it so it survives switching screens. */
  pending: PendingEstimateEdits;
  onPendingChange: (recipe: (pending: PendingEstimateEdits) => PendingEstimateEdits) => void;
}) {
  const [selectedId, setSelectedId] = useState('materials');
  const setQuantityFields = (recipe: (fields: Record<string, QuantityField>) => Record<string, QuantityField>) => {
    onPendingChange((current) => ({ ...current, quantityFields: recipe(current.quantityFields) }));
  };
  const rows = useMemo(() => estimateRows(template, draft), [draft]);
  const total = estimateTotalLabel(rows);
  const visible = useMemo(() => visiblePendingEdits(pending, template, draft), [pending, draft]);
  const visibleQuantities = visible.quantityFields;
  const quantityError = visibleQuantities[selectedId]?.error ?? '';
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

  function changeManualText(lineId: string, text: string, baseline: number | null) {
    onPendingChange((current) => ({ ...current, manualCostFields: { ...current.manualCostFields, [lineId]: { text, baseline } } }));
  }

  function lineQuantity(lineId: string) {
    const committed = rows.find((row) => row.kind === 'line' && row.lineId === lineId);
    return committed && committed.kind === 'line' ? committed.projection.quantity : null;
  }

  function changeQuantity(lineId: string, raw: string) {
    setSelectedId(lineId);
    setQuantityFields((fields) => ({ ...fields, [lineId]: quantityFieldAfterTyping(lineQuantity(lineId), raw) }));
  }

  function commitQuantity(lineId: string, raw: string) {
    const currentQuantity = lineQuantity(lineId);
    const next = commitQuantityText(currentQuantity, raw);
    if (!next.accepted) {
      setQuantityFields((fields) => ({ ...fields, [lineId]: next }));
      return;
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
    }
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
    // Throws, changing nothing, when the calculated cost is outside the stored range; the helper shows why.
    onChange((current) => reconnect(current, lineId));
    dropManualText(lineId);
  }

  return (
    <section className="estimate-screen">
      <header className="estimate-header">
        <p className="eyebrow">Estimate</p>
        <h1>{template.name}</h1>
        <p className="draft-meta">Draft {draft.jobId} from {draft.templateName}. Before tax.</p>
        <p className="draft-meta" data-estimate-total={total.cents ?? 'unknown'} data-estimate-total-label={total.label}>{total.label} {formatCents(total.cents)}. Before tax.</p>
        {quantityError ? <p className="field-error" role="alert">{quantityError}</p> : null}
      </header>
      <div className="workspace">
        <EstimateTable
          rows={rows}
          selectedId={selectedId}
          quantityFields={visibleQuantities}
          manualCostFields={visible.manualCostFields}
          onSelect={setSelectedId}
          onQuantity={changeQuantity}
          onCommitQuantity={commitQuantity}
          onManual={applyManual}
          onManualText={changeManualText}
          onReconnect={reconnectLine}
        />
      </div>
    </section>
  );
}

function EstimateTable({
  rows,
  selectedId,
  quantityFields,
  manualCostFields,
  onSelect,
  onQuantity,
  onCommitQuantity,
  onManual,
  onManualText,
  onReconnect,
}: {
  rows: ReturnType<typeof estimateRows>;
  selectedId: string;
  quantityFields: Record<string, QuantityField>;
  manualCostFields: Record<string, ManualCostField>;
  onSelect: (lineId: string) => void;
  onQuantity: (lineId: string, raw: string) => void;
  onCommitQuantity: (lineId: string, raw: string) => void;
  onManual: (lineId: string, raw: string) => void;
  onManualText: (lineId: string, text: string, baseline: number | null) => void;
  onReconnect: (lineId: string) => void;
}) {
  return (
    <div className="table-wrap">
      <table className="estimate-table">
        <caption>Estimate lines</caption>
        <thead>
          <tr>
            <th scope="col">Item</th>
            <th scope="col">Quantity</th>
            <th scope="col">Unit</th>
            <th scope="col">Unit cost</th>
            <th scope="col">Cost</th>
            <th scope="col">Markup</th>
            <th scope="col">Charge</th>
            <th scope="col">Estimate Helper</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            if (row.kind === 'category') {
              return (
                <tr key={row.categoryId} className="category-row">
                  <th scope="rowgroup" colSpan={8}>{row.name}</th>
                </tr>
              );
            }
            const active = row.lineId === selectedId;
            const quantityField = quantityFields[row.lineId] ?? reconcileQuantityField(undefined, row.projection.quantity);
            const quantityText = quantityField.text;
            const quantityMessage = quantityField.error;
            const quantityUnsaved = !quantityMessage && quantityEditUnresolved(quantityField);
            return (
              <Fragment key={row.lineId}>
                <tr
                  className={active ? 'line-row is-selected' : 'line-row'}
                  data-line-id={row.lineId}
                  data-unsaved={quantityUnsaved || quantityMessage ? '' : undefined}
                  aria-selected={active}
                  onClick={() => onSelect(row.lineId)}
                >
                  <th scope="row" data-label="Item">
                    <span>{row.name}</span>
                    {row.projection.link === 'overridden' ? <span className="override-mark">Overridden</span> : null}
                  </th>
                  <td data-label="Quantity">
                    <span className="quantity-entry">
                      <input
                        aria-label={`${row.name} quantity`}
                        aria-invalid={quantityMessage ? true : undefined}
                        inputMode="numeric"
                        value={quantityText}
                        onChange={(event) => onQuantity(row.lineId, event.target.value)}
                        onBlur={(event) => onCommitQuantity(row.lineId, event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter') return;
                          event.preventDefault();
                          onCommitQuantity(row.lineId, event.currentTarget.value);
                        }}
                        onFocus={() => onSelect(row.lineId)}
                      />
                      {quantityMessage ? <span className="field-error" role="alert">{quantityMessage}</span> : null}
                      {quantityUnsaved ? <span className="field-pending" role="status">Not saved yet. Press Enter to save.</span> : null}
                    </span>
                  </td>
                  <td data-label="Unit">{row.unit}</td>
                  <td data-label="Unit cost" className="num">{formatCents(row.unitCostCents)}</td>
                  <td data-label="Cost" className="num">{money(row.projection.usedCostCents)}</td>
                  <td data-label="Markup">{formatMarkup(row.markupBps)}</td>
                  <td data-label="Charge" className="num">{money(row.projection.chargeBeforeTaxCents, row.projection.chargeStatus)}</td>
                  <td className="helper-cell" data-label="Estimate Helper">
                    <EstimateHelper row={row} manualField={manualCostFields[row.lineId] ?? reconcileManualCostField(undefined, manualCostBaseline(row.projection))} onManual={onManual} onManualText={onManualText} onReconnect={onReconnect} />
                  </td>
                </tr>
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function EstimateHelper({
  row,
  manualField,
  onManual,
  onManualText,
  onReconnect,
}: {
  row: LineTableRow;
  manualField: ManualCostField;
  onManual: (lineId: string, raw: string) => void;
  onManualText: (lineId: string, text: string, baseline: number | null) => void;
  onReconnect: (lineId: string) => void;
}) {
  const [manualError, setManualError] = useState('');
  const overridden = row.projection.link === 'overridden';
  const manualText = manualField.text;
  const baseline = manualField.baseline;
  const unapplied = manualCostTextUnapplied(manualText, baseline);

  useEffect(() => {
    setManualError('');
  }, [row.lineId, baseline, row.projection.link]);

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
    <aside
      className={overridden ? 'estimate-helper is-overridden' : 'estimate-helper'}
      data-helper-for={row.lineId}
      aria-label={`Estimate Helper for ${row.name}`}
    >
      <p className={overridden ? 'status-tile is-overridden' : 'status-tile'}>{overridden ? 'Disconnected' : 'Calculated'}</p>
      <p className="calculation" data-markup-step="">{calculationText(row)}</p>
      <details className="helper-detail">
        <summary>Detail</summary>
        <p className="line-note" data-rounding-rule="">Rounded to nearest cent</p>
        <dl>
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
            <dd>{money(row.projection.chargeBeforeTaxCents, row.projection.chargeStatus)}</dd>
          </div>
        </dl>
        <p className="line-note">{row.note}</p>
      </details>
      <label>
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
      {unapplied && !manualError ? <p className="field-pending" role="status">Not applied yet. Press Enter or Use manual cost.</p> : null}
      <div className="helper-actions">
        <button type="button" onClick={commit}>Use manual cost</button>
        <button type="button" onClick={reconnectClick} disabled={!overridden}>
          Reconnect
        </button>
      </div>
      {manualError ? <p className="field-error" role="alert">{manualError}</p> : null}
    </aside>
  );
}
