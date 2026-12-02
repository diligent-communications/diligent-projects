/**
 * What opening the Preview tab does with the job record on screen. Pure, so the order can be tested without a browser.
 *
 * Each visit waits until the saved-copy read has settled. The record on screen could be older than the saved
 * revision, such as after an agent's write, and pinning it would also displace the read.
 */
import { readEstimateSnapshot, type LocalRecord } from '../jobs/revision.ts';
import { canPinPreview, pinFetchedRevision, type Packet } from '../jobs/packet.ts';
import { readPreviewPaper, readPreviewSnapshot } from './preview-read.ts';

export function previewPacketDigest(packet: Packet | null | undefined) {
  return packet?.digest ?? null;
}

export function canFetchPreviewPin(record: LocalRecord, unsavedEdit: boolean, refreshSettled: boolean, revision = record.baseRevision) {
  if (!refreshSettled || revision === null) return false;
  // The accepted revision can still be read if the saved working copy has since cleared a job detail.
  return revision === record.baseRevision ? canPinPreview(record, unsavedEdit)
    : !unsavedEdit && record.stored && !record.browserSaveError && record.saveState === 'synced';
}

export type FetchedPin = { kind: 'ready'; record: LocalRecord } | { kind: 'moved' | 'unavailable' | 'changed' };

/** Online paper belongs to the current visit. Only an unavailable lock read allows the offline last copy. */
export function previewPaperPin(record: LocalRecord, read: FetchedPin | undefined, offline: boolean) {
  if (read?.kind === 'ready') return read.record.pinnedPreview;
  const pin = record.pinnedPreview;
  return offline && record.stored && pin?.packet.jobId === record.snapshot.jobId && pin.packet.revision === pin.revision ? pin : null;
}

export async function fetchPreviewPin(
  record: LocalRecord,
  revision: number,
  isCurrent: () => boolean,
  fetcher?: typeof fetch,
  expected?: { accepted: boolean; digest: string | null },
): Promise<FetchedPin> {
  const jobId = record.snapshot.jobId;
  const [paper, snapshot] = await Promise.all([
    readPreviewPaper(jobId, revision, expected !== undefined, fetcher),
    revision === record.baseRevision ? record.snapshot : readPreviewSnapshot(jobId, revision, fetcher),
  ]);
  if (!isCurrent()) return { kind: 'moved' };
  if (!paper || !snapshot) return { kind: 'unavailable' };
  if (expected && (paper.accepted !== expected.accepted || previewPacketDigest(paper.packet) !== expected.digest)) {
    return { kind: 'changed' };
  }
  return { kind: 'ready', record: pinFetchedRevision(record, readEstimateSnapshot(snapshot), paper.packet, paper.accepted) };
}
