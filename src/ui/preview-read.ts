import { callDrawsOperation } from '../draws/http-transport.ts';
import type { Packet } from '../jobs/packet.ts';
import type { JobSnapshot } from '../jobs/revision.ts';

/** Read the same saved packet the CLI and MCP tool see. */
export async function readPreviewPacket(jobId: string, revision: number, fetcher?: typeof fetch): Promise<Packet | null> {
  const answer = await callDrawsOperation('preview.read', { jobId, revision }, fetcher);
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; packet: Packet } | null;
  if (result?.jobId !== jobId || result.revision !== revision || result.packet?.jobId !== jobId || result.packet.revision !== revision) return null;
  return result.packet;
}

/** A locked estimate can refer to an older snapshot than the job currently has open. */
export async function readPreviewSnapshot(jobId: string, revision: number, fetcher?: typeof fetch): Promise<JobSnapshot | null> {
  const answer = await callDrawsOperation('revision.read', { jobId, revision }, fetcher);
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; snapshot: JobSnapshot } | null;
  if (result?.jobId !== jobId || result.revision !== revision || result.snapshot?.jobId !== jobId) return null;
  return result.snapshot;
}
