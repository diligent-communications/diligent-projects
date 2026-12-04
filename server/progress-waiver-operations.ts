import { createHash } from 'node:crypto';
import { billingIdPattern, type BusinessLetterhead } from '../src/billing/model.ts';
import { verifyFace } from '../src/billing/engine.ts';
import { packetDigest } from '../src/draws/packet.ts';
import type { KeptProgressWaiver, ProgressWaiverFacts, ProgressWaiverOffer, ProgressWaiverSelection } from '../src/documents/progress-waiver-paper.ts';
import type { PaperDescription, PaperFile, PaperLogo } from '../src/documents/paper.ts';
import type { Slots } from '../src/documents/wording.ts';
import { billingStoreFor, type StoredInvoice } from './billing-store.ts';
import { OperationFailure, idPattern, invalid, readJobOrThrow, requestHash, requestIdField, type FieldSchema,
  type OperationContext, type OperationDefinition } from './catalog.ts';
import { ownValue, drawsStoreFor } from './draws-store.ts';
import { verifiedDocument } from './estimate-operations.ts';
import { paperStore, previewDigest } from './paper-store.ts';
import { isSharingError } from './rename-store-file.ts';

export const progressWaiverLayout = { name: 'unconditional-progress-waiver', version: 1 } as const;
const paperId = 'waiver.unconditional_progress';
const keepName = 'paper.keep_progress_waiver';
const invoiceIdField: FieldSchema = { type: 'string', pattern: billingIdPattern.source, description: 'Selected Billing invoice ID.' };
const id = (description: string): FieldSchema => ({ type: 'string', pattern: idPattern, description });
const hash = (description: string): FieldSchema => ({ type: 'string', pattern: '^[a-f0-9]{64}$', description });
const date = (description: string): FieldSchema => ({ type: 'string', format: 'date', description });
const revision = (description: string): FieldSchema => ({ type: 'integer', minimum: 1, description });
const singleLine = '^[^\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]+$';
const plain = (description: string, maxLength = 160): FieldSchema => ({ type: 'string', pattern: singleLine, minLength: 1, maxLength, description });
const selectionFields = {
  invoiceId: invoiceIdField,
  jobId: id('Exact job linked by the issued invoice.'),
  drawId: id('Exact Draw linked by the issued invoice.'),
  baseRevision: revision('Invoice revision shown in the offer.'),
  drawRevision: revision('Draw book revision shown in the offer.'),
  faceDigest: hash('Exact frozen invoice face digest.'),
  packetDigest: hash('Exact frozen Draw packet digest.'),
  invoiceSha256: hash('Kept invoice composite SHA-256.'),
  packetSha256: hash('Kept Draw packet SHA-256.'),
} satisfies Record<keyof ProgressWaiverSelection, FieldSchema>;

const confirmationFields = {
  confirmedPaid: { type: 'boolean', description: 'True only when one full payment for this invoice alone has arrived.' },
  amountCents: { type: 'integer', minimum: 1, description: 'Full payment received, in integer cents.' },
  payer: plain('Actual payer, confirmed by the owner.'),
  propertyOwner: plain('Property owner, confirmed by the owner.'),
  throughDate: date('Work-through date expressly confirmed by the owner.'),
  executionDate: date('Execution date expressly confirmed by the owner.'),
  claimant: plain('Claimant company as confirmed for this invoice.'),
  signer: plain('Printed name of the authorized claimant signer.'),
  signerTitle: { type: 'string', maxLength: 120, description: 'Confirmed signer title, or empty if none.' },
  projectName: plain('Confirmed project name.'),
  projectAddress: plain('Confirmed project address.', 240),
  wordingSha256: hash('Exact private wording slot digest shown in the offer.'),
} satisfies Record<string, FieldSchema>;

function requireOwner(context: OperationContext) {
  if (!context.owner) throw new OperationFailure('forbidden', 'Only the owner can confirm or read a progress waiver.');
}

function ineligible(message: string): never {
  throw new OperationFailure('waiver_source_ineligible', message);
}

function changed(): never {
  throw new OperationFailure('waiver_confirmation_changed', 'The selected invoice, Draw or wording changed. Review the saved facts and confirm again.');
}

function invoiceFor(invoices: Readonly<Record<string, StoredInvoice>>, invoiceId: string) {
  const invoice = ownValue(invoices, invoiceId);
  if (!invoice) throw new OperationFailure('unknown_invoice', 'This invoice does not exist.');
  return invoice;
}

function source(context: OperationContext, invoice: StoredInvoice) {
  const from = invoice.source;
  if (invoice.kind !== 'draw' || invoice.status !== 'issued' || invoice.void || !from || !invoice.issue) {
    ineligible('Select a kept, issued progress Draw invoice that has not been voided.');
  }
  const record = drawsStoreFor(context.store).read(from.jobId);
  const draw = record?.book.draws.find((item) => item.drawId === from.drawId);
  const issue = draw?.issue;
  const { face, digest, paper: composite } = invoice.issue;
  if (!record || draw?.status !== 'issued' || !issue || issue.invoiceId !== invoice.invoiceId || issue.snapshot.final || face.packet?.final) {
    ineligible('The invoice must belong to the current issued progress Draw.');
  }
  if (face.totalCents <= 0 || !Number.isSafeInteger(face.totalCents)) ineligible('The issued progress invoice must have a positive total.');
  const packet = issue.snapshot;
  if (face.kind !== 'draw' || !verifyFace(face, digest) || packetDigest(packet) !== packet.digest ||
      !face.packet || packetDigest(face.packet) !== packet.digest || face.packet.digest !== packet.digest ||
      face.job?.jobId !== from.jobId || packet.jobId !== from.jobId || packet.drawId !== from.drawId ||
      issue.drawNumber !== from.drawNumber || packet.drawNumber !== from.drawNumber || face.drawNumber !== from.drawNumber ||
      packet.totals.customerChargeCents !== face.totalCents || face.number !== invoice.number ||
      packet.issueDate !== face.issueDate || invoice.issue.issueDate !== face.issueDate) {
    throw new OperationFailure('waiver_source_damaged', 'The saved invoice and Draw facts could not be verified together.');
  }
  const keptPacket = issue.paper;
  if (!composite || !keptPacket || invoice.packetPaper?.sha256 !== keptPacket.sha256 ||
      invoice.packetPaper.previewSha256 !== keptPacket.previewSha256) {
    ineligible('Both the invoice composite and the matching Draw packet must be kept.');
  }
  const selection: ProgressWaiverSelection = {
    invoiceId: invoice.invoiceId, jobId: from.jobId, drawId: from.drawId, baseRevision: invoice.revision, drawRevision: record.revision,
    faceDigest: digest, packetDigest: packet.digest, invoiceSha256: composite.sha256, packetSha256: keptPacket.sha256,
  };
  const files = paperStore(context.store.directory);
  let logo: PaperLogo | undefined;
  for (const [ref, name] of [[keptPacket, 'draw-packet'], [composite, 'draw-invoice']] as const) {
    if (name === 'draw-invoice' && invoice.issue.paperStaged && files.awaitingInvoicePublication(ref)) {
      // The ordinary invoice read or startup owns publication and the Billing flag. This refusal writes neither.
      throw new OperationFailure('paper_not_saved',
        'The invoice is recorded and its kept PDF is awaiting publication. Read the invoice again, then retry the waiver.',
        { invoiceId: invoice.invoiceId });
    }
    const file = files.read(ref.sha256);
    const preview = files.readPreview(ref);
    if (file.layout.name !== name || preview.layout.name !== name || preview.mark === 'VOID') {
      throw new OperationFailure('waiver_source_damaged', 'A source PDF does not match the selected issuance.');
    }
    if (name === 'draw-packet') logo = preview.letterhead.logo;
  }
  return { selection, face, packet, logo, job: readJobOrThrow(context.store, from.jobId) };
}

function factsFrom(context: OperationContext, input: Record<string, unknown>, cents: number): ProgressWaiverFacts {
  if (input.confirmedPaid !== true) throw new OperationFailure('waiver_payment_unconfirmed', 'Confirm the full payment for this invoice has arrived.');
  if (input.amountCents !== cents) throw new OperationFailure('waiver_full_payment_required',
    'The received amount must equal this one invoice in full. Partial, combined and different payments cannot be used.', { invoiceCents: cents });
  function confirmed(key: string) {
    const value = (input[key] as string).trim();
    if (!value || !new RegExp(singleLine).test(value)) invalid(key, 'enter a single confirmed value');
    return value;
  }
  const { throughDate, executionDate } = input as { throughDate: string; executionDate: string };
  if (throughDate > executionDate) invalid('throughDate', 'must be on or before the execution date');
  if (executionDate > context.today()) invalid('executionDate', 'cannot be in the future');
  const signerTitle = (input.signerTitle as string).trim();
  if (signerTitle && !new RegExp(singleLine).test(signerTitle)) invalid('signerTitle', 'must be a single line');
  return { amountCents: cents, payer: confirmed('payer'), propertyOwner: confirmed('propertyOwner'), throughDate, executionDate,
    claimant: confirmed('claimant'), signer: confirmed('signer'), signerTitle, projectName: confirmed('projectName'), projectAddress: confirmed('projectAddress') };
}

function receiptFrom(context: OperationContext, jobId: string, input: Record<string, unknown>) {
  const documentId = input.receiptDocumentId as string | undefined;
  const sha256 = input.receiptSha256 as string | undefined;
  if (!documentId && !sha256) return undefined;
  if (!documentId || !sha256) invalid('receiptDocumentId', 'provide both the saved job document ID and its SHA-256');
  const found = verifiedDocument(context.store, jobId, documentId);
  if (!found.onLatestRevision || found.document.sha256 !== sha256) {
    throw new OperationFailure('waiver_receipt_changed', 'The optional receipt is no longer the selected saved file on this job.');
  }
  return { documentId, sha256 };
}

// The paper store checks this neutral locator along with its bytes. Its preview metadata contains no wording or field values.
function custodyPreview(binding: Omit<KeptProgressWaiver, 'paper'>): PaperDescription {
  return {
    layout: progressWaiverLayout, page: { size: 'letter', direction: 'upright' },
    letterhead: { name: '', address: '', phone: '', email: '' }, title: 'Unconditional Progress Waiver',
    shortName: 'Progress waiver', subject: createHash('sha256').update(JSON.stringify(binding)).digest('hex'), blocks: [],
  };
}

type Render = (facts: ProgressWaiverFacts, slots: Slots, business: BusinessLetterhead, invoiceNumber: string, drawNumber: number,
  bindingDigest: string, madeAt: string, logo?: PaperLogo) => Buffer;

export function finishProgressWaiver(directory: string, record: KeptProgressWaiver): PaperFile {
  const files = paperStore(directory);
  const { paper, ...binding } = record;
  // A Billing record authorizes publishing a complete stage; a refused Billing write leaves it uncommitted.
  try { files.publishInvoice(paper); }
  catch (error) {
    if (isSharingError(error)) throw new OperationFailure('paper_not_saved', 'The waiver is kept. Its PDF is still in use. Retry the download.');
    throw error;
  }
  const file = files.read(paper.sha256);
  const preview = files.readPreview(paper);
  if (file.layout.name !== progressWaiverLayout.name || file.layout.version !== progressWaiverLayout.version ||
      preview.subject !== custodyPreview(binding).subject) {
    throw new OperationFailure('paper_file_damaged', 'The kept PDF does not match its progress-waiver confirmation.');
  }
  return file;
}

export function progressWaiverOperations(render: Render): OperationDefinition[] {
  return [{
    name: keepName, tool: 'paper_keep_progress_waiver', title: 'Keep a standalone progress waiver',
    description: 'Keep one immutable unconditional progress waiver after affirmative owner confirmation of full payment for one kept issued progress Draw invoice. Issue alone is not payment. An existing saved job attachment may be referenced.',
    access: 'write', revisioned: true, idempotent: true, destructive: false,
    subject: 'issued invoice', app: 'Draws → Invoice → Progress waiver… → Keep waiver', appRoutes: [],
    input: {
      properties: { ...selectionFields, requestId: requestIdField, ...confirmationFields,
        receiptDocumentId: id('Optional ID of an existing attachment on this job.'),
        receiptSha256: hash('SHA-256 of that optional saved job attachment.'),
      },
      required: ['jobId', 'baseRevision', 'requestId', ...Object.keys(selectionFields).filter((key) => key !== 'jobId' && key !== 'baseRevision'),
        ...Object.keys(confirmationFields)],
    },
    run(context, input) {
      requireOwner(context);
      const invoiceId = input.invoiceId as string;
      const requestId = input.requestId as string;
      const at = context.now();
      const billing = billingStoreFor(context.store);
      try {
        const applied = billing.write({ requestId, contentHash: requestHash(keepName, input, context.actor),
          meta: { actor: context.actor, at, operation: keepName } }, (database) => {
          const invoice = invoiceFor(database.invoices, invoiceId);
          if (invoice.progressWaiver) throw new OperationFailure('waiver_already_kept', 'This invoice already has a kept progress waiver.');
          const { selection, face, packet, logo } = source(context, invoice);
          if (Object.entries(selection).some(([key, value]) => input[key] !== value)) changed();
          const facts = factsFrom(context, input, face.totalCents);
          const receipt = receiptFrom(context, selection.jobId, input);
          const wording = billing.wording.read(at).papers[paperId];
          if (!wording) throw new OperationFailure('wording_not_loaded', 'Approved unconditional progress wording is not loaded.', { paper: paperId });
          if (wording.sample) throw new OperationFailure('wording_is_sample', 'Sample wording cannot be used to keep a progress waiver.', { paper: paperId });
          if (input.wordingSha256 !== wording.sha256) changed();
          const binding = { selection, facts, wordingSha256: wording.sha256, ...(receipt ? { receipt } : {}) };
          const preview = custodyPreview(binding);
          // Use the frozen Draw's masthead only for the same expressly confirmed claimant.
          const matchingCompany = face.seller.name.trim() === facts.claimant;
          const letterhead = matchingCompany ? face.seller : { name: facts.claimant, address: '', phone: '', email: '' };
          const bytes = render(facts, wording.slots, letterhead, face.number, packet.drawNumber,
            preview.subject, packet.issuedAt, matchingCompany ? logo : undefined);
          const files = paperStore(context.store.directory);
          let saved;
          try {
            saved = files.keep(bytes, { fileName: 'Progress-waiver-' + face.number + '.pdf', layout: progressWaiverLayout, madeAt: at, preview }, 'invoice');
          } catch (error) {
            if (isSharingError(error)) throw new OperationFailure('paper_not_saved', 'The waiver PDF is in use. Retry the same waiver confirmation.');
            throw error;
          }
          const record: KeptProgressWaiver = { ...binding, paper: { sha256: saved.sha256, previewSha256: previewDigest(preview) } };
          files.verifyStagedInvoice(record.paper);
          invoice.progressWaiver = record;
          invoice.revision += 1;
          return { subject: 'invoice:' + invoiceId, revision: invoice.revision, data: { invoiceId, paper: record.paper } };
        });
        if (applied.status === 'rejected') throw new OperationFailure('request_id_reused', 'This request ID already belongs to a different request.');
        return applied;
      } catch (error) {
        if ((error as { billingSaveHeld?: unknown } | null)?.billingSaveHeld === true) {
          throw new OperationFailure('billing_save_busy', 'Billing is in use. Retry the same waiver confirmation.');
        }
        throw error;
      }
    },
  }, {
    name: 'paper.progress_waiver', tool: 'paper_progress_waiver', title: 'Read a standalone progress waiver',
    description: 'Read the immutable kept waiver by invoice ID. With offer true, get the saved selection and confirmation fields before a waiver is kept. The offer contains no wording.',
    access: 'read', revisioned: false, idempotent: true, destructive: false,
    subject: 'issued invoice', app: 'Draws → Invoice → Progress waiver… → Download waiver', appRoutes: [],
    input: { properties: { invoiceId: invoiceIdField, offer: { type: 'boolean', description: 'Read confirmation facts or kept status without PDF bytes.' } },
      required: ['invoiceId'] },
    run(context, { invoiceId, offer }) {
      requireOwner(context);
      const billing = billingStoreFor(context.store);
      const database = billing.read();
      const invoice = invoiceFor(database.invoices, invoiceId as string);
      if (invoice.progressWaiver) {
        const file = finishProgressWaiver(context.store.directory, invoice.progressWaiver);
        return offer ? { kept: true, sha256: file.sha256 } : file;
      }
      if (!offer) throw new OperationFailure('paper_not_kept', 'This invoice has no kept progress waiver.');
      const { selection, face, job } = source(context, invoice);
      const wording = billing.wording.read(context.now()).papers[paperId];
      const { signerName, signerTitle } = database.settings.business;
      return {
        selection, invoiceNumber: face.number, amountCents: face.totalCents,
        wording: { status: !wording ? 'missing' : wording.sample ? 'sample' : 'ready', sha256: wording?.sha256 ?? null },
        defaults: { claimant: face.seller.name, signer: signerName, signerTitle, projectAddress: face.job?.siteLabel ?? '' },
        receipts: job.snapshot.documents.map(({ id, name, sha256 }) => ({ id, name, sha256 })),
      } satisfies ProgressWaiverOffer;
    },
  }];
}
