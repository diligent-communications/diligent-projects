/**
 * What opening the Preview tab does with the job record on screen. Pure, so the order can be tested without a browser.
 *
 * Each visit waits until the saved-copy read has settled. The record on screen could be older than the saved
 * revision, such as after an agent's write, and pinning it would also displace the read.
 */
import { readEstimateSnapshot, sameJobSnapshot, type LocalRecord, type PinnedPreview } from '../jobs/revision.ts';
import { canPinPreview, pinFetchedRevision, type Packet } from '../jobs/packet.ts';
import { callDrawsOperation } from '../draws/http-transport.ts';
import { readPreviewPacket, readPreviewSnapshot } from './preview-read.ts';

/** wait: not yet. pin: pin the current saved revision. shown: the pin already holds it. */
export type PreviewPinStep = 'wait' | 'pin' | 'shown';

export function previewPacketDigest(packet: Packet | null | undefined) {
  return (packet as (Packet & { digest?: string }) | null | undefined)?.digest ?? null;
}

/** A legacy accepted packet can also be digestless. Use the read that supplied the pin to tell them apart. */
export function previewPinMatches(pin: PinnedPreview | null | undefined, digest: string | null | undefined, legacyAccepted = false) {
  const packet = pin?.packet;
  if (legacyAccepted) return pin?.source === 'revision' && packet?.datedSchedule === undefined;
  if (digest === null) return pin?.source === 'working' && packet?.schema === 'estimate-packet/v2' && previewPacketDigest(packet) === null;
  return digest === undefined || previewPacketDigest(packet) === digest;
}

export function previewPinStep(
  record: LocalRecord, unsavedEdit: boolean, refreshSettled: boolean, revision = record.baseRevision,
  digest?: string | null, legacyAccepted = false,
): PreviewPinStep {
  if (!refreshSettled || revision === null) return 'wait';
  const isWorkingRevision = revision === record.baseRevision;
  // The accepted revision can still be read if the saved working copy has since cleared a job detail.
  if (isWorkingRevision ? !canPinPreview(record, unsavedEdit) :
    unsavedEdit || !record.stored || record.browserSaveError || record.saveState !== 'synced') return 'wait';
  const pinned = record.pinnedPreview;
  if ((pinned?.packet.schema === 'estimate-packet/v1' || pinned?.packet.schema === 'estimate-packet/v2')
    && pinned.revision === revision && previewPinMatches(pinned, digest, legacyAccepted)
    && (!isWorkingRevision || sameJobSnapshot(pinned.snapshot, record.snapshot))) return 'shown';
  return 'pin';
}

async function readWorkingPacket(jobId: string, revision: number, fetcher?: typeof fetch): Promise<Packet | null> {
  // With no revision the catalog returns the current working packet even if this revision was previously accepted.
  const answer = await callDrawsOperation('preview.read', { jobId }, fetcher);
  const result = answer.ok ? answer.result as { jobId: string; revision: number; packet: Packet } | null : null;
  if (result?.jobId !== jobId || result.revision !== revision || result.packet?.jobId !== jobId || result.packet.revision !== revision) return null;
  return result.packet;
}

type FetchedPin = { kind: 'ready'; record: LocalRecord } | { kind: 'moved' } | { kind: 'unavailable' };

export async function fetchPreviewPin(
  record: LocalRecord,
  revision: number,
  isCurrent: () => boolean,
  fetcher?: typeof fetch,
  working = false,
): Promise<FetchedPin> {
  const jobId = record.snapshot.jobId;
  const [packet, snapshot] = await Promise.all([
    working ? readWorkingPacket(jobId, revision, fetcher) : readPreviewPacket(jobId, revision, fetcher),
    revision === record.baseRevision ? record.snapshot : readPreviewSnapshot(jobId, revision, fetcher),
  ]);
  if (!isCurrent()) return { kind: 'moved' };
  if (!packet || !snapshot) return { kind: 'unavailable' };
  return { kind: 'ready', record: pinFetchedRevision(record, readEstimateSnapshot(snapshot), packet, working ? 'working' : 'revision') };
}
