import { callDrawsOperation } from '../draws/http-transport.ts';
import type { Packet } from '../jobs/packet.ts';
import type { JobSnapshot } from '../jobs/revision.ts';
import type { ShownPaper } from './record-signed-state.ts';

/** The default Preview reports the current paper. An explicit revision can return historical accepted paper. */
export async function readCurrentSigningPaper(jobId: string): Promise<{ kind: 'working' } | { kind: 'accepted'; paper: ShownPaper } | null> {
  const answer = await callDrawsOperation('preview.read', { jobId });
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; currentAcceptance?: boolean; packet: Packet } | null;
  if (result?.jobId !== jobId || !Number.isSafeInteger(result.revision) || result.revision < 1) return null;
  const { packet, revision } = result;
  if (packet?.jobId !== jobId || packet.revision !== revision ||
      (packet.schema !== 'estimate-packet/v1' && packet.schema !== 'estimate-packet/v2') ||
      (packet.digest !== undefined && typeof packet.digest !== 'string')) return null;
  if (result.currentAcceptance === false) return { kind: 'working' };
  if (result.currentAcceptance !== true) return null;
  return { kind: 'accepted', paper: { acceptedRevision: revision, packetDigest: packet.digest ?? null } };
}

/** Keep the packet's current acceptance signal with the response that supplied it. */
export async function readPreviewSelection(jobId: string, revision: number, fetcher?: typeof fetch, working = false) {
  const answer = await callDrawsOperation('preview.read', working ? { jobId } : { jobId, revision }, fetcher);
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; currentAcceptance?: boolean; packet: Packet } | null;
  if (result?.jobId !== jobId || result.revision !== revision || result.packet?.jobId !== jobId || result.packet.revision !== revision) return null;
  if (working && result.currentAcceptance !== false) return null;
  return { packet: result.packet, currentAcceptance: result.currentAcceptance === true };
}

/** Read the saved packet the CLI and MCP tool see, including historical selections. */
export async function readPreviewPacket(jobId: string, revision: number, fetcher?: typeof fetch): Promise<Packet | null> {
  return (await readPreviewSelection(jobId, revision, fetcher))?.packet ?? null;
}

/** A locked estimate can refer to an older snapshot than the job currently has open. */
export async function readPreviewSnapshot(jobId: string, revision: number, fetcher?: typeof fetch): Promise<JobSnapshot | null> {
  const answer = await callDrawsOperation('revision.read', { jobId, revision }, fetcher);
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; snapshot: JobSnapshot } | null;
  if (result?.jobId !== jobId || result.revision !== revision || result.snapshot?.jobId !== jobId) return null;
  return result.snapshot;
}
