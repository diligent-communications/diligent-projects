import { useState } from 'react';
import type { ReactNode } from 'react';
import { textState, type PendingState } from './client.ts';
import type { DrawHelperRow } from './engine.ts';
import { statusWord } from './draws-sheet.ts';
import { formatLineMarkup, formatMoney, formatRate, parseMoney, parsePercent } from './model.ts';
import { useDraftField, type DraftField } from './useDraft.ts';

/** A commit handler may report a refusal (message) so the field shows it beside itself. */
type Commit<T> = (value: T) => Promise<string | null> | void;

/** Money as the sheet shows it: a true minus sign before the $, and missing as a muted dash, never zero. */
export function Money({ cents, missing }: { cents: number | null; missing?: ReactNode }) {
  if (cents == null) return <span className="money-missing">{missing ?? '—'}</span>;
  return <span className="money">{sheetMoney(cents)}</span>;
}

export function sheetMoney(cents: number): string {
  const abs = Math.abs(cents);
  const text = `$${Math.trunc(abs / 100).toLocaleString('en-US')}.${String(abs % 100).padStart(2, '0')}`;
  return cents < 0 ? `−${text}` : text;
}

/** The status word in its tone, as the Status column shows it. Gray is muted. */
export function StatusWord({ row }: { row: Pick<DrawHelperRow, 'status'> }) {
  return <span className={`status-text tone-${row.status.tone}`}>{statusWord(row.status)}</span>;
}

type Props = {
  row: DrawHelperRow;
  locked: boolean;
  /** True when a carried held draft amount cannot be restored by ordinary editing. */
  amountLocked?: boolean;
  /** A write is in flight: buttons that send one wait. */
  busy?: boolean;
  /** On a phone the pane also carries the line's other columns (Approved, Prior, %, Left, Done). */
  lineFields?: ReactNode;
  lineNote?: ReactNode;
  changeOrder?: boolean;
  onUseSuggestion: (lineId: string) => unknown;
  onOverride: (lineId: string, cents: number | null) => Promise<string | null> | void;
  onManualCost: (lineId: string, cents: number | null) => Promise<string | null> | void;
  onMarkup: (lineId: string, bps: number | null) => Promise<string | null> | void;
};

/**
 * The Draw Helper for the open line, in the shell's helper pane: this Draw against the suggestion with Bill suggested,
 * cost and profit to date against the target, and the three fields that change the figures. A finished line is
 * closed: no suggestion is offered, and it cannot be billed until it is reopened.
 */
export function DrawHelperPanel({ row, locked, amountLocked = false, busy = false, lineFields, lineNote, changeOrder = false, onUseSuggestion, onOverride, onManualCost, onMarkup }: Props) {
  const overridden = row.overrideCostCents != null;
  const costPlus = row.pricing === 'cost_plus';
  const suggestion = row.done ? null : row.suggestedBillCents;
  const hasCost = row.recordedCostCents != null || row.toDateCents !== 0 || row.profitToDateCents != null ||
    row.recordedTargetBeforeTaxCents != null || (costPlus && row.ceilingCents != null) || overridden;
  return (
    <div className="draw-helper" data-helper-for={row.lineId} data-status={row.status.label}>
      <p className="helper-status">
        {changeOrder ? 'Profit status: ' : null}
        <StatusWord row={row} />
        {row.done ? <span className="status-text tone-gray"> · Closed</span> : null}
      </p>
      {lineFields}
        {row.customerUsedCents !== undefined && (
          <dl className="helper-rows">
            <div><dt>Customer draws</dt><dd><Money cents={row.customerUsedCents} /></dd></div>
            <div><dt>Working allowance</dt><dd><Money cents={row.workingCents ?? null} /></dd></div>
          </dl>
        )}
      {row.releasedCents != null && (
        <dl className="helper-rows">
          <div><dt>Original bid</dt><dd><Money cents={row.acceptedCents} /></dd></div>
          <div><dt>Released to Contingency</dt><dd><Money cents={row.releasedCents} /></dd></div>
        </dl>
      )}
      <h3>This Draw</h3>
      <dl className="helper-rows" data-helper-figures="draw">
        <div>
          <dt>Amount</dt>
          <dd data-actual-draw-cents={row.actualDrawCents}><Money cents={row.actualDrawCents} /></dd>
        </div>
        <div>
          <dt>Tax</dt>
          <dd>{row.group && row.group.taxableGrossCents > 0 && row.group.taxableGrossCents < row.acceptedCents
            ? 'Mixed' : row.taxable == null ? 'Not chosen' : row.taxable ? 'Taxable' : 'Not taxable'}</dd>
        </div>
        {row.done || (changeOrder && suggestion == null) ? null : (
          <>
            <div>
              <dt>Suggested</dt>
              <dd data-suggested-cents={suggestion ?? undefined}><Money cents={suggestion} /></dd>
            </div>
            {row.differenceFromSuggestedCents != null && row.differenceFromSuggestedCents !== 0 ? (
              <div>
                <dt>Against suggested</dt>
                <dd>{row.differenceFromSuggestedCents > 0 ? '+' : ''}<Money cents={row.differenceFromSuggestedCents} /></dd>
              </div>
            ) : null}
          </>
        )}
      </dl>
      {amountLocked ? <p className="draws-meta">Carried amount preserved while billing is held.</p> : null}
      {row.group ? <>
        <h3>Estimate breakdown</h3>
        <dl className="helper-rows">
          {row.group.children.map((child) => <div key={child.lineId}><dt>{child.name}</dt><dd><Money cents={child.costCents} /></dd></div>)}
        </dl>
      </> : null}
      {lineNote ? <div className="helper-fields">{lineNote}</div> : null}
      {!locked && !amountLocked && suggestion != null ? (
        <div className="helper-actions">
          <button type="button" className="button" disabled={busy} onClick={() => onUseSuggestion(row.lineId)}>
            Bill suggested {sheetMoney(suggestion)}
          </button>
        </div>
      ) : null}
      {!changeOrder || hasCost ? <>
        <h3>{costPlus ? 'Cost-Plus' : 'Cost and profit to date'}</h3>
        <dl className="helper-rows" data-helper-figures="profit">
        {!changeOrder || row.recordedCostCents != null ? <div>
          <dt>Cost to date</dt>
          <dd><Money cents={row.recordedCostCents} /></dd>
        </div> : null}
        <div>
          <dt>Billed through this Draw</dt>
          <dd><Money cents={row.toDateCents} /></dd>
        </div>
        {!changeOrder || row.profitToDateCents != null ? <div>
          <dt>Profit to date</dt>
          <dd><Money cents={row.profitToDateCents} /></dd>
        </div> : null}
        {costPlus ? (
          <>
            <div>
              <dt>Markup</dt>
              <dd><Money cents={row.recordedTargetBeforeTaxCents == null || row.recordedCostCents == null ? null : row.recordedTargetBeforeTaxCents - row.recordedCostCents} /></dd>
            </div>
            <div>
              <dt>Billable to date</dt>
              <dd><Money cents={row.ceilingCents} /></dd>
            </div>
            <div>
              <dt>Markup %</dt>
              <dd>{row.markupBps == null ? <span className="money-missing">—</span> : formatRate(row.markupBps)}</dd>
            </div>
          </>
        ) : !changeOrder || row.recordedTargetBeforeTaxCents != null ? (
          <div>
            <dt>Target</dt>
            <dd><Money cents={row.recordedTargetBeforeTaxCents} /></dd>
          </div>
        ) : null}
        {overridden ? (
          <>
            {!changeOrder || row.targetBeforeTaxCents != null ? <div>
              <dt>Target from cost to figure from</dt>
              <dd><Money cents={row.targetBeforeTaxCents} /></dd>
            </div> : null}
            {!changeOrder || row.basisProfitToDateCents != null ? <div>
              <dt>Profit on that cost</dt>
              <dd><Money cents={row.basisProfitToDateCents} /></dd>
            </div> : null}
          </>
        ) : null}
        </dl>
      </> : null}
      {/* Cost and markup belong to the line, not to one Draw, so they stay editable while an issued Draw is shown. */}
      <div className="helper-fields">
        <MoneyField
          draftKey={`manual:-:${row.lineId}`}
          label="Cost entered by hand"
          value={row.manualCostCents}
          onCommit={(cents) => onManualCost(row.lineId, cents)}
        />
        <MoneyField
          draftKey={`override:-:${row.lineId}`}
          label="Cost to figure from"
          value={row.overrideCostCents}
          onCommit={(cents) => onOverride(row.lineId, cents)}
        />
        {costPlus ? null : <PercentField draftKey={`markup:-:${row.lineId}`} label="Markup %" value={row.markupBps} onCommit={(bps) => onMarkup(row.lineId, bps)}
          shown={row.markupMicroPercent === undefined ? undefined : formatLineMarkup(row)} />}
      </div>
    </div>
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
export function MoneyField({ label, value, draftKey, onCommit }: { label: string; value: number | null; draftKey: string; onCommit: Commit<number | null> }) {
  const [focused, setFocused] = useState(false);
  const field = useDraftField(draftKey, moneyText(value), (text) => readState(text, value, parseMoney));
  const commit = () => field.commit({ parse: parseMoney, saved: value, toText: moneyText, send: (cents) => onCommit(cents) });
  return (
    <label className="helper-field">
      {label}
      <input
        inputMode="decimal"
        value={focused || field.state || field.error || value == null ? field.text : formatMoney(value)}
        onFocus={() => setFocused(true)}
        placeholder="—"
        onChange={(event) => field.type(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void commit();
        }}
        onBlur={() => { setFocused(false); void commit(); }}
        aria-invalid={field.error ? true : undefined}
      />
      <FieldNote field={field} />
    </label>
  );
}

/** `shown` is the saved rate's text when it is not a whole basis-point value, such as an exact accepted markup. */
export function PercentField({ label, value, draftKey, onCommit, shown }: { label: string; value: number | null; draftKey: string; onCommit: Commit<number | null>; shown?: string }) {
  const field = useDraftField(draftKey, percentText(value), (text) => readState(text, value, (typed) => parsePercent(typed, 1_000_000)));
  const commit = () => field.commit({ parse: (typed) => parsePercent(typed, 1_000_000), saved: value, toText: percentText, send: (bps) => onCommit(bps) });
  return (
    <label className="helper-field">
      {label}
      <input
        inputMode="decimal"
        value={field.text}
        placeholder={value == null ? shown ?? '—' : formatRate(value)}
        onChange={(event) => field.type(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void commit();
        }}
        onBlur={() => void commit()}
        aria-invalid={field.error ? true : undefined}
      />
      <FieldNote field={field} />
    </label>
  );
}

/** The reason a value was refused, or that it is not applied yet, with a way back to the saved value. */
export function FieldNote({ field }: { field: DraftField }) {
  if (!field.error && field.state !== 'dirty') return null;
  return (
    <span className={field.error ? 'field-error' : 'field-pending'} role={field.error ? 'alert' : undefined}>
      {field.error ?? 'Not applied yet.'}{' '}
      <button type="button" className="link-button" onMouseDown={(event) => event.preventDefault()} onClick={field.discard}>
        Revert
      </button>
    </span>
  );
}
