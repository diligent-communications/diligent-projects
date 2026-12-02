import type { EstimateLockEvent } from '../src/draws/model.ts';
import { projectLine, type StructuredEstimate } from '../src/estimate/model.ts';
import { canonicalJson, readEstimateSnapshot, type JobSnapshot } from '../src/jobs/revision.ts';
import { OperationFailure } from './catalog.ts';
import { drawsStoreFor, revisionBook, type DrawsRecord } from './draws-store.ts';
import type { JobStore, StoredJob } from './job-store.ts';

/** The Draw book owns the lock. Older books recorded acceptance in their write history. */
export function estimateLockState(store: JobStore, record: DrawsRecord | null, job: StoredJob) {
  const history: EstimateLockEvent[] = record?.book.estimateHistory ?? [];
  if (history.length > 0) {
    const accepted = [...history].reverse().find((event) => event.kind === 'accepted');
    return { locked: history.at(-1)?.kind === 'accepted', acceptedRevision: accepted?.estimateRevision ?? null, history };
  }
  const original = record?.history.find((event) => event.operation === 'estimate.accept');
  if (!record || !original) return { locked: false, acceptedRevision: null, history };
  const approved = (revisionBook(record, original.revision) ?? record.book).lines;
  const dated = new Map(job.history.map((event) => [event.revision, event.at]));
  // Older acceptance writes kept the book and actor, but did not name the estimate revision.
  // Recover the latest earlier snapshot that matches its approved line identities and amounts.
  const accepted = store.readSnapshots(job.snapshot.jobId).find(({ revision, snapshot }) => {
    const at = dated.get(revision);
    if (at && at > original.at) return false;
    const draft = readEstimateSnapshot(snapshot).draft;
    return draft?.lines.length === approved.length && draft.lines.every((line, index) => {
      const originalLine = approved[index];
      return originalLine?.lineId === line.lineId && originalLine.approvedCents === projectLine(line, draft.defaultMarkupBps).chargeBeforeTaxCents;
    });
  });
  const estimateRevision = accepted?.revision ?? null;
  return {
    locked: true,
    acceptedRevision: estimateRevision,
    history: [{ kind: 'accepted', estimateRevision, actor: original.actor, at: original.at }] satisfies EstimateLockEvent[],
  };
}

function isEstimateLocked(store: JobStore, jobId: string) {
  const record = drawsStoreFor(store).read(jobId);
  if (!record) return false;
  const state = record.book.estimateHistory?.at(-1);
  return state ? state.kind === 'accepted' : record.history.some((event) => event.operation === 'estimate.accept');
}

function estimateLocked(): never {
  throw new OperationFailure('estimate_locked', 'This estimate is accepted. Unlock it in Settings before changing amounts, structure or proposal content.');
}

export function requireEstimateUnlocked(store: JobStore, jobId: string) {
  if (isEstimateLocked(store, jobId)) estimateLocked();
}

/** Names can change while locked. Structure, pricing inputs and proposal content are protected. */
export function checkEstimateLock(store: JobStore, before: JobSnapshot, after: JobSnapshot) {
  const { draft } = before;
  if (!draft || draft === after.draft || !isEstimateLocked(store, before.jobId)) return;
  const original = readEstimateSnapshot(before).draft!;
  const updated = readEstimateSnapshot(after).draft;
  if (!updated || canonicalJson(lockedFields(original)) !== canonicalJson(lockedFields(updated))) {
    estimateLocked();
  }
}

function lockedFields(draft: StructuredEstimate) {
  return [
    draft.templateId,
    draft.taxApplied,
    draft.taxRateBps,
    draft.defaultMarkupBps,
    draft.proposal ?? null,
    draft.categories.map(({ categoryId, code }) => [categoryId, code]),
    draft.items.map(({ itemId, categoryId, code }) => [itemId, categoryId, code]),
    draft.lines.map((line) => [
      line.lineId, line.categoryId, line.itemId, line.unit, line.quantityThousandths, line.unitCostCents, line.markupBps, line.manualCostCents, line.link, line.taxable,
    ]),
  ];
}
