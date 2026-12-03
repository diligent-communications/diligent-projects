import {
  checkedAdd, checkedSum, type DrawAuthorization, type DrawItemFields, type DrawPaperFacts,
  type ScheduleValueRow, type ScheduleValues,
} from './model.ts';

export function scheduleValues(contract: number | null, previous: number, current: number): ScheduleValues {
  const billed = checkedAdd(previous, current);
  if (contract == null) return [null, previous, current, null, null, null];
  const projected = Math.max(contract, billed);
  return [contract, previous, current, contract - billed, projected, projected - contract];
}

export function scheduleScope(line: DrawItemFields & { label: string }) {
  const item = [line.itemCode, line.itemName].filter(Boolean).join(' - ');
  return item ? `${item}  ${line.label}` : line.label;
}

function percentTenths(billed: number, contract: number | null) {
  if (contract == null) return null;
  if (contract <= 0 || billed <= 0) return 0;
  if (billed >= contract) return 1000;
  // Round the ratio to tenths of a percent without overflowing safe integer cents.
  return Number((2000n * BigInt(billed) + BigInt(contract)) / (2n * BigInt(contract)));
}

export function freezeDrawPaper(
  sections: { band: string; rows: ScheduleValueRow[] }[],
  authorization?: DrawAuthorization,
  changeOrderAuthorization?: DrawAuthorization,
  hadPool = false,
): DrawPaperFacts {
  const rows = sections.flatMap((section) => section.rows);
  const sum = (column: number) => checkedSum(rows.map(({ values }) => values[column]!));
  const known = rows.every(({ values }) => values[0] != null);
  const approvedCents = known ? sum(0) : null;
  const previousCents = sum(1);
  const currentCents = sum(2);
  const billedCents = checkedAdd(previousCents, currentCents);
  return {
    sections,
    totals: [approvedCents, previousCents, currentCents, known ? sum(3) : null, known ? sum(4) : null, known ? sum(5) : null],
    cover: {
      approvedCents, previousCents, currentCents, billedCents,
      balanceCents: approvedCents == null ? null : approvedCents - billedCents,
      billedTenths: percentTenths(billedCents, approvedCents),
      rowCount: rows.filter(({ values }) => values[2] !== 0).length,
    },
    ...(authorization ? { authorization: { ...authorization } } : {}),
    ...(changeOrderAuthorization ? { changeOrderAuthorization: { ...changeOrderAuthorization } } : {}),
    ...(hadPool ? { pool: true as const } : {}),
  };
}
