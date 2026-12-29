import { formatCents, formatMarkup, formatMarkupMicroPercent, formatQuantity, readEstimateDraft, type EstimateDraft, type LineLink, type StructuredEstimate } from '../estimate/model.ts';
import type { EstimateProposal, ProposalCostRow, ProposalRow } from '../estimate/proposal.ts';
import type { HostedWorkspaceIdentity } from '../ui/hosted-session.ts';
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
  customerEmail?: string;
  customerPhone: string;
  siteLabel: string;
  notes?: string;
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

/** Who made a saved change: a person in the app, or an agent through the CLI or MCP server. */
export type Actor = { kind: 'person' | 'agent'; label?: string };

export type HistoryEntry = {
  opId: string;
  revision: number;
  /** Absent on entries saved before actor attribution existed. */
  actor?: Actor;
  /** Catalog operation that made this revision. Absent on older entries. */
  operation?: string;
  at?: string;
};

export type ServerJob = {
  revision: number;
  snapshot: JobSnapshot;
  operations: Record<string, { contentHash: string; ack: AcceptedAck }>;
  history: HistoryEntry[];
  /** Saved snapshot of every revision, keyed by revision number. Absent on jobs saved before revisions were kept. */
  snapshots?: Record<string, JobSnapshot>;
  createdBy?: Actor;
  createdAt?: string;
  /**
   * The warranty designation, keyed by each revision that set (or, with null, removed) it. It is a fact about the job
   * kept beside the snapshot, so an app sync of a whole snapshot cannot drop it. Absent on a job never designated.
   */
  warrantyChanges?: Record<string, JobWarranty | null>;
};

/** A job designated Warranty. A start date that is not known stays null. */
export type JobWarranty = { startDate: string | null };

/** The designation as of one saved revision, or null. */
export function warrantyAt(job: ServerJob, revision = job.revision): JobWarranty | null {
  const changed = Object.keys(job.warrantyChanges ?? {}).map(Number).filter((at) => at <= revision);
  return changed.length ? job.warrantyChanges![Math.max(...changed)] ?? null : null;
}

export type WriteMeta = { actor: Actor; operation: string; at: string };

export type LocalSaveState = 'local' | 'synced' | 'offline' | 'conflict' | 'damaged';

export type DocumentCopy = 'browser' | 'server' | 'missing';

export type PendingWrite = {
  opId: string;
  snapshot: JobSnapshot;
  submitted: boolean;
};

export type TabNotice = {
  localRevision: number;
  /** API revision the compared copy was synced to. Absent on older records. */
  baseRevision?: number | null;
  snapshot: JobSnapshot;
};

/** A line's own markup as the difference list names it; an exact line rate shows every decimal place it has. */
function lineMarkupLabel(line: StructuredEstimate['lines'][number]): string {
  if (line.markupMicroPercent !== undefined) return formatMarkupMicroPercent(line.markupMicroPercent);
  return line.markupBps === null ? 'follows the default' : `${line.markupBps / 100}%`;
}

export function tabNoticeFor(stored: LocalRecord): TabNotice {
  return { localRevision: stored.localRevision, baseRevision: stored.baseRevision, snapshot: structuredClone(stored.snapshot) };
}

export type LocalConflict = {
  serverRevision: number;
  serverSnapshot: JobSnapshot;
};

/**
 * "Keep this browser's copy" is chosen only when the API takes the one write that carries it, compared against the
 * revision on screen. Until that answer the record also holds what it held before the choice, so a stale answer puts
 * it back. A lost answer leaves the write queued, to be settled by sending it again.
 */
export type KeepWrite = {
  opId: string;
  /** The kept record's localRevision. A copy past it holds work typed after the choice. */
  localRevision: number;
  before: { snapshot: JobSnapshot; baseRevision: number | null; pending: PendingWrite | null };
  /** The API refused the write as stale and the record went back to `before`. */
  refused?: true;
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
  documentSync: Record<string, DocumentCopy>;
  documentLocal: Record<string, true>;
  pinnedPreview: PinnedPreview | null;
  localRevision: number;
  stored: boolean;
  browserSaveError: boolean;
  /** Tab that last wrote, or the tab currently editing this in-memory copy. */
  writerId?: string;
  /** Hosted owner/workspace identity that created or last synced this record on a hosted origin. Absent on local/legacy records. */
  hostedWorkspace?: HostedWorkspaceIdentity;
  /** Stored localRevision this copy was based on. Absent on older records. */
  expectedStoredRevision?: number;
  /**
   * Snapshots sent with create attempts, kept so a lost create response can be recognized as this browser's own.
   * Older records hold the first attempt's snapshot alone.
   */
  createOrigin?: JobSnapshot | JobSnapshot[] | null;
  /** Set when a flush stops. Distinguishes hosted auth expiry and permission/origin refusal from network outage or content rejection. */
  syncError?: 'unreachable' | 'rejected' | 'auth_required' | 'forbidden';
  /** The local API's code and wording when it refused the content of the last sync write. */
  syncRefusal?: { code: string; message: string };
  /** The latest "Keep this browser's copy", while its write is unanswered or after the API refused it. */
  keep?: KeepWrite;
};

export function withoutKeep(record: LocalRecord): LocalRecord {
  const { keep: _keep, ...rest } = record;
  return rest;
}

export function documentFlagsForSnapshot(snapshot: JobSnapshot, ...sources: Array<Record<string, true> | undefined>): Record<string, true> {
  const merged: Record<string, true> = {};
  for (const source of sources) {
    if (!source) continue;
    Object.assign(merged, source);
  }
  const live = new Set(snapshot.documents.map((document) => document.id));
  for (const id of Object.keys(merged)) {
    if (!live.has(id)) delete merged[id];
  }
  return merged;
}

export function isBlankSnapshot(snapshot: JobSnapshot) {
  return snapshot.customerName.trim() === ''
    && (snapshot.customerEmail ?? '').trim() === ''
    && snapshot.customerPhone.trim() === ''
    && snapshot.siteLabel.trim() === ''
    && (snapshot.notes ?? '').trim() === ''
    && snapshot.draft == null
    && snapshot.documents.length === 0;
}

/** The first attempt is always kept; after that only the most recent attempts are, so an offline week cannot grow the record without bound. */
export const maxCreateAttempts = 25;

export function createAttempts(record: LocalRecord): JobSnapshot[] {
  const origin = record.createOrigin;
  if (!origin) return [];
  return Array.isArray(origin) ? origin : [origin];
}

/** Record a create snapshot before it is sent. A repeat of an already recorded snapshot changes nothing. */
export function withCreateAttempt(record: LocalRecord, snapshot: JobSnapshot): LocalRecord {
  const attempts = createAttempts(record);
  const json = canonicalJson(snapshot);
  if (attempts.some((attempt) => canonicalJson(attempt) === json)) return record;
  const next = [...attempts, structuredClone(snapshot)];
  const capped = next.length > maxCreateAttempts ? [next[0]!, ...next.slice(next.length - maxCreateAttempts + 1)] : next;
  return { ...record, createOrigin: capped };
}

export function adoptOwnCreate(
  latest: LocalRecord,
  sentSnapshot: JobSnapshot,
  server: { revision: number; snapshot: JobSnapshot },
): LocalRecord {
  // A create only produces revision 1; a later revision is another write, even if its content equals an earlier attempt.
  if (server.revision !== 1) return adoptOrConflict(latest, server);
  const matchesSent = sameJobSnapshot(server.snapshot, sentSnapshot);
  const matchesOrigin = createAttempts(latest).some((attempt) => sameJobSnapshot(server.snapshot, attempt));
  if (!matchesSent && !matchesOrigin) return adoptOrConflict(latest, server);
  if (sameJobSnapshot(server.snapshot, latest.snapshot)) {
    return {
      ...latest,
      snapshot: structuredClone(server.snapshot),
      baseRevision: server.revision,
      pending: null,
      conflict: null,
      createOrigin: null,
      saveState: 'synced',
      syncError: undefined,
      syncRefusal: undefined,
    };
  }
  return {
    ...latest,
    baseRevision: server.revision,
    pending: {
      opId: latest.pending && !latest.pending.submitted ? latest.pending.opId : `op-${crypto.randomUUID()}`,
      snapshot: structuredClone(latest.snapshot),
      submitted: false,
    },
    conflict: null,
    createOrigin: null,
    saveState: 'local',
    syncError: undefined,
    syncRefusal: undefined,
  };
}

export function adoptOrConflict(local: LocalRecord, server: { revision: number; snapshot: JobSnapshot }): LocalRecord {
  const same = sameJobSnapshot(local.snapshot, server.snapshot);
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

/** A kept snapshot must carry any saved estimate or proposal that this device never had. */
function keepEstimateContent(snapshot: JobSnapshot, compared?: JobSnapshot): JobSnapshot {
  const { draft } = snapshot;
  if (!compared?.draft || draft?.proposal) return snapshot;
  const { proposal } = compared.draft;
  if (draft && !proposal) return snapshot;

  // A carried proposal must still be able to reference each of its plans.
  const planIds = new Set(proposal?.planDocumentIds);
  const missingPlans = compared.documents.filter((document) =>
    planIds.has(document.id) && !snapshot.documents.some((local) => local.id === document.id));
  return {
    ...snapshot,
    draft: draft && proposal ? { ...draft, proposal: structuredClone(proposal) } : structuredClone(compared.draft),
    documents: missingPlans.length ? [...snapshot.documents, ...missingPlans] : snapshot.documents,
  };
}

export function keepTabCopy(record: LocalRecord): LocalRecord {
  if (!record.tabNotice) return keepBrowserCopy(record);
  const compared = record.tabNotice.localRevision;
  // The user chose this copy over the compared one, so it builds on the API revision that copy was synced to.
  // A later API revision still conflicts when this copy is sent.
  const comparedBase = record.tabNotice.baseRevision ?? null;
  const baseRevision = comparedBase != null && comparedBase > (record.baseRevision ?? -1) ? comparedBase : record.baseRevision;
  const snapshot = keepEstimateContent(record.snapshot, record.tabNotice.snapshot);
  return {
    ...record,
    snapshot,
    baseRevision,
    tabNotice: null,
    expectedStoredRevision: compared,
    stored: false,
    browserSaveError: false,
    localRevision: Math.max(record.localRevision, compared) + 1,
    saveState: record.conflict ? 'conflict' : 'local',
    pending: record.conflict ? record.pending : {
      opId: record.pending && !record.pending.submitted ? record.pending.opId : `op-${crypto.randomUUID()}`,
      snapshot,
      submitted: false,
    },
  };
}

export function keepBrowserCopy(record: LocalRecord): LocalRecord {
  if (!record.conflict && !record.tabNotice) return record;
  const baseRevision = record.conflict?.serverRevision ?? record.baseRevision;
  const submitted = record.pending?.submitted === true;
  const snapshot = keepEstimateContent(record.snapshot, record.conflict?.serverSnapshot);
  const opId = submitted || !record.pending ? `op-${crypto.randomUUID()}` : record.pending.opId;
  const before = { snapshot: record.snapshot, baseRevision: record.baseRevision, pending: record.pending };
  const localRevision = Math.max(record.localRevision, record.tabNotice?.localRevision ?? 0) + 1;
  return {
    ...withoutKeep(record),
    ...(record.conflict ? { keep: { opId, localRevision, before } } : {}),
    snapshot,
    baseRevision,
    pending: { opId, snapshot, submitted: false },
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    stored: false,
    browserSaveError: false,
    localRevision,
  };
}

export function useOtherCopy(record: LocalRecord): LocalRecord {
  const snapshot = record.tabNotice?.snapshot ?? record.conflict?.serverSnapshot;
  if (!snapshot) return record;
  const localRevision = Math.max(record.localRevision, record.tabNotice?.localRevision ?? 0) + 1;
  if (record.conflict) {
    return {
      ...withoutKeep(record),
      snapshot: structuredClone(record.conflict.serverSnapshot),
      baseRevision: record.conflict.serverRevision,
      pending: null,
      conflict: null,
      tabNotice: null,
      saveState: 'synced',
      stored: false,
      browserSaveError: false,
      localRevision,
    };
  }
  const pending = record.pending && sameJobSnapshot(record.pending.snapshot, snapshot)
    ? { ...record.pending, submitted: false }
    : null;
  return {
    ...record,
    snapshot: structuredClone(snapshot),
    pending,
    conflict: null,
    tabNotice: null,
    saveState: pending ? 'local' : record.saveState === 'offline' ? 'offline' : 'local',
    stored: false,
    browserSaveError: false,
    localRevision,
  };
}

/** Revision of the stored copy this tab has already accounted for, not its in-memory keystroke counter. */
export function storedRevisionSeen(live: LocalRecord): number {
  if (live.tabNotice) return live.tabNotice.localRevision;
  if (live.stored && !live.browserSaveError) return live.localRevision;
  return live.expectedStoredRevision ?? -1;
}

/** API revision of the stored copy this tab has already accounted for. */
function storedBaseSeen(live: LocalRecord): number {
  if (live.tabNotice) return live.tabNotice.baseRevision ?? -1;
  return live.baseRevision ?? -1;
}

/** Load a newer stored copy, or the same copy once its save to the API was acknowledged. */
export function shouldLoadBroadcast(live: LocalRecord, announcedRevision: number, announcedBase?: number | null): boolean {
  const seen = storedRevisionSeen(live);
  if (announcedRevision > seen) return true;
  return announcedRevision === seen && announcedBase != null && announcedBase > storedBaseSeen(live);
}

export function adoptTabRecord(live: LocalRecord, stored: LocalRecord): LocalRecord {
  const baseAhead = (stored.baseRevision ?? -1) > storedBaseSeen(live);
  if (live.stored && !live.browserSaveError && !live.tabNotice) {
    if (stored.localRevision < live.localRevision) return live;
    if (stored.localRevision === live.localRevision && !baseAhead) return live;
    return stored;
  }
  const seen = storedRevisionSeen(live);
  if (stored.localRevision < seen) return live;
  if (stored.localRevision === seen && !(live.tabNotice && baseAhead)) return live;
  return { ...live, tabNotice: tabNoticeFor(stored) };
}

export type RecoveryPanel = {
  mode: 'tab' | 'api';
  heading: string;
  other: JobSnapshot;
  keepLabel: string;
  otherLabel: string;
};

const memoryLossWarning = 'Reloading or closing this tab loses the unsaved edit on this tab.';

export function recoveryPanel(record: LocalRecord): RecoveryPanel | null {
  if (record.tabNotice) {
    return {
      mode: 'tab',
      heading: `Another tab has a newer copy. Your edit is still on this tab. ${memoryLossWarning}`,
      other: record.tabNotice.snapshot,
      keepLabel: "Keep this tab's copy",
      otherLabel: 'Use the other tab',
    };
  }
  if (record.conflict?.serverSnapshot) {
    return {
      mode: 'api',
      heading: 'This browser and the local API differ. Neither copy was replaced.',
      other: record.conflict.serverSnapshot,
      keepLabel: "Keep this browser's copy",
      otherLabel: 'Use the API copy',
    };
  }
  return null;
}

export function showLocalApiRetry(record: LocalRecord): boolean {
  if (record.conflict) return false;
  return record.saveState === 'offline' || record.saveState === 'damaged';
}

export function useOtherTab(live: LocalRecord, stored: LocalRecord | null): LocalRecord {
  if (live.tabNotice && stored) {
    return {
      ...stored,
      conflict: stored.conflict,
      tabNotice: null,
      browserSaveError: false,
      expectedStoredRevision: stored.localRevision,
    };
  }
  if (live.conflict || live.tabNotice) return useOtherCopy(live);
  if (stored && stored.localRevision >= live.localRevision) return stored;
  return useOtherCopy(live);
}

export function mergeSyncWrite(stored: LocalRecord, attempted: LocalRecord, acknowledgedOpId?: string): LocalRecord {
  const merged = mergeSyncWriteFields(stored, attempted, acknowledgedOpId);
  const withOrigin = merged.createOrigin != null
    ? merged
    : (attempted.createOrigin ?? stored.createOrigin)
      ? { ...merged, createOrigin: attempted.createOrigin ?? stored.createOrigin ?? null }
      : merged;
  return {
    ...withOrigin,
    documentLocal: documentFlagsForSnapshot(withOrigin.snapshot, withOrigin.documentLocal),
  };
}

function mergeSyncWriteFields(stored: LocalRecord, attempted: LocalRecord, acknowledgedOpId?: string): LocalRecord {
  // A sync write made before the refusal of a Keep never puts the kept copy back.
  if (missedKeepRefusal(attempted, stored)) {
    return { ...stored, documentSync: { ...stored.documentSync, ...attempted.documentSync }, documentLocal: { ...stored.documentLocal, ...attempted.documentLocal } };
  }
  const userMoved = !sameJobSnapshot(stored.snapshot, attempted.snapshot);
  const localRevision = Math.max(stored.localRevision, attempted.localRevision);
  const documentSync = { ...stored.documentSync, ...attempted.documentSync };
  const documentLocal = { ...stored.documentLocal, ...attempted.documentLocal };
  if (attempted.pending?.submitted) {
    const base = {
      ...stored,
      baseRevision: (stored.baseRevision ?? -1) >= (attempted.baseRevision ?? -1) ? stored.baseRevision : attempted.baseRevision,
      pending: attempted.pending,
      documentSync,
      documentLocal,
      conflict: stored.conflict ?? attempted.conflict,
      saveState: stored.conflict || attempted.conflict ? 'conflict' as const : stored.saveState,
    };
    if (!userMoved) return { ...base, localRevision };
    return withLocalSnapshot(base, stored.snapshot);
  }
  if (attempted.conflict) {
    const choseServer = !stored.conflict && sameJobSnapshot(stored.snapshot, attempted.conflict.serverSnapshot);
    const newerChoice = stored.localRevision > attempted.localRevision && !stored.conflict;
    if (choseServer || newerChoice) return { ...stored, documentSync, documentLocal, localRevision };
    return { ...stored, conflict: attempted.conflict, saveState: 'conflict', documentSync, documentLocal, localRevision };
  }
  const hasAcknowledgement = acknowledgedOpId !== undefined;
  const baseAdvanced = (attempted.baseRevision ?? -1) > (stored.baseRevision ?? -1);
  if (hasAcknowledgement && !baseAdvanced) {
    // Another tab already advanced the base. Its next operation can have an outcome of its own.
    return { ...stored, documentSync, documentLocal, localRevision };
  }
  if (hasAcknowledgement || (attempted.saveState === 'synced' && attempted.pending == null)) {
    const acknowledgedReplay = hasAcknowledgement && stored.pending?.submitted === true && stored.pending.opId === acknowledgedOpId;
    const preserveOffline = stored.saveState === 'offline' && !acknowledgedReplay;
    if (!userMoved && (!hasAcknowledgement || !preserveOffline)) {
      return {
        ...stored,
        ...attempted,
        snapshot: stored.snapshot,
        conflict: null,
        tabNotice: null,
        documentSync,
        documentLocal,
        localRevision,
      };
    }
    // A local edit inherits old failure fields. An offline record's error belongs to the request it was sending.
    const confirmedConnection = baseAdvanced && stored.syncError === 'unreachable' && attempted.syncError === undefined;
    const clearError = acknowledgedReplay || (stored.saveState === 'local' && (hasAcknowledgement || confirmedConnection));
    const queuedOpId = stored.pending && !stored.pending.submitted ? stored.pending.opId : attempted.pending?.opId;
    return {
      ...stored,
      baseRevision: attempted.baseRevision ?? stored.baseRevision,
      pending: {
        opId: queuedOpId ?? `op-${crypto.randomUUID()}`,
        snapshot: structuredClone(stored.snapshot),
        submitted: false,
      },
      conflict: null,
      tabNotice: null,
      saveState: preserveOffline ? 'offline' : 'local',
      syncError: clearError ? undefined : stored.syncError,
      syncRefusal: clearError ? undefined : stored.syncRefusal,
      documentSync,
      documentLocal,
      localRevision: localRevision + 1,
    };
  }
  if (!userMoved) return { ...attempted, snapshot: stored.snapshot, documentSync, documentLocal, localRevision };
  return { ...stored, documentSync, documentLocal, localRevision };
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
  if (sameJobSnapshot(local, other)) return [];
  const lines: string[] = [];
  if (local.customerName !== other.customerName) lines.push(`Customer name: this tab has "${local.customerName}", the other copy has "${other.customerName}".`);
  if (local.customerPhone !== other.customerPhone) lines.push(`Phone: this tab has "${local.customerPhone}", the other copy has "${other.customerPhone}".`);
  if ((local.customerEmail ?? '') !== (other.customerEmail ?? '')) lines.push('Email differs.');
  if ((local.notes ?? '') !== (other.notes ?? '')) lines.push('Private notes differ.');
  if (local.siteLabel !== other.siteLabel) lines.push(`Site: this tab has "${local.siteLabel}", the other copy has "${other.siteLabel}".`);
  local = readEstimateSnapshot(local);
  other = readEstimateSnapshot(other);
  const leftDraft = readEstimateSnapshot(local).draft;
  const rightDraft = readEstimateSnapshot(other).draft;
  const label = ({ code, name }: { code: string; name: string }) => code ? `${code} — ${name}` : name;
  const describesChange = (kind: string, left?: string, right?: string) =>
    `${kind}: this tab has ${left ? `"${left}"` : 'no entry'}, the other copy has ${right ? `"${right}"` : 'no entry'}.`;
  if (leftDraft && rightDraft && leftDraft.taxRateBps !== rightDraft.taxRateBps) {
    const rate = (bps: number | null) => bps === null ? 'not set' : formatMarkup(bps);
    lines.push(describesChange('Tax rate', rate(leftDraft.taxRateBps), rate(rightDraft.taxRateBps)));
  }
  const leftCategories = new Map(leftDraft?.categories.map((entry) => [entry.categoryId, entry]));
  const rightCategories = new Map(rightDraft?.categories.map((entry) => [entry.categoryId, entry]));
  const leftItems = new Map(leftDraft?.items.map((entry) => [entry.itemId, entry]));
  const rightItems = new Map(rightDraft?.items.map((entry) => [entry.itemId, entry]));
  for (const id of new Set([...leftCategories.keys(), ...rightCategories.keys()])) {
    const left = leftCategories.get(id);
    const right = rightCategories.get(id);
    if (left?.name !== right?.name || left?.code !== right?.code) {
      lines.push(describesChange('Category', left && label(left), right && label(right)));
    }
  }
  for (const id of new Set([...leftItems.keys(), ...rightItems.keys()])) {
    const left = leftItems.get(id);
    const right = rightItems.get(id);
    if (left?.name !== right?.name || left?.code !== right?.code) {
      lines.push(describesChange('Item', left && label(left), right && label(right)));
    }
    if (left && right && left.categoryId !== right.categoryId) {
      lines.push(describesChange(`${label(left)} category`, leftCategories.get(left.categoryId)?.name, rightCategories.get(right.categoryId)?.name));
    }
    if ((left?.specification ?? null) !== (right?.specification ?? null)) {
      lines.push(describesChange(`${label((left ?? right)!)} specification`, left?.specification ?? undefined, right?.specification ?? undefined));
    }
    if (Boolean(left?.allowance) !== Boolean(right?.allowance)) {
      lines.push(describesChange(`${label((left ?? right)!)} allowance`, left?.allowance ? 'allowance' : 'not an allowance', right?.allowance ? 'allowance' : 'not an allowance'));
    }
  }
  const ids = new Set([...(local.draft?.lines ?? []), ...(other.draft?.lines ?? [])].map((line) => line.lineId));
  for (const id of ids) {
    const left = leftDraft?.lines.find((line) => line.lineId === id);
    const right = rightDraft?.lines.find((line) => line.lineId === id);
    const leftItem = left ? leftItems.get(left.itemId) : undefined;
    const rightItem = right ? rightItems.get(right.itemId) : undefined;
    const leftName = left && label({ code: leftItem?.code ?? '', name: left.name });
    const rightName = right && label({ code: rightItem?.code ?? '', name: right.name });
    const name = leftName ?? rightName ?? id;
    if (left?.name !== right?.name) lines.push(describesChange('Line', leftName, rightName));
    if (left && right && left.itemId !== right.itemId) {
      lines.push(describesChange(`${name} item`, leftItem && label(leftItem), rightItem && label(rightItem)));
    }
    if (left?.quantityThousandths !== right?.quantityThousandths) lines.push(`${name} quantity: this tab has ${formatQuantity(left?.quantityThousandths ?? null) || 'unknown'}, the other copy has ${formatQuantity(right?.quantityThousandths ?? null) || 'unknown'}.`);
    if (left && right && left.unit !== right.unit) lines.push(describesChange(`${name} unit`, left.unit, right.unit));
    if (left && right && left.unitCostCents !== right.unitCostCents) {
      lines.push(describesChange(`${name} unit cost`, left.unitCostCents === null ? 'unknown' : formatCents(left.unitCostCents),
        right.unitCostCents === null ? 'unknown' : formatCents(right.unitCostCents)));
    }
    if (left && right && lineMarkupLabel(left) !== lineMarkupLabel(right)) {
      lines.push(describesChange(`${name} markup`, lineMarkupLabel(left), lineMarkupLabel(right)));
    }
    if (left && right && left.taxable !== right.taxable) {
      lines.push(describesChange(`${name} Tax`, left.taxable ? 'ticked' : 'unticked', right.taxable ? 'ticked' : 'unticked'));
    }
    if (left?.manualCostCents !== right?.manualCostCents) {
      lines.push(`${name} manual cost: this tab has ${moneyLabel(left?.manualCostCents)}, the other copy has ${moneyLabel(right?.manualCostCents)}.`);
    }
    if (left?.link !== right?.link) {
      lines.push(`${name} uses ${linkLabel(left?.link)} on this tab and ${linkLabel(right?.link)} on the other copy.`);
    }
  }
  const localDocs = local.documents.map((document) => document.name).join(', ') || 'none';
  const otherDocs = other.documents.map((document) => document.name).join(', ') || 'none';
  if (localDocs !== otherDocs) lines.push(`Documents: this tab has ${localDocs}, the other copy has ${otherDocs}.`);
  const proposalLists = {
    specifications: 'Specifications',
    ownerPaid: 'Owner-paid costs',
    exclusions: 'Exclusions',
    customerFurnished: 'Customer to furnish',
    ownerObligations: 'Owner obligations',
  } satisfies Partial<Record<keyof EstimateProposal, string>>;
  const leftProposal = local.draft?.proposal;
  const rightProposal = other.draft?.proposal;
  if (leftProposal?.overview !== rightProposal?.overview) {
    lines.push(describesChange('Project overview', leftProposal?.overview, rightProposal?.overview));
  }
  for (const [field, label] of Object.entries(proposalLists) as Array<[keyof typeof proposalLists, string]>) {
    const left = leftProposal?.[field] ?? [];
    const right = rightProposal?.[field] ?? [];
    if (canonicalJson(left) !== canonicalJson(right)) {
      lines.push(`${label}: this tab has ${proposalRowsLabel(left)}, the other copy has ${proposalRowsLabel(right)}.`);
    }
  }
  const leftTemplate = leftProposal?.scheduleTemplateId ?? null;
  const rightTemplate = rightProposal?.scheduleTemplateId ?? null;
  if (leftTemplate !== rightTemplate) {
    lines.push(`Proposal schedule template: this tab has ${leftTemplate ?? 'none'}, the other copy has ${rightTemplate ?? 'none'}.`);
  }
  if (canonicalJson(leftProposal?.planDocumentIds ?? []) !== canonicalJson(rightProposal?.planDocumentIds ?? [])) {
    lines.push(`Proposal plans: this tab has ${proposalPlansLabel(local)}, the other copy has ${proposalPlansLabel(other)}.`);
  }
  if (Boolean(leftProposal) !== Boolean(rightProposal) && lines.length === 0) {
    lines.push(leftProposal ? 'Proposal content: only this tab has a saved section.' : 'Proposal content: only the other copy has a saved section.');
  }
  if (lines.length === 0) lines.push('These copies are not the same. Compare them before you choose.');
  return lines;
}

function proposalRowsLabel(rows: Array<ProposalRow | ProposalCostRow>) {
  return rows.map((row) => 'costCents' in row
    ? `"${row.text}" (${row.costCents === null ? 'amount unknown' : formatCents(row.costCents)})`
    : `"${row.text}"`).join(', ') || 'none';
}

function proposalPlansLabel(snapshot: JobSnapshot) {
  return snapshot.draft?.proposal?.planDocumentIds.map((id) => snapshot.documents.find((document) => document.id === id)?.name ?? id).join(', ') || 'none';
}

function moneyLabel(cents: number | null | undefined) {
  if (cents == null) return 'no manual cost';
  return formatCents(cents);
}

function linkLabel(link: LineLink | undefined) {
  if (link === 'overridden') return 'a manual cost';
  if (link === 'calculated') return 'the calculated cost';
  return 'no estimate line';
}

export function readEstimateSnapshot(snapshot: JobSnapshot): Omit<JobSnapshot, 'draft'> & { draft: StructuredEstimate | null } {
  const saved = snapshot.draft;
  const draft = saved && readEstimateDraft(saved);
  return draft === saved ? snapshot as JobSnapshot & { draft: StructuredEstimate | null } : { ...snapshot, draft };
}

/** Compare working copies without changing the saved revisions, packets or replay payloads. */
export function sameJobSnapshot(left: JobSnapshot | undefined, right: JobSnapshot | undefined): boolean {
  if (!left || !right) return left === right;
  return canonicalJson(readEstimateSnapshot(left)) === canonicalJson(readEstimateSnapshot(right));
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

export function createServerJob(snapshot: JobSnapshot, meta?: { actor: Actor; at: string }, warranty?: JobWarranty): ServerJob {
  const job: ServerJob = {
    revision: 1,
    snapshot: structuredClone(snapshot),
    operations: {},
    history: [],
    snapshots: { 1: structuredClone(snapshot) },
  };
  if (meta) {
    job.createdBy = meta.actor;
    job.createdAt = meta.at;
  }
  if (warranty) job.warrantyChanges = { 1: { ...warranty } };
  return job;
}

export function submitSnapshot(
  job: ServerJob,
  request: { opId: string; baseRevision: number; snapshot: JobSnapshot },
  contentHash: string,
  meta?: WriteMeta,
): { job: ServerJob; result: SubmitResult } {
  const existing = Object.hasOwn(job.operations, request.opId) ? job.operations[request.opId] : undefined;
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
  const entry: HistoryEntry = meta
    ? { opId: request.opId, revision, actor: meta.actor, operation: meta.operation, at: meta.at }
    : { opId: request.opId, revision };
  // A job saved before revisions were kept has no snapshot of its latest revision yet; keep it so it stays readable.
  const kept: Record<string, JobSnapshot> = { ...(job.snapshots ?? {}) };
  if (!kept[job.revision]) kept[job.revision] = structuredClone(job.snapshot);
  return {
    job: {
      ...job,
      revision,
      snapshot: structuredClone(request.snapshot),
      operations: { ...job.operations, [request.opId]: { contentHash, ack } },
      history: [...job.history, entry],
      snapshots: { ...kept, [revision]: structuredClone(request.snapshot) },
    },
    result: ack,
  };
}

export function withLocalSnapshot(record: LocalRecord, snapshot: JobSnapshot): LocalRecord {
  snapshot = readEstimateSnapshot(snapshot);
  const localRevision = record.localRevision + 1;
  const expectedStoredRevision = record.expectedStoredRevision ?? record.localRevision;
  if (record.pending?.submitted) {
    return {
      ...record,
      snapshot,
      localRevision,
      expectedStoredRevision,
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
    expectedStoredRevision,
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

export const unsavedEditText = 'Not saved yet: a typed quantity or manual cost on Estimate has not been applied. Press Enter in that field to apply it, or fix the highlighted entry.';

/** Job and Preview have no estimate fields, so the message sends the user back to Estimate. */
export const unsavedEditElsewhereText = 'Not saved yet: a typed quantity or manual cost on Estimate has not been applied. Return to Estimate to apply or clear it.';

/** An edit still in a field is not in the draft, so the screen must not read as saved or synced. */
export function screenStatusText(record: LocalRecord, unsavedEdit: boolean, onEstimateScreen = true): string {
  const saved = saveStatusText(record);
  if (!unsavedEdit) return saved;
  const unsaved = onEstimateScreen ? unsavedEditText : unsavedEditElsewhereText;
  if (saved.startsWith('Synced to the local API') || saved === 'Saved in this browser.') return unsaved;
  return `${unsaved} ${saved}`;
}

export function saveStatusText(record: LocalRecord): string {
  if (record.browserSaveError) return `This browser could not store the edit. It is still on this screen. ${memoryLossWarning}`;
  if (record.saveState === 'damaged') return 'The local API store could not be read. It was not replaced.';
  if (record.tabNotice) return `Another tab has a newer copy of this job. Your edit is still on this tab. ${memoryLossWarning}`;
  if (!record.stored) return 'Saving in this browser.';
  if (record.conflict) {
    const offlineNote = record.saveState !== 'offline'
      ? ''
      : record.syncError === 'auth_required'
        ? ' Sign in with Cloudflare Access to sync.'
        : record.syncError === 'forbidden'
          ? ' Access was refused.'
          : record.syncError === 'rejected'
            ? ' The local API rejected the save.'
            : ' The local API is unreachable.';
    return `Your edit is still on this browser. The local API has revision ${record.conflict.serverRevision} and was not changed.${offlineNote}`;
  }
  if (record.saveState === 'offline' && record.syncError === 'auth_required') {
    return 'Saved in this browser. Sign in with Cloudflare Access to sync your changes.';
  }
  if (record.saveState === 'offline' && record.syncError === 'forbidden') {
    return `Saved in this browser. Access was refused${record.syncRefusal?.message ? `: ${record.syncRefusal.message}` : '.'}`;
  }
  if (record.saveState === 'offline' && record.syncError === 'rejected') return 'Saved in this browser. The local API rejected the save.';
  if (record.saveState === 'offline') return 'Saved in this browser. The local API is unreachable.';
  if (record.saveState === 'synced' && record.baseRevision != null && !record.pending && !record.conflict && !record.tabNotice) {
    return `Synced to the local API, revision ${record.baseRevision}.`;
  }
  return 'Saved in this browser.';
}

export function applyAck(record: LocalRecord, ack: AcceptedAck, sentSnapshot?: JobSnapshot): LocalRecord {
  const sent = sentSnapshot ?? (record.pending?.opId === ack.opId ? record.pending.snapshot : undefined);
  if (!sent) return record;
  if (!sentSnapshot && record.pending?.opId !== ack.opId) return record;
  if (sameJobSnapshot(record.snapshot, sent)) {
    return {
      ...withoutKeep(record),
      snapshot: structuredClone(readEstimateSnapshot(sent)),
      baseRevision: ack.revision,
      pending: null,
      conflict: null,
      saveState: 'synced',
      syncError: undefined,
      syncRefusal: undefined,
    };
  }
  const queued = record.pending && record.pending.opId !== ack.opId && !record.pending.submitted
    ? record.pending.opId
    : `op-${crypto.randomUUID()}`;
  return {
    ...withoutKeep(record),
    baseRevision: ack.revision,
    pending: { opId: queued, snapshot: structuredClone(record.snapshot), submitted: false },
    conflict: null,
    saveState: 'local',
    syncError: undefined,
    syncRefusal: undefined,
  };
}

/** True when this answer refuses, as stale, the write of a Keep that is still waiting for it. */
export function refusesKeep(record: LocalRecord, conflict: ConflictResult): boolean {
  const { keep, pending } = record;
  return keep !== undefined && !keep.refused && keep.opId === conflict.opId && pending?.opId === keep.opId
    && !sameJobSnapshot(record.snapshot, conflict.prior);
}

/** True for a copy made from a Keep's result before it heard the API had refused that Keep. */
export function missedKeepRefusal(copy: LocalRecord, refused: LocalRecord): boolean {
  return refused.keep?.refused === true && copy.keep !== undefined && !copy.keep.refused && copy.keep.opId === refused.keep.opId;
}

/** The restored record with anything such a copy has had typed into it since the choice. */
export function carryOntoRefusal(copy: LocalRecord, refused: LocalRecord): LocalRecord {
  return copy.localRevision > copy.keep!.localRevision ? withLocalSnapshot(refused, copy.snapshot) : refused;
}

/** The API moved before it could take the Keep, so nothing was chosen: only the comparison is new. */
function refuseKeep(record: LocalRecord, conflict: ConflictResult): LocalRecord {
  const keep = record.keep!;
  const restored: LocalRecord = {
    ...record,
    ...keep.before,
    conflict: { serverRevision: conflict.serverRevision, serverSnapshot: conflict.prior },
    saveState: 'conflict',
    syncError: undefined,
    syncRefusal: undefined,
    documentLocal: documentFlagsForSnapshot(keep.before.snapshot, record.documentLocal),
    keep: { ...keep, refused: true },
  };
  return carryOntoRefusal(record, restored);
}

export function applyConflict(record: LocalRecord, conflict: ConflictResult): LocalRecord {
  if (refusesKeep(record, conflict)) return refuseKeep(record, conflict);
  if (sameJobSnapshot(record.snapshot, conflict.prior)) {
    return withoutKeep(adoptOrConflict(record, { revision: conflict.serverRevision, snapshot: readEstimateSnapshot(conflict.prior) }));
  }
  return {
    ...record,
    conflict: { serverRevision: conflict.serverRevision, serverSnapshot: conflict.prior },
    saveState: 'conflict',
  };
}
