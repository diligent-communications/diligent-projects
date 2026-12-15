import { useEffect, useRef, useState } from 'react';
import { newRequestId } from '../draws/client.ts';
import { callDrawsOperation, type EstimateLockStatus } from '../draws/http-transport.ts';
import { maxUnlockReasonLength } from '../estimate/model.ts';

import { SettingsRow } from '../shell/SettingsRow.tsx';
import { removeStatusItem, setStatusItem } from '../shell/status.ts';

export function EstimateUnlockSettings({ jobId, lock, onChange }: {
  jobId: string;
  lock: EstimateLockStatus;
  onChange: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [saved, setSaved] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const restoreOpenerFocus = useRef(false);
  const attempt = useRef<{ reason: string; baseRevision: number; requestId: string } | null>(null);

  useEffect(() => {
    if (!busy && !saved && !error) return removeStatusItem('estimate-unlock');
    setStatusItem({
      key: 'estimate-unlock',
      name: 'Estimate',
      short: busy ? 'Saving' : error ? 'Not saved' : 'Saved',
      detail: error || (busy ? 'Saving the estimate unlock.' : 'Estimate unlock saved.'),
      tone: busy ? 'busy' : error ? 'attention' : 'ok',
      state: busy ? 'saving' : error ? 'refused' : 'saved',
    });
  }, [busy, error, saved]);
  useEffect(() => () => removeStatusItem('estimate-unlock'), []);

  async function unlock() {
    const trimmed = reason.trim();
    if (!trimmed || lock.drawRevision === null) return;
    const current = attempt.current?.reason === trimmed
      ? attempt.current
      : { reason: trimmed, baseRevision: lock.drawRevision, requestId: newRequestId('unlock') };
    attempt.current = current;
    setBusy(true);
    setError('');
    const answer = await callDrawsOperation('estimate.unlock', { jobId, ...current });
    setBusy(false);
    if (answer.ok) {
      attempt.current = null;
      setReason('');
      setConfirm(false);
      setSaved(true);
      onChange();
      return;
    }
    setError(answer.error.message);
    if (answer.error.code !== 'server_unreachable') attempt.current = null;
    if (answer.error.code === 'stale_base_revision' || answer.error.code === 'estimate_already_unlocked') onChange();
  }

  return (
    <section aria-labelledby="estimate-settings" className="form-page">
      <h2 className="section-head" id="estimate-settings">Estimate · {jobId}</h2>
      <div className="form-rows">
        <SettingsRow id="unlock" title="Unlock estimate" description="Lets an accepted estimate be changed. The reason is kept on record.">
          {!lock.locked ? <span>Unlocked working copy</span> : confirm ? (
            <form className="settings-unlock" onSubmit={(event) => {
              // Enter submits this form. Only the Unlock estimate button unlocks.
              event.preventDefault();
            }}>
              <div className="inline-confirm" role="group" aria-label="Unlock estimate?">
                <input className="form-input" id="estimate-unlock-reason" aria-label="Reason" placeholder="Reason" autoFocus
                  value={reason} required maxLength={maxUnlockReasonLength} onChange={(event) => setReason(event.target.value)} disabled={busy} />
                <button type="button" className="button" disabled={busy} onClick={() => {
                  restoreOpenerFocus.current = true;
                  setConfirm(false);
                  setReason('');
                  setError('');
                }}>Cancel</button>
                <button type="button" className="button" disabled={busy || !reason.trim()}
                  onClick={() => { void unlock(); }}>{busy ? 'Unlocking…' : 'Unlock estimate'}</button>
              </div>
            </form>
          ) : <button type="button" className="button" aria-describedby="setting-unlock-description"
            ref={(button) => {
              if (!button || !restoreOpenerFocus.current) return;
              restoreOpenerFocus.current = false;
              button.focus();
            }} onClick={() => setConfirm(true)}>Unlock estimate</button>}
          {error ? <span role="alert" className="field-error">{error}</span> : null}
        </SettingsRow>
        <details className="settings-history">
          <summary>Estimate history</summary>
          <ul>
            {[...lock.history].reverse().map((event, index) => (
              <li key={index}>
                {event.kind === 'accepted' ? acceptedText(event) : `Unlocked · ${event.reason}`}
                {' · '}{event.actor.label ?? (event.actor.kind === 'person' ? 'Person' : 'Agent')}
                {' · '}<time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time>
              </li>
            ))}
          </ul>
        </details>
      </div>
    </section>
  );
}

/** An acceptance line, or the history transfer line: a transfer records no acceptance date, so it never reads as one. */
function acceptedText(event: Extract<EstimateLockStatus['history'][number], { kind: 'accepted' }>): string {
  if (event.transferred) return event.estimateRevision === null ? 'Draws carried from earlier records' : `Draws carried from earlier records on revision ${event.estimateRevision}`;
  return event.estimateRevision === null ? 'Accepted' : `Accepted revision ${event.estimateRevision}`;
}
