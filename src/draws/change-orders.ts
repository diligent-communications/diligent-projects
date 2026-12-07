import { attributedDrawLine, entryCents, findLine, isOwnerItemId, lineCeilingCents, priorBilledCents, requireId } from './engine.ts';
import {
  changeOrdersCategoryId,
  checkedAdd,
  DrawsError,
  isWholeCents,
  localBusinessDate,
  maxBillDocumentBytes,
  maxChangeOrderScopeLength,
  maxCostCodeLength,
  type Actor,
  type BillDocument,
  type ChangeOrder,
  type ChangeOrderApproval,
  type ChangeOrderDetails,
  type DrawBook,
} from './model.ts';

export type ChangeOrderChanges = ChangeOrderDetails & {
  taxable?: boolean;
  description?: string;
  amountCents?: number;
  attributedLineId?: string | null;
  costCode?: string | null;
};

export type ChangeOrderInput = ChangeOrderChanges & {
  changeOrderId: string;
  description: string;
  amountCents: number;
  pricing?: ChangeOrder['pricing'];
};

type RecordContext = { actor: Actor; now: string; requestId: string };

export function changeOrderDetails(details: ChangeOrderDetails): ChangeOrderDetails {
  const { scheduleImpactDays, scope } = details;
  if (scheduleImpactDays != null && !isWholeCents(scheduleImpactDays)) {
    throw new DrawsError('change_order_schedule_impact_invalid');
  }
  if (scope != null && (typeof scope !== 'string' || scope.length > maxChangeOrderScopeLength)) {
    throw new DrawsError('change_order_scope_invalid');
  }
  return {
    ...(scheduleImpactDays !== undefined ? { scheduleImpactDays } : {}),
    ...(scope !== undefined ? { scope: scope?.trim() || null } : {}),
  };
}

export function scheduleImpactText(days: number | null | undefined): string {
  return days ? `+${days} ${days === 1 ? 'day' : 'days'}` : 'None';
}

export type ChangeOrderFormDetails = { scheduleImpactDays?: string; scope?: string };

export function parseChangeOrderDetails(fields: ChangeOrderFormDetails): ChangeOrderDetails {
  const days = fields.scheduleImpactDays?.trim();
  if (days && !/^\d+$/.test(days)) throw new DrawsError('change_order_schedule_impact_invalid');
  return changeOrderDetails({
    scheduleImpactDays: days === undefined ? undefined : days ? Number(days) : null,
    scope: fields.scope,
  });
}

export function findChangeOrder(book: DrawBook, changeOrderId: string): ChangeOrder {
  const order = book.changeOrders?.find((item) => item.changeOrderId === changeOrderId);
  if (!order) throw new DrawsError('unknown_change_order', { changeOrderId });
  return order;
}

export function readChangeOrders(book: DrawBook) {
  return (book.changeOrders ?? []).map((order) => {
    const billedCents = priorBilledCents(book, order.changeOrderId);
    const ceiling = order.status === 'approved' ? lineCeilingCents(book, findLine(book, order.changeOrderId)) : null;
    const leftToBillCents = ceiling == null ? (order.status === 'void' ? 0 : null) : ceiling - billedCents;
    return { ...order, billedCents, leftToBillCents };
  });
}

function editDraft(book: DrawBook, changes: ChangeOrderChanges, draft?: ChangeOrder) {
  const description = changes.description === undefined ? draft?.description : changes.description;
  if (typeof description !== 'string' || !description.trim() || description.length > 300) throw new DrawsError('description_required');
  const amountCents = changes.amountCents === undefined ? draft?.amountCents : changes.amountCents;
  if (!isWholeCents(amountCents)) throw new DrawsError('money_not_whole_cents');
  if (amountCents === 0) throw new DrawsError('change_order_amount_zero');
  const attribution = changes.attributedLineId === undefined ? draft?.attributedLineId ?? null : changes.attributedLineId;
  const attributedLineId = attribution === null ? null : requireId(attribution);
  if (attributedLineId !== null && changes.attributedLineId !== undefined) {
    const line = attributedDrawLine(book, attributedLineId);
    if (!line || line.changeOrderId) throw new DrawsError('unknown_line', { lineId: attributedLineId });
  }
  const costCode = changes.costCode === undefined ? draft?.costCode ?? null : changes.costCode;
  if (costCode !== null && (typeof costCode !== 'string' || costCode.length > maxCostCodeLength)) throw new DrawsError('cost_code_invalid');
  const taxable = changes.taxable === undefined ? draft?.taxable : changes.taxable;
  if (taxable !== undefined && typeof taxable !== 'boolean') throw new DrawsError('taxable_required', { field: 'taxable' });
  return { description: description.trim(), amountCents, attributedLineId, costCode: costCode?.trim() || null, taxable,
    ...changeOrderDetails(changes) };
}

function replaceOrder(book: DrawBook, order: ChangeOrder): DrawBook {
  const orders = book.changeOrders ?? [];
  return { ...book, changeOrders: orders.map((item) => item.changeOrderId === order.changeOrderId ? order : item) };
}

export function addChangeOrder(book: DrawBook, input: ChangeOrderInput): DrawBook {
  const changeOrderId = requireId(input.changeOrderId);
  if (
    changeOrderId === changeOrdersCategoryId ||
    book.changeOrders?.some((order) => order.changeOrderId === changeOrderId) ||
    book.lines.some((line) => line.lineId === changeOrderId) || isOwnerItemId(book, changeOrderId)
  ) throw new DrawsError('change_order_exists', { changeOrderId });
  if (input.pricing !== undefined && input.pricing !== 'fixed_price') throw new DrawsError('command_field_invalid', { field: 'pricing' });
  if (typeof input.taxable !== 'boolean') throw new DrawsError('taxable_required', { field: 'changeOrder.taxable' });
  const order: ChangeOrder = {
    ...editDraft(book, input), changeOrderId, pricing: 'fixed_price',
    status: 'draft', number: null, approval: null, document: null, void: null,
  };
  return { ...book, changeOrders: [...(book.changeOrders ?? []), order] };
}

function findDraftOrder(book: DrawBook, changeOrderId: string) {
  const order = findChangeOrder(book, changeOrderId);
  if (order.status !== 'draft') throw new DrawsError('change_order_not_draft', { changeOrderId });
  return order;
}

export function updateChangeOrder(book: DrawBook, changeOrderId: string, changes: ChangeOrderChanges): DrawBook {
  const draft = findDraftOrder(book, changeOrderId);
  return replaceOrder(book, { ...draft, ...editDraft(book, changes, draft) });
}

/** Fill the one fact an approved order could omit before Draws collected tax choices. */
export function chooseChangeOrderTax(book: DrawBook, changeOrderId: string, taxable: boolean): DrawBook {
  const order = findChangeOrder(book, changeOrderId);
  if (order.status !== 'approved') throw new DrawsError('change_order_not_approved', { changeOrderId });
  if (order.taxable !== undefined) throw new DrawsError('taxable_already_chosen', { changeOrderId });
  if (typeof taxable !== 'boolean') throw new DrawsError('taxable_required', { field: 'taxable' });
  return {
    ...replaceOrder(book, { ...order, taxable }),
    lines: book.lines.map((line) => line.changeOrderId === changeOrderId ? { ...line, taxable } : line),
  };
}

export function removeChangeOrder(book: DrawBook, changeOrderId: string): DrawBook {
  findDraftOrder(book, changeOrderId);
  return {
    ...book,
    changeOrders: book.changeOrders?.filter((order) => order.changeOrderId !== changeOrderId),
    draws: book.draws.map((draw) => draw.status === 'issued' ? draw : {
      ...draw, entries: draw.entries.filter((entry) => entry.lineId !== changeOrderId),
    }),
  };
}

/**
 * The name and day an approval will accept. The raw name is checked before trimming, so a
 * 201-character value with spaces is refused even when the trimmed name would fit.
 */
export function validateChangeOrderApproval(approvedBy: string, approvedOn: string, today: string): void {
  if (typeof approvedBy !== 'string' || !approvedBy.trim() || approvedBy.length > 200) throw new DrawsError('approval_name_required');
  const date = new Date(`${approvedOn}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(approvedOn) ||
    !Number.isFinite(date.valueOf()) ||
    date.toISOString().slice(0, 10) !== approvedOn ||
    approvedOn > today
  ) throw new DrawsError('approval_date_invalid', { approvedOn });
}

/** Record the customer's approval given outside Projects. */
function recordApproval(approvedBy: string, approvedOn: string, context: RecordContext): ChangeOrderApproval {
  validateChangeOrderApproval(approvedBy, approvedOn, localBusinessDate(context.now));
  return { approvedBy: approvedBy.trim(), approvedOn, recordedAt: context.now, actor: context.actor, requestId: context.requestId };
}

export function approveChangeOrder(book: DrawBook, changeOrderId: string, approvedBy: string, approvedOn: string, context: RecordContext, details: ChangeOrderDetails = {}): DrawBook {
  const draft = findDraftOrder(book, changeOrderId);
  if (draft.taxable === undefined) throw new DrawsError('taxable_required', { changeOrderId, field: 'taxable' });
  const approval = recordApproval(approvedBy, approvedOn, context);
  const highestNumber = (book.changeOrders ?? []).reduce((highest, order) => Math.max(highest, order.number ?? 0), 0);
  const number = checkedAdd(highestNumber, 1);
  const next = replaceOrder(book, { ...draft, ...changeOrderDetails(details), status: 'approved', number, approval });
  const categories = book.categories.some((category) => category.categoryId === changeOrdersCategoryId)
    ? book.categories
    : [...book.categories, { categoryId: changeOrdersCategoryId, name: 'Change orders' }];
  return {
    ...next,
    categories,
    lines: [...book.lines, {
      lineId: changeOrderId, changeOrderId, pricing: draft.pricing, categoryId: changeOrdersCategoryId,
      taxable: draft.taxable,
      label: `CO ${number} · ${draft.description}`, approvedCents: draft.amountCents,
      markupBps: null, manualCostCents: null, overrideCostCents: null, done: false, costCode: draft.costCode,
    }],
  };
}

export function voidChangeOrder(book: DrawBook, changeOrderId: string, reason: string, context: RecordContext): DrawBook {
  const order = findChangeOrder(book, changeOrderId);
  if (order.status !== 'approved') throw new DrawsError('change_order_not_approved', { changeOrderId });
  if (book.draws.some((draw) => entryCents(draw, changeOrderId) > 0)) throw new DrawsError('change_order_billed', { changeOrderId });
  if (book.carriedOrderUses?.some((use) => use.changeOrderId === changeOrderId)) throw new DrawsError('change_order_billed', { changeOrderId, reason: 'billed_within_lines' });
  if (findLine(book, changeOrderId).manualCostCents !== null || book.bills.some((bill) => bill.attachedLineId === changeOrderId)) {
    throw new DrawsError('change_order_has_costs', { changeOrderId });
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 300) throw new DrawsError('change_order_void_reason_required');
  const next = replaceOrder(book, {
    ...order, status: 'void',
    void: { voidedAt: context.now, actor: context.actor, requestId: context.requestId, reason: reason.trim() },
  });
  return {
    ...next,
    lines: book.lines.filter((line) => line.lineId !== changeOrderId),
    draws: book.draws.map((draw) => draw.status === 'issued' ? draw : {
      ...draw, entries: draw.entries.filter((entry) => entry.lineId !== changeOrderId),
    }),
  };
}

export function attachChangeOrderDocument(book: DrawBook, changeOrderId: string, document: BillDocument): DrawBook {
  const order = findChangeOrder(book, changeOrderId);
  if (order.document) throw new DrawsError('change_order_document_exists', { changeOrderId });
  if (order.status === 'void') throw new DrawsError('change_order_void', { changeOrderId });
  const { fileName, mediaType, byteLength, sha256 } = document;
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255) throw new DrawsError('document_invalid', { field: 'fileName' });
  if (typeof mediaType !== 'string' || mediaType.length > 120) throw new DrawsError('document_invalid', { field: 'mediaType' });
  if (!isWholeCents(byteLength)) throw new DrawsError('document_invalid', { field: 'byteLength' });
  if (byteLength === 0) throw new DrawsError('document_empty');
  if (byteLength > maxBillDocumentBytes) throw new DrawsError('document_too_large');
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new DrawsError('document_digest_invalid');
  return replaceOrder(book, { ...order, document: { ...document, fileName: fileName.trim() } });
}
