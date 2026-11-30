export const wholeQuantityMessage = 'Enter a whole quantity';

export type QuantityInput = {
  text: string;
  error: string;
  quantity: number | null;
};

export function quantityFromCommitted(quantity: number | null): QuantityInput {
  return {
    text: quantity == null ? '' : String(quantity),
    error: '',
    quantity,
  };
}

/** Keep the characters the user typed. A non-whole value stays on screen and does not change the stored quantity. */
export function applyQuantityText(current: QuantityInput, raw: string): QuantityInput {
  if (raw.trim() === '') return { text: '', error: '', quantity: null };
  if (!/^\d+$/.test(raw.trim())) {
    return { text: raw, error: wholeQuantityMessage, quantity: current.quantity };
  }
  const quantity = Number(raw.trim());
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    return { text: raw, error: wholeQuantityMessage, quantity: current.quantity };
  }
  return { text: String(quantity), error: '', quantity };
}
