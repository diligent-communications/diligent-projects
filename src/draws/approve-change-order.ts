/**
 * Approve change order: one dialog, two steps, one request for its life.
 * Opening, typing, Back, Escape and Cancel do not write. Submit compares the
 * order the dialog opened on with the order the workspace holds now. A lost
 * answer is retried only while that draft is still the one opened. When the
 * workspace then shows it approved, the dialog closes or stops and sends nothing more.
 */
import { validateChangeOrderApproval } from './change-orders.ts';
import { DrawsError, formatMoney, messageForCode } from './model.ts';

export const closeAgainLine = 'Close this and open it again.';
export const orderChangedMessage = 'This change order is no longer the draft this dialog opened on.';
export const approvedBySomeoneElseMessage = 'This change order was approved by someone else.';
export const deviceQueueBlockedMessage = 'Send or resolve the Draws edits on this device first.';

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

export type ApprovalCheck = {
  matches: boolean;
  queueEmpty: boolean;
  approved: { approvedBy: string | null; approvedOn: string | null } | null;
};

export type ApprovalEvent =
  | { type: 'edit'; field: keyof ApprovalFields; value: string }
  | { type: 'continue'; today: string }
  | { type: 'back' }
  | { type: 'approve'; today: string; matches: boolean; queueEmpty: boolean }
  | { type: 'answered'; message: string | null }
  | { type: 'retry'; matches: boolean; queueEmpty: boolean; approved: ApprovalCheck['approved'] }
  | { type: 'settled'; matches: boolean; approved: ApprovalCheck['approved'] }
  | { type: 'dismiss' };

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
};

export type LiveChangeOrder = PinnedChangeOrder & {
  status: 'draft' | 'approved' | 'void';
  approvedBy: string | null;
  approvedOn: string | null;
};

const nameMessage = messageForCode('approval_name_required');
const dayMessage = messageForCode('approval_date_invalid');
const unansweredMessages = new Set([
  messageForCode('server_unreachable'),
  'The local API did not answer. Nothing was confirmed as saved.',
]);

export function approvalDialogState(fields: ApprovalFields, requestId: string): ApprovalDialogState {
  return { step: 'entry', fields, fieldErrors: {}, message: null, requestId, pending: false, payload: null };
}

/** True when the workspace still holds the draft this dialog opened on. */
export function openedDraftHeld(pin: PinnedChangeOrder, live: LiveChangeOrder): boolean {
  return live.changeOrderId === pin.changeOrderId
    && live.status === 'draft'
    && live.description === pin.description
    && live.amountCents === pin.amountCents
    && live.lineLabel === pin.lineLabel;
}

function fieldMessage(check: () => void, code: string): string | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    if (error instanceof DrawsError && error.code === code) return messageForCode(code);
    throw error;
  }
}

/** Each field uses the domain validator. A known-good other value lets both answers show at once. */
export function approvalFieldErrors(fields: ApprovalFields, today: string): Partial<Record<keyof ApprovalFields, string>> {
  const errors: Partial<Record<keyof ApprovalFields, string>> = {};
  const name = fieldMessage(() => validateChangeOrderApproval(fields.approvedBy, today, today), 'approval_name_required');
  const day = fieldMessage(() => validateChangeOrderApproval('Synthetic Customer', fields.approvedOn, today), 'approval_date_invalid');
  if (name) errors.approvedBy = name;
  if (day) errors.approvedOn = day;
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

function stop(state: ApprovalDialogState, message: string): ApprovalTransition {
  return { state: { ...state, step: 'stopped', message, fieldErrors: {}, pending: false }, send: false, close: false };
}

function submitStop(matches: boolean, queueEmpty: boolean): string | null {
  if (!matches) return orderChangedMessage;
  if (!queueEmpty) return deviceQueueBlockedMessage;
  return null;
}

function recordedOrStopped(state: ApprovalDialogState, approved: ApprovalCheck['approved']): ApprovalTransition | null {
  if (!approved || !state.payload) return null;
  if (approved.approvedBy === state.payload.approvedBy && approved.approvedOn === state.payload.approvedOn) {
    return { state: { ...state, pending: false, message: null }, send: false, close: true };
  }
  return stop(state, approvedBySomeoneElseMessage);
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
      const blocked = submitStop(event.matches, event.queueEmpty);
      if (blocked) return stop(state, blocked);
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
      if (refusal.kind === 'stopped') return stop(state, refusal.message);
      if (refusal.kind === 'unanswered') {
        return { state: { ...state, pending: false, step: 'unanswered', message: refusal.message, fieldErrors: {} }, send: false, close: false };
      }
      return { state: { ...state, pending: false, step: 'confirm', message: refusal.message, fieldErrors: {} }, send: false, close: false };
    }
    case 'retry': {
      if (state.pending || state.step !== 'unanswered' || !state.payload) return hold(state);
      const recorded = recordedOrStopped(state, event.approved);
      if (recorded) return recorded;
      const blocked = submitStop(event.matches, event.queueEmpty);
      if (blocked) return stop(state, blocked);
      return { state: { ...state, pending: true, message: null }, send: true, close: false };
    }
    case 'settled': {
      if (state.pending || state.step !== 'unanswered' || !state.payload) return hold(state);
      const recorded = recordedOrStopped(state, event.approved);
      if (recorded) return recorded;
      if (!event.matches) return stop(state, orderChangedMessage);
      return hold(state);
    }
    case 'dismiss': {
      if (state.pending) return hold(state);
      return { state, send: false, close: true };
    }
  }
}
