import type { ChosenFile } from './draws-documents.ts';
import { DrawsError, errorMessage, messageForCode, parseMoney, type DrawBook } from './model.ts';
import { registerBill } from './vendor-bills.ts';

export const billFields = [
  ['vendorLabel', 'Vendor'],
  ['billNumber', 'Bill number'],
  ['amount', 'Amount'],
  ['description', 'Description (optional)'],
  ['costCode', 'Cost code (optional)'],
] as const;

type Field = typeof billFields[number][0];
type FieldError = { field: Field | 'file'; message: string };
type Draft = { fields: Record<Field, string>; file: ChosenFile | null };
type BillRequest = { requestId: string; baseRevision?: number | null };
export type HeldVendorBill = Draft & { billId: string; request?: BillRequest };
export type VendorBillState = Draft & {
  step: 'entry' | 'sending' | 'stopped';
  billId: string | null;
  request: BillRequest | null;
  recovering: boolean;
  lostAnswer: boolean;
  readingFile: boolean;
  fieldError: FieldError | null;
  message: string | null;
};

export type VendorBillEvent =
  | { type: 'edit'; field: Field; value: string }
  | { type: 'reading-file' }
  | { type: 'file-read'; result: ChosenFile | string | null }
  | { type: 'create'; book: DrawBook }
  | { type: 'sending'; billId: string; request?: BillRequest }
  | { type: 'answered'; message: string | null; code?: string | null; baseRevision?: number | null }
  | { type: 'cancel' | 'close' };

export const billUnanswered = 'The local API did not answer. The vendor bills list will show whether the bill was added.';

export function heldBillAfterReadback(held: HeldVendorBill | null, book: DrawBook) {
  return held && !book.bills.some((bill) => bill.billId === held.billId) ? held : null;
}

export function vendorBillState(held: HeldVendorBill | null): VendorBillState {
  return {
    step: 'entry', recovering: held !== null, lostAnswer: false, readingFile: false, fieldError: null, message: null,
    billId: held?.billId ?? null, file: held?.file ?? null, request: held?.request ?? null,
    fields: held?.fields ?? { vendorLabel: '', billNumber: '', amount: '', description: '', costCode: '' },
  };
}

export function holdVendorBill(state: VendorBillState): HeldVendorBill | null {
  const { billId, fields, file, request, lostAnswer } = state;
  return billId && (request || lostAnswer) ? { billId, fields, file, ...(request ? { request } : {}) } : null;
}

export function vendorBillCommand(draft: Draft, billId: string, amountCents: number) {
  const { vendorLabel, billNumber, description, costCode } = draft.fields;
  return {
    type: 'register_bill' as const,
    source: 'manual_upload' as const,
    bill: {
      billId, vendorLabel, billNumber, description, amountCents, costCode: costCode || null,
      document: draft.file?.document ?? null,
      documentSha256: draft.file?.document.sha256 ?? null,
    },
  };
}

function refusalField(code: string, field?: unknown): Field | 'file' | undefined {
  if (code.startsWith('document_')) return 'file';
  if (field === 'amountCents' || code === 'amount_out_of_range' || code.startsWith('money_')) return 'amount';
  return billFields.find(([name]) => name === field)?.[0];
}

function validate(state: VendorBillState, book: DrawBook): { amountCents: number } | FieldError {
  let amountCents: number | null;
  try {
    amountCents = parseMoney(state.fields.amount);
  } catch (error) {
    return { field: 'amount', message: errorMessage(error) };
  }
  if (amountCents === null) return { field: 'amount', message: messageForCode('money_required') };
  const command = vendorBillCommand(state, state.billId ?? 'bill-validation', amountCents);
  try {
    registerBill(book, command.bill, command.source);
  } catch (error) {
    if (!(error instanceof DrawsError)) throw error;
    // A preview warning leaves Create available. The workspace writer checks against its current book.
    if (error.code !== 'duplicate_bill') {
      return { field: refusalField(error.code, error.details.field) ?? 'file', message: errorMessage(error) };
    }
  }
  return { amountCents };
}

type BillAction = 'Cancel' | 'Create' | 'Close';

export function vendorBillActions(state: VendorBillState): readonly BillAction[] {
  if (state.step === 'sending') return [];
  return state.step === 'stopped' ? ['Close'] : ['Cancel', 'Create'];
}

type Transition = { state: VendorBillState; send?: number; close?: 'cancel' | 'closed' | 'saved' };

export function vendorBillTransition(state: VendorBillState, event: VendorBillEvent): Transition {
  if (state.step === 'stopped') return event.type === 'close' ? { state, close: 'closed' } : { state };
  if (state.step === 'sending' && event.type !== 'sending' && event.type !== 'answered') return { state };
  switch (event.type) {
    case 'edit':
      return { state: {
        ...state, fields: { ...state.fields, [event.field]: event.value }, request: null, message: null,
        fieldError: state.fieldError?.field === event.field ? null : state.fieldError,
      } };
    case 'reading-file':
      return { state: { ...state, readingFile: true, message: null } };
    case 'file-read':
      return { state: {
        ...state, readingFile: false, file: typeof event.result === 'string' ? null : event.result, request: null,
        fieldError: typeof event.result === 'string' ? { field: 'file', message: event.result }
          : state.fieldError?.field === 'file' ? null : state.fieldError,
      } };
    case 'create': {
      if (state.readingFile || (!state.file && state.fieldError?.field === 'file')) return { state };
      const result = validate(state, event.book);
      if ('field' in result) return { state: { ...state, fieldError: result, message: null } };
      return { state: { ...state, step: 'sending', message: null, fieldError: null }, send: result.amountCents };
    }
    case 'sending':
      return state.step === 'sending' ? { state: { ...state, billId: event.billId, request: event.request ?? null } } : { state };
    case 'answered': {
      if (state.step !== 'sending') return { state };
      const { message } = event;
      if (message === null) return { state, close: 'saved' };
      const lostAnswer = message === messageForCode('server_unreachable')
        || message === 'The local API did not answer. Nothing was confirmed as saved.';
      const storeBusy = event.code === 'store_busy' || message === messageForCode('store_busy');
      if (lostAnswer || storeBusy || message === messageForCode('stale_base_revision') || message.startsWith('These Draws are at saved revision')
        || (state.recovering && message === messageForCode('duplicate_bill'))) {
        const request = storeBusy && state.request
          ? { ...state.request, baseRevision: event.baseRevision === undefined ? state.request.baseRevision : event.baseRevision }
          : null;
        return { state: { ...state, step: 'stopped', lostAnswer, request, message: lostAnswer ? billUnanswered : message } };
      }
      const code = ['amount_out_of_range', 'money_not_whole_cents', 'document_digest_mismatch', 'document_digest_invalid',
        'document_invalid', 'document_empty', 'document_too_large', 'document_write_unverified']
        .find((candidate) => message === messageForCode(candidate));
      const field = code ? refusalField(code) : message === 'The file size does not match the bytes sent.' ? 'file' : undefined;
      return { state: { ...state, step: 'entry', request: null, fieldError: field ? { field, message } : null, message: field ? null : message } };
    }
    case 'cancel':
      return { state, close: 'cancel' };
    case 'close':
      return { state };
  }
}
