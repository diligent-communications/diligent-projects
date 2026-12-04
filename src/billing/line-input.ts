import { DrawsError, parseMoney } from '../draws/model.ts';
import { invoiceLineAmount } from './engine.ts';

export type InvoiceLinePricing =
  | { amountCents: number }
  | { quantityThousandths: number; unitPriceCents: number };

/** Read decimal editor text and send only scaled integers to the catalog. */
export function readLinePricing(quantity: string, unitPrice: string, amount: string, savedAmount?: number):
  | { pricing: InvoiceLinePricing; amountCents: number }
  | { message: string; field: 'quantity' | 'unitPrice' | 'amount'; partial?: true } {
  const qty = quantity.trim();
  const price = unitPrice.trim();
  if (!qty && !price) {
    try {
      const amountCents = savedAmount ?? parseMoney(amount);
      if (amountCents !== null && amountCents > 0) return { pricing: { amountCents }, amountCents };
    } catch {
      // The amount and unit price have different recovery text.
    }
    return { field: 'amount', message: 'Enter an amount greater than zero with up to two decimal places.' };
  }
  if (!qty || !price) return { field: qty ? 'unitPrice' : 'quantity', message: 'Enter both quantity and unit price.', partial: true };
  if (!/^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(qty)) {
    return { field: 'quantity', message: 'Enter a quantity with up to three decimal places.' };
  }
  const [whole, fraction = ''] = qty.split('.');
  const quantityThousandths = Number(whole + fraction.padEnd(3, '0'));
  if (!Number.isSafeInteger(quantityThousandths)) return { field: 'quantity', message: 'That quantity is outside the supported range.' };
  let unitPriceCents: number | null;
  try {
    unitPriceCents = parseMoney(price);
  } catch (error) {
    if (error instanceof DrawsError && error.code === 'amount_out_of_range') {
      return { field: 'unitPrice', message: 'That unit price is outside the supported range.' };
    }
    unitPriceCents = null;
  }
  if (unitPriceCents === null) return { field: 'unitPrice', message: 'Enter a unit price with up to two decimal places.' };
  let amountCents: number;
  try {
    amountCents = invoiceLineAmount(quantityThousandths, unitPriceCents);
  } catch {
    return { field: 'unitPrice', message: 'The calculated amount is outside the supported range.' };
  }
  if (amount.trim() && !matchesAmount(amount, amountCents)) {
    return { field: 'amount', message: 'Clear the entered amount or match it to quantity × unit price.' };
  }
  return { pricing: { quantityThousandths, unitPriceCents }, amountCents };
}

function matchesAmount(text: string, cents: number): boolean {
  try {
    return parseMoney(text) === cents;
  } catch {
    return false;
  }
}
