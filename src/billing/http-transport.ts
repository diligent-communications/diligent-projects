/**
 * The app's Billing transport. Every read and write goes through the shared operation catalog
 * (`POST /api/operations/billing.<name>`), recorded as a person, so the screens hit the same rules, revision checks
 * and idempotent retries as an agent's `projects billing.<name>` or MCP `billing_<name>`.
 *
 * Reads answer `ok` with the view, or `failed` with a message the screen shows next to Retry.
 * Writes answer `ok`, or one of three refusals the screens treat differently:
 * - `stale`: the record moved on (409 `stale_base_revision`); the screen offers a reload.
 * - `refused`: a rule said no; the screen shows the server's message next to the control.
 * - `unconfirmed`: no answer came back; nothing is known to be saved, and a retry reuses the same request ID.
 */
import type { BillingSettings, BusinessLogo, Customer, Invoice, InvoiceFace, InvoiceKind, InvoiceStatus, InvoiceTotals, VoidRecord } from './model.ts';
import type { DrawPaperFile } from '../documents/paper.ts';

const requestTimeoutMs = 60_000;

export type BillingAnswer =
  | { ok: true; operation: string; result: unknown }
  | { ok: false; operation: string; error: { code: string; message: string; details?: Record<string, unknown> } };

export type Fetcher = typeof fetch;

const unreachable = 'The local API did not answer. Nothing was confirmed as saved.';

export async function callBillingOperation(name: string, input: Record<string, unknown>, fetcher: Fetcher = (...args) => fetch(...args)): Promise<BillingAnswer> {
  return callOperation(`billing.${name}`, input, fetcher);
}

async function callOperation(operation: string, input: Record<string, unknown>, fetcher: Fetcher): Promise<BillingAnswer> {
  try {
    const response = await fetcher(`/api/operations/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input, actor: { kind: 'person' } }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const answer = (await response.json()) as BillingAnswer;
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') throw new Error('no operation answer');
    return answer;
  } catch {
    return { ok: false, operation, error: { code: 'server_unreachable', message: unreachable } };
  }
}

/** A dialog keeps these bytes and sends them again unchanged if a write's answer is lost. */
export async function sendStoredBillingWrite<T>(operation: string, body: string, fetcher: Fetcher = (...args) => fetch(...args)): Promise<WriteOutcome<T>> {
  try {
    const response = await fetcher(`/api/operations/billing.${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const answer = await response.json() as BillingAnswer;
    if (answer?.ok === true || (answer?.ok === false && typeof answer.error?.message === 'string')) {
      return writeOutcome<T>(answer);
    }
  } catch {
    // A connection failure, timeout or non-catalog reply leaves the saved result unknown.
  }
  return { ok: false, kind: 'unconfirmed', code: 'server_unreachable', details: {}, message: unreachable };
}

// ---------------------------------------------------------------------------------------------------------------
// Answer shapes (slice A)

export type InvoiceView = {
  invoice: Invoice;
  numberText: string;
  totals: InvoiceTotals;
  blockers: string[];
  replacesNumber: string | null;
  replacedByNumber: string | null;
  paperView?: 'kept';
  paperSha256?: string;
};

export type InvoiceRow = {
  invoiceId: string;
  kind: InvoiceKind;
  status: InvoiceStatus;
  revision: number;
  number: string | null;
  issueDate: string | null;
  customerId: string | null;
  customerName: string | null;
  jobId: string | null;
  /** The Draw number of a Draw invoice; null for a standalone invoice. */
  drawNumber: number | null;
  totalCents: number | null;
  replacesInvoiceId: string | null;
  replacesNumber: string | null;
  replacedByInvoiceId: string | null;
  replacedByNumber: string | null;
};

export type Reprint = {
  invoiceId: string;
  number: string;
  status: InvoiceStatus;
  face: InvoiceFace;
  digest: string;
  issuedAt: string;
  void: VoidRecord | null;
  replacedByInvoiceId: string | null;
  replacedByNumber: string | null;
  packetKept?: boolean;
};

export type SettingsView = BillingSettings & { nextNumberText: string };
export type LogoRead = { document: BusinessLogo; bytesBase64: string };

// ---------------------------------------------------------------------------------------------------------------
// Reads

export type ReadOutcome<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export function readOutcome<T>(answer: BillingAnswer): ReadOutcome<T> {
  if (answer.ok) return { ok: true, value: answer.result as T };
  return { ok: false, code: answer.error.code, message: answer.error.message };
}

export async function readBilling<T>(name: string, input: Record<string, unknown> = {}, fetcher?: Fetcher): Promise<ReadOutcome<T>> {
  return readOutcome<T>(await callBillingOperation(name, input, fetcher));
}

export async function readDocuments<T>(name: string, input: Record<string, unknown> = {}, fetcher: Fetcher = (...args) => fetch(...args)): Promise<ReadOutcome<T>> {
  return readOutcome<T>(await callOperation(`documents.${name}`, input, fetcher));
}

export async function readInvoicePaper(invoiceId: string, fetcher: Fetcher = (...args) => fetch(...args)): Promise<ReadOutcome<DrawPaperFile>> {
  return readOutcome<DrawPaperFile>(await callOperation('paper.invoice', { invoiceId, preview: true }, fetcher));
}

// ---------------------------------------------------------------------------------------------------------------
// Writes

export type WriteOutcome<T> =
  | { ok: true; data: T; revision: number; replayed: boolean }
  | { ok: false; kind: 'stale' | 'refused' | 'unconfirmed'; code: string; message: string; details: Record<string, unknown> };

/** Map a write answer to what the screen does with it. */
export function writeOutcome<T>(answer: BillingAnswer): WriteOutcome<T> {
  if (answer.ok) {
    const result = answer.result as { data: T; revision: number; replayed?: boolean };
    return { ok: true, data: result.data, revision: result.revision, replayed: result.replayed === true };
  }
  const { code, message, details = {} } = answer.error;
  const kind = code === 'stale_base_revision' ? 'stale' : code === 'server_unreachable' ? 'unconfirmed' : 'refused';
  return { ok: false, kind, code, message, details };
}

let counter = 0;

export function newRequestId(prefix = 'app'): string {
  counter += 1;
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}${random}`;
}

/**
 * Sends Billing writes. A write whose answer was lost keeps its request ID, so sending the same change again replays
 * the first one instead of applying it twice (an issue gets the same number). Any definite answer forgets it.
 */
export function createBillingWriter(fetcher?: Fetcher) {
  return createWriter('billing', fetcher);
}

export function createDocumentsWriter(fetcher?: Fetcher) {
  return createWriter('documents', fetcher);
}

function createWriter(workflow: 'billing' | 'documents', fetcher: Fetcher = (...args) => fetch(...args)) {
  const unconfirmed = new Map<string, string>();
  return async function send<T>(name: string, input: Record<string, unknown>): Promise<WriteOutcome<T>> {
    const key = `${name}:${JSON.stringify(input)}`;
    const requestId = unconfirmed.get(key) ?? newRequestId(name.replace(/_/g, '-'));
    const outcome = writeOutcome<T>(await callOperation(`${workflow}.${name}`, { ...input, requestId }, fetcher));
    // A held Billing save, logo publication or document wording file is a definite refusal that committed nothing; the
    // next equivalent try reuses its request ID.
    const heldSave = !outcome.ok && ((workflow === 'billing' && (outcome.code === 'billing_save_busy' || outcome.code === 'logo_save_busy'))
      || outcome.code === 'wording_save_busy');
    if (!outcome.ok && (outcome.kind === 'unconfirmed' || heldSave)) unconfirmed.set(key, requestId);
    else unconfirmed.delete(key);
    return outcome;
  };
}

export type BillingWriter = ReturnType<typeof createBillingWriter>;

export type { Customer };
