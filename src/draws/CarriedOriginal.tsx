import { useState } from 'react';
import { displayDate } from '../ui/display-date.ts';
import { showDocument } from './draws-documents.ts';
import { callDrawsOperation, type DrawsAnswer } from './http-transport.ts';
import { formatMoney, isFiledOriginal, type CarriedOriginal, type Draw, type DrawOriginal } from './model.ts';
import { sha256HexBytes } from './packet.ts';
import { readBillDocumentView } from './vendor-bills.ts';

/**
 * One submitted revision of a carried Draw: the current submission first, then each earlier version. Its original is
 * the filed file, or marked unavailable when the source records hold none (then nothing can be opened).
 */
export type CarriedOriginalRow = { key: string; label: string; submittedOn: string; original: CarriedOriginal; chargeCents: number | null; sha256?: string };

type OriginalRead = (input: { jobId: string; drawId: string; sha256?: string }) => Promise<DrawsAnswer>;

/** The filed originals a Draw carried from earlier records keeps, newest first. Empty for any other Draw. */
export function carriedOriginalRows(draw: Draw): CarriedOriginalRow[] {
  const issue = draw.issue;
  if (!issue?.original) return [];
  const keyOf = (original: CarriedOriginal, at: string) => isFiledOriginal(original) ? original.sha256 : `unavailable:${at}`;
  const current: CarriedOriginalRow = {
    key: keyOf(issue.original, 'current'), label: 'As submitted', submittedOn: issue.snapshot.issueDate, original: issue.original,
    chargeCents: issue.snapshot.totals.customerChargeCents,
  };
  const priors = draw.priorIssues ?? [];
  const earlier = priors.flatMap((prior, index) => prior.original ? [{ prior, original: prior.original, index }] : []).reverse()
    .map(({ prior, original, index }): CarriedOriginalRow => ({
      key: keyOf(original, `earlier-${index}`), label: 'Earlier version', submittedOn: prior.issueDate, original,
      chargeCents: prior.customerChargeCents ?? null, ...(isFiledOriginal(original) ? { sha256: original.sha256 } : {}),
    }));
  return [current, ...earlier];
}

function decodeBytes(bytesBase64: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(bytesBase64), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

const readOriginal: OriginalRead = (input) => callDrawsOperation('draws.read_history_original', input);

/**
 * The Packet view of a Draw carried from earlier records. Projects did not make its paper, so this shows the filed
 * original as it was sent, and its earlier versions, to open or download. It never draws a packet of its own.
 */
export function CarriedOriginalView({ jobId, draw, read = readOriginal }: { jobId: string; draw: Draw; read?: OriginalRead }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const rows = carriedOriginalRows(draw);
  const drawNumber = draw.issue?.drawNumber;

  async function show(row: CarriedOriginalRow, file: DrawOriginal, mode: 'open' | 'download') {
    setBusy(`${row.key}:${mode}`);
    setError('');
    try {
      const answer = await read({ jobId, drawId: draw.drawId, ...(row.sha256 ? { sha256: row.sha256 } : {}) });
      if (!answer.ok) { setError(answer.error.message); return; }
      const result = (answer.result as { data?: { bytesBase64?: unknown; fileName?: string; mediaType?: string } } | null)?.data ?? {};
      const bytes = typeof result.bytesBase64 === 'string' ? decodeBytes(result.bytesBase64) : null;
      if (!bytes || bytes.byteLength !== file.byteLength || sha256HexBytes(bytes) !== file.sha256) {
        setError(`The filed original ${file.fileName} did not match its SHA-256, so it is not shown.`);
        return;
      }
      const view = readBillDocumentView(file, { name: result.fileName ?? file.fileName, mediaType: result.mediaType ?? file.mediaType });
      showDocument(bytes, view.fileName, mode === 'open' ? view.mode : 'download', mode === 'open' ? view.blobType : 'application/octet-stream');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="draws-paper draws-carried">
      <p className="draws-meta">
        Draw {drawNumber} was submitted {displayDate(draw.issue?.snapshot.issueDate)} and carried from earlier records.
        {isFiledOriginal(draw.issue?.original)
          ? ' Projects keeps the filed original as it was sent and does not make a packet or invoice for it.'
          : ' The source records hold no original for this submission, so none is shown, and Projects does not make a packet or invoice for it.'}
        {draw.issue?.snapshot.totals.taxCents === null ? ' Its tax split was not stated in the source records; only its total is carried.' : ''}
      </p>
      <ul className="draws-carried-files" aria-label={`Filed originals of Draw ${drawNumber}`}>
        {rows.map((row) => {
          const file = row.original;
          return (
            <li key={row.key}>
              <span className="draws-carried-file">
                <strong>{row.label}</strong>
                <span>{displayDate(row.submittedOn)}{row.chargeCents === null ? '' : ` · ${formatMoney(row.chargeCents)}`}</span>
                <span className="draws-meta">{isFiledOriginal(file) ? file.fileName : `No original in the source records · ${file.sourceRevision}`}</span>
              </span>
              {isFiledOriginal(file) ? (
                <span className="draws-paper-links">
                  <button type="button" className="button" disabled={busy !== null} onClick={() => void show(row, file, 'open')}
                    aria-label={`Open ${file.fileName}`}>{busy === `${row.key}:open` ? 'Opening…' : 'Open'}</button>
                  <button type="button" className="button button-plain" disabled={busy !== null} onClick={() => void show(row, file, 'download')}
                    aria-label={`Download ${file.fileName}`}>{busy === `${row.key}:download` ? 'Downloading…' : 'Download'}</button>
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {error ? <p className="draws-error is-banner alert-strip is-danger" role="alert">{error}</p> : null}
    </div>
  );
}
