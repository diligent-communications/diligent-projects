/**
 * The Billing workflow: the invoice number series, customers and standalone invoices, registered in the shared
 * catalog by `operations.ts`.
 *
 * Draws pattern: each change is its own operation, checked online. Writes to an existing record (settings, a
 * customer, an invoice) take that record's own `baseRevision`; creates take a `requestId` only. Every write is keyed by
 * `requestId` plus the request hash, so a retry returns the first answer. Billing keeps its records in `billing.json`
 * beside the other stores (see `billingStoreFor`).
 *
 * The number is taken inside the same store write that freezes the invoice: a draft, a refused issue or a deleted
 * draft never uses one, and `nextNumber` only goes up, so a number is never reused. An issued invoice is frozen;
 * a wrong one is voided and a corrected one issued under a new number that points back to it.
 */
import { matchesInvoiceQuery } from '../src/billing/invoice-search.ts';
import { isBillingHeld } from '../src/draws/model.ts';
import { invoicePaper } from '../src/documents/invoice-paper.ts';
import { createHash } from 'node:crypto';
import { buildStandaloneFace, checkInvoiceIssueDate, emptyDraft, faceDigest, invoiceLineAmount, invoiceTotals, issueBlockers, putLine, removeLine, requireDraft, verifyFace } from '../src/billing/engine.ts';
import {
  BillingError,
  billingIdPattern,
  billingMessage,
  invoiceNumberText,
  limits,
  prefixPattern,
  type Business,
  type BillingSettings,
  type Customer,
  type Invoice,
  type InvoiceDraft,
  type InvoiceLine,
} from '../src/billing/model.ts';
import { OperationFailure, invalid, isCalendarDate, requestHash, requestIdField, type FieldSchema, type OperationContext, type OperationDefinition, type Workflow } from './catalog.ts';
import { allocateInvoiceNumber, billingStoreFor, settingsWithWording, storedSettings, type BillingChange, type BillingDatabase, type BillingStore, type StoredInvoice } from './billing-store.ts';
import { readBusinessLogo, storeBusinessLogo } from './billing-logo.ts';
import type { JobStore } from './job-store.ts';
import { drawsStoreFor, ownValue } from './draws-store.ts';
import { checkDrawInvoiceVoidable, finishPendingDrawInvoices } from './draw-invoices.ts';
import { finishInvoicePaper, keepDrawPaper, stageInvoicePaper } from './paper-operations.ts';
import { paperStore } from './paper-store.ts';

// ---------------------------------------------------------------------------------------------------------------
// Store

// The store opener lives beside the store, so the Draws workflow's invoice glue opens the same store (see draw-invoices.ts).
export { billingStoreFor };

// ---------------------------------------------------------------------------------------------------------------
// Refusals

export class BillingRefusal extends OperationFailure {
  constructor(code: string, message = billingMessage(code), details?: Record<string, unknown>) {
    super(code, message, details);
  }
}

/** Billing codes with their own status. Every other Billing rule refusal (tax missing, empty, prefix...) is 422. */
const billingRefusals: Record<string, number> = {
  unknown_customer: 404,
  unknown_invoice: 404,
  unknown_line: 404,
  customer_exists: 409,
  invoice_exists: 409,
  invoice_not_draft: 409,
  invoice_already_issued: 409,
  invoice_not_issued: 409,
  invoice_already_void: 409,
  invoice_not_void: 409,
  invoice_already_replaced: 409,
  draw_invoice_not_replaceable: 409,
  later_draw_issued: 409,
  invoice_number_taken: 409,
  invoice_face_mismatch: 503,
  draw_invoice_not_saved: 503,
  paper_file_damaged: 503,
  paper_not_saved: 503,
  invoice_text_unsupported: 422,
  logo_not_set: 404,
  logo_digest_mismatch: 503,
  billing_save_busy: 423,
  logo_save_busy: 423,
};

const logoSaveBusyMessage = 'The logo could not be saved because its file is in use by another program. Nothing was saved. Try again.';

const billingSaveBusyMessage = 'The change could not be saved because the Billing file is in use by another program. Nothing was saved. Try again.';

function refusal(error: unknown): never {
  if (error instanceof BillingError) {
    throw new BillingRefusal(error.code, billingMessage(error.code), Object.keys(error.details).length > 0 ? error.details : undefined);
  }
  throw error;
}

function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    return refusal(error);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Input fields

const id = (description: string, nullable = false): FieldSchema => ({ type: 'string', pattern: billingIdPattern.source, description, ...(nullable ? { nullable } : {}) });
const text = (description: string, maxLength: number, minLength = 0): FieldSchema => ({ type: 'string', minLength, maxLength, description });

const customerIdField = id('Customer ID, such as cus-1.');
const invoiceIdField = id('Invoice ID, such as inv-1.');
const recordRevision = (record: string): FieldSchema => ({
  type: 'integer',
  minimum: 1,
  description: `Saved revision of the ${record} this change is based on. A write against an older revision is refused with stale_base_revision and changes nothing.`,
});
const invoiceRevisionField = recordRevision('invoice (from billing.get_invoice)');

function strictObject(value: unknown, field: string, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field, 'must be an object');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!allowed.includes(key)) invalid(`${field}.${key}`, 'is not a field of this object');
  return record;
}

function optionalText(record: Record<string, unknown>, field: string, key: string, maxLength: number): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${field}.${key}`, 'must be a string');
  if (value.length > maxLength) invalid(`${field}.${key}`, `must be at most ${maxLength} characters`);
  return value;
}

function requiredName(value: unknown, field: string): string {
  if (typeof value !== 'string') invalid(field, 'must be a string');
  const name = value.trim();
  if (name.length === 0) invalid(field, 'must not be blank');
  if (name.length > limits.customerName) invalid(field, `must be at most ${limits.customerName} characters`);
  return name;
}

// ---------------------------------------------------------------------------------------------------------------
// Records

/** A short ID derived from the request ID, so a retry of the same create gets the same ID. */
function derivedId(prefix: string, requestId: string) {
  return `${prefix}-${createHash('sha256').update(requestId).digest('hex').slice(0, 16)}`;
}

function findInvoice(database: BillingDatabase, invoiceId: string): StoredInvoice {
  const invoice = ownValue(database.invoices, invoiceId);
  if (!invoice) throw new BillingRefusal('unknown_invoice', `No invoice has the ID ${invoiceId}.`, { invoiceId });
  return invoice;
}

function findCustomer(database: BillingDatabase, customerId: string): Customer {
  const customer = ownValue(database.customers, customerId);
  if (!customer) throw new BillingRefusal('unknown_customer', `No customer has the ID ${customerId}.`, { customerId });
  return customer;
}

function requireJob(jobs: JobStore, jobId: string) {
  const job = jobs.readJob(jobId);
  if (!job) throw new BillingRefusal('unknown_job', `No job has the ID ${jobId}.`, { jobId });
  return job;
}

function checkBase(subject: string, current: number, base: unknown) {
  if (base !== current) {
    throw new BillingRefusal(
      'stale_base_revision',
      `This ${subject} is at saved revision ${current}, not ${String(base)}. Nothing was saved. Read it again and apply the change to the current revision.`,
      { baseRevision: base, serverRevision: current },
    );
  }
}

/** An invoice with its totals, issue blockers (drafts) and the numbers of the invoices it links to. */
function invoiceView(database: BillingDatabase, invoice: StoredInvoice) {
  const replaces = invoice.replacesInvoiceId ? ownValue(database.invoices, invoice.replacesInvoiceId) : undefined;
  const replacedBy = invoice.replacedByInvoiceId ? ownValue(database.invoices, invoice.replacedByInvoiceId) : undefined;
  const hasKeptPaper = (invoice.kind === 'standalone' || invoice.kind === 'draw') && Boolean(invoice.issue?.paper || invoice.issue?.invoiceLayout);
  const paperSha256 = hasKeptPaper ? (invoice.status === 'void' ? invoice.void?.paper?.sha256 : invoice.issue?.paper?.sha256) : undefined;
  return {
    invoice,
    numberText: invoice.number ?? 'Assigned when issued',
    totals: invoice.issue ? totalsOfFace(invoice) : invoiceTotals(invoice.draft),
    blockers: invoice.status === 'draft' ? issueBlockers(invoice.draft) : [],
    replacesNumber: replaces?.number ?? null,
    replacedByNumber: replacedBy?.number ?? null,
    ...(hasKeptPaper ? { paperView: 'kept' as const } : {}),
    ...(paperSha256 ? { paperSha256 } : {}),
  };
}

function totalsOfFace(invoice: Invoice) {
  const face = invoice.issue!.face;
  return { subtotalCents: face.subtotalCents, taxRateBps: face.taxRateBps, taxCents: face.taxCents, totalCents: face.totalCents };
}

function settingsView(settings: BillingSettings) {
  return { ...settings, nextNumberText: invoiceNumberText(settings.prefix, settings.nextNumber) };
}

// ---------------------------------------------------------------------------------------------------------------
// Writes

type WriteRun = (database: BillingDatabase, input: Record<string, unknown>, context: OperationContext) => BillingChange;

function write(context: OperationContext, name: string, input: Record<string, unknown>, change: WriteRun) {
  const store = billingStoreFor(context.store);
  const request = { requestId: input.requestId as string, contentHash: requestHash(name, input, context.actor), meta: { actor: context.actor, operation: name, at: context.now() } };
  if (name === 'billing.issue_invoice' && !ownValue(store.read().requests, request.requestId)) {
    finishPendingDrawInvoices(store, drawsStoreFor(context.store), request.meta.at);
  }
  if (name === 'billing.void_invoice') {
    const invoice = ownValue(store.read().invoices, input.invoiceId as string);
    // The issued PDF is finished before a void can be prepared from it. If that is refused (the stage, or billing.json
    // while attaching the PDF or recording it as finished, is still held by another program) nothing is voided and no
    // receipt is recorded, so the same request can be sent again. The committed invoice, its kept PDF and the ledger are unchanged;
    // the original refusal stays as the cause.
    if (invoice?.status === 'issued') {
      try {
        finishInvoicePaper(store, invoice);
      } catch (error) {
        if (!(error instanceof OperationFailure) || error.code !== 'paper_not_saved') throw error;
        const ledgerHeld = (error.cause as { billingSaveHeld?: unknown } | undefined)?.billingSaveHeld === true;
        // Without a kept reference, the held ledger save was the one attaching the restaged PDF, not its finished status.
        const message = !ledgerHeld
          ? 'The invoice was not voided. Its issued PDF could not be finished first. Try the same void again shortly.'
          : invoice.issue?.paper
            ? 'The invoice was not voided. Its issued PDF is saved, but its finished status could not be recorded because another program is still using the Billing file. Try the same void again shortly.'
            : 'The invoice was not voided. Its issued PDF could not be attached because another program is still using the Billing file. Try the same void again shortly.';
        throw Object.assign(
          new BillingRefusal('paper_not_saved', message, error.details),
          { cause: error },
        );
      }
    }
  }
  let applied: ReturnType<typeof store.write>;
  try {
    applied = store.write(request, (database) => guarded(() => change(database, input, context)));
  } catch (error) {
    // Only this direct ledger save: Windows still held billing.json after the store's bounded retry. Nothing was
    // committed and no receipt was recorded, so the same request can be sent again. The rename error stays as the cause.
    if ((error as { billingSaveHeld?: unknown } | null)?.billingSaveHeld === true) {
      throw Object.assign(new BillingRefusal('billing_save_busy', billingSaveBusyMessage), { cause: error });
    }
    throw error;
  }
  if (applied.status === 'rejected') throw new BillingRefusal('request_id_reused', 'This requestId was already used for a different request. Nothing was saved.', { requestId: input.requestId });
  if (name === 'billing.issue_invoice' || name === 'billing.void_invoice') {
    // A committed issue or void owns its record even if publication must resume on a later read or startup.
    try {
      const invoice = ownValue(store.read().invoices, input.invoiceId as string);
      if (invoice) finishInvoicePaper(store, invoice);
    } catch {
      // The committed reference and verified staged bytes remain the durable recovery record.
    }
  }
  const entry = applied.entry;
  return {
    status: 'accepted',
    replayed: applied.replayed,
    requestId: applied.requestId,
    subject: applied.subject,
    revision: applied.revision,
    history: entry ? { revision: entry.revision, requestId: entry.requestId, actor: entry.actor, operation: entry.operation, at: entry.at } : null,
    data: name === 'billing.update_settings'
      ? settingsView(settingsWithWording(storedSettings(applied.data as Parameters<typeof storedSettings>[0]), store.wording.read(request.meta.at)))
      : applied.data,
  };
}

type Spec = {
  name: string;
  title: string;
  description: string;
  app: string;
  subject: string;
  properties: Record<string, FieldSchema>;
  required: string[];
};

function writeOperation(spec: Spec & { revisioned: boolean; destructive?: boolean }, run: WriteRun): OperationDefinition {
  return {
    name: spec.name,
    tool: spec.name.replace('.', '_'),
    title: spec.title,
    description: spec.description,
    access: 'write',
    revisioned: spec.revisioned,
    idempotent: true,
    destructive: spec.destructive ?? false,
    subject: spec.subject,
    app: spec.app,
    appRoutes: [],
    input: { properties: spec.properties, required: spec.required },
    run: (context, input) => write(context, spec.name, input, run),
  };
}

function readOperation(spec: Spec, read: (database: ReturnType<BillingStore['read']>, input: Record<string, unknown>, context: OperationContext) => unknown): OperationDefinition {
  return {
    name: spec.name,
    tool: spec.name.replace('.', '_'),
    title: spec.title,
    description: spec.description,
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: spec.subject,
    app: spec.app,
    appRoutes: [],
    input: { properties: spec.properties, required: spec.required },
    run: (context, input) => guarded(() => read(billingStoreFor(context.store).read(), input, context)),
  };
}

/** Edit a draft invoice: it must exist, still be a draft, and be at the base revision. */
function draftEdit(edit: (draft: InvoiceDraft, input: Record<string, unknown>, database: BillingDatabase, context: OperationContext) => InvoiceDraft): WriteRun {
  return (database, input, context) => {
    const invoice = findInvoice(database, input.invoiceId as string);
    requireDraft(invoice);
    checkBase('invoice', invoice.revision, input.baseRevision);
    invoice.draft = edit(invoice.draft, input, database, context);
    invoice.revision += 1;
    return { subject: `invoice:${invoice.invoiceId}`, revision: invoice.revision, data: invoiceView(database, invoice) };
  };
}

const businessFields = [
  'name', 'address', 'phone', 'email', 'website', 'signerName', 'signerTitle',
  'contractorRegistrationNumber', 'contractorRegistrationExpirationDate', 'contractorBondOrDepositCents',
] as const;
const customerFields = ['name', 'billingAddress', 'phone', 'email'] as const;
const invoiceChangeFields = ['customerId', 'jobId', 'taxRateBps', 'memo'] as const;
const lineFields = ['lineId', 'description', 'amountCents', 'quantityThousandths', 'unitPriceCents'] as const;

function checkedTaxRate(rate: unknown, field: string): number | null {
  if (rate === null) return null;
  if (typeof rate !== 'number' || !Number.isSafeInteger(rate) || rate < 0 || rate > 10000) {
    invalid(field, 'must be a whole number from 0 to 10000, or null');
  }
  return rate;
}

function checkedInvoiceLine(value: unknown, field: string): InvoiceLine {
  const line = strictObject(value, field, lineFields);
  if (typeof line.lineId !== 'string' || !billingIdPattern.test(line.lineId)) invalid(`${field}.lineId`, 'must be an ID: letters, digits, ".", "_" or "-"');
  if (typeof line.description !== 'string' || line.description.trim().length === 0) invalid(`${field}.description`, 'must not be blank');
  if (line.description.length > limits.lineDescription) invalid(`${field}.description`, `must be at most ${limits.lineDescription} characters`);
  const identity = { lineId: line.lineId, description: line.description.trim() };
  const { amountCents, quantityThousandths, unitPriceCents } = line;
  if (!Object.hasOwn(line, 'quantityThousandths') && !Object.hasOwn(line, 'unitPriceCents')) {
    if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents) || amountCents < 1) invalid(`${field}.amountCents`, 'must be whole cents, 1 or more');
    return { ...identity, amountCents };
  }
  if (typeof quantityThousandths !== 'number' || !Number.isSafeInteger(quantityThousandths) || quantityThousandths < 0) {
    invalid(`${field}.quantityThousandths`, 'must be a nonnegative safe whole number of thousandths when pricing by quantity');
  }
  if (typeof unitPriceCents !== 'number' || !Number.isSafeInteger(unitPriceCents) || unitPriceCents < 0) {
    invalid(`${field}.unitPriceCents`, 'must be a nonnegative safe whole number of cents when pricing by quantity');
  }
  const derivedCents = invoiceLineAmount(quantityThousandths, unitPriceCents);
  if (Object.hasOwn(line, 'amountCents') && amountCents !== derivedCents) {
    invalid(`${field}.amountCents`, 'must match the amount calculated from quantity and unit price');
  }
  return { ...identity, quantityThousandths, unitPriceCents, amountCents: derivedCents };
}

function readBusiness(value: unknown, current: Business): Business {
  const record = strictObject(value, 'business', businessFields);
  const business: Business = {
    ...current,
    name: optionalText(record, 'business', 'name', limits.businessName) ?? current.name,
    address: optionalText(record, 'business', 'address', limits.businessAddress) ?? current.address,
    phone: optionalText(record, 'business', 'phone', limits.phone) ?? current.phone,
    email: optionalText(record, 'business', 'email', limits.email) ?? current.email,
    website: optionalText(record, 'business', 'website', limits.businessWebsite) ?? current.website,
    signerName: optionalText(record, 'business', 'signerName', limits.businessSigner) ?? current.signerName,
    signerTitle: optionalText(record, 'business', 'signerTitle', limits.businessSigner) ?? current.signerTitle,
  };
  if (record.contractorRegistrationNumber === null) {
    business.contractorRegistrationNumber = null;
  } else {
    const number = optionalText(record, 'business', 'contractorRegistrationNumber', limits.contractorRegistrationNumber);
    if (number !== undefined) {
      if (!number.trim() || /[\u0000-\u001f\u007f]/.test(number)) {
        invalid('business.contractorRegistrationNumber', 'enter a registration number on one line, or use null to clear it');
      }
      business.contractorRegistrationNumber = number.trim();
    }
  }
  const expirationDate = record.contractorRegistrationExpirationDate;
  if (expirationDate !== undefined) {
    if (expirationDate !== null && (typeof expirationDate !== 'string' || !isCalendarDate(expirationDate))) {
      invalid('business.contractorRegistrationExpirationDate', 'enter a real date as YYYY-MM-DD, or use null to clear it');
    }
    business.contractorRegistrationExpirationDate = expirationDate;
  }
  const bondOrDepositCents = record.contractorBondOrDepositCents;
  if (bondOrDepositCents !== undefined) {
    if (bondOrDepositCents !== null && (typeof bondOrDepositCents !== 'number' || !Number.isSafeInteger(bondOrDepositCents) || bondOrDepositCents < 0)) {
      invalid('business.contractorBondOrDepositCents', 'enter a nonnegative whole amount in cents, or use null to clear it');
    }
    business.contractorBondOrDepositCents = bondOrDepositCents;
  }
  const signer = business.signerName.trim().toLowerCase();
  if ((Object.hasOwn(record, 'name') || Object.hasOwn(record, 'signerName')) && signer && signer === business.name.trim().toLowerCase()) {
    throw new BillingError('signer_must_be_person', { field: 'business.signerName' });
  }
  return business;
}

function rejectMovedFields(value: unknown, group: 'waivers' | 'contract', wording: string[]) {
  if (value === undefined) return;
  const record = strictObject(value, group, [...wording, 'signerName', 'signerTitle']);
  for (const key of wording) {
    if (Object.hasOwn(record, key)) {
      const field = `${group}.${key}`;
      throw new BillingRefusal('wording_moved', `Use documents.load_wording to load ${field}.`, { field });
    }
  }
  for (const key of ['signerName', 'signerTitle']) {
    if (Object.hasOwn(record, key)) {
      throw new BillingRefusal('signer_moved', 'Use business.signerName and business.signerTitle for the business signer.', { field: `${group}.${key}` });
    }
  }
}

const updateSettings = writeOperation(
  {
    name: 'billing.update_settings',
    title: 'Change Billing settings',
    description:
      'Change the invoice number prefix and next number, the business profile and signer, or the Washington Notice to Customer details. Use documents.load_wording for document text. Issued invoices keep what they printed.',
    app: 'Settings: Save settings',
    subject: 'Billing settings',
    revisioned: true,
    properties: {
      baseRevision: recordRevision('Billing settings (from billing.get_settings)'),
      requestId: requestIdField,
      prefix: { type: 'string', maxLength: 12, description: 'Invoice number prefix, such as INV-. Letters, digits and "-", up to 12 characters; may be empty.' },
      nextNumber: { type: 'integer', minimum: 1, description: 'The sequence the next issued invoice takes. It can only be raised, never lowered.' },
      business: {
        type: 'object',
        description: 'Business profile fields: name, address, phone, email, website, signerName, signerTitle. Washington notice fields: contractorRegistrationNumber (text), contractorRegistrationExpirationDate (YYYY-MM-DD), contractorBondOrDepositCents (nonnegative whole cents). Omitted fields keep their value. Send null to clear a notice field.',
      },
      waivers: { type: 'object', description: 'Legacy settings. Use business.signerName and business.signerTitle, or documents.load_wording for text.' },
      contract: { type: 'object', description: 'Legacy settings. Use business.signerName and business.signerTitle, or documents.load_wording for text.' },
    },
    required: ['baseRevision', 'requestId'],
  },
  (database, input) => {
    const { settings } = database;
    checkBase('Billing settings', settings.revision, input.baseRevision);
    if (input.prefix !== undefined && !prefixPattern.test(input.prefix as string)) throw new BillingError('prefix_invalid', { prefix: input.prefix });
    if (input.nextNumber !== undefined && (input.nextNumber as number) < settings.nextNumber) {
      throw new BillingError('next_number_too_low', { nextNumber: input.nextNumber, currentNextNumber: settings.nextNumber });
    }
    rejectMovedFields(input.waivers, 'waivers', ['progressText', 'finalText']);
    rejectMovedFields(input.contract, 'contract', ['text']);
    database.settings = {
      ...settings,
      revision: settings.revision + 1,
      prefix: (input.prefix as string | undefined) ?? settings.prefix,
      nextNumber: (input.nextNumber as number | undefined) ?? settings.nextNumber,
      business: input.business === undefined ? settings.business : readBusiness(input.business, settings.business),
    };
    return { subject: 'settings', revision: database.settings.revision, data: database.settings };
  },
);

const logoWriteFields = { baseRevision: recordRevision('Billing settings (from billing.get_settings)'), requestId: requestIdField };

const setLogo = writeOperation(
  {
    name: 'billing.set_logo', title: 'Set the business logo', description: 'Upload or replace the business logo (PNG or JPEG, 1 byte to 1 MB).',
    app: 'Settings → Business: Add… or Replace…', subject: 'Billing settings', revisioned: true,
    properties: {
      ...logoWriteFields,
      documentBase64: { type: 'string', description: 'The PNG or JPEG bytes, encoded as base64.' },
      document: { type: 'object', description: 'Logo metadata: { fileName, mediaType }.' },
    },
    required: ['baseRevision', 'requestId', 'documentBase64', 'document'],
  },
  (database, input, context) => {
    const settings = database.settings;
    checkBase('Billing settings', settings.revision, input.baseRevision);
    try {
      settings.logo = storeBusinessLogo(context.store.directory, input.documentBase64 as string, input.document as Record<string, unknown>);
    } catch (error) {
      // Windows still held the staged logo after the bounded retry. Nothing was published or saved, so the same request
      // can be sent again. The rename error stays as the cause.
      if ((error as { logoSaveHeld?: unknown } | null)?.logoSaveHeld === true) {
        throw Object.assign(new BillingRefusal('logo_save_busy', logoSaveBusyMessage), { cause: error });
      }
      throw error;
    }
    settings.revision += 1;
    return { subject: 'settings', revision: settings.revision, data: { logo: settings.logo } };
  },
);

const removeLogo = writeOperation(
  {
    name: 'billing.remove_logo', title: 'Remove the business logo', description: 'Clear the current business logo and retain its stored bytes.',
    app: 'Settings → Business: Remove…', subject: 'Billing settings', revisioned: true, destructive: true,
    properties: logoWriteFields, required: ['baseRevision', 'requestId'],
  },
  ({ settings }, input) => {
    checkBase('Billing settings', settings.revision, input.baseRevision);
    settings.logo = null;
    settings.revision += 1;
    return { subject: 'settings', revision: settings.revision, data: { logo: null } };
  },
);

const readLogo = readOperation(
  {
    name: 'billing.read_logo', title: 'Read the current business logo', description: 'Read the logo facts and fingerprint-verified bytes as base64.',
    app: 'Settings → Business: Logo thumbnail', subject: 'Billing settings', properties: {}, required: [],
  },
  ({ settings }, _input, context) => {
    if (!settings.logo) throw new BillingRefusal('logo_not_set', 'No business logo is set.');
    return readBusinessLogo(context.store.directory, settings.logo);
  },
);

const customerProperties = {
  name: text('Customer name, 1 to 200 characters.', limits.customerName, 1),
  billingAddress: text('Billing address, free text up to 500 characters. Empty prints nothing.', limits.billingAddress),
  phone: text('Phone, up to 50 characters.', limits.phone),
  email: text('Email, up to 200 characters.', limits.email),
};

function addCustomer(database: BillingDatabase, input: Record<string, unknown>, nameField = 'name'): Customer {
  const customerId = (input.customerId as string | undefined) ?? derivedId('cus', input.requestId as string);
  if (ownValue(database.customers, customerId)) throw new BillingRefusal('customer_exists', `A customer with the ID ${customerId} already exists.`, { customerId });
  const customer: Customer = {
    customerId,
    revision: 1,
    name: requiredName(input.name, nameField),
    billingAddress: (input.billingAddress as string | undefined) ?? '',
    phone: (input.phone as string | undefined) ?? '',
    email: (input.email as string | undefined) ?? '',
  };
  database.customers[customerId] = customer;
  return customer;
}

const createCustomer = writeOperation(
  {
    name: 'billing.create_customer',
    title: 'Add a customer',
    description: 'Add a Billing customer: name (required), billing address, phone and email. Left out, the customer ID is derived from the requestId.',
    app: 'Customers: New customer in the header line',
    subject: 'customer',
    revisioned: false,
    properties: { requestId: requestIdField, customerId: customerIdField, ...customerProperties },
    required: ['requestId', 'name'],
  },
  (database, input) => {
    const customer = addCustomer(database, input);
    return { subject: `customer:${customer.customerId}`, revision: 1, data: { customer } };
  },
);

const createInvoiceCustomer = writeOperation(
  {
    name: 'billing.create_invoice_customer',
    title: 'Create and assign a draft invoice customer',
    description: 'Create a customer and assign it to the saved draft in one write. Replaying the same request returns both original records.',
    app: 'Invoice draft: New customer',
    subject: 'invoice',
    revisioned: true,
    properties: { invoiceId: invoiceIdField, baseRevision: invoiceRevisionField, requestId: requestIdField, ...customerProperties },
    required: ['invoiceId', 'baseRevision', 'requestId', 'name'],
  },
  (database, input) => {
    const invoice = findInvoice(database, input.invoiceId as string);
    requireDraft(invoice);
    checkBase('invoice', invoice.revision, input.baseRevision);
    const customer = addCustomer(database, input);
    invoice.draft.customerId = customer.customerId;
    invoice.revision += 1;
    return {
      subject: `invoice:${invoice.invoiceId}`, relatedSubject: `customer:${customer.customerId}`,
      revision: invoice.revision, data: { ...invoiceView(database, invoice), customer },
    };
  },
);

const updateCustomer = writeOperation(
  {
    name: 'billing.update_customer',
    title: 'Edit a customer',
    description: 'Change a customer\'s name, billing address, phone or email. Issued invoices keep the Bill To they printed.',
    app: "Customers: a customer's name opens it in the pane; Save customer",
    subject: 'customer',
    revisioned: true,
    properties: {
      customerId: customerIdField,
      baseRevision: recordRevision('customer (from billing.get_customer)'),
      requestId: requestIdField,
      changes: { type: 'object', description: 'Changed fields: { name?, billingAddress?, phone?, email? }. Omitted fields keep their value.' },
    },
    required: ['customerId', 'baseRevision', 'requestId', 'changes'],
  },
  (database, input) => {
    const customer = findCustomer(database, input.customerId as string);
    checkBase('customer', customer.revision, input.baseRevision);
    const changes = strictObject(input.changes, 'changes', customerFields);
    if (changes.name !== undefined) customer.name = requiredName(changes.name, 'changes.name');
    customer.billingAddress = optionalText(changes, 'changes', 'billingAddress', limits.billingAddress) ?? customer.billingAddress;
    customer.phone = optionalText(changes, 'changes', 'phone', limits.phone) ?? customer.phone;
    customer.email = optionalText(changes, 'changes', 'email', limits.email) ?? customer.email;
    customer.revision += 1;
    return { subject: `customer:${customer.customerId}`, revision: customer.revision, data: { customer } };
  },
);

const createInvoice = writeOperation(
  {
    name: 'billing.create_invoice',
    title: 'Start a standalone invoice',
    description:
      'Start a standalone draft invoice, optionally for a customer and with a job reference (a label only). Initial fields and any new customer are saved with the invoice at revision 1. With replacesInvoiceId it copies a voided standalone invoice instead. No number is used until issue.',
    app: 'Invoices: New invoice; a void invoice: Create corrected invoice',
    subject: 'invoice',
    revisioned: false,
    properties: {
      requestId: requestIdField,
      invoiceId: invoiceIdField,
      customerId: customerIdField,
      jobId: id('Optional job reference, such as SYN-JOB-1. It must be an existing job. It prints as a label; it sets no billing limit.'),
      replacesInvoiceId: id('A voided standalone invoice this draft corrects. Its content is copied; issuing links the two both ways.'),
      initial: { type: 'object', description: 'Optional { taxRateBps?, memo?, lines?, newCustomer? }. Tax is 0 to 10000 basis points or null (unchosen). Each line has a unique lineId, description, and either positive amountCents or both quantityThousandths and unitPriceCents (nonnegative, including zero). New customer has name, optional phone, email and billingAddress, and cannot be combined with customerId. Initial cannot be combined with replacesInvoiceId.' },
    },
    required: ['requestId'],
  },
  (database, input, context) => {
    const invoiceId = (input.invoiceId as string | undefined) ?? derivedId('inv', input.requestId as string);
    if (ownValue(database.invoices, invoiceId)) throw new BillingRefusal('invoice_exists', `An invoice with the ID ${invoiceId} already exists.`, { invoiceId });
    let draft = emptyDraft();
    let replacesInvoiceId: string | null = null;
    let customer: Customer | undefined;
    if (input.replacesInvoiceId !== undefined && input.initial !== undefined) invalid('initial', 'cannot be used when correcting a void invoice');
    const initial = input.initial === undefined ? undefined : strictObject(input.initial, 'initial', ['taxRateBps', 'memo', 'lines', 'newCustomer']);
    if (initial?.newCustomer !== undefined && input.customerId !== undefined) invalid('initial.newCustomer', 'cannot be used with customerId');
    if (input.replacesInvoiceId !== undefined) {
      const source = findInvoice(database, input.replacesInvoiceId as string);
      if (source.kind === 'draw') throw new BillingError('draw_invoice_not_replaceable', { invoiceId: source.invoiceId, number: source.number, source: source.source ?? null });
      if (source.status !== 'void') throw new BillingError('invoice_not_void', { invoiceId: source.invoiceId, status: source.status, kind: source.kind });
      const otherDraft = Object.values(database.invoices).find((item) => item.replacesInvoiceId === source.invoiceId);
      if (source.replacedByInvoiceId || otherDraft) {
        throw new BillingError('invoice_already_replaced', { invoiceId: source.invoiceId, replacedByInvoiceId: source.replacedByInvoiceId ?? otherDraft?.invoiceId });
      }
      draft = structuredClone(source.draft);
      replacesInvoiceId = source.invoiceId;
    }
    if (input.customerId !== undefined) draft.customerId = findCustomer(database, input.customerId as string).customerId;
    if (input.jobId !== undefined) {
      requireJob(context.store, input.jobId as string);
      draft.jobId = input.jobId as string;
    }
    if (initial) {
      if (initial.taxRateBps !== undefined) draft.taxRateBps = checkedTaxRate(initial.taxRateBps, 'initial.taxRateBps');
      draft.memo = optionalText(initial, 'initial', 'memo', limits.memo) ?? draft.memo;
      if (initial.lines !== undefined) {
        if (!Array.isArray(initial.lines)) invalid('initial.lines', 'must be a list');
        if (initial.lines.length > limits.lines) throw new BillingError('too_many_lines', { max: limits.lines });
        const ids = new Set<string>();
        draft.lines = initial.lines.map((value: unknown, index: number) => {
          const field = `initial.lines.${index}`;
          const line = checkedInvoiceLine(value, field);
          if (ids.has(line.lineId)) invalid(`${field}.lineId`, 'is already used by another initial line');
          ids.add(line.lineId);
          return line;
        });
      }
      if (initial.newCustomer !== undefined) {
        const field = 'initial.newCustomer';
        const fields = strictObject(initial.newCustomer, field, customerFields);
        customer = addCustomer(database, {
          requestId: input.requestId,
          name: fields.name,
          billingAddress: optionalText(fields, field, 'billingAddress', limits.billingAddress),
          phone: optionalText(fields, field, 'phone', limits.phone),
          email: optionalText(fields, field, 'email', limits.email),
        }, `${field}.name`);
        draft.customerId = customer.customerId;
      }
    }
    const invoice: Invoice = {
      invoiceId,
      kind: 'standalone',
      revision: 1,
      status: 'draft',
      draft,
      number: null,
      sequence: null,
      issue: null,
      void: null,
      replacesInvoiceId,
      replacedByInvoiceId: null,
    };
    database.invoices[invoiceId] = invoice;
    const view = invoiceView(database, invoice);
    return {
      subject: `invoice:${invoiceId}`,
      revision: 1,
      ...(customer ? { relatedSubject: `customer:${customer.customerId}` } : {}),
      data: customer ? { ...view, customer } : view,
    };
  },
);

const updateInvoice = writeOperation(
  {
    name: 'billing.update_invoice',
    title: 'Edit a draft invoice',
    description: 'Change a draft\'s customer, job reference, tax rate (basis points; 0 is a deliberate no-tax choice, null means not chosen and blocks issue) or memo. An issued or void invoice is refused with invoice_not_draft.',
    app: 'Invoice draft: Customer, Job, Tax rate %, Memo',
    subject: 'invoice',
    revisioned: true,
    properties: {
      invoiceId: invoiceIdField,
      baseRevision: invoiceRevisionField,
      requestId: requestIdField,
      changes: { type: 'object', description: 'Changed fields: { customerId? (or null), jobId? (or null), taxRateBps? (0 to 10000, or null), memo? (up to 1000 characters) }.' },
    },
    required: ['invoiceId', 'baseRevision', 'requestId', 'changes'],
  },
  draftEdit((draft, input, database, context) => {
    const changes = strictObject(input.changes, 'changes', invoiceChangeFields);
    const next = { ...draft };
    if (changes.customerId !== undefined) {
      if (changes.customerId === null) next.customerId = null;
      else if (typeof changes.customerId !== 'string') invalid('changes.customerId', 'must be a customer ID or null');
      else next.customerId = findCustomer(database, changes.customerId).customerId;
    }
    if (changes.jobId !== undefined) {
      if (changes.jobId === null) next.jobId = null;
      else if (typeof changes.jobId !== 'string' || !billingIdPattern.test(changes.jobId)) invalid('changes.jobId', 'must be a job ID or null');
      else {
        requireJob(context.store, changes.jobId);
        next.jobId = changes.jobId;
      }
    }
    if (changes.taxRateBps !== undefined) next.taxRateBps = checkedTaxRate(changes.taxRateBps, 'changes.taxRateBps');
    if (changes.memo !== undefined) next.memo = optionalText(changes, 'changes', 'memo', limits.memo) as string;
    return next;
  }),
);

const putInvoiceLine = writeOperation(
  {
    name: 'billing.put_invoice_line',
    title: 'Add or change an invoice line',
    description: 'Add a line to a draft invoice, or replace the line with the same lineId. Supply an amount in cents or a quantity and unit price. Priced lines extend to cents with one half-up rounding.',
    app: "Invoice draft: Description, Qty, Unit price and Amount, and the add row's Add line",
    subject: 'invoice',
    revisioned: true,
    properties: {
      invoiceId: invoiceIdField,
      baseRevision: invoiceRevisionField,
      requestId: requestIdField,
      line: { type: 'object', description: 'The line: { lineId, description (1 to 300 characters), amountCents (safe whole cents, 1 or more) } or { lineId, description, quantityThousandths, unitPriceCents } (both nonnegative safe integers, including zero). With the pair, any supplied amountCents must match the derived cents.' },
    },
    required: ['invoiceId', 'baseRevision', 'requestId', 'line'],
  },
  draftEdit((draft, input) => putLine(draft, checkedInvoiceLine(input.line, 'line'))),
);

const removeInvoiceLine = writeOperation(
  {
    name: 'billing.remove_invoice_line',
    title: 'Remove an invoice line',
    description: 'Remove a line from a draft invoice.',
    app: 'Invoice draft: Remove on a line',
    subject: 'invoice',
    revisioned: true,
    destructive: true,
    properties: { invoiceId: invoiceIdField, baseRevision: invoiceRevisionField, requestId: requestIdField, lineId: id('The line to remove.') },
    required: ['invoiceId', 'baseRevision', 'requestId', 'lineId'],
  },
  draftEdit((draft, input) => removeLine(draft, input.lineId as string)),
);

const removeInvoice = writeOperation(
  {
    name: 'billing.remove_invoice',
    title: 'Delete a draft invoice',
    description: 'Delete a draft invoice. It never had a number, so none is lost. An issued or void invoice cannot be deleted (invoice_not_draft).',
    app: 'Invoice draft: Delete draft… in the header line, then Delete draft',
    subject: 'invoice',
    revisioned: true,
    destructive: true,
    properties: { invoiceId: invoiceIdField, baseRevision: invoiceRevisionField, requestId: requestIdField },
    required: ['invoiceId', 'baseRevision', 'requestId'],
  },
  (database, input) => {
    const invoice = findInvoice(database, input.invoiceId as string);
    requireDraft(invoice);
    checkBase('invoice', invoice.revision, input.baseRevision);
    delete database.invoices[invoice.invoiceId];
    return { subject: `invoice:${invoice.invoiceId}`, revision: invoice.revision + 1, data: { invoiceId: invoice.invoiceId, removed: true } };
  },
);

const issueInvoice = writeOperation(
  {
    name: 'billing.issue_invoice',
    title: 'Issue a standalone invoice',
    description:
      'Issue a draft: check it (customer_required, invoice_empty, tax_rate_missing), take the next number in the series, and freeze its face with a digest. A retry with the same requestId returns the same number; a new issue of an issued invoice is refused with invoice_already_issued.',
    app: 'Invoice draft: Issue invoice… in the header line, then Confirm',
    subject: 'invoice',
    revisioned: true,
    properties: {
      invoiceId: invoiceIdField,
      baseRevision: invoiceRevisionField,
      requestId: requestIdField,
      issueDate: { type: 'string', format: 'date', description: 'Issue date printed on the invoice (YYYY-MM-DD), within one day of the moment of issue. Left out, it is the server\'s local day.' },
    },
    required: ['invoiceId', 'baseRevision', 'requestId'],
  },
  (database, input, context) => {
    const invoice = findInvoice(database, input.invoiceId as string);
    if (invoice.status === 'issued') throw new BillingError('invoice_already_issued', { invoiceId: invoice.invoiceId, number: invoice.number });
    requireDraft(invoice);
    checkBase('invoice', invoice.revision, input.baseRevision);
    const { draft } = invoice;
    // A job whose Draw history was carried with its contract and funding basis unsettled takes no new invoice either.
    const heldBook = draft.jobId ? drawsStoreFor(context.store).read(draft.jobId)?.book : undefined;
    if (heldBook && isBillingHeld(heldBook)) {
      throw new BillingError('carried_billing_held', { jobId: draft.jobId });
    }
    const blockers = issueBlockers(draft);
    if (blockers.length > 0) throw new BillingError(blockers[0]!, { blockers });
    const customer = findCustomer(database, draft.customerId as string);
    const job = draft.jobId ? { jobId: draft.jobId, siteLabel: requireJob(context.store, draft.jobId).snapshot.siteLabel } : null;
    const issuedAt = context.now();
    const issueDate = checkInvoiceIssueDate((input.issueDate as string | undefined) ?? context.today(), issuedAt);
    let replaced: Invoice | null = null;
    if (invoice.replacesInvoiceId) {
      replaced = findInvoice(database, invoice.replacesInvoiceId);
      if (replaced.status !== 'void') throw new BillingError('invoice_not_void', { invoiceId: replaced.invoiceId });
      if (replaced.replacedByInvoiceId) throw new BillingError('invoice_already_replaced', { invoiceId: replaced.invoiceId, replacedByInvoiceId: replaced.replacedByInvoiceId });
    }
    // A refusal after this point saves nothing, so the number taken here is used only if the issue is saved.
    const { sequence, number } = allocateInvoiceNumber(database);
    const face = buildStandaloneFace({ number, issueDate, seller: database.settings.business, customer, job, draft, replacesNumber: replaced?.number ?? null });
    const paper = stageInvoicePaper(context.store.directory, invoicePaper(face), invoice.invoiceId, number, issuedAt);
    invoice.status = 'issued';
    invoice.number = number;
    invoice.sequence = sequence;
    invoice.issue = { issuedAt, issueDate, actor: context.actor, requestId: input.requestId as string, face, digest: faceDigest(face), invoiceLayout: 1, paper, paperStaged: true };
    invoice.revision += 1;
    if (replaced) {
      replaced.replacedByInvoiceId = invoice.invoiceId;
      replaced.revision += 1;
    }
    return { subject: `invoice:${invoice.invoiceId}`, revision: invoice.revision, data: invoiceView(database, invoice) };
  },
);

const voidInvoice = writeOperation(
  {
    name: 'billing.void_invoice',
    title: 'Void an issued invoice',
    description:
      'Mark an issued invoice void, with a reason. It stays on record, its number is never reused, and a reprint shows it void. This cannot be undone. Correct a standalone invoice with billing.create_invoice --replacesInvoiceId, then issue that. A Draw invoice can be voided only for the latest issued Draw of its job (otherwise later_draw_issued); then reopen the Draw with draws.reopen_draw, fix it and issue it again.',
    app: 'An issued invoice: Void invoice…, a reason, then Void invoice',
    subject: 'invoice',
    revisioned: true,
    destructive: true,
    properties: {
      invoiceId: invoiceIdField,
      baseRevision: invoiceRevisionField,
      requestId: requestIdField,
      reason: text('Why it is void, 1 to 300 characters.', limits.voidReason, 1),
    },
    required: ['invoiceId', 'baseRevision', 'requestId', 'reason'],
  },
  (database, input, context) => {
    const invoice = findInvoice(database, input.invoiceId as string);
    if (invoice.status === 'void') throw new BillingError('invoice_already_void', { invoiceId: invoice.invoiceId, number: invoice.number });
    if (invoice.status !== 'issued') throw new BillingError('invoice_not_issued', { invoiceId: invoice.invoiceId });
    checkBase('invoice', invoice.revision, input.baseRevision);
    // A Draw invoice can be voided only while its Draw is the job's latest issued Draw, so void then reopen unwinds in order.
    if (invoice.kind === 'draw') checkDrawInvoiceVoidable(drawsStoreFor(context.store), invoice);
    const reason = (input.reason as string).trim();
    if (!reason) invalid('reason', 'must not be blank');
    const voidedAt = context.now();
    const files = paperStore(context.store.directory);
    const originalPacket = invoice.packetPaper
      ? { paper: files.readPreview(invoice.packetPaper), fileName: files.read(invoice.packetPaper.sha256).fileName }
      : undefined;
    const originalInvoice = invoice.issue?.paper ? files.readPreview(invoice.issue.paper) : undefined;
    const paper = originalInvoice && stageInvoicePaper(
      context.store.directory,
      { ...originalInvoice, mark: 'VOID' },
      invoice.invoiceId,
      invoice.number!,
      voidedAt,
    );
    const packetPaper = originalPacket && keepDrawPaper(
      context.store.directory,
      { ...originalPacket.paper, mark: 'VOID' },
      invoice.invoiceId,
      originalPacket.fileName,
      voidedAt,
    );
    invoice.status = 'void';
    invoice.void = {
      voidedAt,
      actor: context.actor,
      requestId: input.requestId as string,
      reason,
      ...(packetPaper ? { packetPaper } : {}),
      ...(paper ? { paper, paperStaged: true as const } : {}),
    };
    invoice.revision += 1;
    return { subject: `invoice:${invoice.invoiceId}`, revision: invoice.revision, data: invoiceView(database, invoice) };
  },
);

// ---------------------------------------------------------------------------------------------------------------
// Reads

const getSettings = readOperation(
  {
    name: 'billing.get_settings',
    title: 'Read Billing settings',
    description: 'Read the invoice number settings, business profile and logo facts, Washington Notice to Customer details, document wording and signer, and settings revision.',
    app: 'Settings',
    subject: 'Billing settings',
    properties: {},
    required: [],
  },
  ({ settings }) => settingsView(settings),
);

const listCustomers = readOperation(
  {
    name: 'billing.list_customers',
    title: 'List customers',
    description: 'List Billing customers by name, optionally filtered by text in the name, phone, email or address.',
    app: 'Customers; the Customer picker on a draft; the Bill to picker in Draws',
    subject: 'customer',
    properties: { query: { type: 'string', maxLength: 200, description: 'Search text. Empty lists every customer.' } },
    required: [],
  },
  (database, input) => {
    const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
    const customers = Object.values(database.customers).filter((customer) => !query || [customer.name, customer.phone, customer.email, customer.billingAddress].some((value) => value.toLowerCase().includes(query)));
    return { customers: customers.sort((a, b) => a.name.localeCompare(b.name) || a.customerId.localeCompare(b.customerId)) };
  },
);

const getCustomer = readOperation(
  { name: 'billing.get_customer', title: 'Read a customer', description: 'Read one customer and its revision.', app: "Customers: a customer's pane", subject: 'customer', properties: { customerId: customerIdField }, required: ['customerId'] },
  (database, input) => ({ customer: findCustomer(database, input.customerId as string) }),
);

const listInvoices = readOperation(
  {
    name: 'billing.list_invoices',
    title: 'List invoices',
    description: 'The invoice register, without faces: number, date, customer, job reference (and Draw number for a Draw invoice), total, status, and the invoices each replaces or is replaced by. Issued invoices first by number, then drafts.',
    app: 'Invoices; the Bill to default in Draws',
    subject: 'invoice',
    properties: {
      status: { type: 'string', enum: ['draft', 'issued', 'void'], description: 'Only invoices with this status.' },
      kind: { type: 'string', enum: ['standalone', 'draw'], description: 'Only invoices of this kind.' },
      customerId: customerIdField,
      jobId: id('Only invoices for this job reference.'),
      query: { type: 'string', description: 'Case-insensitive substring of the invoice number or displayed customer name.' },
    },
    required: [],
  },
  (database, input) => {
    const rows = Object.values(database.invoices)
      .filter((invoice) => input.status === undefined || invoice.status === input.status)
      .filter((invoice) => input.kind === undefined || invoice.kind === input.kind)
      .filter((invoice) => input.customerId === undefined || (invoice.issue?.face.billTo.customerId ?? invoice.draft.customerId) === input.customerId)
      .filter((invoice) => input.jobId === undefined || (invoice.issue ? invoice.issue.face.job?.jobId ?? null : invoice.draft.jobId) === input.jobId)
      .sort((a, b) => (a.sequence ?? Number.MAX_SAFE_INTEGER) - (b.sequence ?? Number.MAX_SAFE_INTEGER) || a.invoiceId.localeCompare(b.invoiceId))
      .map((invoice) => {
        const view = invoiceView(database, invoice);
        const face = invoice.issue?.face;
        const customerId = face?.billTo.customerId ?? invoice.draft.customerId;
        return {
          invoiceId: invoice.invoiceId,
          kind: invoice.kind,
          status: invoice.status,
          revision: invoice.revision,
          number: invoice.number,
          issueDate: invoice.issue?.issueDate ?? null,
          customerId,
          customerName: face?.billTo.name ?? (customerId ? ownValue(database.customers, customerId)?.name ?? null : null),
          jobId: face ? face.job?.jobId ?? null : invoice.draft.jobId,
          drawNumber: invoice.kind === 'draw' ? invoice.source?.drawNumber ?? face?.drawNumber ?? null : null,
          ...(face?.packet?.final ? { final: true } : {}),
          totalCents: view.totals.totalCents,
          replacesInvoiceId: invoice.replacesInvoiceId,
          replacesNumber: view.replacesNumber,
          replacedByInvoiceId: invoice.replacedByInvoiceId,
          replacedByNumber: view.replacedByNumber,
        };
      });
    const query = typeof input.query === 'string' ? input.query : '';
    return { invoices: rows.filter((row) => matchesInvoiceQuery(row, query)) };
  },
);

const getInvoice = readOperation(
  {
    name: 'billing.get_invoice',
    title: 'Read an invoice',
    description: 'Read one invoice record and its revision. A draft also has its totals (tax and total missing until a tax rate is chosen) and what blocks issue.',
    app: 'An invoice: Edit and Preview of a draft, the face of an issued or void invoice',
    subject: 'invoice',
    properties: { invoiceId: invoiceIdField },
    required: ['invoiceId'],
  },
  (database, input) => invoiceView(database, findInvoice(database, input.invoiceId as string)),
);

const reprintInvoice = readOperation(
  {
    name: 'billing.reprint_invoice',
    title: 'Reprint an invoice',
    description:
      'Return the frozen face of an issued or void invoice exactly as issued, checked against its digest, with its status, void details and the number that replaced it. Later customer or settings edits never reach it. A draft is refused with invoice_not_issued.',
    app: "An issued or void invoice: its face and Print; Draws: an issued Draw's Invoice",
    subject: 'invoice',
    properties: { invoiceId: invoiceIdField },
    required: ['invoiceId'],
  },
  (database, input) => {
    const invoice = findInvoice(database, input.invoiceId as string);
    if (!invoice.issue) throw new BillingError('invoice_not_issued', { invoiceId: invoice.invoiceId });
    if (!verifyFace(invoice.issue.face, invoice.issue.digest)) {
      throw new BillingRefusal('invoice_face_mismatch', 'The stored invoice face does not match its digest. It was not returned.', { invoiceId: invoice.invoiceId });
    }
    const view = invoiceView(database, invoice);
    return {
      invoiceId: invoice.invoiceId,
      number: invoice.number,
      status: invoice.status,
      face: invoice.issue.face,
      digest: invoice.issue.digest,
      issuedAt: invoice.issue.issuedAt,
      void: invoice.void,
      replacedByInvoiceId: invoice.replacedByInvoiceId,
      replacedByNumber: view.replacedByNumber,
      ...(invoice.packetPaper ? { packetKept: true } : {}),
    };
  },
);

const history = readOperation(
  {
    name: 'billing.history',
    title: 'Read Billing history',
    description: 'List every Billing write with its record, revision, request ID, operation, time and person or agent.',
    app: 'Agents only for now',
    subject: 'Billing',
    properties: {},
    required: [],
  },
  (database) => ({ history: database.history }),
);

export const billingOperations: readonly OperationDefinition[] = [
  getSettings,
  updateSettings,
  setLogo,
  removeLogo,
  readLogo,
  listCustomers,
  getCustomer,
  createCustomer,
  createInvoiceCustomer,
  updateCustomer,
  listInvoices,
  getInvoice,
  createInvoice,
  updateInvoice,
  putInvoiceLine,
  removeInvoiceLine,
  removeInvoice,
  issueInvoice,
  reprintInvoice,
  voidInvoice,
  history,
];

export const billingWorkflow: Workflow = { name: 'billing', operations: billingOperations, refusals: billingRefusals, defaultRefusalStatus: 422 };
