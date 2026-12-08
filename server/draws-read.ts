/**
 * Shared read-only Draws & Estimate Lock catalog operations decoupled from `node:fs`.
 * Used by both `server/draws-operations.ts` (local disk) and `cloudflare/hosted-operations.ts` (hosted runtime).
 */
import { readChangeOrders } from '../src/draws/change-orders.ts';
import { customerDrawSources } from '../src/draws/customer-draws.ts';
import { acceptedDrawTaxRate, bookLineTaxChoices, contingencyLedger, costPlusEntries } from '../src/draws/engine.ts';
import { DrawsError, errorMessage, isBillingHeld, messageForCode, type DrawBook } from '../src/draws/model.ts';
import { ownerContractAmounts, ownerItemHostDays } from '../src/draws/owner-items.ts';
import { drawJobSummary, heldHistoryView } from '../src/draws/sheet-figures.ts';
import { unresolvedBills } from '../src/draws/vendor-bills.ts';
import { estimateProjectCost, estimateRows } from '../src/estimate/model.ts';
import { templates } from '../src/estimate/templates.ts';
import { buildPacket } from '../src/jobs/packet.ts';
import { OperationFailure, jobIdField, readJobOrThrow, type OperationContext, type OperationDefinition } from './catalog.ts';
import { estimateLockState } from './estimate-lock-core.ts';
import type { JobStore, StoredJob } from './job-store-types.ts';
import { readAcceptedEstimatePacket, type DrawsReadPort, type DrawsRecord } from './runtime-ports.ts';

export type OwnerAcceptanceProjector = <T extends Pick<StoredJob, 'snapshot'>>(
  jobs: JobStore,
  job: T,
  record: DrawsRecord,
  count: number,
) => T;

/** Older books omitted fixed-price terms. Expose the defaults without rewriting saved revisions or packets. */
export function drawsBookView(book: DrawBook): DrawBook {
  const choices = bookLineTaxChoices(book);
  return {
    ...book,
    pricing: book.pricing ?? 'fixed_price',
    taxRateBps: acceptedDrawTaxRate(book),
    lines: book.lines.map((line) => {
      const taxable = choices.get(line.lineId);
      return { ...line, pricing: line.pricing ?? 'fixed_price', ...(taxable == null ? {} : { taxable }) };
    }),
  };
}

/** Shared `estimate.lock_status` definition over a Draw-book read port. */
export function createEstimateLockStatusOperation(ports: {
  drawsFor: (store: JobStore) => DrawsReadPort;
  projectOwnerAcceptanceJob?: OwnerAcceptanceProjector;
}): OperationDefinition {
  return {
    name: 'estimate.lock_status',
    tool: 'estimate_lock_status',
    title: 'Read the estimate lock and its history',
    description: 'Read whether the estimate is accepted, its acceptance and unlock history, and the saved proposal and contract data while it is locked. acceptances lists every accepted packet, oldest first, with its estimate revision and packet digest, so an earlier acceptance can be selected exactly for paper.estimate and paper.contract.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Estimate, Preview, Contract and Settings: acceptance status and history',
    appRoutes: [],
    input: { properties: { jobId: jobIdField }, required: ['jobId'] },
    run(context, input) {
      const jobId = input.jobId as string;
      const job = readJobOrThrow(context.store, jobId);
      const record = ports.drawsFor(context.store).read(jobId);
      const lock = estimateLockState(context.store, record, job);
      const saved = lock.locked && lock.acceptedRevision !== null ? context.store.readRevision(jobId, lock.acceptedRevision) : null;
      const template = templates.find((item) => item.id === saved?.snapshot.templateId);
      const frozen = readAcceptedEstimatePacket(record?.book ?? null, lock.acceptedRevision);
      const packet = frozen?.packet ?? (saved?.snapshot.draft && template ? buildPacket(saved.snapshot, saved.revision, template) : null);
      const rawDraft = saved?.snapshot.draft;
      const projected = record && saved && frozen?.ownerAdjustmentCount && ports.projectOwnerAcceptanceJob
        ? ports.projectOwnerAcceptanceJob(context.store, saved, record, frozen.ownerAdjustmentCount)
        : saved;
      return {
        ...lock,
        ...(record && isBillingHeld(record.book) ? { billingHeld: true as const, billingHold: record.book.transfer!.billingHold! } : {}),
        canSetOwnerItems: context.owner === true && record === null,
        canAdjustOwnerItems: context.owner === true && lock.locked && (!record || !isBillingHeld(record.book)) && frozen?.packet.schema === 'estimate-packet/v2'
          && frozen.packet.contract.terms.pricing === 'fixed_price' && !frozen.packet.contract.terms.costPlusLines.length,
        drawRevision: record?.revision ?? null,
        contingencyCents: record?.book.contingency.fundedCents ?? null,
        acceptedDraft: projected?.snapshot.draft ?? null,
        ...(rawDraft && projected !== saved && { acceptedProjectCostCents: estimateProjectCost(estimateRows(null, rawDraft), rawDraft).cents }),
        packet,
        acceptances: (record?.book.acceptedPackets ?? []).map((entry) => ({
          estimateRevision: entry.estimateRevision,
          packetDigest: entry.packet.digest,
          acceptedAt: entry.acceptedAt,
        })),
        proposalPaper: lock.locked ? (frozen?.proposalPaper ?? null) : null,
        contractPaper: lock.locked ? (frozen?.contractPaper ?? null) : null,
        contractProjectName: lock.locked ? (frozen?.contractProjectName ?? null) : null,
      };
    },
  };
}

function drawsReadFailure(error: unknown): never {
  if (error instanceof DrawsError) {
    const message = error.code === 'final_other_drafts_open' && Array.isArray(error.details.drawIds)
      ? `Issue or delete these drafts before issuing the Final Draw: ${error.details.drawIds.join(', ')}.`
      : errorMessage(error);
    throw new OperationFailure(error.code, message, Object.keys(error.details).length > 0 ? error.details : undefined);
  }
  throw error;
}

/** Shared `draws.get_book` definition over Draw-book and invoice-facts read ports. */
export function createDrawsGetBookOperation(ports: {
  drawsFor: (store: JobStore) => DrawsReadPort;
  readInvoices: (context: OperationContext, book: DrawBook) => unknown;
  ownerItemFields?: (record: DrawsRecord) => Record<string, unknown>;
}): OperationDefinition {
  return {
    name: 'draws.get_book',
    tool: 'draws_get_book',
    title: 'Read the Draw book',
    description: 'Read the Draw book, including the host business day of each owner-item change (ownerItemDays, derived, not stored), each Cost-Plus cost entry and its counted gross, markup, Tax choice and rate when priced, accepted line items and category codes when saved, its revision, the job summary (contractCents, billedCents and leftCents), the Contingency balance, each change order with billedCents and leftToBillCents, and the invoice of each issued Draw. On a job whose carried billing is held, summary.contractCents and leftCents are null with billingHeld true, and heldHistory gives billed to date (submitted, not payments) and the archived figures kept apart as archived, approved and pending. An invoice status of missing can be finished with draws.finish_invoice. A job whose estimate is not accepted is refused with estimate_not_accepted.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'Draw book',
    app: "Draws (with each issued Draw's invoice number and status); Billing: Reopen Draw N reads its revision",
    appRoutes: [],
    input: { properties: { jobId: jobIdField }, required: ['jobId'] },
    run(context, input) {
      const jobId = input.jobId as string;
      const record = ports.drawsFor(context.store).read(jobId);
      if (!record) {
        if (context.store.readJob(jobId)) {
          throw new OperationFailure(
            'estimate_not_accepted',
            `Job ${jobId} is still a Prospect: its estimate is not accepted, so it has no Draws yet. Accept the estimate first (estimate.accept).`,
            { jobId },
          );
        }
        throw new OperationFailure('unknown_job', messageForCode('unknown_job'), { jobId });
      }
      const lineTransferOwner = context.owner !== false;
      try {
        const ownerFields = ports.ownerItemFields
          ? ports.ownerItemFields(record)
          : { ownerContract: ownerContractAmounts(record.book), ownerItemDays: ownerItemHostDays(record.book) };
        return {
          jobId,
          revision: record.revision,
          data: {
            book: drawsBookView(record.book),
            ...(record.book.ownerItemAdjustments?.length ? ownerFields : {}),
            costEntries: costPlusEntries(record.book),
            summary: drawJobSummary(record.book),
            ...(isBillingHeld(record.book) ? { heldHistory: heldHistoryView(record.book) } : {}),
            customerDrawSources: lineTransferOwner ? customerDrawSources(record.book) : [],
            changeOrders: readChangeOrders(record.book),
            contingency: contingencyLedger(record.book),
            unresolved: unresolvedBills(record.book),
            invoices: ports.readInvoices(context, record.book),
          },
        };
      } catch (error) {
        return drawsReadFailure(error);
      }
    },
  };
}
