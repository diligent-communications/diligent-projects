import { parsePercent } from '../draws/model.ts';
import { sendStoredBillingWrite, type Fetcher, type InvoiceView, type WriteOutcome } from './http-transport.ts';
import { readLinePricing } from './line-input.ts';
import { limits } from './model.ts';
import { emptyCustomerFields, type CustomerFields } from './new-customer-state.ts';

export const stagedCustomerId = '@new';

type Line = { lineId: string; description: string; quantity: string; unitPrice: string; amount: string };
type LineField = keyof Omit<Line, 'lineId'>;
type InvoiceField = 'customerId' | 'jobId' | 'tax' | 'memo';
export type InvoiceDraftFields = Record<InvoiceField, string> & {
  lines: Line[];
  customer: CustomerFields;
};

export const emptyInvoiceFields: InvoiceDraftFields = {
  customerId: '', jobId: '', tax: '', memo: '', lines: [], customer: emptyCustomerFields,
};
type Problem = { field?: string; message: string };
type InvoiceAnswer = WriteOutcome<InvoiceView>;
type Phase =
  | { kind: 'editing'; problem?: Problem }
  | { kind: 'customer'; fields: CustomerFields; problem?: { field: keyof CustomerFields; message: string } }
  | { kind: 'sending'; body: string; retry: boolean }
  | { kind: 'unconfirmed'; body: string; message: string }
  | { kind: 'stopped'; message: string }
  | { kind: 'done' }
  | { kind: 'closed' };

export type InvoiceDialogState = { draft: InvoiceDraftFields; customerInput?: CustomerFields; requestId?: string; phase: Phase };
export type InvoiceDialogEvent =
  | { type: 'field'; field: InvoiceField; value: string }
  | { type: 'add-line'; lineId: string }
  | { type: 'line'; lineId: string; field: LineField; value: string }
  | { type: 'remove-line'; lineId: string }
  | { type: 'open-customer' }
  | { type: 'customer-field'; field: keyof CustomerFields; value: string }
  | { type: 'back' }
  | { type: 'submit'; requestId?: string }
  | { type: 'answer'; answer: InvoiceAnswer }
  | { type: 'retry' }
  | { type: 'close' };

function prepare(draft: InvoiceDraftFields, requestId: string): { body: string } | { problem: Problem } {
  let taxRateBps: number | null;
  try {
    taxRateBps = parsePercent(draft.tax);
  } catch {
    return { problem: { field: 'tax', message: 'Enter a rate like 8.25, or 0 for no tax.' } };
  }
  const lines = [];
  for (const line of draft.lines) {
    const pricing = readLinePricing(line.quantity, line.unitPrice, line.amount);
    if ('message' in pricing) {
      return { problem: { field: `${line.lineId}-${pricing.field}`, message: pricing.message } };
    }
    lines.push({ lineId: line.lineId, description: line.description, ...pricing.pricing });
  }
  const newCustomer = draft.customerId === stagedCustomerId ? draft.customer : undefined;
  const input = {
    requestId,
    ...(draft.customerId && !newCustomer ? { customerId: draft.customerId } : {}),
    ...(draft.jobId ? { jobId: draft.jobId } : {}),
    initial: { taxRateBps, memo: draft.memo, lines, ...(newCustomer ? { newCustomer } : {}) },
  };
  return { body: JSON.stringify({ input, actor: { kind: 'person' } }) };
}

const lineField: Record<string, LineField> = {
  description: 'description', quantityThousandths: 'quantity', unitPriceCents: 'unitPrice', amountCents: 'amount',
};

function afterAnswer(state: InvoiceDialogState, phase: Extract<Phase, { kind: 'sending' }>, answer: InvoiceAnswer): Phase {
  if (answer.ok) return { kind: 'done' };
  if (answer.kind === 'unconfirmed') return { kind: 'unconfirmed', body: phase.body, message: answer.message };
  if (answer.kind === 'stale' || ['unknown_customer', 'unknown_job', 'customer_exists', 'invoice_exists', 'request_id_reused'].includes(answer.code)) {
    return { kind: 'stopped', message: answer.message };
  }
  const path = typeof answer.details.field === 'string' ? answer.details.field : '';
  const customerField = path.match(/^initial\.newCustomer\.(name|phone|email|billingAddress)$/)?.[1] as keyof CustomerFields | undefined;
  if (customerField) return { kind: 'customer', fields: state.draft.customer, problem: { field: customerField, message: answer.message } };
  const match = /^initial\.lines\.(\d+)\.(\w+)$/.exec(path);
  const line = match ? state.draft.lines[Number(match[1])] : undefined;
  const field = line && match && Object.hasOwn(lineField, match[2]!) ? `${line.lineId}-${lineField[match[2]!]}`
    : path === 'initial.taxRateBps' ? 'tax' : path === 'initial.memo' ? 'memo' : undefined;
  return { kind: 'editing', problem: { field, message: answer.message } };
}

export function transitionInvoice(state: InvoiceDialogState, event: InvoiceDialogEvent): InvoiceDialogState {
  const { draft, phase } = state;
  if (phase.kind === 'closed' || phase.kind === 'done') return state;
  if (event.type === 'close') return phase.kind === 'sending' ? state : { ...state, phase: { kind: 'closed' } };
  if (event.type === 'answer') return phase.kind === 'sending' ? { ...state, phase: afterAnswer(state, phase, event.answer) } : state;
  if (event.type === 'retry') return phase.kind === 'unconfirmed'
    ? { ...state, phase: { kind: 'sending', body: phase.body, retry: true } } : state;
  if (phase.kind === 'customer') {
    if (event.type === 'back') return { ...state, customerInput: phase.fields, phase: { kind: 'editing' } };
    if (event.type === 'customer-field') {
      const { field, value } = event;
      return { ...state, phase: {
        ...phase, fields: { ...phase.fields, [field]: value }, problem: phase.problem?.field === field ? undefined : phase.problem,
      } };
    }
    if (event.type === 'submit') {
      if (!phase.fields.name.trim()) {
        return { ...state, phase: { ...phase, problem: { field: 'name', message: 'Enter a customer name.' } } };
      }
      return { ...state, customerInput: undefined, draft: { ...draft, customer: phase.fields, customerId: stagedCustomerId }, phase: { kind: 'editing' } };
    }
    return state;
  }
  if (phase.kind !== 'editing') return state;
  switch (event.type) {
    case 'field':
      return { ...state, draft: { ...draft, [event.field]: event.value },
        phase: phase.problem?.field === event.field ? { kind: 'editing' } : phase };
    case 'add-line':
      if (draft.lines.length >= limits.lines || draft.lines.some((line) => line.lineId === event.lineId)) return state;
      return { ...state, draft: { ...draft, lines: [
        ...draft.lines, { lineId: event.lineId, description: '', quantity: '', unitPrice: '', amount: '' },
      ] } };
    case 'line':
      return { ...state, draft: { ...draft, lines: draft.lines.map((line) => line.lineId === event.lineId
        ? { ...line, [event.field]: event.value } : line) },
        phase: phase.problem?.field?.startsWith(`${event.lineId}-`) ? { kind: 'editing' } : phase };
    case 'remove-line':
      return { ...state, draft: { ...draft, lines: draft.lines.filter((line) => line.lineId !== event.lineId) },
        phase: phase.problem?.field?.startsWith(`${event.lineId}-`) ? { kind: 'editing' } : phase };
    case 'open-customer':
      return { ...state, phase: { kind: 'customer', fields: state.customerInput ?? draft.customer } };
    case 'submit': {
      const requestId = state.requestId ?? event.requestId;
      if (!requestId) return state;
      const prepared = prepare(draft, requestId);
      return 'problem' in prepared ? { ...state, phase: { kind: 'editing', problem: prepared.problem } }
        : { ...state, requestId, phase: { kind: 'sending', body: prepared.body, retry: false } };
    }
    default:
      return state;
  }
}

export function invoiceWrite(previous: InvoiceDialogState, next: InvoiceDialogState): string | null {
  return previous.phase.kind !== 'sending' && next.phase.kind === 'sending' ? next.phase.body : null;
}

export function invoiceDialogView({ phase }: InvoiceDialogState) {
  const pending = phase.kind === 'sending';
  const retry = phase.kind === 'unconfirmed' || (pending && phase.retry);
  const stopped = phase.kind === 'stopped';
  const customer = phase.kind === 'customer';
  const finished = phase.kind === 'done' || phase.kind === 'closed';
  const problem = phase.kind === 'editing' || customer ? phase.problem : undefined;
  return {
    pending, stopped, problem, editable: phase.kind === 'editing',
    title: customer ? 'New customer' : 'New invoice',
    dismiss: finished ? null : stopped || retry ? 'Close' : customer ? 'Back' : 'Cancel',
    primary: finished || stopped ? null : retry ? 'Retry' : customer ? 'Use customer' : 'Create',
    message: stopped || phase.kind === 'unconfirmed' ? phase.message : problem?.field ? undefined : problem?.message,
  };
}

export function sendInvoiceRequest(body: string, fetcher?: Fetcher): Promise<InvoiceAnswer> {
  return sendStoredBillingWrite<InvoiceView>('create_invoice', body, fetcher);
}
