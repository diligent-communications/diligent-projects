import { useCallback, useEffect, useRef, useState } from 'react';
import { FormDialog } from '../shell/FormDialog.tsx';
import { callDrawsOperation } from '../draws/http-transport.ts';
import { formatMoney, parseMoney } from '../draws/model.ts';
import { downloadDrawPaper, verifyPaperFile } from './kept-draw-packet.tsx';
import type { PaperFile } from './paper.ts';
import type { ProgressWaiverFacts, ProgressWaiverOffer } from './progress-waiver-paper.ts';
import './progress-waiver-dialog.css';

type Draft = Omit<ProgressWaiverFacts, 'amountCents'> & { amount: string; received: boolean; receiptId: string };
type OfferState = { offer: ProgressWaiverOffer } | { sha256: string };
type ErrorState = { message: string; reload?: boolean };

const blank: Draft = {
  payer: '', propertyOwner: '', throughDate: '', executionDate: '', claimant: '', signer: '', signerTitle: '',
  projectName: '', projectAddress: '', amount: '', received: false, receiptId: '',
};

export function ProgressWaiverAction({ invoiceId, jobId, drawId }: { invoiceId: string; jobId: string; drawId: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="button button-plain" onClick={() => setOpen(true)}>Progress waiver…</button>
    {open && <ProgressWaiverDialog invoiceId={invoiceId} jobId={jobId} drawId={drawId} onClose={() => setOpen(false)} />}
  </>;
}

function ProgressWaiverDialog({ invoiceId, jobId, drawId, onClose }: {
  invoiceId: string; jobId: string; drawId: string; onClose: () => void;
}) {
  const [state, setState] = useState<OfferState | null>(null);
  const [draft, setDraft] = useState<Draft>(blank);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ErrorState | null>(null);
  const loaded = useRef(false);
  const working = useRef(false);
  const lastRequest = useRef<{ key: string; request: Record<string, unknown> } | null>(null);

  const refresh = useCallback(async () => {
    if (working.current) return;
    working.current = true;
    setPending(true);
    setError(null);
    try {
      const reply = await callDrawsOperation('paper.progress_waiver', { invoiceId, offer: true });
      if (!reply.ok) { setError({ message: reply.error.message, reload: true }); return; }
      const value = reply.result as ProgressWaiverOffer | { kept: true; sha256: string };
      if ('kept' in value) { setState({ sha256: value.sha256 }); return; }
      if (value.selection.invoiceId !== invoiceId || value.selection.jobId !== jobId || value.selection.drawId !== drawId) {
        setError({ message: 'The local API returned a different invoice or Draw.', reload: true });
        return;
      }
      const firstRead = !loaded.current;
      setDraft((previous) => firstRead ? { ...previous, ...value.defaults } : { ...previous, received: false });
      loaded.current = true;
      setState({ offer: value });
    } finally {
      setPending(false);
      working.current = false;
    }
  }, [invoiceId, jobId, drawId]);

  useEffect(() => { void refresh(); }, [refresh]);

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((previous) => ({ ...previous, [key]: value }));
  }

  async function keep() {
    if (working.current || !state || !('offer' in state) || error?.reload || !draft.received) return;
    const { offer } = state;
    if (offer.wording.status !== 'ready' || !offer.wording.sha256) return;
    let amountCents: number | null;
    try { amountCents = parseMoney(draft.amount); }
    catch { setError({ message: 'Enter an amount in dollars with up to two decimal places.' }); return; }
    if (amountCents !== offer.amountCents) {
      setError({ message: 'Enter the full amount of this one invoice.' });
      return;
    }
    const receipt = offer.receipts.find(({ id }) => id === draft.receiptId);
    if (draft.receiptId && !receipt) { setError({ message: 'Choose an available job receipt or remove the reference.' }); return; }
    const { amount: _amount, received, receiptId: _receipt, ...facts } = draft;
    const input = { ...offer.selection, ...facts, confirmedPaid: received, amountCents, wordingSha256: offer.wording.sha256,
      ...(receipt ? { receiptDocumentId: receipt.id, receiptSha256: receipt.sha256 } : {}) };
    const key = JSON.stringify(input);
    if (lastRequest.current?.key !== key) lastRequest.current = { key, request: { ...input, requestId: crypto.randomUUID() } };
    working.current = true;
    setPending(true);
    setError(null);
    try {
      const reply = await callDrawsOperation('paper.keep_progress_waiver', lastRequest.current.request);
      if (!reply.ok) {
        setError({ message: reply.error.message, reload: ['waiver_confirmation_changed', 'waiver_already_kept',
          'wording_not_loaded', 'wording_is_sample', 'waiver_source_ineligible', 'waiver_receipt_changed'].includes(reply.error.code) });
        return;
      }
      const { data } = reply.result as { data: { invoiceId: string; paper: { sha256: string } } };
      if (data.invoiceId !== invoiceId) { setError({ message: 'The kept waiver could not be matched to the selected invoice.', reload: true }); return; }
      setState({ sha256: data.paper.sha256 });
    } finally {
      working.current = false;
      setPending(false);
    }
  }

  async function download(sha256: string) {
    if (working.current) return;
    working.current = true;
    setPending(true);
    setError(null);
    try {
      const reply = await callDrawsOperation('paper.progress_waiver', { invoiceId });
      if (!reply.ok) { setError({ message: reply.error.message }); return; }
      const verified = verifyPaperFile(reply.result as PaperFile, { expectedSha256: sha256, expectedLayout: 'unconditional-progress-waiver' });
      if (!verified.ok) { setError({ message: verified.message }); return; }
      downloadDrawPaper(verified.value.file, verified.value.bytes);
    } finally {
      setPending(false);
      working.current = false;
    }
  }

  const offer = state && 'offer' in state ? state.offer : null;
  const kept = state && 'sha256' in state ? state : null;
  function field(key: Exclude<keyof Draft, 'received' | 'receiptId'>, label: string, type = 'text', required = true, maxLength = 160) {
    return <label className="helper-field">{label}
      <input className="form-input" type={type} required={required} value={draft[key]} disabled={pending}
        maxLength={maxLength} inputMode={key === 'amount' ? 'decimal' : undefined} onChange={(event) => set(key, event.target.value)} />
    </label>;
  }

  return <FormDialog title="Unconditional progress waiver" className="progress-waiver-dialog" pending={pending} onClose={onClose}
    onSubmit={() => { if (kept) void download(kept.sha256); else if (offer) void keep(); else void refresh(); }}
    actions={<>
      <button type="button" className="button" disabled={pending} onClick={onClose}>{kept ? 'Close' : 'Cancel'}</button>
      {error?.reload || (offer && offer.wording.status !== 'ready') ?
        <button type="button" className="button" disabled={pending} onClick={() => void refresh()}>Refresh invoice facts</button> : null}
      {offer && <button type="submit" className="button button-main" disabled={pending || !draft.received || error?.reload || offer.wording.status !== 'ready'}>Keep waiver</button>}
      {kept && <button type="submit" className="button button-main" disabled={pending}>Download waiver PDF</button>}
    </>}>
    {!state && !error && <p role="status">Reading the kept invoice…</p>}
    {kept && <p role="status">Progress waiver kept.</p>}
    {offer && <>
      <p><strong>{offer.invoiceNumber}</strong> · {formatMoney(offer.amountCents)}</p>
      {offer.wording.status !== 'ready' && <p className="field-error" role="status">
        {offer.wording.status === 'sample' ? 'The installed waiver wording is marked as sample.' : 'Approved waiver wording is not loaded.'}
      </p>}
      <div className="progress-waiver-fields">
        {field('payer', 'Payer')}
        {field('propertyOwner', 'Property owner')}
        {field('amount', 'Payment received')}
        {field('throughDate', 'Work through', 'date')}
        {field('executionDate', 'Execution date', 'date')}
        {field('claimant', 'Claimant company')}
        {field('signer', 'Authorized signer')}
        {field('signerTitle', 'Signer title (optional)', 'text', false, 120)}
        {field('projectName', 'Project name')}
        {field('projectAddress', 'Project address', 'text', true, 240)}
      </div>
      {offer.receipts.length > 0 && <label className="helper-field">Saved job receipt (optional)
        <select className="form-input" value={draft.receiptId} disabled={pending} onChange={(event) => set('receiptId', event.target.value)}>
          <option value="">None</option>
          {offer.receipts.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>}
      <label className="helper-toggle">
        <input type="checkbox" required checked={draft.received} disabled={pending} onChange={(event) => set('received', event.target.checked)} />
        I confirm one full payment for this invoice alone has arrived and the fields above are correct.
      </label>
    </>}
    {error && <p className="field-error" role="alert">{error.message}</p>}
  </FormDialog>;
}
