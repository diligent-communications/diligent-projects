import { contingencyFormPending, draftKey, type ContingencyForm } from './client.ts';
import { Money, MoneyField, sheetMoney } from './DrawHelperPanel.tsx';
import { contingencyLedger } from './engine.ts';
import { maxCostCodeLength, messageForCode, taxChoiceText, type ContingencyRow, type DrawBook } from './model.ts';
import type { Apply } from './draws-screen-shared.ts';

/** The Contingency pool: what is funded, issued, held by drafts and left, and the approved amount. */
export function PoolPane({ ledger, held = false, apply }: { ledger: ReturnType<typeof contingencyLedger>; held?: boolean; apply: Apply }) {
  return (
    <div className="draws-pool-detail" data-remaining-cents={ledger.remainingCents ?? 'unfunded'}>
      <dl className="helper-rows">
        <div>
          <dt>Amount</dt>
          <dd><Money cents={ledger.allocatedCents} missing="Not funded" /></dd>
        </div>
        {ledger.releasedCents > 0 && <div><dt>Released from finished lines</dt><dd><Money cents={ledger.releasedCents} /></dd></div>}
        <div>
          <dt>Issued</dt>
          <dd><Money cents={ledger.issuedCents} /></dd>
        </div>
        <div>
          <dt>Held by drafts</dt>
          <dd><Money cents={ledger.reservedDraftCents} /></dd>
        </div>
        {ledger.customerUsedCents > 0 && <div><dt>Customer draws</dt><dd><Money cents={ledger.customerUsedCents} /></dd></div>}
        <div>
          <dt>Left</dt>
          <dd><Money cents={ledger.remainingCents} missing="Not funded" /></dd>
        </div>
      </dl>
      {held ? (
        <p className="draws-meta" role="note">Billing on this job is held until a contract and funding basis is approved, so Contingency funding cannot be set.</p>
      ) : (
        /* Scope `*`: the pool is on every Draw's packet, so an unapplied or refused amount blocks every issue. */
        <div className="helper-fields">
          <MoneyField draftKey={draftKey('fund', '*')} label={`Approved ${ledger.label}`} value={ledger.fundedCents} onCommit={(cents) => apply({ type: 'fund_contingency', fundedCents: cents })} />
        </div>
      )}
    </div>
  );
}

/** A Contingency charge on this Draw: its amount, the line it is for, its cost code, and Remove. */
export function ChargePane({ book, row, locked, removeHeld = false, busy, onRemove, onChooseTax }: {
  book: DrawBook; row: ContingencyRow; locked: boolean; removeHeld?: boolean; busy: boolean;
  onRemove: () => void; onChooseTax: (taxable: boolean) => void;
}) {
  const line = book.lines.find((item) => item.lineId === row.attributedLineId);
  return (
    <div data-row-id={row.rowId}>
      <dl className="helper-rows">
        <div>
          <dt>This Draw</dt>
          <dd><Money cents={row.amountCents} /></dd>
        </div>
        <div>
          <dt>For</dt>
          <dd>{line ? line.label : '—'}</dd>
        </div>
        <div>
          <dt>Cost code</dt>
          <dd>{row.costCode ?? '—'}</dd>
        </div>
        <div><dt>Tax</dt><dd>{taxChoiceText(row.taxable)}</dd></div>
      </dl>
      {locked ? null : (
        <div className="helper-fields">
          {row.taxable === undefined && <TaxChoice value={null} disabled={busy} onChange={onChooseTax} />}
          <div className="helper-actions">
            <button type="button" className="button" disabled={busy || removeHeld} title={removeHeld ? messageForCode('carried_billing_held') : undefined} onClick={onRemove}>Remove</button>
          </div>
          {removeHeld ? <p className="draws-meta">Carried amount preserved while billing is held.</p> : null}
        </div>
      )}
    </div>
  );
}

export function TaxChoice({ value, disabled, onChange }: {
  value: boolean | null | undefined; disabled: boolean; onChange: (taxable: boolean) => void;
}) {
  return <label className="helper-field">
    Tax
    <select value={value == null ? '' : String(value)} disabled={disabled} onChange={(event) => onChange(event.target.value === 'true')}>
      <option value="" disabled>Not chosen</option>
      <option value="true">Taxable</option>
      <option value="false">Not taxable</option>
    </select>
  </label>;
}

/** The add row's charge in full: description, amount, the line it is for and its cost code. */
export function AddChargePane({ book, form, busy, remainingCents, edit, add, discard }: {
  book: DrawBook;
  form: ContingencyForm;
  busy: boolean;
  remainingCents: number | null;
  edit: (patch: Partial<ContingencyForm>) => void;
  add: () => void;
  discard: () => void;
}) {
  const typed = contingencyFormPending(form) != null;
  return (
    <form
      className="helper-fields"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        discard();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        add();
      }}
    >
      <label className="helper-field">
        Description
        <input value={form.description} onChange={(event) => edit({ description: event.target.value })} />
      </label>
      <label className="helper-field">
        Amount
        <input inputMode="decimal" value={form.amount} aria-invalid={form.error ? true : undefined} placeholder={remainingCents == null ? 'Not funded' : `Up to ${sheetMoney(remainingCents)}`} onChange={(event) => edit({ amount: event.target.value })} />
      </label>
      <label className="helper-field">
        For line
        <select value={form.lineId} onChange={(event) => edit({ lineId: event.target.value })}>
          <option value="">None</option>
          {book.lines.map((line) => (
            <option key={line.lineId} value={line.lineId}>
              {line.label}
              {line.costCode ? ` (${line.costCode})` : ''}
            </option>
          ))}
        </select>
      </label>
      <label className="helper-field">
        Cost code
        <input value={form.costCode} maxLength={maxCostCodeLength} onChange={(event) => edit({ costCode: event.target.value })} />
      </label>
      <TaxChoice value={form.taxable} disabled={busy} onChange={(taxable) => edit({ taxable })} />
      {form.error ? <p className="field-error" role="alert">{form.error}</p> : null}
      <div className="helper-actions">
        <button type="submit" className="button" disabled={busy || form.taxable == null}>Add charge</button>
        {typed ? <button type="button" className="button button-plain" disabled={busy} onClick={discard}>Discard</button> : null}
      </div>
    </form>
  );
}
