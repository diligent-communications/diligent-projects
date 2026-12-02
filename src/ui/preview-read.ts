import { callDrawsOperation } from '../draws/http-transport.ts';
import type { Packet } from '../jobs/packet.ts';
import type { JobSnapshot } from '../jobs/revision.ts';

/** The operation's acceptance status identifies even papers that have no digest. */
export async function readPreviewPaper(jobId: string, revision: number, current: boolean, fetcher?: typeof fetch) {
  const answer = await callDrawsOperation('preview.read', current ? { jobId } : { jobId, revision }, fetcher);
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; packet: Packet; accepted: boolean } | null;
  if (result?.jobId !== jobId || result.revision !== revision || result.packet?.jobId !== jobId || result.packet.revision !== revision) return null;
  if (typeof result.accepted !== 'boolean') return null;
  return { packet: result.packet, accepted: result.accepted };
}

/** Read the same saved revision the CLI and MCP tool see, regardless of the current lock. */
export async function readPreviewPacket(jobId: string, revision: number, fetcher?: typeof fetch): Promise<Packet | null> {
  return (await readPreviewPaper(jobId, revision, false, fetcher))?.packet ?? null;
}

/** A locked estimate can refer to an older snapshot than the job currently has open. */
export async function readPreviewSnapshot(jobId: string, revision: number, fetcher?: typeof fetch): Promise<JobSnapshot | null> {
  const answer = await callDrawsOperation('revision.read', { jobId, revision }, fetcher);
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; snapshot: JobSnapshot } | null;
  if (result?.jobId !== jobId || result.revision !== revision || result.snapshot?.jobId !== jobId) return null;
  return result.snapshot;
}
