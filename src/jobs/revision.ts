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

export type LocalSaveState = 'local' | 'synced' | 'offline' | 'conflict' | 'damaged';

export type PendingWrite = {
  opId: string;
  snapshot: JobSnapshot;
  submitted: boolean;
};

export type TabNotice = {
  localRevision: number;
  snapshot: JobSnapshot;
};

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
  pending: PendingWrite | null;
  conflict: LocalConflict | null;
  tabNotice: TabNotice | null;
  saveState: LocalSaveState;
  documentSync: Record<string, 'browser' | 'server'>;
  pinnedPreview: PinnedPreview | null;
  localRevision: number;
  stored: boolean;
  browserSaveError: boolean;
};

export function isBlankSnapshot(snapshot: JobSnapshot) {
  return snapshot.customerName.trim() === ''
    && snapshot.customerPhone.trim() === ''
    && snapshot.siteLabel.trim() === ''
    && snapshot.draft == null
    && snapshot.documents.length === 0;
}

export function adoptOrConflict(local: LocalRecord, server: { revision: number; snapshot: JobSnapshot }): LocalRecord {
  const same = canonicalJson(local.snapshot) === canonicalJson(server.snapshot);
  if (same || (isBlankSnapshot(local.snapshot) && local.pending == null)) {
    return {
      ...local,
      snapshot: structuredClone(server.snapshot),
      baseRevision: server.revision,
      pending: null,
      conflict: null,
      saveState: 'synced',
    };
  }
  return {
    ...local,
    conflict: { serverRevision: server.revision, serverSnapshot: structuredClone(server.snapshot) },
    saveState: 'conflict',
  };
}

export function keepBrowserCopy(record: LocalRecord): LocalRecord {
  if (!record.conflict && !record.tabNotice) return record;
  const baseRevision = record.conflict?.serverRevision ?? record.baseRevision;
  const submitted = record.pending?.submitted === true;
  return {
    ...record,
    baseRevision,
    pending: {
      opId: submitted || !record.pending ? `op-${crypto.randomUUID()}` : record.pending.opId,
      snapshot: record.snapshot,
      submitted: false,
    },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    stored: false,
    browserSaveError: false,
    localRevision: Math.max(record.localRevision, record.tabNotice?.localRevision ?? 0) + 1,
  };
}

export function useOtherCopy(record: LocalRecord): LocalRecord {
  const snapshot = record.tabNotice?.snapshot ?? record.conflict?.serverSnapshot;
  if (!snapshot) return record;
  const serverRevision = record.conflict?.serverRevision ?? record.baseRevision;
  return {
    ...record,
    snapshot: structuredClone(snapshot),
    baseRevision: record.tabNotice && !record.conflict ? record.baseRevision : serverRevision,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: record.conflict ? 'synced' : record.saveState === 'offline' ? 'offline' : 'local',
    stored: false,
    browserSaveError: false,
    localRevision: Math.max(record.localRevision, record.tabNotice?.localRevision ?? record.localRevision),
  };
}

export function retireMismatchedOp(record: LocalRecord): LocalRecord {
  if (!record.pending) return record;
  return {
    ...record,
    pending: { opId: `op-${crypto.randomUUID()}`, snapshot: record.pending.snapshot, submitted: false },
    saveState: record.conflict ? 'conflict' : 'local',
  };
}

export function snapshotDifferences(local: JobSnapshot, other: JobSnapshot): string[] {
  const lines: string[] = [];
  if (local.customerName !== other.customerName) lines.push(`Customer name: this tab has "${local.customerName}", the other copy has "${other.customerName}".`);
  if (local.customerPhone !== other.customerPhone) lines.push(`Phone: this tab has "${local.customerPhone}", the other copy has "${other.customerPhone}".`);
  if (local.siteLabel !== other.siteLabel) lines.push(`Site: this tab has "${local.siteLabel}", the other copy has "${other.siteLabel}".`);
  const ids = new Set([...(local.draft?.lines ?? []), ...(other.draft?.lines ?? [])].map((line) => line.lineId));
  for (const id of ids) {
    const left = local.draft?.lines.find((line) => line.lineId === id);
    const right = other.draft?.lines.find((line) => line.lineId === id);
    if (left?.quantity !== right?.quantity) lines.push(`${left?.name ?? right?.name ?? id} quantity: this tab has ${left?.quantity ?? 'unknown'}, the other copy has ${right?.quantity ?? 'unknown'}.`);
    if (left?.manualCostCents !== right?.manualCostCents || left?.link !== right?.link) {
      lines.push(`${left?.name ?? right?.name ?? id} manual cost: this tab has ${left?.manualCostCents ?? 'none'}, the other copy has ${right?.manualCostCents ?? 'none'}.`);
    }
  }
  const localDocs = local.documents.map((document) => document.name).join(', ') || 'none';
  const otherDocs = other.documents.map((document) => document.name).join(', ') || 'none';
  if (localDocs !== otherDocs) lines.push(`Documents: this tab has ${localDocs}, the other copy has ${otherDocs}.`);
  if (lines.length === 0) lines.push('The copies differ, and the field-by-field list is empty.');
  return lines;
}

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
  const localRevision = record.localRevision + 1;
  if (record.pending?.submitted) {
    return {
      ...record,
      snapshot,
      localRevision,
      stored: false,
      browserSaveError: false,
      saveState: record.conflict ? 'conflict' : 'local',
    };
  }
  const pending = record.pending ?? {
    opId: `op-${crypto.randomUUID()}`,
    snapshot,
    submitted: false,
  };
  return {
    ...record,
    snapshot,
    localRevision,
    stored: false,
    browserSaveError: false,
    pending: { ...pending, snapshot, submitted: false },
    saveState: record.conflict ? 'conflict' : 'local',
  };
}

export function draftStatusText(record: LocalRecord): string {
  if (record.conflict || record.pending || record.baseRevision == null || record.saveState === 'local') return 'Draft';
  return `Saved revision ${record.baseRevision}`;
}

export function saveStatusText(record: LocalRecord): string {
  if (record.browserSaveError) return 'This browser could not store the edit. It is still on this screen.';
  if (record.saveState === 'damaged') return 'The local API store could not be read. It was not replaced.';
  if (record.tabNotice) return 'Another tab has a newer copy of this job. Your edit is still on this tab.';
  if (!record.stored) return 'Saving in this browser.';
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
      pending: { opId: `op-${crypto.randomUUID()}`, snapshot: record.snapshot, submitted: false },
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
