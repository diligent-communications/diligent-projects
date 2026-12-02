import type { Customer } from './model.ts';
import { writeOutcome, type BillingAnswer, type InvoiceView, type WriteOutcome } from './http-transport.ts';

export const emptyCustomerFields = { name: '', phone: '', email: '', billingAddress: '' };
export type CustomerFields = typeof emptyCustomerFields;
export type CustomerTarget = { invoiceId: string; baseRevision: number } | null;
export type CustomerResult = { customer: Customer } | ({ customer: Customer } & InvoiceView);
export type CustomerAnswer = WriteOutcome<CustomerResult>;
type Request = { operation: 'create_customer' | 'create_invoice_customer'; body: string };
type Problem = { field?: keyof CustomerFields; message: string };
type Phase =
  | { kind: 'editing'; problem?: Problem }
  | { kind: 'sending'; request: Request; retry: boolean }
  | { kind: 'unconfirmed'; request: Request; message: string }
  | { kind: 'stopped'; message: string }
  | { kind: 'done' }
  | { kind: 'closed' };

export type CustomerState = {
  draft: CustomerFields;
  target: CustomerTarget;
  requestId?: string;
  phase: Phase;
};

export type CustomerEvent =
  | { type: 'field'; field: keyof CustomerFields; value: string }
  | { type: 'submit'; requestId: string }
  | { type: 'retry' }
  | { type: 'answer'; answer: CustomerAnswer }
  | { type: 'close' };

export function transitionCustomer(state: CustomerState, event: CustomerEvent): CustomerState {
  const { phase } = state;
  if (phase.kind === 'closed') return state;
  if (event.type === 'close') return phase.kind === 'sending' ? state : { ...state, phase: { kind: 'closed' } };

  switch (event.type) {
    case 'field':
      if (phase.kind !== 'editing') return state;
      return {
        ...state, draft: { ...state.draft, [event.field]: event.value },
        phase: phase.problem?.field === event.field ? { kind: 'editing' } : phase,
      };
    case 'submit': {
      if (phase.kind !== 'editing') return state;
      const requestId = state.requestId ?? event.requestId;
      const request: Request = {
        operation: state.target ? 'create_invoice_customer' : 'create_customer',
        body: JSON.stringify({ input: { ...state.target, ...state.draft, requestId }, actor: { kind: 'person' } }),
      };
      return { ...state, requestId, phase: { kind: 'sending', request, retry: false } };
    }
    case 'retry':
      return phase.kind === 'unconfirmed'
        ? { ...state, phase: { kind: 'sending', request: phase.request, retry: true } } : state;
    case 'answer': {
      if (phase.kind !== 'sending') return state;
      const { answer } = event;
      if (answer.ok) return { ...state, phase: { kind: 'done' } };
      if (answer.kind === 'unconfirmed' || answer.code === 'store_busy') {
        return { ...state, phase: { kind: 'unconfirmed', request: phase.request, message: answer.message } };
      }
      if (answer.kind === 'stale' || ['invoice_not_draft', 'unknown_invoice', 'request_id_reused'].includes(answer.code)) {
        return { ...state, phase: { kind: 'stopped', message: answer.message } };
      }
      const field = Object.keys(emptyCustomerFields).find((key) => key === answer.details.field) as keyof CustomerFields | undefined;
      return { ...state, phase: { kind: 'editing', problem: { field, message: answer.message } } };
    }
  }
}

export function customerWrite(previous: CustomerState, next: CustomerState) {
  return previous.phase.kind !== 'sending' && next.phase.kind === 'sending' ? next.phase.request : null;
}

export function customerView({ phase }: CustomerState) {
  const pending = phase.kind === 'sending';
  const problem = phase.kind === 'editing' ? phase.problem : undefined;
  const stopped = phase.kind === 'stopped';
  const unconfirmed = phase.kind === 'unconfirmed';
  const retry = unconfirmed || (pending && phase.retry);
  const finished = phase.kind === 'done' || phase.kind === 'closed';
  return {
    pending, problem, stopped,
    editable: phase.kind === 'editing',
    dismiss: finished ? null : stopped || retry ? 'Close' : 'Cancel',
    primary: finished || stopped ? null : retry ? 'Retry' : 'Create',
    message: stopped || unconfirmed ? phase.message : problem?.field ? undefined : problem?.message,
  };
}

export async function sendCustomerRequest(request: Request, fetcher: typeof fetch = fetch): Promise<CustomerAnswer> {
  try {
    const response = await fetcher(`/api/operations/billing.${request.operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: request.body,
      signal: AbortSignal.timeout(60_000),
    });
    const answer = await response.json() as BillingAnswer;
    if (answer?.ok === true || (answer?.ok === false && typeof answer.error?.message === 'string')) {
      return writeOutcome<CustomerResult>(answer);
    }
  } catch {
    // A connection failure, timeout or non-catalog reply leaves the saved result unknown.
  }
  return {
    ok: false, kind: 'unconfirmed', code: 'server_unreachable', details: {},
    message: 'The local API did not answer. Nothing was confirmed as saved.',
  };
}
