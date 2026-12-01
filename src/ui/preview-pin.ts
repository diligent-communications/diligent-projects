/**
 * What opening the Preview tab does with the job record on screen. Pure, so the order can be tested without a browser.
 *
 * Each visit waits until the saved-copy read has settled. The record on screen could be older than the saved
 * revision, such as after an agent's write, and pinning it would also displace the read.
 */
import { canonicalJson, type LocalRecord } from '../jobs/revision.ts';
import { canPinPreview, pinFetchedRevision } from '../jobs/packet.ts';
import { readPreviewPacket, readPreviewSnapshot } from './preview-read.ts';

/** wait: not yet. pin: pin the current saved revision. shown: the pin already holds it. */
export type PreviewPinStep = 'wait' | 'pin' | 'shown';

export function previewPinStep(record: LocalRecord, unsavedEdit: boolean, refreshSettled: boolean, revision = record.baseRevision): PreviewPinStep {
  if (!refreshSettled || revision === null) return 'wait';
  const isWorkingRevision = revision === record.baseRevision;
  // The accepted revision can still be read if the saved working copy has since cleared a job detail.
  if (isWorkingRevision ? !canPinPreview(record, unsavedEdit) :
    unsavedEdit || !record.stored || record.browserSaveError || record.saveState !== 'synced') return 'wait';
  const pinned = record.pinnedPreview;
  if (pinned?.packet.schema === 'estimate-packet/v1' && pinned.revision === revision
    && (!isWorkingRevision || canonicalJson(pinned.snapshot) === canonicalJson(record.snapshot))) return 'shown';
  return 'pin';
}

type FetchedPin = { kind: 'ready'; record: LocalRecord } | { kind: 'moved' } | { kind: 'unavailable' };

export async function fetchPreviewPin(
  record: LocalRecord,
  revision: number,
  isCurrent: () => boolean,
  fetcher?: typeof fetch,
): Promise<FetchedPin> {
  const jobId = record.snapshot.jobId;
  const [packet, snapshot] = await Promise.all([
    readPreviewPacket(jobId, revision, fetcher),
    revision === record.baseRevision ? record.snapshot : readPreviewSnapshot(jobId, revision, fetcher),
  ]);
  if (!isCurrent()) return { kind: 'moved' };
  if (!packet || !snapshot) return { kind: 'unavailable' };
  return { kind: 'ready', record: pinFetchedRevision(record, snapshot, packet) };
}
