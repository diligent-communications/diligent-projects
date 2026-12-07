import { contingencyLedger, lineAvailability, recordedContractAcceptance, requireId, usesLineFinishTransfer } from './engine.ts';
import { DrawsError, isBillingHeld, isWholeCents, type CustomerDrawAudit, type DrawBook } from './model.ts';

export const maxCustomerDrawDescriptionLength = 160;

type Confirmed = { customerDrawId: string; confirmedRevision: number };
export type RecordCustomerDraw = Confirmed & {
  type: 'record_customer_draw';
  sourceLineId: string | null;
  amountCents: number;
  description: string;
  date: string;
  confirmedAvailableCents: number;
};
export type ReverseCustomerDraw = Confirmed & { type: 'reverse_customer_draw'; confirmedCents: number };
export type CustomerDrawCommand = RecordCustomerDraw | ReverseCustomerDraw;

export function customerDrawsActive(book: DrawBook): boolean {
  return !isBillingHeld(book)
    && book.pricing !== 'cost_plus' && book.amountsIncludeTax === true
    && recordedContractAcceptance(book).acceptedRevision !== null
    && !book.draws.some((draw) => draw.status === 'issued' && draw.issue?.snapshot.final);
}

/** Quotes use the saved gross amounts, including every contractor draft. */
export function customerDrawSources(book: DrawBook) {
  if (!customerDrawsActive(book)) return [];
  const sources = book.lines.filter((line) => !line.done && usesLineFinishTransfer(book, line)).map((line) => ({
    sourceLineId: line.lineId as string | null,
    label: line.label,
    availableCents: lineAvailability(book, line).remainingCents ?? 0,
  }));
  const pool = contingencyLedger(book);
  sources.push({ sourceLineId: null, label: pool.label, availableCents: pool.remainingCents ?? 0 });
  return sources.filter((source) => source.availableCents > 0);
}

function validCustomerDrawDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export function validateCustomerDrawPurchase(amountCents: number | null, description: string, date: string): asserts amountCents is number {
  if (!isWholeCents(amountCents) || amountCents === 0 || !description.trim()
      || description.trim().length > maxCustomerDrawDescriptionLength || !validCustomerDrawDate(date)) {
    throw new DrawsError('customer_draw_invalid');
  }
}

export function changeCustomerDraw(
  book: DrawBook,
  command: CustomerDrawCommand,
  context: { actor: CustomerDrawAudit['actor']; requestId: string; now: string; baseRevision?: number; lineTransferOwner?: boolean },
): DrawBook {
  if (context.lineTransferOwner !== true) throw new DrawsError('forbidden');
  if (isBillingHeld(book)) throw new DrawsError('carried_billing_held');
  if (command.confirmedRevision !== context.baseRevision) throw new DrawsError('customer_draw_confirmation_stale');
  const customerDrawId = requireId(command.customerDrawId);
  const existing = book.customerDraws?.find((entry) => entry.customerDrawId === customerDrawId);
  const audit = { actor: context.actor, requestId: context.requestId, at: context.now };
  if (command.type === 'reverse_customer_draw') {
    if (!existing || existing.reversal) throw new DrawsError('customer_draw_not_active', { customerDrawId });
    if (command.confirmedCents !== existing.amountCents) throw new DrawsError('customer_draw_confirmation_stale');
    const next = structuredClone(book);
    const entry = next.customerDraws?.find((item) => item.customerDrawId === customerDrawId);
    if (entry) entry.reversal = audit;
    return next;
  }
  if (existing) throw new DrawsError('customer_draw_exists', { customerDrawId });
  const { amountCents, sourceLineId, confirmedAvailableCents, date } = command;
  const description = command.description.trim();
  validateCustomerDrawPurchase(amountCents, description, date);
  const source = customerDrawSources(book).find((choice) => choice.sourceLineId === sourceLineId);
  if (!source) throw new DrawsError('customer_draw_source_ineligible', { sourceLineId });
  if (amountCents > source.availableCents) throw new DrawsError('customer_draw_limit', { availableCents: source.availableCents });
  if (confirmedAvailableCents !== source.availableCents) throw new DrawsError('customer_draw_confirmation_stale');
  const next = structuredClone(book);
  (next.customerDraws ??= []).push({ ...audit, customerDrawId, sourceLineId, sourceLabel: source.label, amountCents, description, date });
  return next;
}
