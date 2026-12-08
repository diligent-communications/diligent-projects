/**
 * The app's Draws transport: every Draws read and write goes through the shared operation catalog
 * (`POST /api/operations/<name>`), recorded as a person, so the screen hits the same rules, revision checks and
 * idempotent retries as an agent's `projects draws.<command>` or MCP `draws_<command>`.
 *
 * A lost or unreadable answer is `server_unreachable`: the screen keeps the change unconfirmed and offers a reload.
 */
import { billDocumentFromReadAnswer, operationRequestFor, readBillDocumentRequestFor, readChangeOrderDocumentRequestFor, reloadRequestFor, resultFromOperationAnswer, stateFromReadAnswer, type BillDocumentBytes, type CommandHandler, type ScreenState } from './client.ts';
import type { Customer } from '../billing/model.ts';
import { readBilling, type InvoiceRow, type Reprint, type SettingsView } from '../billing/http-transport.ts';
import type { EstimateDraft } from '../estimate/model.ts';
import type { Packet } from '../jobs/packet.ts';
import type { DrawBook, DrawPricing, EstimateLockEvent, HistoryTransfer } from './model.ts';
import { sha256HexBytes } from './packet.ts';
import { browserDrawsDraftStorage } from './draft-storage.ts';
import { adoptNewerServer, canRunOnline, localFromServer, type DrawsBase } from './offline-draft.ts';
import {
  classifyHostedResponse,
  classifyHostedResponseWithBody,
  readOptionalJsonBody,
  reportHostedSessionExpired,
  reportHostedSessionForbidden,
} from '../ui/hosted-session.ts';

const requestTimeoutMs = 60_000;

export type DrawsAnswer =
  | { ok: true; operation: string; result: unknown }
  | { ok: false; operation: string; error: { code: string; message: string; details?: Record<string, unknown> } };

export async function callDrawsOperation(name: string, input: Record<string, unknown>, fetcher: typeof fetch = (...args) => fetch(...args)): Promise<DrawsAnswer> {
  try {
    const response = await fetcher(`/api/operations/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input, actor: { kind: 'person' } }),
      redirect: 'manual',
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const preBody = classifyHostedResponse(response);
    if (preBody) {
      const body = await readOptionalJsonBody(response);
      const classified = classifyHostedResponseWithBody(response, body) ?? preBody;
      if (classified.kind === 'auth_required') {
        reportHostedSessionExpired(classified);
        return { ok: false, operation: name, error: { code: 'unauthorized', message: classified.message, details: { authSource: classified.source } } };
      }
      if (classified.kind === 'forbidden') {
        reportHostedSessionForbidden(classified);
        return { ok: false, operation: name, error: { code: classified.code, message: classified.message } };
      }
      return { ok: false, operation: name, error: { code: 'unexpected_redirect', message: classified.message } };
    }
    const answer = (await response.json()) as DrawsAnswer;
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') throw new Error('no operation answer');
    const postBody = classifyHostedResponseWithBody(response, answer as unknown as Record<string, unknown>);
    if (postBody?.kind === 'auth_misconfigured') {
      reportHostedSessionForbidden(postBody);
      return { ok: false, operation: name, error: { code: 'auth_not_configured', message: postBody.message } };
    }
    return answer;
  } catch {
    return { ok: false, operation: name, error: { code: 'server_unreachable', message: 'The local API did not answer. Nothing was confirmed as saved.' } };
  }
}

/** Where the job stands for Draws: accepted (with its book), still a Prospect, or not known because the API did not answer. */
export type DrawsStanding =
  | { kind: 'accepted'; state: DrawsBase; source: 'server' | 'device' }
  | { kind: 'prospect' }
  | { kind: 'unknown'; message: string; reason?: 'auth_required' | 'forbidden' | 'unreachable' };

export async function readDrawsStanding(jobId: string, fetcher?: typeof fetch, storage = browserDrawsDraftStorage()): Promise<DrawsStanding> {
  const request = reloadRequestFor(jobId);
  const answer = await callDrawsOperation(request.name, request.input, fetcher);
  const loaded = storage.load(jobId);
  if (answer.ok) {
    const state = stateFromReadAnswer(answer);
    if (state?.book.jobId === jobId && state.revision !== null) {
      const base = { book: state.book, revision: state.revision, invoices: state.invoices ?? {}, ownerItemDays: state.ownerItemDays };
      if (loaded.status !== 'loaded') storage.save(localFromServer(jobId, base));
      else if (canRunOnline(loaded.record)) {
        const next = adoptNewerServer(loaded.record, base);
        if (next !== loaded.record) storage.save(next);
      }
      return { kind: 'accepted', state: base, source: 'server' };
    }
    return { kind: 'unknown', message: 'The Draw book could not be read.' };
  }
  // The job exists but its estimate is not accepted, or the API has never seen the job: either way there are no Draws.
  if (answer.error.code === 'estimate_not_accepted' || answer.error.code === 'unknown_job') return { kind: 'prospect' };
  if ((answer.error.code === 'server_unreachable' || answer.error.code === 'unauthorized') && loaded.status === 'loaded') {
    return { kind: 'accepted', state: loaded.record.base, source: 'device' };
  }
  const reason = answer.error.code === 'unauthorized'
    ? 'auth_required'
    : answer.error.code === 'forbidden' || answer.error.code === 'foreign_origin' || answer.error.code === 'auth_not_configured'
      ? 'forbidden'
      : answer.error.code === 'server_unreachable'
        ? 'unreachable'
        : undefined;
  return { kind: 'unknown', message: answer.error.message, ...(reason ? { reason } : {}) };
}

/**
 * Accept the saved estimate. Omit terms on reacceptance so the operation uses
 * the pricing already recorded on the Draw book.
 */
export async function acceptEstimate(jobId: string, requestId: string, contingencyCents: number | null, estimateRevision: number, terms?: { pricing: DrawPricing; costPlusLineIds: readonly string[] }, fetcher?: typeof fetch): Promise<{ ok: true; book: DrawBook; revision: number } | { ok: false; code: string; message: string; lineId?: string }> {
  const input: Record<string, unknown> = { jobId, requestId, contingencyCents, estimateRevision };
  if (terms) {
    input.pricing = terms.pricing;
    if (terms.pricing === 'fixed_price' && terms.costPlusLineIds.length) input.costPlus = { lineIds: terms.costPlusLineIds };
  }
  const answer = await callDrawsOperation('estimate.accept', input, fetcher);
  if (!answer.ok) {
    const { code, message, details } = answer.error;
    return { ok: false, code, message, lineId: typeof details?.lineId === 'string' ? details.lineId : undefined };
  }
  const result = answer.result as { book: DrawBook; revision: number };
  return { ok: true, book: result.book, revision: result.revision };
}

export type AcceptanceEntry = { estimateRevision: number; packetDigest: string; acceptedAt: string };

export type EstimateLockStatus = {
  locked: boolean;
  billingHeld?: true;
  billingHold?: NonNullable<HistoryTransfer['billingHold']>;
  canSetOwnerItems?: boolean;
  canAdjustOwnerItems?: boolean;
  acceptedRevision: number | null;
  drawRevision: number | null;
  contingencyCents: number | null;
  history: EstimateLockEvent[];
  acceptedDraft: EstimateDraft | null;
  acceptedProjectCostCents?: number | null;
  packet: Packet | null;
  /** Every accepted packet, oldest first. Absent when the host does not report it. */
  acceptances?: AcceptanceEntry[];
  proposalPaper?: { sha256: string; previewSha256: string } | null;
  contractPaper?: { sha256: string; previewSha256: string } | null;
  contractProjectName?: string | null;
};

export async function readEstimateLock(jobId: string) {
  const answer = await callDrawsOperation('estimate.lock_status', { jobId });
  return answer.ok ? answer.result as EstimateLockStatus : null;
}

/** The Draws screen's server hooks: commands, reload and bill files, all through the catalog. */
export function drawsScreenHooks(jobId: string, fetcher?: typeof fetch) {
  const onCommand: CommandHandler = async (request) => {
    const { name, input } = operationRequestFor(jobId, request);
    return resultFromOperationAnswer(await callDrawsOperation(name, input, fetcher));
  };
  const onReload = async (): Promise<ScreenState | null> => {
    const request = reloadRequestFor(jobId);
    return stateFromReadAnswer(await callDrawsOperation(request.name, request.input, fetcher));
  };
  const onReadBillDocument = async (billId: string, expectedSha256: string | null): Promise<BillDocumentBytes | null> => {
    const request = readBillDocumentRequestFor(jobId, billId);
    return billDocumentFromReadAnswer(await callDrawsOperation(request.name, request.input, fetcher), sha256HexBytes, expectedSha256);
  };
  const onReadChangeOrderDocument = async (changeOrderId: string, expectedSha256: string): Promise<BillDocumentBytes | null> => {
    const request = readChangeOrderDocumentRequestFor(jobId, changeOrderId);
    return billDocumentFromReadAnswer(await callDrawsOperation(request.name, request.input, fetcher), sha256HexBytes, expectedSha256);
  };
  const onFinishInvoice = (drawId: string, invoiceId: string) =>
    callDrawsOperation('draws.finish_invoice', { jobId, drawId, invoiceId }, fetcher);
  return { onCommand, onReload, onReadBillDocument, onReadChangeOrderDocument, onFinishInvoice };
}

/** The Bill to choice at issue: Billing's customers, and the customer on the job's previous Draw invoice (the default). */
export type BillToChoice = { customers: Customer[]; defaultCustomerId: string | null };

export type DrawsBillingReads = {
  readBillTo: () => Promise<{ ok: true; value: BillToChoice } | { ok: false; message: string }>;
  readSettings: () => ReturnType<typeof readBilling<SettingsView>>;
  readInvoice: (invoiceId: string) => Promise<{ ok: true; value: Reprint } | { ok: false; message: string }>;
};

/** The customer billed on the job's latest Draw invoice that names a customer, or null. Rows come in number order. */
export function previousBillTo(rows: readonly Pick<InvoiceRow, 'kind' | 'customerId'>[]): string | null {
  const named = rows.filter((row) => row.kind === 'draw' && row.customerId);
  return named.at(-1)?.customerId ?? null;
}

/** The Billing reads for Bill to, draft waiver previews and frozen invoice reprints. */
export function drawsBillingReads(jobId: string, fetcher?: typeof fetch): DrawsBillingReads {
  return {
    async readBillTo() {
      const [customers, invoices] = await Promise.all([
        callDrawsOperation('billing.list_customers', {}, fetcher),
        callDrawsOperation('billing.list_invoices', { jobId, kind: 'draw' }, fetcher),
      ]);
      if (!customers.ok) return { ok: false, message: customers.error.message };
      if (!invoices.ok) return { ok: false, message: invoices.error.message };
      const list = (customers.result as { customers: Customer[] }).customers;
      const rows = (invoices.result as { invoices: InvoiceRow[] }).invoices;
      const previous = previousBillTo(rows);
      return { ok: true, value: { customers: list, defaultCustomerId: previous && list.some((item) => item.customerId === previous) ? previous : null } };
    },
    readSettings: () => readBilling<SettingsView>('get_settings', {}, fetcher),
    async readInvoice(invoiceId) {
      const answer = await callDrawsOperation('billing.reprint_invoice', { invoiceId }, fetcher);
      return answer.ok ? { ok: true, value: answer.result as Reprint } : { ok: false, message: answer.error.message };
    },
  };
}
