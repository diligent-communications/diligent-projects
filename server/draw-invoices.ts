/**
 * Draw invoices: the one place that reads both the Draws store and the Billing store.
 *
 * Issuing a Draw issues one numbered invoice with the frozen Draw packet behind it, in one operation
 * (`draws.issue_draw`). The numbered invoice and its paper are prepared before the Draw is saved. Billing then
 * publishes that invoice under an ID derived from the job, Draw and issue request. A retry finds the same invoice;
 * the start-up catch-up publishes an invoice whose write was lost. The Draws and Billing operation modules import
 * this module and not each other; every function
 * here takes the stores it reads as arguments.
 */
import { createHash } from 'node:crypto';
import { buildDrawFace, drawInvoiceLines, faceDigest } from '../src/billing/engine.ts';
import { buildDrawWaiver, type WaiverSettings } from '../src/billing/waiver.ts';
import { BillingError, billingMessage, type Invoice, type InvoiceLine, type InvoiceStatus, type PreparedDrawInvoice } from '../src/billing/model.ts';
import { findDraw, issueBlockers, latestIssuedDraw } from '../src/draws/engine.ts';
import { isBillingHeld, messageForCode, type Draw, type DrawBook } from '../src/draws/model.ts';
import { OperationFailure } from './catalog.ts';
import { allocateInvoiceNumber, nextNumberHolder, settingsWithWording, type BillingDatabase, type BillingStore } from './billing-store.ts';
import type { WordingStore } from './documents-store.ts';
import { ownValue, type DrawsStore } from './draws-store.ts';
import { finishInvoicePaper } from './paper-operations.ts';

/** What Draws answers show about a Draw's invoice. `missing` means the Draw is issued but its invoice write was lost. */
export type DrawInvoiceFact = { invoiceId: string; number: string | null; status: InvoiceStatus | 'missing'; replacedByNumber: string | null };

/** The invoice ID of a Draw issue: `inv-` + SHA-256 of job, Draw and issue request. A retry derives the same ID. */
export function drawInvoiceId(jobId: string, drawId: string, requestId: string): string {
  return `inv-${createHash('sha256').update(`${jobId}\u0000${drawId}\u0000${requestId}`).digest('hex').slice(0, 24)}`;
}

/** A Billing rule refusal as an operation refusal, whichever workflow is answering. */
function asRefusal(error: unknown): never {
  if (error instanceof BillingError) throw new OperationFailure(error.code, billingMessage(error.code), Object.keys(error.details).length > 0 ? error.details : undefined);
  throw error;
}

/** The invoice of this job and Draw that is not void, if there is one. There is at most one. */
function liveDrawInvoice(database: BillingDatabase, jobId: string, drawId: string): Invoice | null {
  return Object.values(database.invoices).find((invoice) => invoice.kind === 'draw' && invoice.status !== 'void' && invoice.source?.jobId === jobId && invoice.source.drawId === drawId) ?? null;
}

function fact(database: BillingDatabase, invoiceId: string): DrawInvoiceFact {
  const invoice = ownValue(database.invoices, invoiceId);
  if (!invoice) return { invoiceId, number: null, status: 'missing', replacedByNumber: null };
  const replacedBy = invoice.replacedByInvoiceId ? ownValue(database.invoices, invoice.replacedByInvoiceId) : undefined;
  return { invoiceId, number: invoice.number, status: invoice.status, replacedByNumber: replacedBy?.number ?? null };
}

// ---------------------------------------------------------------------------------------------------------------
// Issue

function requireWaiver(settings: WaiverSettings, final: boolean | undefined) {
  if (!settings.enabled) return;
  const paper = final ? 'waiver.conditional_final' : 'waiver.conditional_progress';
  const entry = final ? settings.final : settings.progress;
  if (!entry) throw new OperationFailure('wording_not_loaded', `Wording for ${paper} is not loaded.`, { paper });
  if (entry.sample) throw new OperationFailure('wording_is_sample', `Wording for ${paper} is sample wording and cannot be issued.`, { paper });
}

/**
 * Check first and write nothing: everything that would stop the invoice once the Draw is saved. A replayed request
 * skips this (it only finishes what it started), and so does a Draw that is not a draft (Draws refuses that itself).
 */
export function checkDrawIssue(billing: BillingStore, draws: DrawsStore, input: { jobId: string; drawId: string; requestId: string; billToCustomerId?: string }) {
  const record = draws.read(input.jobId);
  if (!record || ownValue(record.journal, input.requestId)) return;
  const draw = record.book.draws.find((item) => item.drawId === input.drawId);
  if (!draw || draw.status !== 'draft') return;
  if (isBillingHeld(record.book)) {
    throw new OperationFailure('carried_billing_held', messageForCode('carried_billing_held'), {
      jobId: input.jobId, drawId: input.drawId, blockers: issueBlockers(record.book, input.drawId),
    });
  }
  const database = billing.read();
  requireWaiver(database.settings.waivers, draw.final);
  if (input.billToCustomerId !== undefined && !ownValue(database.customers, input.billToCustomerId)) {
    throw new OperationFailure('unknown_customer', `No Billing customer has the ID ${input.billToCustomerId}. Nothing was issued.`, { customerId: input.billToCustomerId });
  }
  const live = liveDrawInvoice(database, input.jobId, input.drawId);
  if (live) {
    throw new OperationFailure('draw_invoice_exists', `This Draw already has invoice ${live.number ?? live.invoiceId}, which is not void. Nothing was issued.`, { invoiceId: live.invoiceId, number: live.number });
  }
  const next = nextNumberHolder(database);
  if (next.heldBy) {
    throw new OperationFailure(
      'invoice_number_taken',
      `The next invoice number, ${next.number}, is already printed on another invoice. Change the prefix or raise the next number in Billing settings. Nothing was issued.`,
      { number: next.number, invoiceId: next.heldBy.invoiceId },
    );
  }
}

/** A saved Draw's chosen number must be published before either workflow takes a new number. */
export function finishPendingDrawInvoices(billing: BillingStore, draws: DrawsStore, at: string) {
  const pending = catchUpDrawInvoices(billing, draws, at, true).failed[0];
  if (pending) throw new OperationFailure('draw_invoice_not_saved', 'Finish the saved Draw invoice before issuing another invoice.', pending);
}

/**
 * Issue the invoice of an issued Draw from its frozen packet: one Billing store write that takes the next number and
 * freezes the face with the packet embedded. Keyed by the invoice ID on the Draw's issue record, so if the invoice
 * already exists it is returned unchanged. A Draw issued before Draw invoices (no invoice ID) gets none: null.
 */
export function issueDrawInvoice(billing: BillingStore, book: DrawBook, drawId: string, at: string): DrawInvoiceFact | null {
  if (isBillingHeld(book)) {
    throw new OperationFailure('carried_billing_held', messageForCode('carried_billing_held'), { jobId: book.jobId, drawId });
  }
  const draw = findDraw(book, drawId);
  const issue = draw.issue;
  if (draw.status !== 'issued' || !issue?.invoiceId) return null;
  const invoiceId = issue.invoiceId;
  if (!ownValue(billing.read().invoices, invoiceId)) {
    const request = { requestId: `draw-invoice:${invoiceId}`, contentHash: invoiceId, meta: { actor: issue.actor, operation: 'draws.issue_draw', at } };
    const applied = billing.write(request, (database) => {
      try {
        return writeDrawInvoice(database, book.jobId, draw, at, billing.wording.read(at));
      } catch (error) {
        return asRefusal(error);
      }
    });
    if (applied.status === 'rejected') throw new OperationFailure('request_id_reused', 'This Draw invoice was already written from a different request.', { invoiceId });
  }
  try {
    const saved = ownValue(billing.read().invoices, invoiceId);
    if (saved) finishInvoicePaper(billing, saved);
  } catch {
    // The committed reference and verified staged bytes remain the durable recovery record.
  }
  return fact(billing.read(), invoiceId);
}

export function prepareDrawInvoice(database: BillingDatabase, jobId: string, draw: Draw, wording: ReturnType<WordingStore['read']>, siteLabel?: string): PreparedDrawInvoice {
  const issue = draw.issue!;
  const waivers = settingsWithWording(database.settings, wording).waivers;
  requireWaiver(waivers, issue.snapshot.final);
  const live = liveDrawInvoice(database, jobId, draw.drawId);
  if (live) throw new BillingError('draw_invoice_exists', { invoiceId: live.invoiceId, number: live.number });
  let billTo: { customerId: string | null; name: string; billingAddress: string };
  if (issue.billToCustomerId) {
    const customer = ownValue(database.customers, issue.billToCustomerId);
    if (!customer) throw new OperationFailure('unknown_customer', `No Billing customer has the ID ${issue.billToCustomerId}.`, { customerId: issue.billToCustomerId });
    billTo = { customerId: customer.customerId, name: customer.name, billingAddress: customer.billingAddress };
  } else {
    billTo = { customerId: null, name: issue.snapshot.customerLabel, billingAddress: '' };
  }
  // A reissue after reopen replaces the invoice voided before the reopen.
  const priorId = draw.priorIssues?.[draw.priorIssues.length - 1]?.invoiceId ?? null;
  const replaced = priorId ? ownValue(database.invoices, priorId) ?? null : null;
  const { sequence, number } = allocateInvoiceNumber(database);
  const { packet: _packet, ...face } = buildDrawFace({ number, seller: database.settings.business, billTo, packet: issue.snapshot, replacesNumber: replaced?.number ?? null });
  if (siteLabel !== undefined && face.job) face.job.siteLabel = siteLabel;
  const slots = siteLabel === undefined ? undefined : wording.papers[issue.snapshot.final ? 'waiver.conditional_final' : 'waiver.conditional_progress']?.slots;
  const waiver = buildDrawWaiver({ ...face, packet: issue.snapshot }, waivers, database.settings.business, slots);
  if (waiver) face.waiver = waiver;
  return { sequence, face, replacesInvoiceId: replaced?.invoiceId ?? null };
}

function writeDrawInvoice(database: BillingDatabase, jobId: string, draw: Draw, at: string, wording: ReturnType<WordingStore['read']>) {
  const issue = draw.issue!;
  const invoiceId = issue.invoiceId!;
  const prepared = issue.preparedInvoice ?? prepareDrawInvoice(database, jobId, draw, wording);
  const { sequence, replacesInvoiceId } = prepared;
  const face = { ...prepared.face, packet: issue.snapshot };
  const { number } = face;
  if (issue.preparedInvoice) {
    const live = liveDrawInvoice(database, jobId, draw.drawId);
    if (live) throw new BillingError('draw_invoice_exists', { invoiceId: live.invoiceId, number: live.number });
    const holder = Object.values(database.invoices).find((invoice) => invoice.sequence === sequence || invoice.number === number);
    if (holder) throw new BillingError('invoice_number_taken', { number, invoiceId: holder.invoiceId });
    database.settings.nextNumber = Math.max(database.settings.nextNumber, sequence + 1);
  }
  const invoice: Invoice = {
    invoiceId,
    kind: 'draw',
    revision: 1,
    status: 'issued',
    draft: { customerId: face.billTo.customerId, jobId, lines: face.lines, taxRateBps: face.taxRateBps, memo: '' },
    number,
    sequence,
    issue: {
      issuedAt: issue.preparedInvoice ? issue.issuedAt : at,
      issueDate: face.issueDate,
      actor: issue.actor,
      requestId: issue.requestId,
      face,
      digest: faceDigest(face),
      ...(prepared.invoicePaper ? { paper: prepared.invoicePaper, paperStaged: true as const } : {}),
      ...(prepared.invoiceLayout ? { invoiceLayout: prepared.invoiceLayout } : {}),
    },
    void: null,
    replacesInvoiceId,
    replacedByInvoiceId: null,
    source: { jobId, drawId: draw.drawId, drawNumber: issue.drawNumber },
    ...(issue.paper ? { packetPaper: issue.paper } : {}),
  };
  database.invoices[invoiceId] = invoice;
  const replaced = replacesInvoiceId ? ownValue(database.invoices, replacesInvoiceId) : undefined;
  if (replaced) {
    replaced.replacedByInvoiceId = invoiceId;
    replaced.revision += 1;
  }
  return { subject: `invoice:${invoiceId}`, revision: invoice.revision, data: { invoiceId, number } };
}

/**
 * Start-up catch-up: issue the invoice for any issued Draw whose invoice ID has no record (the process stopped
 * between the Draw write and the invoice write). Draws issued before Draw invoices are left alone. One Draw's
 * failure is reported and does not stop the rest.
 */
export function catchUpDrawInvoices(billing: BillingStore, draws: DrawsStore, at: string, preparedOnly = false) {
  const issued: { jobId: string; drawId: string; invoiceId: string; number: string | null }[] = [];
  const failed: { jobId: string; drawId: string; invoiceId: string; code: string }[] = [];
  const existing = billing.read().invoices;
  for (const jobId of draws.jobIds()) {
    const book = draws.read(jobId)?.book;
    if (!book) continue;
    for (const draw of book.draws) {
      const invoiceId = draw.status === 'issued' ? draw.issue?.invoiceId : undefined;
      if (!invoiceId || ownValue(existing, invoiceId) || (preparedOnly && !draw.issue?.preparedInvoice)) continue;
      try {
        const made = issueDrawInvoice(billing, book, draw.drawId, at);
        issued.push({ jobId, drawId: draw.drawId, invoiceId, number: made?.number ?? null });
      } catch (error) {
        failed.push({ jobId, drawId: draw.drawId, invoiceId, code: error instanceof OperationFailure ? error.code : error instanceof Error ? error.message : 'unknown' });
      }
    }
  }
  return { issued, failed };
}

// ---------------------------------------------------------------------------------------------------------------
// Void and reopen

/**
 * A Draw invoice can be voided only while its Draw is the latest issued Draw of the job; otherwise `later_draw_issued`
 * naming the later Draw. Void and reopen then unwind in order and the count-based Draw number stays right.
 */
export function checkDrawInvoiceVoidable(draws: DrawsStore, invoice: Invoice) {
  const source = invoice.source;
  if (!source) return;
  const book = draws.read(source.jobId)?.book;
  if (!book) return;
  const latest = latestIssuedDraw(book);
  if (latest && latest.drawId !== source.drawId) {
    const laterNumber = latest.issue?.drawNumber;
    throw new OperationFailure(
      'later_draw_issued',
      `Draw ${laterNumber} (${latest.drawId}) was issued after Draw ${source.drawNumber}. Only the latest issued Draw's invoice can be voided: void and reopen Draw ${laterNumber} first.`,
      { laterDrawId: latest.drawId, laterDrawNumber: laterNumber, drawId: source.drawId },
    );
  }
}

/** Reopen needs the Draw's current invoice to be void. A Draw issued before Draw invoices has none, so it cannot be reopened. */
export function requireVoidDrawInvoice(billing: BillingStore, draw: Draw) {
  const issue = draw.issue;
  if (draw.status !== 'issued' || !issue) return; // the engine refuses with draw_not_issued
  if (!issue.invoiceId) {
    const why = issue.original ? 'was carried from earlier records' : 'was issued before Draw invoices';
    throw new OperationFailure('invoice_not_void', `Draw ${issue.drawNumber} ${why} and has no invoice to void, so it cannot be reopened.`, { drawId: draw.drawId });
  }
  const invoice = ownValue(billing.read().invoices, issue.invoiceId);
  if (!invoice || invoice.status !== 'void') {
    const name = invoice?.number ?? issue.invoiceId;
    throw new OperationFailure('invoice_not_void', `Invoice ${name} for Draw ${issue.drawNumber} is not void. Void it (with a reason) before reopening the Draw.`, {
      drawId: draw.drawId,
      invoiceId: issue.invoiceId,
      number: invoice?.number ?? null,
      status: invoice?.status ?? 'missing',
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reads

/** The invoice of each issued Draw in a book (ID, number, status, replaced-by number), keyed by Draw ID. */
export function drawInvoiceFacts(billing: BillingStore, book: DrawBook): Record<string, DrawInvoiceFact> {
  const database = billing.read();
  const facts: Record<string, DrawInvoiceFact> = {};
  for (const draw of book.draws) if (draw.status === 'issued' && draw.issue?.invoiceId) facts[draw.drawId] = fact(database, draw.issue.invoiceId);
  return facts;
}

/** One Draw's current invoice and the invoices of its earlier, reopened issues (oldest first). */
export function drawInvoiceFactsFor(billing: BillingStore, draw: Draw): {
  invoice: DrawInvoiceFact | null; priorInvoices: DrawInvoiceFact[]; invoiceLines: InvoiceLine[] | null;
} {
  const database = billing.read();
  const issue = draw.status === 'issued' ? draw.issue : null;
  const invoiceId = issue?.invoiceId;
  const saved = invoiceId ? ownValue(database.invoices, invoiceId) : undefined;
  return {
    invoice: invoiceId ? fact(database, invoiceId) : null,
    invoiceLines: saved?.issue?.face.lines ?? (invoiceId && issue ? drawInvoiceLines(issue.snapshot) : null),
    priorInvoices: (draw.priorIssues ?? []).flatMap((prior) => (prior.invoiceId ? [fact(database, prior.invoiceId)] : [])),
  };
}
