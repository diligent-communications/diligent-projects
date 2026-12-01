import { useRef, useState } from 'react';
import { newRequestId } from '../draws/client.ts';
import { callDrawsOperation, type EstimateLockStatus } from '../draws/http-transport.ts';
import { maxUnlockReasonLength } from '../estimate/model.ts';

export function EstimateUnlockSettings({ jobId, lock, onChange }: {
  jobId: string;
  lock: EstimateLockStatus;
  onChange: () => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const attempt = useRef<{ reason: string; baseRevision: number; requestId: string } | null>(null);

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
        <div className="form-row"><span className="form-label">Status</span><span>{lock.locked ? 'Accepted estimate' : 'Unlocked working copy'}</span></div>
        {lock.locked ? (
          <form onSubmit={(event) => { event.preventDefault(); void unlock(); }}>
            <div className="form-row">
              <label className="form-label" htmlFor="estimate-unlock-reason">Reason</label>
              <div className="settings-control">
                <input className="form-input" id="estimate-unlock-reason" value={reason} required maxLength={maxUnlockReasonLength} onChange={(event) => setReason(event.target.value)} disabled={busy} />
                <button type="submit" className="button" disabled={busy || !reason.trim()}>{busy ? 'Unlocking…' : 'Unlock estimate'}</button>
              </div>
              {error ? <span role="alert" className="field-error">{error}</span> : null}
            </div>
          </form>
        ) : null}
        <details className="form-row">
          <summary>Estimate history</summary>
          <ul>
            {[...lock.history].reverse().map((event, index) => (
              <li key={index}>
                {event.kind === 'accepted' ? (event.estimateRevision === null ? 'Accepted' : `Accepted revision ${event.estimateRevision}`) : `Unlocked · ${event.reason}`}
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
