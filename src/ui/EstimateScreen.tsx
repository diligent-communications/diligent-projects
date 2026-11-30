import { Fragment, useEffect, useMemo, useState } from 'react';
import templateData from '../estimate/template.json';
import {
  calculationText,
  estimateRows,
  estimateTotalLabel,
  EstimateInputError,
  formatCents,
  formatMarkup,
  freezeTemplate,
  parseManualCostCents,
  reconnect,
  setManualCost,
  setQuantity,
  type EstimateDraft,
  type EstimateTemplate,
  type LineTableRow,
} from '../estimate/model';
import { applyQuantityText, quantityFromCommitted, type QuantityInput } from '../estimate/quantity-input';

const template = freezeTemplate(templateData as EstimateTemplate);

function money(cents: number | null, status?: string) {
  if (status === 'out_of_range') return 'Out of range';
  return formatCents(cents);
}

export function EstimateScreen({
  draft,
  onChange,
}: {
  draft: EstimateDraft;
  onChange: (recipe: (draft: EstimateDraft) => EstimateDraft) => void;
}) {
  const [selectedId, setSelectedId] = useState('materials');
  const [quantityFields, setQuantityFields] = useState<Record<string, QuantityInput>>({});
  const rows = useMemo(() => estimateRows(template, draft), [draft]);
  const total = estimateTotalLabel(rows);
  const quantityError = quantityFields[selectedId]?.error ?? '';

  function changeQuantity(lineId: string, raw: string) {
    setSelectedId(lineId);
    const committed = rows.find((row) => row.kind === 'line' && row.lineId === lineId);
    const currentQuantity = committed && committed.kind === 'line' ? committed.projection.quantity : null;
    const next = applyQuantityText(quantityFromCommitted(currentQuantity), raw);
    if (next.error) {
      setQuantityFields((fields) => ({ ...fields, [lineId]: next }));
      return;
    }
    try {
      onChange((current) => setQuantity(current, lineId, next.quantity));
      setQuantityFields((fields) => ({ ...fields, [lineId]: next }));
    } catch (error) {
      setQuantityFields((fields) => ({
        ...fields,
        [lineId]: {
          text: raw,
          quantity: currentQuantity,
          error: error instanceof EstimateInputError && error.code === 'amount_out_of_range'
            ? 'That quantity is outside the range this estimate can store. The draft was not changed.'
            : 'Enter a whole quantity',
        },
      }));
    }
  }

  function applyManual(lineId: string, raw: string) {
    const cents = parseManualCostCents(raw);
    if (cents == null) return;
    onChange((current) => setManualCost(current, lineId, cents));
  }

  return (
    <section className="estimate-app">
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
          quantityFields={quantityFields}
          onSelect={setSelectedId}
          onQuantity={changeQuantity}
          onManual={applyManual}
          onReconnect={(lineId) => onChange((current) => reconnect(current, lineId))}
        />
      </div>
    </section>
  );
}

function EstimateTable({
  rows,
  selectedId,
  quantityFields,
  onSelect,
  onQuantity,
  onManual,
  onReconnect,
}: {
  rows: ReturnType<typeof estimateRows>;
  selectedId: string;
  quantityFields: Record<string, QuantityInput>;
  onSelect: (lineId: string) => void;
  onQuantity: (lineId: string, raw: string) => void;
  onManual: (lineId: string, raw: string) => void;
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
            const quantityField = quantityFields[row.lineId];
            const quantityText = quantityField?.text ?? (row.projection.quantity == null ? '' : String(row.projection.quantity));
            const quantityMessage = quantityField?.error ?? '';
            return (
              <Fragment key={row.lineId}>
                <tr
                  className={active ? 'line-row is-selected' : 'line-row'}
                  data-line-id={row.lineId}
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
                        inputMode="decimal"
                        value={quantityText}
                        onChange={(event) => onQuantity(row.lineId, event.target.value)}
                        onFocus={() => onSelect(row.lineId)}
                      />
                      {quantityMessage ? <span className="field-error" role="alert">{quantityMessage}</span> : null}
                    </span>
                  </td>
                  <td data-label="Unit">{row.unit}</td>
                  <td data-label="Unit cost" className="num">{formatCents(row.unitCostCents)}</td>
                  <td data-label="Cost" className="num">{money(row.projection.usedCostCents)}</td>
                  <td data-label="Markup">{formatMarkup(row.markupBps)}</td>
                  <td data-label="Charge" className="num">{money(row.projection.chargeBeforeTaxCents, row.projection.chargeStatus)}</td>
                  <td className="helper-cell" data-label="Estimate Helper">
                    <EstimateHelper row={row} onManual={onManual} onReconnect={onReconnect} />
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
  onManual,
  onReconnect,
}: {
  row: LineTableRow;
  onManual: (lineId: string, raw: string) => void;
  onReconnect: (lineId: string) => void;
}) {
  const [manualText, setManualText] = useState('');
  const [manualError, setManualError] = useState('');
  const overridden = row.projection.link === 'overridden';

  useEffect(() => {
    setManualText(row.projection.manualCostCents == null ? '' : (row.projection.manualCostCents / 100).toFixed(2));
    setManualError('');
  }, [row.lineId, row.projection.manualCostCents, row.projection.link]);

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

  return (
    <aside
      className={overridden ? 'estimate-helper is-overridden' : 'estimate-helper'}
      data-helper-for={row.lineId}
      aria-label={`Estimate Helper for ${row.name}`}
    >
      <p className="helper-kicker">Estimate Helper</p>
      <h2>{row.name}</h2>
      <p className={overridden ? 'status-tile is-overridden' : 'status-tile'}>{overridden ? 'Disconnected' : 'Calculated'}</p>
      <p className="calculation" data-markup-step="">{calculationText(row)}</p>
      <p className="line-note" data-rounding-rule="">Charge before tax rounds half-up to the nearest cent. This is the current synthetic default.</p>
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
      <label>
        Manual cost
        <input
          aria-label={`${row.name} manual cost`}
          inputMode="decimal"
          value={manualText}
          onChange={(event) => setManualText(event.target.value)}
        />
      </label>
      <div className="helper-actions">
        <button type="button" onClick={commit}>Use manual cost</button>
        <button type="button" onClick={() => onReconnect(row.lineId)} disabled={!overridden}>
          Reconnect
        </button>
      </div>
      {manualError ? <p className="field-error" role="alert">{manualError}</p> : null}
    </aside>
  );
}
