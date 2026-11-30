import type { EstimateDraft } from '../estimate/model.ts';
import type { Packet } from './packet.ts';

export type JobDocument = {
  id: string;
  name: string;
  mediaType: string;
  byteLength: number;
  sha256: string;
};

export type JobSnapshot = {
  jobId: string;
  customerName: string;
  customerPhone: string;
  siteLabel: string;
  templateId: string;
  draft: EstimateDraft | null;
  documents: JobDocument[];
};

export type AcceptedAck = {
  status: 'accepted';
  opId: string;
  baseRevision: number;
  revision: number;
  contentHash: string;
  stable: true;
};

export type ConflictResult = {
  status: 'conflict';
  reason: 'stale_base_revision';
  granularity: 'whole-draft';
  productionChoice: false;
  opId: string;
  baseRevision: number;
  serverRevision: number;
  prior: JobSnapshot;
  attempted: JobSnapshot;
};

export type RejectedResult = {
  status: 'rejected';
  reason: 'op_id_content_mismatch' | 'unknown_job';
  opId: string;
};

export type SubmitResult = AcceptedAck | ConflictResult | RejectedResult;

export type ServerJob = {
  revision: number;
  snapshot: JobSnapshot;
  operations: Record<string, { contentHash: string; ack: AcceptedAck }>;
  history: { opId: string; revision: number }[];
};

export type LocalSaveState = 'local' | 'synced' | 'offline' | 'conflict';

export type LocalConflict = {
  serverRevision: number;
  serverSnapshot: JobSnapshot;
};

export type PinnedPreview = {
  revision: number;
  snapshot: JobSnapshot;
  packet: Packet;
};

export type LocalRecord = {
  snapshot: JobSnapshot;
  baseRevision: number | null;
  pending: { opId: string; snapshot: JobSnapshot } | null;
  conflict: LocalConflict | null;
  saveState: LocalSaveState;
  documentSync: Record<string, 'browser' | 'server'>;
  pinnedPreview: PinnedPreview | null;
};

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function createServerJob(snapshot: JobSnapshot): ServerJob {
  return { revision: 1, snapshot: structuredClone(snapshot), operations: {}, history: [] };
}

export function submitSnapshot(
  job: ServerJob,
  request: { opId: string; baseRevision: number; snapshot: JobSnapshot },
  contentHash: string,
): { job: ServerJob; result: SubmitResult } {
  const existing = job.operations[request.opId];
  if (existing) {
    if (existing.contentHash !== contentHash) {
      return { job, result: { status: 'rejected', reason: 'op_id_content_mismatch', opId: request.opId } };
    }
    return { job, result: existing.ack };
  }
  if (job.revision !== request.baseRevision) {
    return {
      job,
      result: {
        status: 'conflict',
        reason: 'stale_base_revision',
        granularity: 'whole-draft',
        productionChoice: false,
        opId: request.opId,
        baseRevision: request.baseRevision,
        serverRevision: job.revision,
        prior: job.snapshot,
        attempted: request.snapshot,
      },
    };
  }
  const revision = job.revision + 1;
  const ack: AcceptedAck = {
    status: 'accepted',
    opId: request.opId,
    baseRevision: request.baseRevision,
    revision,
    contentHash,
    stable: true,
  };
  return {
    job: {
      revision,
      snapshot: structuredClone(request.snapshot),
      operations: { ...job.operations, [request.opId]: { contentHash, ack } },
      history: [...job.history, { opId: request.opId, revision }],
    },
    result: ack,
  };
}

export function withLocalSnapshot(record: LocalRecord, snapshot: JobSnapshot): LocalRecord {
  const pending = record.pending ?? {
    opId: `op-${crypto.randomUUID()}`,
    snapshot,
  };
  return {
    ...record,
    snapshot,
    pending: { ...pending, snapshot },
    saveState: record.conflict ? 'conflict' : 'local',
  };
}

export function draftStatusText(record: LocalRecord): string {
  if (record.conflict || record.pending || record.baseRevision == null || record.saveState === 'local') return 'Draft';
  return `Saved revision ${record.baseRevision}`;
}

export function saveStatusText(record: LocalRecord): string {
  if (record.conflict) {
    const unreachable = record.saveState === 'offline' ? ' The local API is unreachable.' : '';
    return `Your edit is still on this browser. The local API has revision ${record.conflict.serverRevision} and was not changed.${unreachable}`;
  }
  if (record.saveState === 'offline') return 'Saved in this browser. The local API is unreachable.';
  if (record.baseRevision != null && !record.pending) return `Synced to the local API, revision ${record.baseRevision}.`;
  return 'Saved in this browser.';
}

export function applyAck(record: LocalRecord, ack: AcceptedAck): LocalRecord {
  if (!record.pending || record.pending.opId !== ack.opId) return record;
  const pendingMatches = canonicalJson(record.pending.snapshot) === canonicalJson(record.snapshot);
  if (!pendingMatches) {
    return {
      ...record,
      baseRevision: ack.revision,
      pending: { opId: `op-${crypto.randomUUID()}`, snapshot: record.snapshot },
      conflict: null,
      saveState: 'local',
    };
  }
  return {
    ...record,
    baseRevision: ack.revision,
    pending: null,
    conflict: null,
    saveState: 'synced',
  };
}

export function applyConflict(record: LocalRecord, conflict: ConflictResult): LocalRecord {
  return {
    ...record,
    conflict: { serverRevision: conflict.serverRevision, serverSnapshot: conflict.prior },
    saveState: 'conflict',
  };
}
