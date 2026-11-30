import { Fragment, useEffect, useMemo, useState } from 'react';
import templateData from '../estimate/template.json';
import {
  calculationText,
  deriveDraft,
  estimateRows,
  estimateTotalLabel,
  EstimateInputError,
  formatCents,
  formatMarkup,
  freezeTemplate,
  lineById,
  parseManualCostCents,
  reconnect,
  setManualCost,
  setQuantity,
  type EstimateDraft,
  type EstimateTemplate,
  type LineTableRow,
} from '../estimate/model';

const template = freezeTemplate(templateData as EstimateTemplate);

function useNarrowScreen() {
  const query = '(max-width: 700px)';
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return narrow;
}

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
  const [quantityError, setQuantityError] = useState('');
  const narrow = useNarrowScreen();
  const rows = useMemo(() => estimateRows(template, draft), [draft]);
  const total = estimateTotalLabel(rows);
  const selected = lineById(rows, selectedId);

  function changeQuantity(lineId: string, raw: string) {
    setSelectedId(lineId);
    try {
      if (raw.trim() === '') {
        onChange((current) => setQuantity(current, lineId, null));
        setQuantityError('');
        return;
      }
      if (!/^\d+$/.test(raw.trim())) return;
      onChange((current) => setQuantity(current, lineId, Number(raw)));
      setQuantityError('');
    } catch (error) {
      setQuantityError(error instanceof EstimateInputError && error.code === 'amount_out_of_range'
        ? 'That quantity is outside the range this estimate can store. The draft was not changed.'
        : 'Enter a whole quantity, or leave it blank when it is unknown.');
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
          narrow={narrow}
          selected={selected}
          onSelect={setSelectedId}
          onQuantity={changeQuantity}
          onManual={applyManual}
          onReconnect={(lineId) => onChange((current) => reconnect(current, lineId))}
        />
        {narrow || !selected ? null : (
          <EstimateHelper
            row={selected}
            onManual={applyManual}
            onReconnect={(lineId) => onChange((current) => reconnect(current, lineId))}
          />
        )}
      </div>
    </section>
  );
}

function EstimateTable({
  rows,
  selectedId,
  narrow,
  selected,
  onSelect,
  onQuantity,
  onManual,
  onReconnect,
}: {
  rows: ReturnType<typeof estimateRows>;
  selectedId: string;
  narrow: boolean;
  selected: LineTableRow | null;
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
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            if (row.kind === 'category') {
              return (
                <tr key={row.categoryId} className="category-row">
                  <th scope="rowgroup" colSpan={7}>{row.name}</th>
                </tr>
              );
            }
            const active = row.lineId === selectedId;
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
                    <input
                      aria-label={`${row.name} quantity`}
                      inputMode="numeric"
                      value={row.projection.quantity == null ? '' : String(row.projection.quantity)}
                      onChange={(event) => onQuantity(row.lineId, event.target.value)}
                      onFocus={() => onSelect(row.lineId)}
                    />
                  </td>
                  <td data-label="Unit">{row.unit}</td>
                  <td data-label="Unit cost" className="num">{formatCents(row.unitCostCents)}</td>
                  <td data-label="Cost" className="num">{money(row.projection.usedCostCents)}</td>
                  <td data-label="Markup">{formatMarkup(row.markupBps)}</td>
                  <td data-label="Charge" className="num">{money(row.projection.chargeBeforeTaxCents, row.projection.chargeStatus)}</td>
                </tr>
                {narrow && active && selected ? (
                  <tr className="helper-hold">
                    <td colSpan={7}>
                      <EstimateHelper row={selected} onManual={onManual} onReconnect={onReconnect} />
                    </td>
                  </tr>
                ) : null}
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
      <p className={overridden ? 'status-tile is-overridden' : 'status-tile'}>{overridden ? 'Overridden' : 'Calculated'}</p>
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
          Use calculated cost
        </button>
      </div>
      {manualError ? <p className="field-error" role="alert">{manualError}</p> : null}
    </aside>
  );
}
