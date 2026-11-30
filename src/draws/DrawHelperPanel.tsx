import { textState, type PendingState } from './client.ts';
import type { DrawHelperRow } from './engine.ts';
import { formatMoney, formatRate, parseMoney, parsePercent } from './model.ts';
import { useDraftField, type DraftField } from './useDraft.ts';

/** A commit handler may report a refusal (message) so the field shows it beside itself. */
type Commit<T> = (value: T) => Promise<string | null> | void;

type Props = {
  rows: DrawHelperRow[];
  selectedLineId: string | null;
  locked: boolean;
  taxRateBps: number | null;
  /** A write is in flight: buttons that send one wait. */
  busy?: boolean;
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
export function DrawHelperPanel({ rows, selectedLineId, locked, taxRateBps, busy = false, onSelect, onUseSuggestion, onOverride, onManualCost, onMarkup }: Props) {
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
            busy={busy}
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
  busy,
  onSelect,
  onUseSuggestion,
  onOverride,
  onManualCost,
  onMarkup,
}: {
  row: DrawHelperRow;
  selected: boolean;
  locked: boolean;
  busy: boolean;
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
      className={`draws-helper-tile tone-${row.status.tone}${selected ? ' is-selected' : ''}`}
      data-line-id={row.lineId}
      data-status={row.status.label}
    >
      <button type="button" className="draws-helper-tile-head" aria-expanded={selected} onClick={() => onSelect(row.lineId)}>
        <span className="draws-helper-line-label">{row.label}</span>
        <span className={`status-badge tone-${row.status.tone}`}>{row.status.label}</span>
        {row.done ? <span className="closed-badge">Closed</span> : null}
      </button>
      {row.done ? <p className="draws-meta draws-helper-closed">Finished: closed to billing. Reopen the line on the sheet to bill it again.</p> : null}
      <dl className="draws-helper-figures">
        <div className="is-chosen">
          <dt>This Draw (before tax)</dt>
          <dd data-actual-draw-cents={row.actualDrawCents}>{formatMoney(row.actualDrawCents)}</dd>
        </div>
        <div className="is-chosen">
          <dt>This Draw charge (with tax)</dt>
          <dd data-actual-charge-cents={row.actualCustomerChargeCents ?? undefined}>
            {row.actualCustomerChargeCents == null ? 'Choose tax rate' : `${formatMoney(row.actualCustomerChargeCents)} (tax ${formatMoney(row.actualTaxCents)})`}
          </dd>
        </div>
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
        <p className="draws-helper-note is-override">
          Cost basis overridden to {formatMoney(row.overrideCostCents)} (actual recorded cost {formatMoney(row.recordedCostCents)})
          {row.overrideEffectCents != null ? `; target changes by ${formatMoney(row.overrideEffectCents)}` : ''}
          {row.basisProfitToDateCents != null ? `; profit on the override basis would read ${formatMoney(row.basisProfitToDateCents)}` : ''}. Status and profit to date
          still use actual cost.
        </p>
      ) : null}
      {differs ? (
        <p className="draws-helper-note">
          This Draw bills {formatMoney(row.actualDrawCents)}, {formatMoney(Math.abs(row.differenceFromSuggestedCents ?? 0))}{' '}
          {(row.differenceFromSuggestedCents ?? 0) > 0 ? 'more' : 'less'} than suggested.
        </p>
      ) : null}
      {selected ? (
        <div className="draws-helper-detail">
          <dl className="draws-helper-figures">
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
          {!locked && !row.done && row.suggestedBillCents != null ? (
            <button type="button" className="draws-button" disabled={busy} onClick={() => onUseSuggestion(row.lineId, row.suggestedBillCents ?? 0)}>
              Bill suggested {formatMoney(row.suggestedBillCents)}
            </button>
          ) : null}
          {/* Cost and markup belong to the line, not to one Draw, so they stay editable while an issued Draw is shown. */}
          <MoneyField
            draftKey={`manual:-:${row.lineId}`}
            label="Cost entered by hand"
            hint="Added to attached vendor bills. Leave empty for none."
            value={row.manualCostCents}
            current={row.manualCostCents}
            onCommit={(cents) => onManualCost(row.lineId, cents)}
          />
          <MoneyField
            draftKey={`override:-:${row.lineId}`}
            label="Override cost basis"
            hint="Changes the target and suggestion only. Leave empty to use recorded cost."
            value={row.overrideCostCents}
            current={row.overrideCostCents}
            onCommit={(cents) => onOverride(row.lineId, cents)}
          />
          <PercentField
            draftKey={`markup:-:${row.lineId}`}
            label="Desired markup %"
            hint="Used for the target. Leave empty for none (target not calculated)."
            value={row.markupBps}
            onCommit={(bps) => onMarkup(row.lineId, bps)}
          />
        </div>
      ) : null}
    </li>
  );
}

const moneyText = (cents: number | null) => (cents == null ? '' : (cents / 100).toFixed(2));
const percentText = (bps: number | null) => (bps == null ? '' : String(bps / 100));

function readState<T>(text: string, saved: T, parse: (text: string) => T): PendingState | null {
  return textState(text, saved, parse);
}

/**
 * A money field whose typed text is kept by the screen under `draftKey`, so a refused or unapplied
 * value survives the field being hidden and shown again.
 */
export function MoneyField({
  label,
  hint,
  value,
  current,
  draftKey,
  onCommit,
}: {
  label: string;
  hint?: string;
  value: number | null;
  current: number | null;
  draftKey: string;
  onCommit: Commit<number | null>;
}) {
  const field = useDraftField(draftKey, moneyText(value), (text) => readState(text, value, parseMoney));
  const commit = () => field.commit({ parse: parseMoney, saved: value, toText: moneyText, send: (cents) => onCommit(cents) });
  return (
    <label className="draws-field">
      <span>{label}</span>
      <input
        inputMode="decimal"
        value={field.text}
        placeholder={current == null ? 'Not entered' : formatMoney(current)}
        onChange={(event) => field.type(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void commit();
        }}
        onBlur={() => void commit()}
        aria-invalid={field.error ? true : undefined}
      />
      {hint ? <small>{hint}</small> : null}
      <FieldNote field={field} />
    </label>
  );
}

export function PercentField({ label, hint, value, draftKey, onCommit }: { label: string; hint?: string; value: number | null; draftKey: string; onCommit: Commit<number | null> }) {
  const field = useDraftField(draftKey, percentText(value), (text) => readState(text, value, (typed) => parsePercent(typed, 1_000_000)));
  const commit = () => field.commit({ parse: (typed) => parsePercent(typed, 1_000_000), saved: value, toText: percentText, send: (bps) => onCommit(bps) });
  return (
    <label className="draws-field">
      <span>{label}</span>
      <input
        inputMode="decimal"
        value={field.text}
        placeholder={value == null ? 'Not set' : formatRate(value)}
        onChange={(event) => field.type(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void commit();
        }}
        onBlur={() => void commit()}
        aria-invalid={field.error ? true : undefined}
      />
      {hint ? <small>{hint}</small> : null}
      <FieldNote field={field} />
    </label>
  );
}

/** The reason a value was refused, or that it is not applied yet, with a way back to the saved value. */
export function FieldNote({ field }: { field: DraftField }) {
  if (!field.error && field.state !== 'dirty') return null;
  return (
    <small className={field.error ? 'draws-error' : 'draws-pending'} role={field.error ? 'alert' : undefined}>
      {field.error ?? 'Not applied yet.'}{' '}
      <button type="button" className="draws-link" onMouseDown={(event) => event.preventDefault()} onClick={field.discard}>
        Revert
      </button>
    </small>
  );
}
