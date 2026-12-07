import { displayDate } from '../ui/display-date.ts';
import type { ReactNode } from 'react';
import { issueGate, offersReload, ownValue, type PendingState } from './client.ts';
import { drawKindLabel } from './draws-sheet.ts';
import { drawTotals, issueBlockers } from './engine.ts';
import { drawChargeLabels, formatMoney, isBillingHeld, isFiledOriginal, messageForCode, type Actor, type Draw, type DrawBook } from './model.ts';
import { buildDraftPacketPreview, formatVariance } from './packet.ts';

const blockerText: Record<string, string> = {
  carried_billing_held: 'Billing on this job is held: its history was carried from earlier records, and its contract and funding basis are not yet approved.',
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

/** While carried billing is held, keep the billing-held explanation first and suppress contradictory signing guidance. */
export function visibleIssueReasons(book: DrawBook, reasons: readonly string[]): string[] {
  if (!isBillingHeld(book)) return [...reasons];
  const filtered = reasons.filter((code) => code !== 'contract_not_signed');
  return filtered.includes('carried_billing_held') ? filtered : ['carried_billing_held', ...filtered];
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
  draftControls,
  issueDisabledReason,
}: {
  book: DrawBook;
  draw: Draw;
  locked: boolean;
  pending: Record<string, PendingState>;
  draftControls: ReactNode;
  issueDisabledReason?: string;
}) {
  const totals = drawTotals(book, draw.drawId);
  const closeout = !locked && draw.final ? buildDraftPacketPreview(book, draw.drawId).totals.final?.overall : undefined;
  const blockers = issueBlockers(book, draw.drawId);
  const gate = issueGate(blockers, pending);
  const visibleReasons = visibleIssueReasons(book, gate.reasons);

  return (
    <section className="draw-summary" aria-label="Draw totals">
      <dl className="draw-totals">
        {totals.charges.map((charge) => (
          <div key={charge.kind}>
            <dt>{charge.kind === 'contingency' ? book.contingency.label : drawChargeLabels[charge.kind]}</dt>
            <dd>{formatMoney(charge.amountCents)}</dd>
          </div>
        ))}
        <div className="is-total">
          <dt>Customer charge</dt>
          <dd>{formatMoney(totals.grossCents)}</dd>
        </div>
        {closeout ? <>
          <div><dt>Billed to date</dt><dd>{formatMoney(closeout.billedCents)}</dd></div>
          <div><dt>Variance</dt><dd>{formatVariance(closeout.varianceCents)}</dd></div>
        </> : null}
      </dl>
      {locked && draw.issue?.original ? (
        <p className="draws-meta">
          Submitted {displayDate(draw.issue.snapshot.issueDate)} as {drawKindLabel(draw)} {draw.issue.drawNumber}. Carried from earlier records; {isFiledOriginal(draw.issue.original) ? 'the filed original is in the Packet view.' : 'the source records hold no original for it.'}
        </p>
      ) : locked ? (
        <p className="draws-meta">
          Issued {displayDate(draw.issue?.snapshot.issueDate)} as {drawKindLabel(draw)} {draw.issue?.drawNumber}{draw.issue?.invoiceNumber ? ` (${draw.issue.invoiceNumber})` : ''} by {actorText(draw.issue?.actor)}.
        </p>
      ) : (
        <div className="issue-row">
          {visibleReasons.length > 0 || issueDisabledReason ? (
            <ul className="issue-blockers" aria-label="Before this Draw can be issued">
              {issueDisabledReason && <li>{issueDisabledReason}</li>}
              {visibleReasons.map((code) => (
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
