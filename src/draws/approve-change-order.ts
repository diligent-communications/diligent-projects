/**
 * Approve change order: one dialog, two steps, one request for its life.
 * Opening, typing, Back, Escape and Cancel do not write. A lost answer is retried
 * with the same request. A stale book or an order that is no longer a draft stops.
 */
import { formatMoney, messageForCode } from './model.ts';

export const closeAgainLine = 'Close this and open it again.';

export type ApprovalFields = { approvedBy: string; approvedOn: string };
export type ApprovalPayload = { approvedBy: string; approvedOn: string };
export type ApprovalStep = 'entry' | 'confirm' | 'unanswered' | 'stopped';

export type ApprovalDialogState = {
  step: ApprovalStep;
  fields: ApprovalFields;
  fieldErrors: Partial<Record<keyof ApprovalFields, string>>;
  message: string | null;
  requestId: string;
  pending: boolean;
  payload: ApprovalPayload | null;
};

export type ApprovalEvent =
  | { type: 'edit'; field: keyof ApprovalFields; value: string }
  | { type: 'continue'; today: string }
  | { type: 'back' }
  | { type: 'approve'; today: string }
  | { type: 'answered'; message: string | null }
  | { type: 'retry' }
  | { type: 'dismiss' }
  | { type: 'drift'; message: string };

export type ApprovalTransition = { state: ApprovalDialogState; send: boolean; close: boolean };

export type ApprovalRefusal =
  | { kind: 'field'; field: keyof ApprovalFields; message: string }
  | { kind: 'stopped'; message: string }
  | { kind: 'unanswered'; message: string }
  | { kind: 'form'; message: string };

export type PinnedChangeOrder = {
  changeOrderId: string;
  description: string;
  amountCents: number;
  lineLabel: string;
  documentSha256: string | null;
};

export type LiveChangeOrder = PinnedChangeOrder & { status: 'draft' | 'approved' | 'void' };

const nameMessage = messageForCode('approval_name_required');
const dayMessage = messageForCode('approval_date_invalid');
const unansweredMessages = new Set([
  messageForCode('server_unreachable'),
  'The local API did not answer. Nothing was confirmed as saved.',
]);

export function approvalDialogState(fields: ApprovalFields, requestId: string): ApprovalDialogState {
  return { step: 'entry', fields, fieldErrors: {}, message: null, requestId, pending: false, payload: null };
}

/** The same day rule the Draws engine uses: a real calendar day, today or earlier. */
export function approvalDayAllowed(approvedOn: string, today: string): boolean {
  const date = new Date(`${approvedOn}T00:00:00.000Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(approvedOn)
    && Number.isFinite(date.valueOf())
    && date.toISOString().slice(0, 10) === approvedOn
    && approvedOn <= today;
}

export function approvalFieldErrors(fields: ApprovalFields, today: string): Partial<Record<keyof ApprovalFields, string>> {
  const errors: Partial<Record<keyof ApprovalFields, string>> = {};
  const name = fields.approvedBy.trim();
  if (!name || name.length > 200) errors.approvedBy = nameMessage;
  if (!approvalDayAllowed(fields.approvedOn, today)) errors.approvedOn = dayMessage;
  return errors;
}

export function classifyApprovalRefusal(message: string): ApprovalRefusal {
  if (message === nameMessage) return { kind: 'field', field: 'approvedBy', message };
  if (message === dayMessage) return { kind: 'field', field: 'approvedOn', message };
  if (
    message === messageForCode('stale_base_revision')
    || message === messageForCode('change_order_not_draft')
    || message === messageForCode('unknown_change_order')
    || message === messageForCode('request_id_reused')
    || message.startsWith('These Draws are at saved revision')
  ) return { kind: 'stopped', message };
  if (unansweredMessages.has(message)) return { kind: 'unanswered', message };
  return { kind: 'form', message };
}

/** Enabled actions. Nothing is offered while the one request is in flight. */
export function approvalActions(state: ApprovalDialogState): readonly string[] {
  if (state.pending) return [];
  switch (state.step) {
    case 'entry': return ['Cancel', 'Continue'];
    case 'confirm': return ['Cancel', 'Back', 'Approve change order'];
    case 'unanswered': return ['Cancel', 'Retry'];
    case 'stopped': return ['Close'];
  }
}

export function approvalConfirmation(description: string, amountCents: number): string {
  return `Approve ${description} for ${formatMoney(amountCents)}?`;
}

export function approvalCommand(changeOrderId: string, payload: ApprovalPayload) {
  return {
    type: 'approve_change_order' as const,
    changeOrderId,
    approvedBy: payload.approvedBy,
    approvedOn: payload.approvedOn,
  };
}

/** The order or the book it was opened on moved. The dialog stops and does not adopt the newer one. */
export function approvalPinDrift(pin: PinnedChangeOrder, live: LiveChangeOrder): string | null {
  if (live.changeOrderId !== pin.changeOrderId) return messageForCode('unknown_change_order');
  if (live.status !== 'draft') return messageForCode('change_order_not_draft');
  if (
    live.description !== pin.description
    || live.amountCents !== pin.amountCents
    || live.lineLabel !== pin.lineLabel
    || live.documentSha256 !== pin.documentSha256
  ) return messageForCode('stale_base_revision');
  return null;
}

export function changeOrderDraftDirty(
  fields: { description: string; amount: string; attributedLineId: string; costCode: string },
  order: { description: string; amountCents: number; attributedLineId: string | null; costCode: string | null },
): boolean {
  return fields.description !== order.description
    || fields.amount !== formatMoney(order.amountCents)
    || fields.attributedLineId !== (order.attributedLineId ?? '')
    || fields.costCode !== (order.costCode ?? '');
}

function hold(state: ApprovalDialogState): ApprovalTransition {
  return { state, send: false, close: false };
}

export function approvalTransition(state: ApprovalDialogState, event: ApprovalEvent): ApprovalTransition {
  switch (event.type) {
    case 'edit': {
      if (state.pending || state.step !== 'entry') return hold(state);
      return {
        state: {
          ...state,
          fields: { ...state.fields, [event.field]: event.value },
          fieldErrors: { ...state.fieldErrors, [event.field]: undefined },
          message: null,
        },
        send: false,
        close: false,
      };
    }
    case 'continue': {
      if (state.pending || state.step !== 'entry') return hold(state);
      const fieldErrors = approvalFieldErrors(state.fields, event.today);
      if (fieldErrors.approvedBy || fieldErrors.approvedOn) {
        return { state: { ...state, fieldErrors, message: null }, send: false, close: false };
      }
      return { state: { ...state, step: 'confirm', fieldErrors: {}, message: null }, send: false, close: false };
    }
    case 'back': {
      if (state.pending || state.step !== 'confirm') return hold(state);
      return { state: { ...state, step: 'entry', message: null }, send: false, close: false };
    }
    case 'approve': {
      if (state.pending || state.step !== 'confirm') return hold(state);
      const fieldErrors = approvalFieldErrors(state.fields, event.today);
      if (fieldErrors.approvedBy || fieldErrors.approvedOn) {
        return { state: { ...state, step: 'entry', fieldErrors, message: null, pending: false }, send: false, close: false };
      }
      const payload = { approvedBy: state.fields.approvedBy.trim(), approvedOn: state.fields.approvedOn };
      return { state: { ...state, pending: true, payload, message: null, fieldErrors: {} }, send: true, close: false };
    }
    case 'answered': {
      if (!state.pending) return hold(state);
      if (event.message == null) return { state: { ...state, pending: false, message: null }, send: false, close: true };
      const refusal = classifyApprovalRefusal(event.message);
      if (refusal.kind === 'field') {
        return {
          state: { ...state, pending: false, step: 'entry', message: null, fieldErrors: { [refusal.field]: refusal.message } },
          send: false,
          close: false,
        };
      }
      if (refusal.kind === 'stopped') {
        return { state: { ...state, pending: false, step: 'stopped', message: refusal.message, fieldErrors: {} }, send: false, close: false };
      }
      if (refusal.kind === 'unanswered') {
        return { state: { ...state, pending: false, step: 'unanswered', message: refusal.message, fieldErrors: {} }, send: false, close: false };
      }
      return { state: { ...state, pending: false, step: 'confirm', message: refusal.message, fieldErrors: {} }, send: false, close: false };
    }
    case 'retry': {
      if (state.pending || state.step !== 'unanswered' || !state.payload) return hold(state);
      return { state: { ...state, pending: true, message: null }, send: true, close: false };
    }
    case 'drift': {
      if (state.pending || state.step === 'stopped') return hold(state);
      return { state: { ...state, step: 'stopped', message: event.message, fieldErrors: {}, pending: false }, send: false, close: false };
    }
    case 'dismiss': {
      if (state.pending) return hold(state);
      return { state, send: false, close: true };
    }
  }
}
