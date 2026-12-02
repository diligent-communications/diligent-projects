/** Case-insensitive substring search on the number or the displayed customer name. */
export function matchesInvoiceQuery(row: { number: string | null; customerName: string | null }, query: string): boolean {
  const text = query.trim().toLowerCase();
  return !text || (row.number ?? '').toLowerCase().includes(text) || (row.customerName ?? '').toLowerCase().includes(text);
}
