import { EstimateInputError, estimateRows, formatQuantity, readEstimateDraft, manualCostBaseline, manualCostTextUnapplied, setQuantityThousandths, type EstimateDraft, type EstimateTemplate, type StoredQuantity } from './model.ts';

export const decimalQuantityMessage = 'Enter a quantity with up to three decimal places';
export const quantityOutOfRangeMessage = 'That quantity is outside the range this estimate can store. The draft was not changed.';

export function pendingQuantityMessage(committed: StoredQuantity): string {
  const used = committed == null ? 'no quantity' : formatQuantity(committed);
  return `${decimalQuantityMessage} (estimate still uses ${used})`;
}

function parseQuantityThousandths(raw: string): number | null {
  const text = raw.trim();
  if (!/^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  const quantity = Number(whole + fraction.padEnd(3, '0'));
  return Number.isSafeInteger(quantity) ? quantity : null;
}

function matchesLegacyQuantity(text: string, committed: StoredQuantity): boolean {
  return typeof committed === 'string' && text.trim() === formatQuantity(committed);
}

export type QuantityInput = {
  text: string;
  error: string;
  quantity: StoredQuantity;
};

/** Display text bound to the committed draft quantity it was typed against. */
export type QuantityField = QuantityInput & {
  committed: StoredQuantity;
};

export function quantityFromCommitted(quantity: StoredQuantity): QuantityInput {
  return {
    text: quantity == null ? '' : formatQuantity(quantity),
    error: '',
    quantity,
  };
}

export function quantityFieldFromCommitted(quantity: StoredQuantity): QuantityField {
  return { ...quantityFromCommitted(quantity), committed: quantity };
}

/** Keep invalid in-progress text while its committed quantity is unchanged. An outside replacement resyncs the box. */
export function reconcileQuantityField(field: QuantityField | undefined, committed: StoredQuantity): QuantityField {
  if (!field || field.committed !== committed) return quantityFieldFromCommitted(committed);
  return field;
}

/** Keep the characters the user typed. Nothing here changes the committed quantity. */
export function quantityFieldAfterTyping(committed: StoredQuantity, raw: string): QuantityField {
  return { ...applyQuantityText(quantityFromCommitted(committed), raw), committed };
}

/** Keep the characters the user typed. An invalid value stays on screen and does not change the stored quantity. */
export function applyQuantityText(current: QuantityInput, raw: string): QuantityInput {
  if (matchesLegacyQuantity(raw, current.quantity)) {
    return { text: raw, error: '', quantity: current.quantity };
  }
  if (parseQuantityThousandths(raw) == null && raw.trim() !== '') {
    return { text: raw, error: pendingQuantityMessage(current.quantity), quantity: current.quantity };
  }
  return { text: raw, error: '', quantity: current.quantity };
}

/** Accept a quantity, or an empty box, only when the user leaves the field or presses Enter. */
export function commitQuantityText(committed: StoredQuantity, raw: string): QuantityField & { accepted: boolean } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ...quantityFieldFromCommitted(null), accepted: true };
  if (matchesLegacyQuantity(trimmed, committed)) {
    return { ...quantityFieldFromCommitted(committed), accepted: true };
  }
  const quantity = parseQuantityThousandths(raw);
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
  if (typeof field.committed === 'string') return !matchesLegacyQuantity(field.text, field.committed);
  return field.text.trim() === '' ? field.committed !== null : parseQuantityThousandths(field.text) !== field.committed;
}

export function quantityEditsBlockPreview(fields: Iterable<QuantityField>): boolean {
  for (const field of fields) {
    if (quantityEditUnresolved(field)) return true;
  }
  return false;
}

export type QuantityCommit = { lineId: string; committed: StoredQuantity; quantity: number | null };

/**
 * Typed quantities that are safe to save when the user leaves without pressing Enter or leaving the field:
 * pagehide, a hidden tab, Back or switching screens. Invalid text stays pending.
 */
export function pendingQuantityCommits(fields: Record<string, QuantityField>): QuantityCommit[] {
  const commits: QuantityCommit[] = [];
  for (const [lineId, field] of Object.entries(fields)) {
    if (!quantityEditUnresolved(field)) continue;
    const next = commitQuantityText(field.committed, field.text);
    if (!next.accepted || typeof next.quantity === 'string' || next.quantity === field.committed) continue;
    commits.push({ lineId, committed: field.committed, quantity: next.quantity });
  }
  return commits;
}

/** The field shown for a typed quantity the draft refused: the text stays, with why it was not saved. */
export function refusedQuantityField(committed: StoredQuantity, raw: string, error: unknown): QuantityField {
  return {
    text: raw,
    quantity: committed,
    committed,
    error: error instanceof EstimateInputError && error.code === 'amount_out_of_range'
      ? quantityOutOfRangeMessage
      : pendingQuantityMessage(committed),
  };
}

export type PendingQuantitySave = {
  draft: EstimateDraft;
  /** Lines whose typed quantity is now in the draft. Only these leave pending state. */
  applied: string[];
  /** Lines whose typed quantity the draft refused. Their text and error stay pending, so the preview stays blocked. */
  refused: Record<string, QuantityField>;
};

/**
 * Apply exit commits only over the quantity each was typed against, so a blur that already saved it is not repeated.
 * An out-of-range quantity is never saved; it is reported as refused, not applied.
 */
export function savePendingQuantities(draft: EstimateDraft, commits: QuantityCommit[]): PendingQuantitySave {
  let next = readEstimateDraft(draft);
  const applied: string[] = [];
  const refused: Record<string, QuantityField> = {};
  for (const commit of commits) {
    const line = next.lines.find((item) => item.lineId === commit.lineId);
    if (!line || line.quantityThousandths !== commit.committed) continue;
    try {
      next = setQuantityThousandths(next, commit.lineId, commit.quantity);
      applied.push(commit.lineId);
    } catch (error) {
      refused[commit.lineId] = refusedQuantityField(commit.committed, commit.quantity == null ? '' : formatQuantity(commit.quantity), error);
    }
  }
  return { draft: next, applied, refused };
}

export function applyPendingQuantities(draft: EstimateDraft, commits: QuantityCommit[]): EstimateDraft {
  return savePendingQuantities(draft, commits).draft;
}

/** Manual cost box text bound to the applied manual cost it was typed against. */
export type ManualCostField = { text: string; baseline: number | null };

export function manualCostFieldFromBaseline(baseline: number | null): ManualCostField {
  return { text: baseline == null ? '' : (baseline / 100).toFixed(2), baseline };
}

/** Keep typed manual cost text while the applied amount is unchanged. Apply, Reconnect or an outside change resyncs the box. */
export function reconcileManualCostField(field: ManualCostField | undefined, baseline: number | null): ManualCostField {
  if (!field || field.baseline !== baseline) return manualCostFieldFromBaseline(baseline);
  return field;
}

/**
 * Typed estimate input that is on screen but not in the draft. The job screen holds it, so switching between
 * Job, Estimate and Preview, or going Back, keeps the text and its preview block until it is applied or cleared.
 */
export type PendingEstimateEdits = {
  quantityFields: Record<string, QuantityField>;
  manualCostFields: Record<string, ManualCostField>;
  sheetFields?: Record<string, { text: string; error?: string }>;
};

export const noPendingEstimateEdits: PendingEstimateEdits = { quantityFields: {}, manualCostFields: {} };

/** Each line's field as shown: pending text where it still matches the draft, otherwise the draft's own value. */
export function visiblePendingEdits(edits: PendingEstimateEdits, template: EstimateTemplate, draft: EstimateDraft): PendingEstimateEdits {
  const visible: PendingEstimateEdits = { quantityFields: {}, manualCostFields: {} };
  for (const row of estimateRows(template, draft)) {
    if (row.kind !== 'line') continue;
    visible.quantityFields[row.lineId] = reconcileQuantityField(edits.quantityFields[row.lineId], row.projection.quantityThousandths);
    visible.manualCostFields[row.lineId] = reconcileManualCostField(edits.manualCostFields[row.lineId], manualCostBaseline(row.projection));
  }
  return visible;
}

/** True while a typed quantity or manual cost is not in the draft. It blocks a preview and warns on unload on every screen. */
export function pendingEditsBlockPreview(edits: PendingEstimateEdits, template: EstimateTemplate, draft: EstimateDraft): boolean {
  if (edits.sheetFields && Object.keys(edits.sheetFields).length) return true;
  const visible = visiblePendingEdits(edits, template, draft);
  if (quantityEditsBlockPreview(Object.values(visible.quantityFields))) return true;
  return Object.values(visible.manualCostFields).some((field) => manualCostTextUnapplied(field.text, field.baseline));
}

/**
 * Drop pending text typed against a value the draft no longer holds. Hiding it is not enough: if the draft later
 * returns to that old value (another tab saves it back, or Reconnect clears the manual cost), the text would come back.
 * Text typed against the current draft value stays. Returns the same object when nothing is dropped.
 */
export function prunePendingEdits(edits: PendingEstimateEdits, template: EstimateTemplate, draft: EstimateDraft): PendingEstimateEdits {
  const quantities = new Map<string, StoredQuantity>();
  const baselines = new Map<string, number | null>();
  for (const row of estimateRows(template, draft)) {
    if (row.kind !== 'line') continue;
    quantities.set(row.lineId, row.projection.quantityThousandths);
    baselines.set(row.lineId, manualCostBaseline(row.projection));
  }
  let changed = false;
  const quantityFields: Record<string, QuantityField> = {};
  for (const [lineId, field] of Object.entries(edits.quantityFields)) {
    if (quantities.has(lineId) && quantities.get(lineId) === field.committed) quantityFields[lineId] = field;
    else changed = true;
  }
  const manualCostFields: Record<string, ManualCostField> = {};
  for (const [lineId, field] of Object.entries(edits.manualCostFields)) {
    if (baselines.has(lineId) && baselines.get(lineId) === field.baseline) manualCostFields[lineId] = field;
    else changed = true;
  }
  return changed ? { ...edits, quantityFields, manualCostFields } : edits;
}

/** Remove the named lines' pending text, once it is saved, applied or reconnected. */
export function withoutPendingLines<T>(fields: Record<string, T>, lineIds: Iterable<string>): Record<string, T> {
  const next = { ...fields };
  let changed = false;
  for (const lineId of lineIds) {
    if (lineId in next) {
      delete next[lineId];
      changed = true;
    }
  }
  return changed ? next : fields;
}
