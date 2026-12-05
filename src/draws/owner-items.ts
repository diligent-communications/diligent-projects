import { checkedAdd, checkedSum, localBusinessDate, type DrawBook, type OwnerContractAmounts, type OwnerItemAdjustment } from './model.ts';
import { liveContractSigning } from './contract.ts';

export const operativeContractLabel = 'Operative contract';
export const workingDrawAllocationLabel = 'Working Draw allocation';

export function ownerContractLabel(basis?: OwnerContractAmounts['basis']) {
  return basis === 'signed' ? 'Signed contract' : 'Accepted contract';
}

export function ownerContractAmounts(book: DrawBook | null): OwnerContractAmounts | null {
  const accepted = book?.acceptedPackets?.at(-1);
  const signedCents = accepted?.packet.contractorChargeCents;
  if (!accepted || signedCents == null || accepted.packet.contract.terms.pricing !== 'fixed_price') return null;
  const adjustmentCents = checkedSum((book?.ownerItemAdjustments ?? []).slice(accepted.ownerAdjustmentCount ?? 0).map(({ deltaCents }) => deltaCents));
  const signing = liveContractSigning(book, { acceptedRevision: accepted.estimateRevision, packetDigest: accepted.packet.digest, locked: true });
  return { signedCents, adjustmentCents, operativeCents: checkedAdd(signedCents, adjustmentCents), basis: signing ? 'signed' : 'accepted' };
}

export function applyOwnerItemAdjustment(book: DrawBook, adjustment: OwnerItemAdjustment): DrawBook {
  const { action, line, owner, index } = adjustment;
  const mark = action === 'mark';
  const targetIds = new Set([line.lineId, ...owner.children.map((child) => child.lineId)]);
  const lines = mark ? book.lines.filter((item) => item.lineId !== line.lineId) : [...book.lines];
  if (!mark) lines.splice(index, 0, line);
  return {
    ...book,
    lines,
    ownerItems: mark ? [...(book.ownerItems ?? []), owner] : book.ownerItems?.filter((item) => item.lineId !== line.lineId),
    ownerItemAdjustments: [...(book.ownerItemAdjustments ?? []), adjustment],
    draws: mark ? book.draws.map((draw) => draw.status === 'draft' ? { ...draw, entries: draw.entries.flatMap((entry) =>
      !targetIds.has(entry.lineId) ? [entry] : entry.note ? [{ ...entry, currentCents: 0, percentCompleteBps: null }] : [],
    ) } : draw) : book.draws,
  };
}

/**
 * The host's business day of each owner-item change, keyed by its requestId: the local calendar, with its
 * daylight-saving rule at that instant, that dates an issued Draw. `draws.get_book` derives it on the host for every
 * read; it is never stored. A saved time that is not a readable instant is left out.
 */
export function ownerItemHostDays(book: DrawBook): Record<string, string> {
  const days: Record<string, string> = {};
  for (const { requestId, at } of book.ownerItemAdjustments ?? []) {
    try {
      days[requestId] = localBusinessDate(at);
    } catch {
      // Not a readable instant: the change log keeps its saved text.
    }
  }
  return days;
}

/** The host business days from a `draws.get_book` answer; none when the read failed or the server predates them. */
export function ownerItemDaysFromAnswer(
  answer: { ok: true; result: unknown } | { ok: false },
): Readonly<Record<string, string>> {
  if (!answer.ok) return {};
  const days = (answer.result as { data?: { ownerItemDays?: unknown } } | null)?.data?.ownerItemDays;
  if (!days || typeof days !== 'object') return {};
  return Object.fromEntries(Object.entries(days).filter(([, day]) => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)));
}

/**
 * A change's day in the change log: the host's business day, the same for every viewer. Without one (an older or
 * unreachable server, or an unreadable saved time) it is the saved text's own date, as before.
 */
export function changeLogDay(requestId: string, at: string, hostDays: Readonly<Record<string, string>>) {
  return Object.hasOwn(hostDays, requestId) ? hostDays[requestId]! : at.slice(0, 10);
}
