import type { ReactNode } from 'react';
import { draftKey, issueGate, offersReload, ownValue, textState, type PendingState } from './client.ts';
import { FieldNote } from './DrawHelperPanel.tsx';
import { drawKindLabel } from './draws-sheet.ts';
import { drawTotals, issueBlockers } from './engine.ts';
import { drawChargeLabels, formatMoney, formatRate, messageForCode, parsePercent, type Actor, type Draw, type DrawBook } from './model.ts';
import { buildDraftPacketPreview, formatVariance } from './packet.ts';
import { type Apply, pctText, useDraftField } from './draws-screen-shared.ts';

const blockerText: Record<string, string> = {
  tax_rate_missing: 'Choose a tax rate.',
  draw_empty: 'Bill at least one line or Contingency row.',
  line_ceiling_exceeded: 'A line would bill past its billing limit.',
  contingency_overdraw: 'Contingency rows exceed the pool balance.',
  contingency_not_funded: 'Fund Contingency first (Contingency, in the header).',
  draw_already_issued: 'Already issued.',
  percent_complete_stale: 'A percent-complete amount is out of date. Recalculate it on the marked line.',
  pending_edits: 'Finish, fix or revert the marked edits first, including Approved Contingency and rows not yet added.',
};

function reasonText(code: string): string {
  return ownValue(blockerText, code) ?? messageForCode(code);
}

function actorText(actor: Actor | undefined): string {
  if (!actor) return 'someone';
  return actor.label ?? (actor.kind === 'agent' ? 'an agent' : 'a person');
}

export function DrawsRefusal({ message, offer, reload, busy }: {
  message: string;
  offer?: ReturnType<typeof offersReload>;
  reload?: () => void;
  busy: boolean;
}) {
  return (
    <p className="draws-error is-banner alert-strip is-danger" role="alert">
      {message}
      {offer && reload && <> <button type="button" className="button" disabled={busy} onClick={reload}>
        {offer === 'stale' ? 'Reload' : 'Refresh from server'}
      </button></>}
    </p>
  );
}

export function DrawSummary({
  book,
  draw,
  locked,
  pending,
  apply,
  draftControls,
  issueDisabledReason,
}: {
  book: DrawBook;
  draw: Draw;
  locked: boolean;
  pending: Record<string, PendingState>;
  apply: Apply;
  draftControls: ReactNode;
  issueDisabledReason?: string;
}) {
  const totals = drawTotals(book, draw.drawId);
  const closeout = !locked && draw.final ? buildDraftPacketPreview(book, draw.drawId).totals.final?.overall : undefined;
  const blockers = issueBlockers(book, draw.drawId);
  const tax = useDraftField(draftKey('tax', draw.drawId), pctText(draw.taxRateBps), (text) => textState(text, draw.taxRateBps, (typed) => parsePercent(typed)));
  const gate = issueGate(blockers, pending);

  const commitTax = () =>
    tax.commit({
      parse: (typed) => {
        try {
          return parsePercent(typed);
        } catch {
          throw new Error(messageForCode('tax_rate_out_of_range'));
        }
      },
      saved: draw.taxRateBps,
      toText: pctText,
      send: (bps) => apply({ type: 'set_tax_rate', drawId: draw.drawId, taxRateBps: bps }),
    });

  return (
    <section className="draw-summary" aria-label="Draw totals">
      <dl className="draw-totals">
        {totals.charges.map((charge) => (
          <div key={charge.kind}>
            <dt>{charge.kind === 'contingency' ? book.contingency.label : drawChargeLabels[charge.kind]}</dt>
            <dd>{formatMoney(charge.amountCents)}</dd>
          </div>
        ))}
        <div>
          <dt>Before tax</dt>
          <dd>{formatMoney(totals.subtotalCents)}</dd>
        </div>
        <div>
          <dt>
            {locked ? (
              `Tax ${formatRate(draw.taxRateBps)}`
            ) : (
              <label className="tax-field">
                Tax rate %
                <span className="cell-edit" data-cell-state={tax.error ? 'refused' : tax.state ? 'pending' : 'saved'}>
                  <input
                    inputMode="decimal"
                    value={tax.text}
                    placeholder="—"
                    aria-invalid={tax.error ? true : undefined}
                    onChange={(event) => tax.type(event.target.value)}
                    onBlur={() => void commitTax()}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') void commitTax();
                    }}
                  />
                </span>
              </label>
            )}
          </dt>
          <dd>{totals.taxCents == null ? 'Choose tax rate' : formatMoney(totals.taxCents)}</dd>
        </div>
        <div className="is-total">
          <dt>Customer charge</dt>
          <dd>{totals.customerChargeCents == null ? 'Not ready' : formatMoney(totals.customerChargeCents)}</dd>
        </div>
        {closeout ? <>
          <div><dt>Billed to date</dt><dd>{formatMoney(closeout.billedCents)}</dd></div>
          <div><dt>Variance</dt><dd>{formatVariance(closeout.varianceCents)}</dd></div>
        </> : null}
      </dl>
      {!locked && (tax.error || tax.state === 'dirty') ? <FieldNote field={tax} /> : null}
      {locked ? (
        <p className="draws-meta">
          Issued {draw.issue?.snapshot.issueDate} as {drawKindLabel(draw)} {draw.issue?.drawNumber}{draw.issue?.invoiceNumber ? ` (${draw.issue.invoiceNumber})` : ''} by {actorText(draw.issue?.actor)}.
        </p>
      ) : (
        <div className="issue-row">
          {gate.reasons.length > 0 || issueDisabledReason ? (
            <ul className="issue-blockers" aria-label="Before this Draw can be issued">
              {issueDisabledReason && <li>{issueDisabledReason}</li>}
              {gate.reasons.map((code) => (
                <li key={code}>{reasonText(code)}</li>
              ))}
            </ul>
          ) : null}
          <div className="draw-draft-actions">{draftControls}</div>
        </div>
      )}
    </section>
  );
}
