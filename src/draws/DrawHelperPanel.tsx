import { useState } from 'react';
import type { DrawHelperRow } from './engine.ts';
import { errorMessage, formatMoney, formatRate, parseMoney, parsePercent } from './model.ts';

/** A commit handler may report a refusal (message) so the field shows it beside itself. */
type Commit<T> = (value: T) => Promise<string | null> | void;

type Props = {
  rows: DrawHelperRow[];
  selectedLineId: string | null;
  locked: boolean;
  taxRateBps: number | null;
  onSelect: (lineId: string) => void;
  onUseSuggestion: (lineId: string, cents: number) => unknown;
  onOverride: (lineId: string, cents: number | null) => Promise<string | null> | void;
  onManualCost: (lineId: string, cents: number | null) => Promise<string | null> | void;
  onMarkup: (lineId: string, bps: number | null) => Promise<string | null> | void;
};

/**
 * Right-side Draw Helper. One tile per Draw line, keyed and ordered by stable line id, so it
 * follows the sheet. Each tile carries a color and a short text status; color is never alone.
 */
export function DrawHelperPanel({ rows, selectedLineId, locked, taxRateBps, onSelect, onUseSuggestion, onOverride, onManualCost, onMarkup }: Props) {
  return (
    <aside className="draw-helper" aria-label="Draw Helper">
      <header className="draw-helper-head">
        <p className="draws-eyebrow">Draw Helper</p>
        <p className="draws-meta">
          Status and profit to date compare billing through this Draw with actual cost to date. A cost override changes only the target and
          suggestion. Suggested amounts are before tax; suggested tax and charge use {taxRateBps == null ? 'the tax rate once one is chosen' : formatRate(taxRateBps)}.
        </p>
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
            onMarkup={onMarkup}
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
  onMarkup,
}: {
  row: DrawHelperRow;
  selected: boolean;
  locked: boolean;
  onSelect: (lineId: string) => void;
  onUseSuggestion: Props['onUseSuggestion'];
  onOverride: Props['onOverride'];
  onManualCost: Props['onManualCost'];
  onMarkup: Props['onMarkup'];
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
          <dt>Suggested this Draw (before tax)</dt>
          <dd>{row.suggestedBillCents == null ? 'Not calculated' : formatMoney(row.suggestedBillCents)}</dd>
        </div>
        <div>
          <dt>Suggested tax</dt>
          <dd>{row.suggestedBillCents == null ? 'Not calculated' : row.suggestedTaxCents == null ? 'Choose tax rate' : formatMoney(row.suggestedTaxCents)}</dd>
        </div>
        <div>
          <dt>Suggested charge (with tax)</dt>
          <dd data-suggested-charge-cents={row.suggestedCustomerChargeCents ?? undefined}>
            {row.suggestedBillCents == null ? 'Not calculated' : row.suggestedCustomerChargeCents == null ? 'Choose tax rate' : formatMoney(row.suggestedCustomerChargeCents)}
          </dd>
        </div>
        <div>
          <dt>Billed through this Draw</dt>
          <dd>{formatMoney(row.toDateCents)}</dd>
        </div>
      </dl>
      {overridden ? (
        <p className="helper-note is-override">
          Cost basis overridden to {formatMoney(row.overrideCostCents)} (actual recorded cost {formatMoney(row.recordedCostCents)})
          {row.overrideEffectCents != null ? `; target changes by ${formatMoney(row.overrideEffectCents)}` : ''}
          {row.basisProfitToDateCents != null ? `; profit on the override basis would read ${formatMoney(row.basisProfitToDateCents)}` : ''}. Status and profit to date
          still use actual cost.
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
              <dt>Target on actual cost</dt>
              <dd>{row.recordedTargetBeforeTaxCents == null ? 'Not calculated' : formatMoney(row.recordedTargetBeforeTaxCents)}</dd>
            </div>
            <div>
              <dt>Profit to date (actual cost)</dt>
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
                hint="Changes the target and suggestion only. Leave empty to use recorded cost."
                value={row.overrideCostCents}
                current={row.overrideCostCents}
                onCommit={(cents) => onOverride(row.lineId, cents)}
              />
              <PercentField
                key={`markup-${row.markupBps}`}
                label="Desired markup %"
                hint="Used for the target. Leave empty for none (target not calculated)."
                value={row.markupBps}
                onCommit={(bps) => onMarkup(row.lineId, bps)}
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
  onCommit: Commit<number | null>;
}) {
  const initial = value == null ? '' : (value / 100).toFixed(2);
  const [text, setText] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  async function commit() {
    let cents: number | null;
    try {
      cents = parseMoney(text);
    } catch (caught) {
      setError(errorMessage(caught));
      return;
    }
    if (cents === value) {
      setError(null);
      return;
    }
    setError((await onCommit(cents)) ?? null);
  }
  return (
    <label className="draws-field">
      <span>{label}</span>
      <input
        inputMode="decimal"
        value={text}
        placeholder={current == null ? 'Not entered' : formatMoney(current)}
        onChange={(event) => {
          setText(event.target.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void commit();
        }}
        onBlur={() => void commit()}
        aria-invalid={error ? true : undefined}
      />
      {hint ? <small>{hint}</small> : null}
      {error ? <small className="draws-error" role="alert">{error}</small> : null}
    </label>
  );
}

export function PercentField({ label, hint, value, onCommit }: { label: string; hint?: string; value: number | null; onCommit: Commit<number | null> }) {
  const [text, setText] = useState(value == null ? '' : String(value / 100));
  const [error, setError] = useState<string | null>(null);
  async function commit() {
    let bps: number | null;
    try {
      bps = parsePercent(text, 1_000_000);
    } catch (caught) {
      setError(errorMessage(caught));
      return;
    }
    if (bps === value) {
      setError(null);
      return;
    }
    setError((await onCommit(bps)) ?? null);
  }
  return (
    <label className="draws-field">
      <span>{label}</span>
      <input
        inputMode="decimal"
        value={text}
        placeholder={value == null ? 'Not set' : formatRate(value)}
        onChange={(event) => {
          setText(event.target.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void commit();
        }}
        onBlur={() => void commit()}
        aria-invalid={error ? true : undefined}
      />
      {hint ? <small>{hint}</small> : null}
      {error ? <small className="draws-error" role="alert">{error}</small> : null}
    </label>
  );
}
