import { checkedAdd, checkedSum, type DrawBook, type OwnerContractAmounts, type OwnerItemAdjustment } from './model.ts';

export function ownerContractAmounts(book: DrawBook | null): OwnerContractAmounts | null {
  const packet = book?.acceptedPackets?.at(-1)?.packet;
  const signedCents = packet?.contractorChargeCents;
  if (!packet || signedCents == null || packet.contract.terms.pricing !== 'fixed_price') return null;
  const adjustmentCents = checkedSum((book?.ownerItemAdjustments ?? []).map(({ deltaCents }) => deltaCents));
  return { signedCents, adjustmentCents, operativeCents: checkedAdd(signedCents, adjustmentCents) };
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
