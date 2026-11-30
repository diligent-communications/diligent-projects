export const wholeQuantityMessage = 'Enter a whole quantity';

export type QuantityInput = {
  text: string;
  error: string;
  quantity: number | null;
};

/** Display text bound to the committed draft quantity it was typed against. */
export type QuantityField = QuantityInput & {
  committed: number | null;
};

export function quantityFromCommitted(quantity: number | null): QuantityInput {
  return {
    text: quantity == null ? '' : String(quantity),
    error: '',
    quantity,
  };
}

export function quantityFieldFromCommitted(quantity: number | null): QuantityField {
  return { ...quantityFromCommitted(quantity), committed: quantity };
}

/** Keep invalid in-progress text while its committed quantity is unchanged. An outside replacement resyncs the box. */
export function reconcileQuantityField(field: QuantityField | undefined, committed: number | null): QuantityField {
  if (!field || field.committed !== committed) return quantityFieldFromCommitted(committed);
  return field;
}

export function quantityFieldAfterTyping(committed: number | null, raw: string): QuantityField {
  return { ...applyQuantityText(quantityFromCommitted(committed), raw), committed };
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
