import { useState } from 'react';
import type { DrawHelperRow } from './engine.ts';
import { errorMessage, formatMoney, formatRate, parseMoney } from './model.ts';

type Props = {
  rows: DrawHelperRow[];
  selectedLineId: string | null;
  locked: boolean;
  taxRateBps: number | null;
  onSelect: (lineId: string) => void;
  onUseSuggestion: (lineId: string, cents: number) => void;
  onOverride: (lineId: string, cents: number | null) => void;
  onManualCost: (lineId: string, cents: number | null) => void;
};

/**
 * Right-side Draw Helper. One tile per Draw line, keyed and ordered by stable line id, so it
 * follows the sheet. Each tile carries a color and a short text status; color is never alone.
 */
export function DrawHelperPanel({ rows, selectedLineId, locked, taxRateBps, onSelect, onUseSuggestion, onOverride, onManualCost }: Props) {
  return (
    <aside className="draw-helper" aria-label="Draw Helper">
      <header className="draw-helper-head">
        <p className="draws-eyebrow">Draw Helper</p>
        <p className="draws-meta">Profit to date compares billing through this Draw with cost to date. Tax is shown separately{taxRateBps == null ? ' once a rate is chosen' : ` at ${formatRate(taxRateBps)}`}.</p>
      </header>
      <ol className="draw-helper-list">
        {rows.map((row) => (
          <HelperTile
            key={row.lineId}
            row={row}
            selected={row.lineId === selectedLineId}
            locked={locked}
            onSelect={onSelect}
            onUseSuggestion={onUseSuggestion}
            onOverride={onOverride}
            onManualCost={onManualCost}
          />
        ))}
      </ol>
    </aside>
  );
}

function HelperTile({
  row,
  selected,
  locked,
  onSelect,
  onUseSuggestion,
  onOverride,
  onManualCost,
}: {
  row: DrawHelperRow;
  selected: boolean;
  locked: boolean;
  onSelect: (lineId: string) => void;
  onUseSuggestion: (lineId: string, cents: number) => void;
  onOverride: (lineId: string, cents: number | null) => void;
  onManualCost: (lineId: string, cents: number | null) => void;
}) {
  const overridden = row.overrideCostCents != null;
  const differs = row.differenceFromSuggestedCents != null && row.differenceFromSuggestedCents !== 0;
  return (
    <li
      className={`helper-tile tone-${row.status.tone}${selected ? ' is-selected' : ''}`}
      data-line-id={row.lineId}
      data-status={row.status.label}
    >
      <button type="button" className="helper-tile-head" aria-expanded={selected} onClick={() => onSelect(row.lineId)}>
        <span className="helper-line-label">{row.label}</span>
        <span className={`status-badge tone-${row.status.tone}`}>{row.status.label}</span>
      </button>
      <dl className="helper-figures">
        <div>
          <dt>Cost to date</dt>
          <dd>{formatMoney(row.recordedCostCents)}</dd>
        </div>
        <div>
          <dt>Target before tax</dt>
          <dd>{row.targetBeforeTaxCents == null ? 'Not calculated' : formatMoney(row.targetBeforeTaxCents)}</dd>
        </div>
        <div>
          <dt>Suggested this Draw</dt>
          <dd>{row.suggestedBillCents == null ? 'Not calculated' : formatMoney(row.suggestedBillCents)}</dd>
        </div>
        <div>
          <dt>Billed through this Draw</dt>
          <dd>{formatMoney(row.toDateCents)}</dd>
        </div>
      </dl>
      {overridden ? (
        <p className="helper-note is-override">
          Cost basis overridden to {formatMoney(row.overrideCostCents)} (recorded {formatMoney(row.recordedCostCents)})
          {row.overrideEffectCents != null ? `; target changes by ${formatMoney(row.overrideEffectCents)}` : ''}.
        </p>
      ) : null}
      {differs ? (
        <p className="helper-note">
          This Draw bills {formatMoney(row.actualDrawCents)}, {formatMoney(Math.abs(row.differenceFromSuggestedCents ?? 0))}{' '}
          {(row.differenceFromSuggestedCents ?? 0) > 0 ? 'more' : 'less'} than suggested.
        </p>
      ) : null}
      {selected ? (
        <div className="helper-detail">
          <dl className="helper-figures">
            <div>
              <dt>Approved (ceiling)</dt>
              <dd>{formatMoney(row.approvedCents)}</dd>
            </div>
            <div>
              <dt>Prior billing</dt>
              <dd>{formatMoney(row.priorBilledCents)}</dd>
            </div>
            <div>
              <dt>Markup</dt>
              <dd>{formatRate(row.markupBps)}</dd>
            </div>
            <div>
              <dt>Suggested tax</dt>
              <dd>{row.suggestedTaxCents == null ? 'Choose tax rate' : formatMoney(row.suggestedTaxCents)}</dd>
            </div>
            <div>
              <dt>Profit to date</dt>
              <dd>{row.profitToDateCents == null ? 'Not calculated' : formatMoney(row.profitToDateCents)}</dd>
            </div>
            <div>
              <dt>Unused allowance</dt>
              <dd>{formatMoney(row.unusedAllowanceCents)}</dd>
            </div>
          </dl>
          {!locked ? (
            <>
              {row.suggestedBillCents != null ? (
                <button type="button" className="draws-button" onClick={() => onUseSuggestion(row.lineId, row.suggestedBillCents ?? 0)}>
                  Bill suggested {formatMoney(row.suggestedBillCents)}
                </button>
              ) : null}
              <MoneyField
                key={`manual-${row.manualCostCents}`}
                label="Cost entered by hand"
                hint="Added to attached vendor bills. Leave empty for none."
                value={row.manualCostCents}
                current={row.manualCostCents}
                onCommit={(cents) => onManualCost(row.lineId, cents)}
              />
              <MoneyField
                key={`override-${row.overrideCostCents}`}
                label="Override cost basis"
                hint="Leave empty to use recorded cost."
                value={row.overrideCostCents}
                current={row.overrideCostCents}
                onCommit={(cents) => onOverride(row.lineId, cents)}
              />
            </>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function MoneyField({
  label,
  hint,
  value,
  current,
  onCommit,
}: {
  label: string;
  hint?: string;
  value: number | null;
  current: number | null;
  onCommit: (cents: number | null) => void;
}) {
  const initial = value == null ? '' : (value / 100).toFixed(2);
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  function commit() {
    try {
      const cents = parseMoney(text);
      if (cents === value) {
        setError(null);
        return;
      }
      onCommit(cents);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }
  return (
    <label className="draws-field">
      <span>{label}</span>
      <input
        inputMode="decimal"
        value={text}
        placeholder={current == null ? 'Not entered' : formatMoney(current)}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
        }}
        onBlur={commit}
        aria-invalid={error ? true : undefined}
      />
      {hint ? <small>{hint}</small> : null}
      {error ? <small className="draws-error" role="alert">{error}</small> : null}
    </label>
  );
}
