import { displayDate } from '../ui/display-date.ts';
import { useRef, useState, type ReactNode } from 'react';
import { CellMessage } from '../grid/cells.tsx';
import type { SheetRow } from '../grid/SheetGrid.tsx';
import { activeChangeOrderConfirmation, contingencyFormPending, draftKey, liveDraft, newRequestId, ownValue, withOwnValue, type ContingencyForm, type BillDocumentBytes, type ChangeOrderConfirmation } from './client.ts';
import type { DrawCommand } from './commands.ts';
import { readChosenFile, showDocument, type DocumentStore } from './draws-documents.ts';
import { drawColumnKey, lineKey, type DrawSheetRow } from './draws-sheet.ts';
import { Money } from './DrawHelperPanel.tsx';
import { TaxChoice } from './DrawsPanes.tsx';
import { drawAmountCells, drawNoteProps, NoteCell, NoteMessage, ReadOnlyDrawAmount, type RowContext } from './DrawsSheet.tsx';
import { errorMessage, formatMoney, localBusinessDate, maxCostCodeLength, messageForCode, parseMoney, taxChoiceText, type ChangeOrder, type DrawLine } from './model.ts';
import { billFileAccept, readBillDocumentView } from './vendor-bills.ts';
import { ApproveChangeOrderDialog } from './ApproveChangeOrderDialog.tsx';
import { pendingChangeOrderDraft, type ApprovalFields, type ChangeOrderDraftFields, type PinnedChangeOrder } from './approve-change-order.ts';
import { ChangeOrderDetailsFields } from './ChangeOrderDetailsFields.tsx';
import { parseChangeOrderDetails, scheduleImpactText } from './change-orders.ts';

type Apply = (command: DrawCommand, options?: { documentBytes?: Uint8Array; requestId?: string }) => Promise<string | null>;
const addKey = 'change-orders-add';

function amountCents(text: string): number {
  const cents = parseMoney(text);
  if (cents == null) throw new Error(messageForCode('money_required'));
  return cents;
}

type ChangeOrderAdd = {
  form: ContingencyForm;
  edit: (field: 'description' | 'amount', value: string) => void;
  discard: () => void;
  add: () => void;
};

export function useChangeOrderControls(apply: Apply, addRow: ChangeOrderAdd) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const setProblem = (key: string, problem: string | null) => setErrors((current) => withOwnValue(current, key, problem ?? undefined));
  return { apply, errors, setProblem, addRow };
}

type Controls = ReturnType<typeof useChangeOrderControls>;

export function changeOrderMessageRow(key: string, controls: Pick<Controls, 'errors' | 'setProblem' | 'addRow'>): SheetRow[] {
  const add = key === addKey ? controls.addRow : null;
  const error = add ? add.form.error : ownValue(controls.errors, key);
  const problem = error ?? (add && contingencyFormPending(add.form) ? 'Not added yet' : null);
  return problem ? [{
    key: `${key}:change-order-message`,
    className: `row-message${error ? ' is-refused' : ''}`,
    values: {},
    cells: { item: <div className="cell cell-main"><CellMessage onRevert={add ? add.discard : () => controls.setProblem(key, null)}>{problem}</CellMessage></div> },
    fallback: problem,
  }] : [];
}

export function changeOrderSheetRows(row: DrawSheetRow, controls: Controls, { busy, open, draw, amounts, locked, apply, drafts }: Pick<RowContext, 'busy' | 'open' | 'draw' | 'amounts' | 'locked' | 'apply' | 'drafts'>): SheetRow[] | null {
  const drawId = draw.drawId;
  if (row.kind === 'change-order-draft') {
    const label = `CO draft · ${row.order.description}`;
    const note = drawNoteProps(draw, row.order.changeOrderId, locked, apply);
    const problem = !locked && liveDraft(drafts, draftKey('note', drawId, note.lineId), note.saved)?.error;
    const main: SheetRow = {
      key: row.key,
      className: row.className,
      values: {},
      editable: locked ? [] : ['note'],
      cells: {
        item: <div className={`cell cell-main${row.indented ? ' cell-indent' : ''}`}>
          <button type="button" className="row-title row-open" onClick={() => open(row.key)}>{label}</button>
          <span className="row-narrow">Draft</span>
        </div>,
        approved: <div className="cell cell-money"><Money cents={row.order.amountCents} /></div>,
        ...drawAmountCells(amounts.keys(), () => <ReadOnlyDrawAmount cents={0} />, (id) => id === drawId && Boolean(note.saved)),
        note: <NoteCell {...note} rowKey={row.key} label={row.order.description} />,
        final: <div className="cell cell-money"><Money cents={null} /></div>,
        difference: <div className="cell cell-money"><Money cents={null} /></div>,
        status: <div className="cell cell-text">Draft</div>,
      },
      fallback: <><span>{label}</span><span>Draft</span></>,
    };
    return problem ? [main, {
      key: `${row.key}:note-message`, className: 'row-message msg-note', values: {}, fallback: null,
      cells: { item: <div className="cell cell-main"><NoteMessage {...note} /></div> },
    }] : [main];
  }
  if (row.kind !== 'change-order-add') return null;
  const { form, edit, add, discard } = controls.addRow;
  const disabled = busy;
  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') discard();
    else if (!disabled) add();
  }
  const button = <button type="button" className="button button-plain draws-cell-button" disabled={disabled} onClick={add}>Add</button>;
  const inputState = form.error ? 'refused' : contingencyFormPending(form) ? 'pending' : 'saved';
  return [{
    key: row.key,
    className: row.className,
    values: {},
    cells: {
      item: <div className="cell cell-main">
        <span className="cell-edit" data-cell-state={inputState}>
          <input aria-label="New change order" placeholder="New change order" value={form.description} disabled={disabled}
            onChange={(event) => edit('description', event.target.value)} onKeyDown={onKeyDown} />
        </span>
        <span className="row-narrow">{button}</span>
      </div>,
      [drawColumnKey(drawId)]: <div className="cell cell-money cell-side">
        <span className="cell-edit" data-cell-state={inputState}>
          <input aria-label="New change order amount" placeholder="Amount" inputMode="decimal" value={form.amount} disabled={disabled}
            onChange={(event) => edit('amount', event.target.value)} onKeyDown={onKeyDown} />
        </span>
      </div>,
      done: <div className="cell">{button}</div>,
    },
    fallback: null,
  }];
}

export function ChangeOrderPane({ order, lines, canVoid, busy, controls, documents, readDocument, children }: {
  order: ChangeOrder;
  children?: ReactNode;
  lines: readonly DrawLine[];
  canVoid: boolean;
  busy: boolean;
  controls: Controls;
  documents: DocumentStore;
  readDocument?: (changeOrderId: string, expectedSha256: string) => Promise<BillDocumentBytes | null>;
}) {
  const { changeOrderId } = order;
  const key = lineKey(changeOrderId);
  const [mode, setMode] = useState<'void' | null>(null);
  const [confirmation, setConfirmation] = useState<ChangeOrderConfirmation | null>(null);
  const [reason, setReason] = useState('');
  const [opening, setOpening] = useState(false);
  const [held, setHeld] = useState<ApprovalFields>(() => ({ approvedBy: '', approvedOn: localBusinessDate(new Date()) }));
  const [pin, setPin] = useState<{ requestId: string; order: PinnedChangeOrder } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const approveButton = useRef<HTMLButtonElement>(null);
  const [draftFields, setDraftFields] = useState<ChangeOrderDraftFields | null>(null);
  const savedAmount = formatMoney(order.amountCents);
  const savedFields = {
    description: order.description, amount: savedAmount,
    attributedLineId: order.attributedLineId ?? '', costCode: order.costCode ?? '',
    scheduleImpactDays: String(order.scheduleImpactDays ?? ''), scope: order.scope ?? '',
  };
  const pendingFields = pendingChangeOrderDraft(draftFields, order);
  if (pendingFields !== draftFields) setDraftFields(pendingFields);
  const fields = pendingFields ?? savedFields;
  const edited = pendingFields !== null;
  const draft = order.status === 'draft';
  const voidable = order.status === 'approved' && canVoid;
  const active = activeChangeOrderConfirmation(confirmation, order, canVoid);
  const problem = ownValue(controls.errors, key);
  const report = (message: string | null) => controls.setProblem(key, message);
  const lineLabel = lines.find((line) => line.lineId === order.attributedLineId)?.label ?? '—';
  const edit = (field: keyof ChangeOrderDraftFields, value: string) => setDraftFields((current) => (
    pendingChangeOrderDraft({ ...(current ?? savedFields), [field]: value }, order)
  ));
  const cancel = () => { setMode(null); setConfirmation(null); };
  const today = localBusinessDate(new Date());
  const shownOrder: PinnedChangeOrder = {
    changeOrderId, description: order.description, amountCents: order.amountCents, taxable: order.taxable, attributedLineId: order.attributedLineId, lineLabel,
    scheduleImpactDays: order.scheduleImpactDays, scope: order.scope,
  };
  const live = {
    ...shownOrder,
    status: order.status, approvedBy: order.approval?.approvedBy ?? null, approvedOn: order.approval?.approvedOn ?? null,
  };

  function openApproval() {
    if (busy || edited || pin || order.status !== 'draft' || order.taxable === undefined) return;
    setHeld((current) => ({ ...current, scheduleImpactDays: savedFields.scheduleImpactDays, scope: savedFields.scope }));
    setPin({
      requestId: newRequestId('approve-co'),
      order: shownOrder,
    });
  }

  function closeApproval() {
    const button = approveButton.current;
    setPin(null);
    queueMicrotask(() => { if (button?.isConnected) button.focus(); });
  }

  async function save() {
    try {
      const { description, amount, attributedLineId, costCode } = fields;
      const cents = amountCents(amount);
      const refusal = await controls.apply({
        type: 'update_change_order', changeOrderId,
        changes: {
          description, amountCents: cents, attributedLineId: attributedLineId || null, costCode: costCode || null,
          ...parseChangeOrderDetails(fields),
        },
      });
      report(refusal);
      if (!refusal) setDraftFields((current) => current === fields ? null : current);
    } catch (caught) {
      report(errorMessage(caught));
    }
  }

  async function chooseTax(taxable: boolean) {
    const refusal = await controls.apply(draft
      ? { type: 'update_change_order', changeOrderId, changes: { taxable } }
      : { type: 'choose_change_order_tax', changeOrderId, taxable });
    report(refusal);
  }

  async function fileAction(chosen?: File) {
    setOpening(true);
    report(null);
    try {
      if (order.document) {
        const { sha256 } = order.document;
        const stored = documents.get(sha256);
        const read = stored ? { bytes: stored.bytes, name: stored.document.fileName, mediaType: stored.document.mediaType }
          : await readDocument?.(changeOrderId, sha256);
        if (!read) { report(messageForCode('unknown_document')); return; }
        const view = readBillDocumentView(order.document, read);
        showDocument(read.bytes, view.fileName, view.mode, view.blobType);
      } else {
        const file = await readChosenFile(chosen, 'signed-change-order');
        if (typeof file === 'string') { report(file); return; }
        if (!file) return;
        const refusal = await controls.apply({ type: 'attach_change_order_document', changeOrderId, document: file.document }, { documentBytes: file.bytes });
        if (!refusal && !readDocument) documents.set(file.document.sha256, file);
        report(refusal);
      }
    } catch (caught) {
      report(errorMessage(caught));
    } finally {
      setOpening(false);
    }
  }

  return <section className="draw-change-order" aria-label="Change order">
    <h3>Change order</h3>
    <dl className="helper-rows">
      <div><dt>Number</dt><dd>{order.number == null ? '—' : `CO ${order.number}`}</dd></div>
      <div><dt>Status</dt><dd>{draft ? 'Draft' : 'Approved'}</dd></div>
      <div><dt>Amount</dt><dd><Money cents={order.amountCents} /></dd></div>
      {!draft && <div><dt>Tax</dt><dd>{taxChoiceText(order.taxable)}</dd></div>}
      {!draft && <div><dt>Schedule impact</dt><dd>{scheduleImpactText(order.scheduleImpactDays)}</dd></div>}
      {!draft && order.scope ? <div><dt>Scope of the change</dt><dd className="draw-order-scope">{order.scope}</dd></div> : null}
      <div><dt>Approved by</dt><dd className="draw-order-text">{order.approval?.approvedBy ?? '—'}</dd></div>
      <div><dt>Date</dt><dd>{displayDate(order.approval?.approvedOn) || '—'}</dd></div>
      {order.approval?.carried ? <div><dt>Approval record</dt><dd className="draw-order-text">{order.approval.carried.method === 'verbal' ? 'Verbal' : 'Written'}, recorded by {order.approval.carried.recordedBy} in the earlier records</dd></div> : null}
      <div><dt>For</dt><dd className="draw-order-for">{lineLabel}</dd></div>
      <div><dt>Cost code</dt><dd>{order.costCode ?? '—'}</dd></div>
      <div><dt>Signed copy</dt><dd className="draw-order-text">{order.document?.fileName ?? (order.approval?.carried ? 'None in the earlier records' : '—')}</dd></div>
    </dl>
    <div className="helper-fields">
      {order.status === 'approved' && order.taxable === undefined && <TaxChoice value={null} disabled={busy} onChange={(taxable) => void chooseTax(taxable)} />}
      {order.document ? (
        <button type="button" className="button" disabled={opening} onClick={() => void fileAction()}>Open</button>
      ) : (
        <div className="helper-actions">
          <button type="button" className="button" disabled={busy || opening} onClick={() => fileInput.current?.click()}>Attach</button>
          <input ref={fileInput} hidden type="file" aria-label="Attach signed copy" accept={billFileAccept} disabled={busy || opening} onChange={(event) => {
            const chosen = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (chosen) void fileAction(chosen);
          }} />
        </div>
      )}
      {draft && !mode && !active ? <>
        <label className="helper-field">Description<input value={fields.description} disabled={busy} onChange={(event) => edit('description', event.target.value)} /></label>
        <label className="helper-field">Amount<input value={fields.amount} inputMode="decimal" disabled={busy} onChange={(event) => edit('amount', event.target.value)} /></label>
        <label className="helper-field">For
          <select value={fields.attributedLineId} disabled={busy} onChange={(event) => edit('attributedLineId', event.target.value)}>
            <option value="">—</option>
            {lines.filter((line) => !line.changeOrderId).map((line) => <option key={line.lineId} value={line.lineId}>{line.label}</option>)}
          </select>
        </label>
        <label className="helper-field">Cost code<input value={fields.costCode} maxLength={maxCostCodeLength} disabled={busy} onChange={(event) => edit('costCode', event.target.value)} /></label>
        <ChangeOrderDetailsFields fields={fields} disabled={busy} onChange={edit} />
        <TaxChoice value={order.taxable} disabled={busy || Boolean(pin)} onChange={(taxable) => void chooseTax(taxable)} />
        <div className="helper-actions">
          {edited ? <button type="button" className="button" disabled={busy} onClick={() => void save()}>Save</button> : null}
          <button type="button" className="button" ref={approveButton} disabled={busy || edited || order.taxable === undefined} onClick={openApproval}>Approve…</button>
          <button type="button" className="button button-plain" disabled={busy} onClick={() => setConfirmation({ type: 'remove_change_order', changeOrderId })}>Remove…</button>
        </div>
      </> : null}
    </div>
    {children}
    {voidable || active || problem ? <div className="helper-fields">
      {voidable && !mode ? <div className="helper-actions">
        <button type="button" className="button button-danger" disabled={busy} onClick={() => setMode('void')}>Void…</button>
      </div> : null}
      {!active && mode === 'void' && voidable ? <>
        <label className="helper-field">Reason<input value={reason} onChange={(event) => setReason(event.target.value)} /></label>
        <div className="helper-actions">
          <button type="button" className="button" disabled={busy || !reason.trim()} onClick={() => {
            setConfirmation({ type: 'void_change_order', changeOrderId, reason });
          }}>Continue</button>
          <button type="button" className="button button-plain" onClick={cancel}>Cancel</button>
        </div>
      </> : null}
      {active ? <div className="confirm-panel no-print" role="group" aria-label="Confirm change order">
        <p>{active.type === 'approve_change_order' ? `Approve ${order.description} for ${savedAmount}?` : active.type === 'void_change_order' ? `Void CO ${order.number} · ${order.description}?` : `Remove ${order.description}?`}</p>
        <button type="button" className={active.type === 'approve_change_order' ? 'button button-main' : 'button button-danger'} disabled={busy}
          onClick={async () => { const refusal = await controls.apply(active); report(refusal); if (!refusal) cancel(); }}>
          {active.type === 'approve_change_order' ? 'Approve change order' : active.type === 'void_change_order' ? 'Void change order' : 'Remove change order'}
        </button>
        <button type="button" className="button button-plain" disabled={busy} onClick={cancel}>Cancel</button>
      </div> : null}
      {problem ? <CellMessage onRevert={() => report(null)}>{problem}</CellMessage> : null}
    </div> : null}
    {pin ? (
      <ApproveChangeOrderDialog
        pin={pin.order}
        requestId={pin.requestId}
        initialFields={held}
        today={today}
        live={live}
        onFields={setHeld}
        onApply={(command, requestId) => controls.apply(command, { requestId })}
        onClose={closeApproval}
      />
    ) : null}
  </section>;
}
