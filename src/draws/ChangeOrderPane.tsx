import { useRef, useState } from 'react';
import { CellMessage } from '../grid/cells.tsx';
import type { SheetRow } from '../grid/SheetGrid.tsx';
import { activeChangeOrderConfirmation, changeOrderAddPending, freshAddIdentity, identityForSubmit, ownValue, withOwnValue, type AddIdentity, type BillDocumentBytes, type ChangeOrderConfirmation } from './client.ts';
import type { DrawCommand } from './commands.ts';
import { readChosenFile, showDocument, type DocumentStore } from './draws-documents.ts';
import { lineKey, type DrawSheetRow } from './draws-sheet.ts';
import { Money } from './DrawHelperPanel.tsx';
import { errorMessage, formatMoney, localBusinessDate, maxCostCodeLength, messageForCode, parseMoney, type ChangeOrder, type DrawLine } from './model.ts';
import { billFileAccept, readBillDocumentView } from './vendor-bills.ts';

type Apply = (command: DrawCommand, options?: { documentBytes?: Uint8Array; requestId?: string }) => Promise<string | null>;
const addKey = 'change-orders-add';

function amountCents(text: string): number {
  const cents = parseMoney(text);
  if (cents == null) throw new Error(messageForCode('money_required'));
  return cents;
}

export function useChangeOrderControls(apply: Apply) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [form, setForm] = useState({ description: '', amount: '' });
  const [adding, setAdding] = useState(false);
  const addIdentity = useRef<AddIdentity | null>(null);
  const setProblem = (key: string, problem: string | null) => setErrors((current) => withOwnValue(current, key, problem ?? undefined));
  const edit = (field: keyof typeof form, value: string) => {
    setForm((current) => ({ ...current, [field]: value }));
    setProblem(addKey, null);
  };
  // Revert on the add row drops the typed text and the refusal together. Clearing only the message
  // would leave the row pending with nothing on screen to say why.
  function revertAdd() {
    addIdentity.current = null;
    setForm({ description: '', amount: '' });
    setProblem(addKey, null);
  }
  async function add() {
    if (adding) return;
    setAdding(true);
    try {
      const content = { description: form.description, amountCents: amountCents(form.amount) };
      const identity = identityForSubmit(addIdentity.current ?? freshAddIdentity('co'), JSON.stringify(content));
      addIdentity.current = identity;
      const problem = await apply(
        { type: 'add_change_order', changeOrder: { changeOrderId: identity.rowId, ...content } },
        { requestId: identity.requestId },
      );
      setProblem(addKey, problem);
      if (!problem) {
        addIdentity.current = null;
        setForm({ description: '', amount: '' });
      }
    } catch (caught) {
      setProblem(addKey, errorMessage(caught));
    } finally {
      setAdding(false);
    }
  }
  return { apply, errors, setProblem, form, edit, add, adding, revertAdd };
}

type Controls = ReturnType<typeof useChangeOrderControls>;

export function changeOrderMessageRow(key: string, controls: Pick<Controls, 'errors' | 'setProblem' | 'revertAdd'>): SheetRow[] {
  const problem = ownValue(controls.errors, key);
  const revert = () => (key === addKey ? controls.revertAdd() : controls.setProblem(key, null));
  return problem ? [{
    key: `${key}:change-order-message`,
    className: 'row-message is-refused',
    values: {},
    cells: { item: <div className="cell cell-main"><CellMessage onRevert={revert}>{problem}</CellMessage></div> },
    fallback: problem,
  }] : [];
}

export function changeOrderSheetRows(row: DrawSheetRow, controls: Controls, busy: boolean, open: (key: string) => void): SheetRow[] | null {
  if (row.kind === 'change-order-draft') return [{
    key: row.key,
    className: row.className,
    values: {},
    cells: {
      item: <div className="cell cell-main">
        <button type="button" className="row-title row-open" onClick={() => open(row.key)}>{row.order.description}</button>
        <span className="row-narrow">Draft</span>
      </div>,
      approved: <div className="cell cell-money"><Money cents={row.order.amountCents} /></div>,
      status: <div className="cell cell-text">Draft</div>,
    },
    fallback: <><span>{row.order.description}</span><span>Draft</span></>,
  }];
  if (row.kind !== 'change-order-add') return null;
  const disabled = busy || controls.adding;
  const add = () => { if (!disabled) void controls.add(); };
  const button = <button type="button" className="button button-plain draws-cell-button" disabled={disabled} onClick={add}>Add</button>;
  const addPending = changeOrderAddPending(controls.form, ownValue(controls.errors, row.key) ?? null);
  const inputState = addPending === 'invalid' ? 'refused' : addPending ? 'pending' : 'saved';
  return [{
    key: row.key,
    className: row.className,
    values: {},
    cells: {
      item: <div className="cell cell-main">
        <span className="cell-edit" data-cell-state={inputState}>
          <input aria-label="New change order" placeholder="New change order" value={controls.form.description} disabled={disabled}
            onChange={(event) => controls.edit('description', event.target.value)} onKeyDown={(event) => {
              if (event.key === 'Enter') { event.preventDefault(); add(); }
            }} />
        </span>
        <span className="row-narrow">{button}</span>
      </div>,
      thisDraw: <div className="cell cell-money cell-side">
        <span className="cell-edit" data-cell-state={inputState}>
          <input aria-label="New change order amount" placeholder="Amount" inputMode="decimal" value={controls.form.amount} disabled={disabled}
            onChange={(event) => controls.edit('amount', event.target.value)} onKeyDown={(event) => {
              if (event.key === 'Enter') { event.preventDefault(); add(); }
            }} />
        </span>
      </div>,
      done: <div className="cell">{button}</div>,
    },
    fallback: null,
  }];
}

export function ChangeOrderPane({ order, lines, canVoid, busy, controls, documents, readDocument }: {
  order: ChangeOrder;
  lines: readonly DrawLine[];
  canVoid: boolean;
  busy: boolean;
  controls: Controls;
  documents: DocumentStore;
  readDocument?: (changeOrderId: string, expectedSha256: string) => Promise<BillDocumentBytes | null>;
}) {
  const { changeOrderId } = order;
  const key = lineKey(changeOrderId);
  const [mode, setMode] = useState<'approve' | 'void' | null>(null);
  const [confirmation, setConfirmation] = useState<ChangeOrderConfirmation | null>(null);
  const [customer, setCustomer] = useState('');
  const [date, setDate] = useState(localBusinessDate(new Date()));
  const [reason, setReason] = useState('');
  const [opening, setOpening] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [fields, setFields] = useState(() => ({
    description: order.description, amount: formatMoney(order.amountCents),
    attributedLineId: order.attributedLineId ?? '', costCode: order.costCode ?? '',
  }));
  const draft = order.status === 'draft';
  const voidable = order.status === 'approved' && canVoid;
  const active = activeChangeOrderConfirmation(confirmation, order, canVoid);
  const problem = ownValue(controls.errors, key);
  const report = (message: string | null) => controls.setProblem(key, message);
  const lineLabel = lines.find((line) => line.lineId === order.attributedLineId)?.label;
  const edit = (field: keyof typeof fields, value: string) => setFields((current) => ({ ...current, [field]: value }));
  const cancel = () => { setMode(null); setConfirmation(null); };
  const savedAmount = formatMoney(order.amountCents);
  const edited = fields.description !== order.description || fields.amount !== savedAmount
    || fields.attributedLineId !== (order.attributedLineId ?? '') || fields.costCode !== (order.costCode ?? '');

  async function save() {
    try {
      const { description, amount, attributedLineId, costCode } = fields;
      const cents = amountCents(amount);
      const refusal = await controls.apply({
        type: 'update_change_order', changeOrderId,
        changes: { description, amountCents: cents, attributedLineId: attributedLineId || null, costCode: costCode || null },
      });
      report(refusal);
      if (!refusal) setFields({ ...fields, description: description.trim(), amount: formatMoney(cents), costCode: costCode.trim() });
    } catch (caught) {
      report(errorMessage(caught));
    }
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

  return <section aria-label="Change order">
    <h3>Change order</h3>
    <dl className="helper-rows">
      <div><dt>Number</dt><dd>{order.number == null ? '—' : `CO ${order.number}`}</dd></div>
      <div><dt>Status</dt><dd>{draft ? 'Draft' : 'Approved'}</dd></div>
      <div><dt>Amount</dt><dd><Money cents={order.amountCents} /></dd></div>
      <div><dt>Approved by</dt><dd>{order.approval?.approvedBy ?? '—'}</dd></div>
      <div><dt>Date</dt><dd>{order.approval?.approvedOn ?? '—'}</dd></div>
      <div><dt>For</dt><dd>{lineLabel ?? '—'}</dd></div>
      <div><dt>Cost code</dt><dd>{order.costCode ?? '—'}</dd></div>
      <div><dt>Signed copy</dt><dd>{order.document?.fileName ?? '—'}</dd></div>
    </dl>
    <div className="helper-fields">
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
        <div className="helper-actions">
          {edited ? <button type="button" className="button" disabled={busy} onClick={() => void save()}>Save</button> : null}
          <button type="button" className="button" disabled={busy || edited} onClick={() => setMode('approve')}>Approve…</button>
          <button type="button" className="button button-plain" disabled={busy} onClick={() => setConfirmation({ type: 'remove_change_order', changeOrderId })}>Remove…</button>
        </div>
      </> : null}
      {voidable && !mode ? <button type="button" className="button" disabled={busy} onClick={() => setMode('void')}>Void…</button> : null}
      {!active && ((mode === 'approve' && draft) || (mode === 'void' && voidable)) ? <>
        {mode === 'approve' ? <>
          <label className="helper-field">Customer name<input value={customer} onChange={(event) => setCustomer(event.target.value)} /></label>
          <label className="helper-field">Approval date<input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
        </> : <label className="helper-field">Reason<input value={reason} onChange={(event) => setReason(event.target.value)} /></label>}
        <div className="helper-actions">
          <button type="button" className="button" disabled={busy || (mode === 'approve' ? !customer.trim() || !date : !reason.trim())} onClick={() => {
            setConfirmation(mode === 'approve'
              ? { type: 'approve_change_order', changeOrderId, approvedBy: customer, approvedOn: date }
              : { type: 'void_change_order', changeOrderId, reason });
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
    </div>
  </section>;
}
