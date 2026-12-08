/**
 * Print-only projection of the current Draws Sheet. Hidden on screen so screen geometry stays identical;
 * shown in `@media print` as a semantic multi-page HTML table using the exact rows, figures, totals,
 * held-basis suppression and existing held/draft wording already computed for the Draws screen.
 */
import { displayDate } from '../ui/display-date.ts';
import { ownValue, type DrawInvoiceFact } from './client.ts';
import { Money, sheetMoney } from './DrawHelperPanel.tsx';
import {
  drawKindLabel,
  drawPickerLabel,
  pendingDrawNumber,
  type DrawSheetRow,
  type DrawShow,
} from './draws-sheet.ts';
import { ReadOnlyDrawAmount } from './DrawsSheet.tsx';
import { contingencyLedger, drawTotals, isHeldCarriedDraft } from './engine.ts';
import {
  drawChargeLabels,
  formatMoney,
  formatRate,
  isBillingHeld,
  isFiledOriginal,
  type Actor,
  type ArchivedFigure,
  type Draw,
  type DrawBook,
  type OwnerContractAmounts,
} from './model.ts';
import { workingDrawAllocationLabel } from './owner-items.ts';
import { buildDraftPacketPreview, formatVariance } from './packet.ts';
import {
  drawJobSummary,
  heldHistoryView,
  lineFinish,
  lineLimitCell,
  type DrawColumnAmounts,
} from './sheet-figures.ts';

type Props = {
  book: DrawBook;
  draw: Draw;
  drawLabel: string;
  locked: boolean;
  costPlusJob: boolean;
  orderedDraws: readonly Draw[];
  numbers: ReadonlyMap<string, number | undefined>;
  invoices?: Record<string, DrawInvoiceFact>;
  sheet: readonly DrawSheetRow[];
  amounts: DrawColumnAmounts;
  shown: number;
  total: number;
  filter: string;
  show: DrawShow;
  ownerAmounts: OwnerContractAmounts | null;
  pendingCount: number;
};

function actorText(actor: Actor | undefined): string {
  if (!actor) return 'someone';
  return actor.label ?? (actor.kind === 'agent' ? 'an agent' : 'a person');
}

function HeldPrintFigures({ title, figures }: { title: string; figures: readonly ArchivedFigure[] }) {
  if (figures.length === 0) return null;
  return (
    <div>
      <dt>{title}</dt>
      {figures.map((figure, index) => (
        <dd key={`${figure.sourceRef}-${index}`}>
          {figure.label} <strong className="money">{sheetMoney(figure.cents)}</strong>
        </dd>
      ))}
    </div>
  );
}

export function DrawsSheetPrint({
  book,
  draw,
  drawLabel,
  locked,
  costPlusJob,
  orderedDraws,
  numbers,
  invoices,
  sheet,
  amounts,
  shown,
  total,
  filter,
  show,
  ownerAmounts,
  pendingCount,
}: Props) {
  const held = isBillingHeld(book);
  const carriedDraft = !locked && isHeldCarriedDraft(book, draw.drawId);
  const heldHistory = heldHistoryView(book);
  const summary = drawJobSummary(book);
  const billedPercent = summary.contractCents != null && summary.contractCents > 0
    ? Math.round((summary.billedCents / summary.contractCents) * 100)
    : null;
  const ledger = contingencyLedger(book);
  const nextDrawNumber = pendingDrawNumber(orderedDraws);
  const shownNumber = numbers.get(draw.drawId);
  const invoiceFact = ownValue(invoices, draw.drawId);
  const pickerLabel = drawPickerLabel(draw, shownNumber, invoiceFact, nextDrawNumber);
  const totals = drawTotals(book, draw.drawId);
  const closeout = !locked && draw.final && !held ? buildDraftPacketPreview(book, draw.drawId).totals.final?.overall : undefined;
  const trimmedFilter = filter.trim();
  const filtered = shown !== total || Boolean(trimmedFilter) || show !== 'All';
  const printableRows = sheet.filter((row) => row.kind !== 'add' && row.kind !== 'change-order-add');
  const colCount = 2 + orderedDraws.length + (costPlusJob ? 0 : 1) + 3;

  return (
    <article className="draws-sheet-print" aria-label={`Printable Draws sheet for ${pickerLabel}`}>
      <header className="draws-sheet-print-head">
        <div>
          <h2>
            Draws · {pickerLabel}
            {costPlusJob ? ' · Cost-Plus' : null}
          </h2>
          <p className="draws-meta">
            {book.customerLabel} · {book.jobLabel}
            {filtered ? ` · ${shown} of ${total} lines${show !== 'All' ? ` · ${show}` : ''}${trimmedFilter ? ` · Filter: ${trimmedFilter}` : ''}` : null}
          </p>
        </div>
      </header>

      {!locked ? (
        <p className="draws-sheet-print-notice is-draft" role="note">
          Draft preview — not yet issued. Nothing here is final until the Draw is issued.
        </p>
      ) : null}
      {held ? (
        <p className="draws-sheet-print-notice is-held" role="note">
          Billing is held until a contract and funding basis is approved. These figures are history from earlier records, not a balance to bill.
          {carriedDraft ? ' Carried draft preserved while billing is held.' : null}
        </p>
      ) : null}
      {!locked && pendingCount > 0 ? (
        <p className="draws-sheet-print-notice" role="status">
          Edits not yet applied are not in this preview.
        </p>
      ) : null}

      <div className="draws-sheet-print-job-summary" role="group" aria-label="Draws job summary">
        {'billingHeld' in summary ? (
          <>
            <span>Billing <strong>Held</strong></span>
            <span>Billed to date <strong className="money">{sheetMoney(summary.billedCents)}</strong></span>
          </>
        ) : (
          <>
            <span>{ownerAmounts ? workingDrawAllocationLabel : 'Contract'} <strong className="money">{summary.contractCents == null ? '—' : sheetMoney(summary.contractCents)}</strong></span>
            <span>Billed <strong className="money">{sheetMoney(summary.billedCents)}</strong>{billedPercent === null ? '' : ` (${billedPercent}%)`}</span>
            <span>Left <strong className="money">{summary.leftCents == null ? '—' : sheetMoney(summary.leftCents)}</strong></span>
          </>
        )}
        <span>
          {ledger.label}{' '}
          <strong className="money">
            {'billingHeld' in summary ? 'held' : ledger.allocatedCents == null ? 'not funded' : `${sheetMoney(ledger.remainingCents ?? 0)} left`}
          </strong>
        </span>
      </div>

      {heldHistory ? (
        <section className="draws-sheet-print-held" aria-label="Held billing history">
          <dl>
            <div>
              <dt>Billed to date (submitted, not payments)</dt>
              <dd><strong className="money">{sheetMoney(heldHistory.billedToDateCents)}</strong></dd>
            </div>
            <HeldPrintFigures title="Archived, as recorded" figures={heldHistory.archived} />
            <HeldPrintFigures title="Approved in the earlier records" figures={heldHistory.approved} />
            <HeldPrintFigures title="Pending, not authorized" figures={heldHistory.pending} />
          </dl>
          <p className="draws-meta">{heldHistory.computedLimits}</p>
        </section>
      ) : null}

      <table
        className="draws-table draws-sheet-print-table"
        data-many-draws={orderedDraws.length > 5 ? 'true' : undefined}
        aria-label={`Lines on ${drawLabel}`}
      >
        <thead>
          <tr>
            <th scope="col" className="draws-sheet-print-item">Estimate line</th>
            <th scope="col" className="draws-num">Approved</th>
            {orderedDraws.map((item) => {
              const itemNumber = numbers.get(item.drawId);
              const itemInvoice = ownValue(invoices, item.drawId);
              const invoiceNumber = itemInvoice?.number ?? item.issue?.invoiceNumber;
              const state = item.status === 'draft' ? 'Draft' : itemInvoice?.status === 'void' ? 'Void' : 'Issued';
              const subtitle = [
                ...(drawKindLabel(item) === 'Final Draw' ? ['Final'] : []),
                itemNumber === undefined ? `after Draw ${nextDrawNumber}` : state,
                ...(invoiceNumber && item.issue ? [invoiceNumber] : []),
              ].join(' · ');
              const selected = item.drawId === draw.drawId;
              return (
                <th key={item.drawId} scope="col" className={`draws-num${selected ? ' is-selected-draw' : ''}`}>
                  <span>{itemNumber === undefined ? 'Draft' : `Draw ${itemNumber}`}</span>
                  <span className="draws-sheet-print-sub">{subtitle}</span>
                </th>
              );
            })}
            {costPlusJob ? null : <th scope="col" className="draws-num">%</th>}
            <th scope="col" className="draws-num">Left</th>
            <th scope="col" className="draws-num">Final</th>
            <th scope="col" className="draws-num">Difference</th>
          </tr>
        </thead>
        <tbody>
          {printableRows.length === 0 ? (
            <tr>
              <td colSpan={colCount} className="draws-empty">This Draw has no lines.</td>
            </tr>
          ) : printableRows.map((row) => {
            if (row.kind === 'band') {
              return (
                <tr key={row.key} className={row.className} data-sheet-print-row="band">
                  <th scope="colgroup" colSpan={colCount}>{row.name}</th>
                </tr>
              );
            }
            if (row.kind === 'total') {
              const limit = costPlusJob && row.key !== 'whole-job' ? row.totals.billableCents ?? null : row.totals.leftCents;
              return (
                <tr key={row.key} className="is-total" data-sheet-print-row="total" data-total-key={row.key}>
                  <th scope="row" className="draws-sheet-print-item">{row.label}</th>
                  <td className="draws-num"><Money cents={row.totals.approvedCents} /></td>
                  {orderedDraws.map((item) => (
                    <td key={item.drawId} className={`draws-num${item.drawId === draw.drawId ? ' is-selected-draw' : ''}`}>
                      <ReadOnlyDrawAmount cents={row.totals.amounts[item.drawId] ?? 0} />
                    </td>
                  ))}
                  {costPlusJob ? null : <td className="draws-num" />}
                  <td className="draws-num"><Money cents={limit} /></td>
                  <td className="draws-num"><Money cents={row.totals.finalCents} /></td>
                  <td className="draws-num"><Money cents={row.totals.differenceCents} /></td>
                </tr>
              );
            }
            if (row.kind === 'contingency') {
              const charge = row.row;
              const meta = [row.lineLabel ? `For ${row.lineLabel}` : null, charge.costCode ? `Cost code ${charge.costCode}` : null].filter(Boolean).join(' · ');
              return (
                <tr key={row.key} data-sheet-print-row="contingency" data-row-id={charge.rowId}>
                  <th scope="row" className={`draws-sheet-print-item${row.indented ? ' is-indented' : ''}`}>
                    <span>Contingency · {charge.description}</span>
                    {meta ? <div className="draws-meta draws-sheet-print-note">{meta}</div> : null}
                  </th>
                  <td className="draws-num"><Money cents={null} /></td>
                  {orderedDraws.map((item) => (
                    <td key={item.drawId} className={`draws-num${item.drawId === draw.drawId ? ' is-selected-draw' : ''}`}>
                      <Money cents={item.drawId === row.drawId ? charge.amountCents : null} />
                    </td>
                  ))}
                  {costPlusJob ? null : <td className="draws-num"><Money cents={null} /></td>}
                  <td className="draws-num"><Money cents={null} /></td>
                  <td className="draws-num"><Money cents={charge.amountCents} /></td>
                  <td className="draws-num"><Money cents={charge.amountCents} /></td>
                </tr>
              );
            }
            if (row.kind === 'change-order-draft') {
              const savedNote = draw.entries.find((entry) => entry.lineId === row.order.changeOrderId)?.note ?? '';
              return (
                <tr key={row.key} data-sheet-print-row="change-order-draft" data-line-id={row.order.changeOrderId}>
                  <th scope="row" className={`draws-sheet-print-item${row.indented ? ' is-indented' : ''}`}>
                    <span>CO draft · {row.order.description}</span>
                    <span className="draws-sheet-print-tag">Draft</span>
                    {savedNote ? <div className="draws-meta draws-sheet-print-note">{savedNote}</div> : null}
                  </th>
                  <td className="draws-num"><Money cents={row.order.amountCents} /></td>
                  {orderedDraws.map((item) => (
                    <td key={item.drawId} className={`draws-num${item.drawId === draw.drawId ? ' is-selected-draw' : ''}`}>
                      <ReadOnlyDrawAmount cents={0} />
                    </td>
                  ))}
                  {costPlusJob ? null : <td className="draws-num"><Money cents={null} /></td>}
                  <td className="draws-num"><Money cents={null} /></td>
                  <td className="draws-num"><Money cents={null} /></td>
                  <td className="draws-num"><Money cents={null} /></td>
                </tr>
              );
            }
            if (row.kind !== 'line') return null;
            const line = row.line;
            const { finalCents, differenceCents } = lineFinish(line);
            const allocation = line.releasedCents == null
              ? null
              : `Bid ${formatMoney(line.acceptedCents)} · Released ${formatMoney(line.releasedCents)}`;
            return (
              <tr key={row.key} className={line.done ? 'is-closed' : undefined} data-sheet-print-row="line" data-line-id={line.lineId}>
                <th scope="row" className={`draws-sheet-print-item${row.indented ? ' is-indented' : ''}`}>
                  <span>{line.group && line.costCode ? `${line.costCode} — ` : ''}{line.label}</span>
                  {line.done ? <span className="draws-sheet-print-tag">Closed</span> : null}
                  {allocation ? <div className="draws-meta draws-sheet-print-note">{allocation}</div> : null}
                  {line.note ? <div className="draws-meta draws-sheet-print-note">{line.note}</div> : null}
                </th>
                <td className="draws-num"><Money cents={line.approvedCents} /></td>
                {orderedDraws.map((item) => {
                  const cents = amounts.get(item.drawId)?.lines.get(line.lineId) ?? 0;
                  return (
                    <td key={item.drawId} className={`draws-num${item.drawId === draw.drawId ? ' is-selected-draw' : ''}`}>
                      {cents === 0 && item.issue ? null : <ReadOnlyDrawAmount cents={cents} />}
                    </td>
                  );
                })}
                {costPlusJob ? null : (
                  <td className="draws-num">
                    {line.pricing === 'cost_plus' ? 'Cost+' : line.percentCompleteBps == null ? <span className="money-missing">—</span> : formatRate(line.percentCompleteBps)}
                  </td>
                )}
                <td className="draws-num"><Money cents={lineLimitCell(line, costPlusJob)} /></td>
                <td className="draws-num"><Money cents={finalCents} /></td>
                <td className="draws-num"><Money cents={differenceCents} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <section className="draws-sheet-print-summary" aria-label="Draw totals">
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
          {closeout ? (
            <>
              <div><dt>Billed to date</dt><dd>{formatMoney(closeout.billedCents)}</dd></div>
              <div><dt>Variance</dt><dd>{formatVariance(closeout.varianceCents)}</dd></div>
            </>
          ) : null}
        </dl>
        {locked && draw.issue?.original ? (
          <p className="draws-meta">
            Submitted {displayDate(draw.issue.snapshot.issueDate)} as {drawKindLabel(draw)} {draw.issue.drawNumber}. Carried from earlier records; {isFiledOriginal(draw.issue.original) ? 'the filed original is in the Packet view.' : 'the source records hold no original for it.'}
          </p>
        ) : locked ? (
          <p className="draws-meta">
            Issued {displayDate(draw.issue?.snapshot.issueDate)} as {drawKindLabel(draw)} {draw.issue?.drawNumber}{draw.issue?.invoiceNumber ? ` (${draw.issue.invoiceNumber})` : ''} by {actorText(draw.issue?.actor)}.
          </p>
        ) : null}
      </section>
    </article>
  );
}
