import { useEffect, useState } from 'react';
import { FormDialog } from '../shell/FormDialog.tsx';
import { billDocumentFromReadAnswer, bytesToBase64, newRequestId } from './client.ts';
import { readChosenFile, showDocument } from './draws-documents.ts';
import { callDrawsOperation } from './http-transport.ts';
import { checkedSum, formatMoney, type DrawBook, type OwnerContractAmounts, type OwnerItemAdjustment } from './model.ts';
import { changeLogDay, operativeContractLabel, ownerContractLabel, ownerItemDaysFromAnswer } from './owner-items.ts';
import { sha256HexBytes } from './packet.ts';

type AdjustmentTarget = { lineId: string; action: OwnerItemAdjustment['action'] };
type Quote = Pick<OwnerItemAdjustment, 'estimateRevision' | 'packetDigest' | 'signedCents' | 'deltaCents' | 'line' | 'cleared'> &
  Pick<OwnerContractAmounts, 'basis' | 'operativeCents'> & { baseRevision: number };
const actionLabel = (action: AdjustmentTarget['action']) => action === 'mark' ? 'Mark as owner item' : 'Return to billing';
const signedChange = (cents: number) => `${cents > 0 ? '+' : ''}${formatMoney(cents)}`;

export function OwnerContractFacts({ amounts, projectCost }: { amounts: OwnerContractAmounts; projectCost?: number | null }) {
  return <div className="estimate-head-figures head-figure no-print" role="group" aria-label="Owner-item contract amounts">
    <span>{ownerContractLabel(amounts.basis)} <strong className="money">{formatMoney(amounts.signedCents)}</strong></span>
    <span>{operativeContractLabel} <strong className="money">{formatMoney(amounts.operativeCents)}</strong></span>
    {projectCost !== undefined && <span>Project cost <strong className="money">{formatMoney(projectCost)}</strong></span>}
  </div>;
}

export function OwnerItemReview({ jobId, lineId, action, onClose, onSaved }: AdjustmentTarget &
  { jobId: string; onClose: () => void; onSaved: () => void }) {
  const [quote, setQuote] = useState<Quote | null>(null);
  const [requestId] = useState(() => newRequestId('owner-item'));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string; retry: boolean } | null>(null);
  useEffect(() => {
    let active = true;
    void callDrawsOperation('draws.owner_item_quote', { jobId, lineId, action }).then((answer) => {
      if (!active) return;
      if (answer.ok) setQuote(answer.result as Quote);
      else setProblem({ message: answer.error.message, retry: false });
    });
    return () => { active = false; };
  }, [jobId, lineId, action]);

  async function save() {
    if (!quote || busy || (problem && !problem.retry)) return;
    const { baseRevision, estimateRevision, packetDigest, signedCents, deltaCents } = quote;
    setBusy(true);
    const answer = await callDrawsOperation('draws.adjust_owner_item', {
      jobId, lineId, action, requestId, baseRevision, estimateRevision, packetDigest, signedCents, deltaCents,
    });
    if (answer.ok) {
      onSaved();
      onClose();
    } else {
      setProblem({ message: answer.error.message, retry: answer.error.code === 'server_unreachable' });
      setBusy(false);
    }
  }

  return <FormDialog title={actionLabel(action)} pending={busy} onClose={onClose} onSubmit={() => void save()} actions={<>
    <button type="button" className="button" autoFocus disabled={busy} onClick={onClose}>Cancel</button>
    <button type="submit" className="button button-main" disabled={!quote || busy || Boolean(problem && !problem.retry)}>
      {problem?.retry ? 'Retry same adjustment' : actionLabel(action)}
    </button>
  </>}>
    {quote ? <>
      <p><strong>{quote.line.label}</strong></p>
      <dl className="helper-rows">
        <div><dt>{ownerContractLabel(quote.basis)}</dt><dd>{formatMoney(quote.signedCents)}</dd></div>
        <div><dt>Adjustment</dt><dd>{signedChange(quote.deltaCents)}</dd></div>
        <div><dt>New operative contract</dt><dd><strong>{formatMoney(quote.operativeCents)}</strong></dd></div>
      </dl>
      {quote.cleared.length > 0 && <p>Clear {formatMoney(checkedSum(quote.cleared.map(({ currentCents }) => currentCents)))} in saved billing
        on {quote.cleared.length} {quote.cleared.length === 1 ? 'draft' : 'drafts'}.</p>}
      {action === 'return' && <p>Previously cleared draft amounts stay empty.</p>}
    </> : !problem && <p role="status">Checking saved pricing and Draws…</p>}
    {problem && <p className="field-error" role="alert">{problem.message}</p>}
  </FormDialog>;
}

export function OwnerItemChangeLog({ book, revision, canAttach, onReload }: {
  book: DrawBook; revision: number; canAttach: boolean; onReload: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [unsure, setUnsure] = useState<Record<string, unknown> | null>(null);
  const [hostDays, setHostDays] = useState<Readonly<Record<string, string>>>({});
  const items = book.ownerItemAdjustments ?? [];
  useEffect(() => {
    if (!items.length) return;
    let active = true;
    void callDrawsOperation('draws.get_book', { jobId: book.jobId }).then((answer) => {
      if (active) setHostDays(ownerItemDaysFromAnswer(answer));
    });
    return () => { active = false; };
  }, [book.jobId, revision, items.length]);
  if (!items.length) return null;

  async function attach(input: Record<string, unknown>) {
    const answer = await callDrawsOperation('draws.attach_owner_item_agreement', input);
    if (answer.ok) {
      setUnsure(null);
      await onReload();
    } else {
      setUnsure(answer.error.code === 'server_unreachable' ? input : null);
      setProblem(answer.error.message);
    }
  }

  async function choose(adjustmentId: string, file: File | undefined) {
    if (!file || busy || !canAttach) return;
    setProblem('');
    setBusy(true);
    try {
      const chosen = await readChosenFile(file, 'owner-item-agreement');
      if (typeof chosen === 'string') setProblem(chosen);
      else if (chosen) {
        const { fileName, mediaType } = chosen.document;
        await attach({ jobId: book.jobId, baseRevision: revision, requestId: newRequestId('owner-agreement'), adjustmentId,
          document: { fileName, mediaType }, documentBase64: bytesToBase64(chosen.bytes) });
      }
    } catch {
      setProblem('The selected file could not be read.');
    } finally {
      setBusy(false);
    }
  }

  async function read(adjustmentId: string, hash: string) {
    setProblem('');
    const answer = await callDrawsOperation('draws.read_owner_item_agreement', { jobId: book.jobId, adjustmentId });
    const file = billDocumentFromReadAnswer(answer, sha256HexBytes, hash);
    if (file) showDocument(file.bytes, file.name, 'download', file.mediaType);
    else setProblem(answer.ok ? 'The agreement copy could not be verified.' : answer.error.message);
  }

  return <section className="customer-draws no-print" aria-label="Owner-item change log">
    <div className="customer-draws-toolbar"><h2>Owner-item change log</h2></div>
    <ul className="customer-draws-entries">
      {items.map(({ requestId, action, line, deltaCents, at, actor, cleared }) => {
        const agreement = book.ownerItemAgreements?.find((item) => item.adjustmentId === requestId);
        return <li key={requestId}>
          <span>{line.label} · {action === 'mark' ? 'Marked as owner item' : 'Returned to billing'}</span>
          <strong className="money">{signedChange(deltaCents)}</strong>
          <span>{changeLogDay(requestId, at, hostDays)} · {actor.kind === 'person' ? 'Owner' : 'Agent'}</span>
          {cleared.length > 0 && <span>{formatMoney(checkedSum(cleared.map(({ currentCents }) => currentCents)))} cleared on {cleared.length} {cleared.length === 1 ? 'draft' : 'drafts'}</span>}
          {agreement ? <button type="button" className="button" onClick={() => void read(requestId, agreement.document.sha256)}>
            {agreement.document.fileName}
          </button> : canAttach && <label className="helper-field">Attach agreement to {line.label}
            <input type="file" disabled={busy || Boolean(unsure)} onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              void choose(requestId, file);
            }} />
          </label>}
        </li>;
      })}
    </ul>
    {problem && <p className="field-error" role="alert">{problem}</p>}
    {unsure && canAttach && <button type="button" className="button" disabled={busy} onClick={() => {
      setBusy(true);
      setProblem('');
      void attach(unsure).finally(() => setBusy(false));
    }}>Retry same attachment</button>}
  </section>;
}
