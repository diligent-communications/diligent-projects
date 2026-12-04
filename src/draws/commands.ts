import {
  addContingencyRow,
  applySuggestion,
  applyPercentComplete,
  assertBookComputable,
  freezeCostPlusPrices,
  billRemainder,
  chooseContingencyTax,
  createDraft,
  fundContingency,
  markLineDone,
  markDrawFinal,
  removeContingencyRow,
  removeDraft,
  renameLine,
  reopenDraw,
  setCostOverride,
  setLineAmount,
  setLineNote,
  setManualCost,
  setMarkup,
  transferLineFinish,
} from './engine.ts';
import { DrawsError, type Actor, type BillDocument, type ContingencyRow, type DrawBook } from './model.ts';
import { issueDraw } from './packet.ts';
import { changeCustomerDraw, type CustomerDrawCommand } from './customer-draws.ts';
import {
  addChangeOrder,
  approveChangeOrder,
  attachChangeOrderDocument,
  chooseChangeOrderTax,
  removeChangeOrder,
  updateChangeOrder,
  voidChangeOrder,
  type ChangeOrderChanges,
  type ChangeOrderInput,
} from './change-orders.ts';
import {
  attachBill,
  attachBillDocument,
  detachBill,
  reassignBill,
  registerBill,
  rejectMatch,
  removeBill,
  updateBill,
  type BillChanges,
  type BillInput,
} from './vendor-bills.ts';

/**
 * Every Draws write, as data. The app, the local API and agent routes all apply the same
 * commands through `applyDrawCommand`, so validation and results never differ by caller.
 */
export type DrawCommand =
  | { type: 'create_draft'; drawId: string }
  | { type: 'remove_draft'; drawId: string }
  | { type: 'mark_draw_final'; drawId: string; final: boolean }
  | { type: 'set_tax_rate'; drawId: string; taxRateBps: number | null }
  | { type: 'apply_suggestion'; drawId: string; lineId: string }
  | { type: 'set_line_amount'; drawId: string; lineId: string; currentCents: number }
  | { type: 'bill_remainder'; drawId: string; lineId: string }
  | { type: 'set_line_note'; drawId: string; lineId: string; note: string }
  | { type: 'apply_percent_complete'; drawId: string; lineId: string; percentCompleteBps: number }
  | { type: 'mark_line_done'; lineId: string; done: boolean }
  | LineFinishCommand
  | CustomerDrawCommand
  | { type: 'set_manual_cost'; lineId: string; manualCostCents: number | null }
  | { type: 'set_cost_override'; lineId: string; overrideCostCents: number | null }
  | { type: 'set_markup'; lineId: string; markupBps: number | null }
  | { type: 'rename_line'; lineId: string; label: string }
  | { type: 'fund_contingency'; fundedCents: number | null }
  | { type: 'add_contingency_row'; drawId: string; row: ContingencyRow }
  | { type: 'choose_contingency_tax'; drawId: string; rowId: string; taxable: boolean }
  | { type: 'remove_contingency_row'; drawId: string; rowId: string }
  | { type: 'add_change_order'; changeOrder: ChangeOrderInput }
  | { type: 'update_change_order'; changeOrderId: string; changes: ChangeOrderChanges }
  | { type: 'choose_change_order_tax'; changeOrderId: string; taxable: boolean }
  | { type: 'remove_change_order'; changeOrderId: string }
  | ({ type: 'approve_change_order'; changeOrderId: string; approvedBy: string; approvedOn: string } & import('./model.ts').ChangeOrderDetails)
  | { type: 'void_change_order'; changeOrderId: string; reason: string }
  | { type: 'attach_change_order_document'; changeOrderId: string; document: BillDocument }
  | { type: 'register_bill'; bill: BillInput; source: 'synthetic_feed' | 'manual_upload' }
  | { type: 'attach_bill'; billId: string; lineId: string }
  | { type: 'reassign_bill'; billId: string; lineId: string }
  | { type: 'reject_bill_match'; billId: string; lineId: string }
  | { type: 'detach_bill'; billId: string }
  | { type: 'update_bill'; billId: string; changes: BillChanges }
  | { type: 'remove_bill'; billId: string }
  | { type: 'attach_bill_document'; billId: string; document: BillDocument }
  /**
   * `issueDate` is the issuer's local business day (`YYYY-MM-DD`); left out, the day where issue runs.
   * `billToCustomerId` names the Billing customer the Draw's invoice bills; left out, the book's customer label.
   */
  | { type: 'issue_draw'; drawId: string; issueDate?: string; billToCustomerId?: string }
  /** Return the latest issued Draw to draft after its invoice was voided. The server checks the void in Billing. */
  | { type: 'reopen_draw'; drawId: string };

export type DrawCommandType = DrawCommand['type'];

export type LineFinishCommand = {
  type: 'finish_line' | 'reopen_line';
  drawId: string;
  lineId: string;
  confirmedRevision: number;
  confirmedCents: number;
};

export function isLineFinishCommand(command: DrawCommand): command is LineFinishCommand {
  return command.type === 'finish_line' || command.type === 'reopen_line';
}

export function needsSavedConfirmation(command: DrawCommand): boolean {
  return isLineFinishCommand(command) || command.type === 'record_customer_draw' || command.type === 'reverse_customer_draw';
}

export const drawCommandTypes: readonly DrawCommandType[] = [
  'create_draft',
  'remove_draft',
  'mark_draw_final',
  'set_tax_rate',
  'set_line_amount',
  'bill_remainder',
  'set_line_note',
  'apply_suggestion',
  'apply_percent_complete',
  'mark_line_done',
  'finish_line',
  'reopen_line',
  'record_customer_draw',
  'reverse_customer_draw',
  'set_manual_cost',
  'set_cost_override',
  'set_markup',
  'rename_line',
  'fund_contingency',
  'add_contingency_row',
  'choose_contingency_tax',
  'remove_contingency_row',
  'add_change_order',
  'update_change_order',
  'choose_change_order_tax',
  'remove_change_order',
  'approve_change_order',
  'void_change_order',
  'attach_change_order_document',
  'register_bill',
  'attach_bill',
  'reassign_bill',
  'reject_bill_match',
  'detach_bill',
  'update_bill',
  'remove_bill',
  'attach_bill_document',
  'issue_draw',
  'reopen_draw',
];

/** Facts the caller supplies to record issue, approval or void. */
export type CommandContext = {
  actor: Actor;
  requestId: string;
  now: string;
  chargeId: string;
  baseRevision?: number;
  lineTransferOwner?: boolean;
  /** The Billing invoice ID the server derives for an issue. The browser's local preview has none. */
  invoiceId?: string;
  authorization?: import('./model.ts').DrawAuthorization;
  changeOrderAuthorization?: import('./model.ts').DrawAuthorization;
};

/**
 * Apply one command and return the new book. The result is refused (`amount_out_of_range`) when any
 * figure Draws shows would no longer fit, so nothing unreadable is ever saved.
 */
export function applyDrawCommand(book: DrawBook, command: DrawCommand, context: CommandContext): DrawBook {
  const next = applyUnchecked(book, command, context);
  freezeCostPlusPrices(next);
  assertBookComputable(next);
  return next;
}

function applyUnchecked(book: DrawBook, command: DrawCommand, context: CommandContext): DrawBook {
  switch (command.type) {
    case 'create_draft':
      return createDraft(book, command.drawId);
    case 'remove_draft':
      return removeDraft(book, command.drawId);
    case 'mark_draw_final':
      return markDrawFinal(book, command.drawId, command.final);
    case 'set_tax_rate':
      throw new DrawsError('tax_rate_from_estimate');
    case 'apply_suggestion':
      return applySuggestion(book, command.drawId, command.lineId);
    case 'set_line_amount':
      return setLineAmount(book, command.drawId, command.lineId, command.currentCents);
    case 'bill_remainder':
      return billRemainder(book, command.drawId, command.lineId);
    case 'set_line_note':
      return setLineNote(book, command.drawId, command.lineId, command.note);
    case 'apply_percent_complete':
      return applyPercentComplete(book, command.drawId, command.lineId, command.percentCompleteBps);
    case 'mark_line_done':
      return markLineDone(book, command.lineId, command.done === true);
    case 'finish_line':
    case 'reopen_line':
      return transferLineFinish(book, command, command.type === 'finish_line', context);
    case 'record_customer_draw':
    case 'reverse_customer_draw':
      return changeCustomerDraw(book, command, context);
    case 'set_manual_cost':
      return setManualCost(book, command.lineId, command.manualCostCents);
    case 'set_cost_override':
      return setCostOverride(book, command.lineId, command.overrideCostCents);
    case 'set_markup':
      return setMarkup(book, command.lineId, command.markupBps);
    case 'rename_line':
      return renameLine(book, command.lineId, command.label);
    case 'fund_contingency': {
      const next = fundContingency(book, command.fundedCents);
      if (command.fundedCents == null && book.contingency.fundedCents != null) next.contingency.hadFunding = true;
      return next;
    }
    case 'add_contingency_row':
      return addContingencyRow(book, command.drawId, command.row);
    case 'choose_contingency_tax':
      return chooseContingencyTax(book, command.drawId, command.rowId, command.taxable);
    case 'remove_contingency_row':
      return removeContingencyRow(book, command.drawId, command.rowId);
    case 'add_change_order':
      return addChangeOrder(book, command.changeOrder);
    case 'update_change_order':
      return updateChangeOrder(book, command.changeOrderId, command.changes);
    case 'choose_change_order_tax':
      return chooseChangeOrderTax(book, command.changeOrderId, command.taxable);
    case 'remove_change_order':
      return removeChangeOrder(book, command.changeOrderId);
    case 'approve_change_order':
      return approveChangeOrder(book, command.changeOrderId, command.approvedBy, command.approvedOn, context, command);
    case 'void_change_order':
      return voidChangeOrder(book, command.changeOrderId, command.reason, context);
    case 'attach_change_order_document':
      return attachChangeOrderDocument(book, command.changeOrderId, command.document);
    case 'register_bill':
      return registerBill(book, command.bill, command.source);
    case 'attach_bill':
      return attachBill(book, command.billId, command.lineId);
    case 'reassign_bill':
      return reassignBill(book, command.billId, command.lineId);
    case 'reject_bill_match':
      return rejectMatch(book, command.billId, command.lineId);
    case 'detach_bill':
      return detachBill(book, command.billId);
    case 'update_bill':
      return updateBill(book, command.billId, command.changes);
    case 'remove_bill':
      return removeBill(book, command.billId);
    case 'attach_bill_document':
      return attachBillDocument(book, command.billId, command.document);
    case 'issue_draw':
      return issueDraw(book, {
        drawId: command.drawId,
        requestId: context.requestId,
        chargeId: context.chargeId,
        issuedAt: context.now,
        issueDate: command.issueDate,
        actor: context.actor,
        invoiceId: context.invoiceId,
        authorization: context.authorization,
        changeOrderAuthorization: context.changeOrderAuthorization,
        billToCustomerId: command.billToCustomerId ?? null,
      });
    case 'reopen_draw':
      return reopenDraw(book, command.drawId);
  }
}

/** Shape check for commands from untrusted callers (HTTP, CLI, MCP). Values are checked again by the engine. */
export function parseDrawCommand(value: unknown): DrawCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DrawsError('command_invalid');
  const type = (value as { type?: unknown }).type;
  if (typeof type !== 'string' || !(drawCommandTypes as readonly string[]).includes(type)) {
    throw new DrawsError('command_unknown', { type });
  }
  const record = value as Record<string, unknown>;
  const strings: Record<string, string[]> = {
    create_draft: ['drawId'],
    remove_draft: ['drawId'],
    mark_draw_final: ['drawId'],
    set_tax_rate: ['drawId'],
    set_line_amount: ['drawId', 'lineId'],
    bill_remainder: ['drawId', 'lineId'],
    set_line_note: ['drawId', 'lineId', 'note'],
    apply_suggestion: ['drawId', 'lineId'],
    apply_percent_complete: ['drawId', 'lineId'],
    mark_line_done: ['lineId'],
    finish_line: ['drawId', 'lineId'],
    reopen_line: ['drawId', 'lineId'],
    record_customer_draw: ['customerDrawId', 'date', 'description'],
    reverse_customer_draw: ['customerDrawId'],
    set_manual_cost: ['lineId'],
    set_cost_override: ['lineId'],
    set_markup: ['lineId'],
    rename_line: ['lineId', 'label'],
    add_contingency_row: ['drawId'],
    choose_contingency_tax: ['drawId', 'rowId'],
    remove_contingency_row: ['drawId', 'rowId'],
    update_change_order: ['changeOrderId'],
    choose_change_order_tax: ['changeOrderId'],
    remove_change_order: ['changeOrderId'],
    approve_change_order: ['changeOrderId', 'approvedBy', 'approvedOn'],
    void_change_order: ['changeOrderId', 'reason'],
    attach_change_order_document: ['changeOrderId'],
    attach_bill: ['billId', 'lineId'],
    reassign_bill: ['billId', 'lineId'],
    reject_bill_match: ['billId', 'lineId'],
    detach_bill: ['billId'],
    update_bill: ['billId'],
    remove_bill: ['billId'],
    attach_bill_document: ['billId'],
    issue_draw: ['drawId'],
    reopen_draw: ['drawId'],
  };
  for (const field of strings[type] ?? []) {
    if (typeof record[field] !== 'string') throw new DrawsError('command_field_invalid', { field });
  }
  if (type === 'record_customer_draw' && record.sourceLineId !== null && typeof record.sourceLineId !== 'string') {
    throw new DrawsError('command_field_invalid', { field: 'sourceLineId' });
  }
  const numbers: Record<string, [string, boolean][]> = {
    set_tax_rate: [['taxRateBps', true]],
    set_line_amount: [['currentCents', false]],
    apply_percent_complete: [['percentCompleteBps', false]],
    finish_line: [['confirmedRevision', false], ['confirmedCents', false]],
    reopen_line: [['confirmedRevision', false], ['confirmedCents', false]],
    record_customer_draw: [['confirmedRevision', false], ['confirmedAvailableCents', false], ['amountCents', false]],
    reverse_customer_draw: [['confirmedRevision', false], ['confirmedCents', false]],
    set_manual_cost: [['manualCostCents', true]],
    set_cost_override: [['overrideCostCents', true]],
    set_markup: [['markupBps', true]],
    fund_contingency: [['fundedCents', true]],
  };
  for (const [field, nullable] of numbers[type] ?? []) {
    const fieldValue = record[field];
    if (!(typeof fieldValue === 'number' || (nullable && fieldValue === null))) {
      throw new DrawsError('command_field_invalid', { field });
    }
  }
  if (type === 'mark_line_done' && typeof record.done !== 'boolean') throw new DrawsError('command_field_invalid', { field: 'done' });
  if (type === 'mark_draw_final' && typeof record.final !== 'boolean') throw new DrawsError('command_field_invalid', { field: 'final' });
  if ((type === 'choose_change_order_tax' || type === 'choose_contingency_tax') && typeof record.taxable !== 'boolean') {
    throw new DrawsError('command_field_invalid', { field: 'taxable' });
  }
  if (type === 'issue_draw' && record.issueDate !== undefined && typeof record.issueDate !== 'string') throw new DrawsError('command_field_invalid', { field: 'issueDate' });
  if (type === 'issue_draw' && record.billToCustomerId !== undefined && typeof record.billToCustomerId !== 'string') throw new DrawsError('command_field_invalid', { field: 'billToCustomerId' });
  if (type === 'add_contingency_row' && (!record.row || typeof record.row !== 'object')) {
    throw new DrawsError('command_field_invalid', { field: 'row' });
  }
  if (type === 'add_change_order' && (!record.changeOrder || typeof record.changeOrder !== 'object' || Array.isArray(record.changeOrder))) {
    throw new DrawsError('command_field_invalid', { field: 'changeOrder' });
  }
  if ((type === 'update_bill' || type === 'update_change_order') && (!record.changes || typeof record.changes !== 'object' || Array.isArray(record.changes))) {
    throw new DrawsError('command_field_invalid', { field: 'changes' });
  }
  if ((type === 'attach_bill_document' || type === 'attach_change_order_document') && (!record.document || typeof record.document !== 'object' || Array.isArray(record.document))) {
    throw new DrawsError('command_field_invalid', { field: 'document' });
  }
  if (type === 'register_bill') {
    if (!record.bill || typeof record.bill !== 'object') throw new DrawsError('command_field_invalid', { field: 'bill' });
    if (record.source !== 'synthetic_feed' && record.source !== 'manual_upload') throw new DrawsError('command_field_invalid', { field: 'source' });
  }
  return structuredClone(value) as DrawCommand;
}
