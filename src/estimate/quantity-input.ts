export const wholeQuantityMessage = 'Enter a whole quantity';

export function pendingQuantityMessage(committed: number | null): string {
  const used = committed == null ? 'no quantity' : String(committed);
  return `${wholeQuantityMessage} (estimate still uses ${used})`;
}

function wholeQuantity(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const quantity = Number(trimmed);
  if (!Number.isSafeInteger(quantity) || quantity < 0) return null;
  return quantity;
}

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

/** Keep the characters the user typed. Nothing here changes the committed quantity. */
export function quantityFieldAfterTyping(committed: number | null, raw: string): QuantityField {
  return { ...applyQuantityText(quantityFromCommitted(committed), raw), committed };
}

/** Keep the characters the user typed. A non-whole value stays on screen and does not change the stored quantity. */
export function applyQuantityText(current: QuantityInput, raw: string): QuantityInput {
  if (wholeQuantity(raw) == null && raw.trim() !== '') {
    return { text: raw, error: pendingQuantityMessage(current.quantity), quantity: current.quantity };
  }
  return { text: raw, error: '', quantity: current.quantity };
}

/** Accept a whole quantity, or an empty box, only when the user leaves the field or presses Enter. */
export function commitQuantityText(committed: number | null, raw: string): QuantityField & { accepted: boolean } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ...quantityFieldFromCommitted(null), accepted: true };
  const quantity = wholeQuantity(raw);
  if (quantity == null) {
    return {
      text: raw,
      error: pendingQuantityMessage(committed),
      quantity: committed,
      committed,
      accepted: false,
    };
  }
  return { ...quantityFieldFromCommitted(quantity), accepted: true };
}

/** An error, or typed text that is not the committed quantity yet, must not be pinned into a proposal. */
export function quantityEditUnresolved(field: QuantityField): boolean {
  if (field.error) return true;
  const expected = field.committed == null ? '' : String(field.committed);
  return field.text.trim() !== expected;
}

export function quantityEditsBlockPreview(fields: Iterable<QuantityField>): boolean {
  for (const field of fields) {
    if (quantityEditUnresolved(field)) return true;
  }
  return false;
}
