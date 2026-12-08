/**
 * Pure estimate lock, grouping, and accepted-owner-item rules decoupled from `node:fs`.
 * Used by both local Node operations (`server/estimate-lock.ts`) and hosted Cloudflare operations.
 */
import type { EstimateLockEvent } from '../src/draws/model.ts';
import { projectLine, type EstimateItem, type StructuredEstimate } from '../src/estimate/model.ts';
import { canonicalJson, readEstimateSnapshot, type JobSnapshot } from '../src/jobs/revision.ts';
import { OperationFailure } from './catalog.ts';
import type { JobStore, StoredJob } from './job-store-types.ts';
import { revisionBook, type DrawsRecord } from './runtime-ports.ts';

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

export function isEstimateLocked(record: DrawsRecord | null): boolean {
  if (!record) return false;
  const state = record.book.estimateHistory?.at(-1);
  return state ? state.kind === 'accepted' : record.history.some((event) => event.operation === 'estimate.accept');
}

function estimateLocked(): never {
  throw new OperationFailure('estimate_locked', 'This estimate is accepted. Unlock it in Settings before changing amounts, structure or proposal content.');
}

function refuseCostPlusGrouping(item: Pick<EstimateItem, 'itemId' | 'name'>): never {
  throw new OperationFailure('grouped_item_cost_plus', `${item.name} cannot be grouped on Cost-Plus terms.`, { itemId: item.itemId });
}

export function requireEstimateUnlockedForRecord(record: DrawsRecord | null, grouping?: Pick<EstimateItem, 'itemId' | 'name'>) {
  if (grouping && record?.book.pricing === 'cost_plus') refuseCostPlusGrouping(grouping);
  if (isEstimateLocked(record)) estimateLocked();
}

/** Names can change while locked. Structure, pricing inputs and proposal content are protected. */
export function checkEstimateLockForRecord(record: DrawsRecord | null, before: JobSnapshot, after: JobSnapshot) {
  const { draft } = before;
  if (!draft || draft === after.draft || !isEstimateLocked(record)) return;
  const original = readEstimateSnapshot(before).draft!;
  const updated = readEstimateSnapshot(after).draft;
  if (!updated || canonicalJson(lockedFields(original)) !== canonicalJson(lockedFields(updated))) {
    estimateLocked();
  }
}

/** App sync and catalog writes use the same saved Draw identities, including reopened issues. */
export function checkEstimateGroupingForRecord(record: DrawsRecord | null, before: JobSnapshot, after: JobSnapshot) {
  if (!after.draft || before.draft === after.draft) return;
  const original = before.draft && readEstimateSnapshot(before).draft;
  const updated = readEstimateSnapshot(after).draft!;
  const priorChoice = new Map(original?.items.map((item) => [item.itemId, item.grouped ?? false]));
  const changes = updated.items.filter((item) => Boolean(item.grouped) !== (priorChoice.get(item.itemId) ?? false));
  if (!changes.length) return;
  if (!record) return;
  const books = [record.book, ...Object.values(record.snapshots ?? {})];
  for (const item of changes) {
    const children = new Set([...(original?.lines ?? []), ...updated.lines]
      .filter((line) => line.itemId === item.itemId).map((line) => line.lineId));
    const belongs = (line: { lineId: string; itemId?: string }) => line.itemId === item.itemId || children.has(line.lineId);
    if (item.grouped && (record.book.pricing === 'cost_plus' || record.book.lines.some((line) => belongs(line) && line.pricing === 'cost_plus'))) {
      refuseCostPlusGrouping(item);
    }
    for (const book of books) {
      const ids = new Set([...children, ...book.lines.filter(belongs).map((line) => line.lineId)]);
      if (book.draws.some((draw) => (book === record.book || draw.status === 'issued')
          && draw.entries.some((entry) => ids.has(entry.lineId) && entry.currentCents > 0))) {
        throw new OperationFailure('grouped_item_billed', `${item.name} already has Draw billing. Its Grouped choice cannot change.`, { itemId: item.itemId });
      }
    }
  }
}

/** Unlocking accepted pricing does not open the owner-item adjustment path. */
export function checkAcceptedOwnerItemsForRecord(record: DrawsRecord | null, before: JobSnapshot, after: JobSnapshot) {
  if (before.draft === after.draft) return;
  function identities(snapshot: JobSnapshot) {
    const draft = readEstimateSnapshot(snapshot).draft;
    const groups = new Set(draft?.items.filter(({ grouped }) => grouped).map(({ itemId }) => itemId));
    return new Map(draft?.lines.filter(({ ownerSupplied }) => ownerSupplied).map(({ lineId, itemId }) =>
      [lineId, JSON.stringify([itemId, groups.has(itemId)])]));
  }
  const prior = identities(before);
  const next = identities(after);
  if (prior.size === next.size && [...prior].every(([id, value]) => next.get(id) === value)) return;
  if (record) {
    throw new OperationFailure('estimate_locked', 'Owner items can only be changed on an estimate that has never been accepted.');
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
    draft.items.map(({ itemId, categoryId, code, grouped, allowance, specification }) => [itemId, categoryId, code, grouped ?? false, allowance ?? false, specification ?? null]),
    draft.lines.map((line) => [
      line.lineId, line.categoryId, line.itemId, line.unit, line.quantityThousandths, line.unitCostCents, line.markupBps, line.manualCostCents, line.link, line.taxable, line.ownerSupplied === true,
      // Listed only when present, so the locked fields of every whole-rate estimate are unchanged.
      ...(line.markupMicroPercent === undefined ? [] : [line.markupMicroPercent]),
    ]),
  ];
}
