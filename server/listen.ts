import { createServer } from 'node:http';
import { createAppFiles } from './app-files.ts';
import { recoverAttachmentStages, type RecoveryResult } from './attachment-stage.ts';
import { committedPaperDigests } from './backup.ts';
import { recoverBillDocumentStages, type BillStageRecovery } from './bill-document-stage.ts';
import { recoverLogoStages, type LogoStageRecovery } from './billing-logo.ts';
import { billingStoreFor } from './billing-store.ts';
import { createContainerContractConverter } from './contract-converter-container.ts';
import { createLocalContractConverter } from './contract-converter-local.ts';
import { catchUpDrawInvoices } from './draw-invoices.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore } from './job-store.ts';
import {
  recoverBillingStages, recoverDeviceMailboxStages, recoverDrawsStages, recoverJobsStages, recoverScheduleStages, recoverThemeStages,
  recoverWordingStages, type JobsStageRecovery,
} from './jobs-stage.ts';
import { handleApi } from './local-api.ts';
import { listenerOptions } from './listen-options.ts';
import { catchUpInvoicePapers, catchUpProposalPapers } from './paper-operations.ts';
import { recoverPaperScratch, recoverPaperStages, type ScratchRecovery } from './paper-scratch.ts';
import { claimStore } from './store-owner.ts';

// With no arguments this is the default listener: port 5199 and data/ under the working folder. --port and --data name
// another loopback origin and its own store, and --web serves the built app on that origin (server/listen-options.ts).
const options = listenerOptions(process.argv.slice(2), process.cwd());
const origin = `http://127.0.0.1:${options.port}`;
const appFiles = options.webRoot ? createAppFiles(options.webRoot, origin) : null;
const store = createJobStore(options.directory);
// The verified original-template working preview is opt-in: only an operator-named converter, a loopback port or a
// provisioned container, turns it on, and with none the API is handled exactly as before. Building either opens no
// connection and runs nothing (server/contract-converter-local.ts, server/contract-converter-container.ts).
const contractConverter = options.contractConverter ? createLocalContractConverter(options.contractConverter)
  : options.contractConverterContainer ? createContainerContractConverter(options.contractConverterContainer)
  : null;
const apiOptions = contractConverter ? { contractConverter } : {};
/** Set once this process holds the data folder's claim and has recovered it. Nothing is served before then. */
let serving = false;
/** How often the idle listener retries the attachment, logo, bill-document, paper keep and JSON save stages Windows held. */
const attachmentRecoveryIntervalMs = 30_000;

function reportAttachmentStages(result: RecoveryResult) {
  const left = result.kept + result.failed;
  if (left > 0) process.stderr.write(`attachment stages kept for a later attempt: ${left}\n`);
}

function reportLogoStages(result: LogoStageRecovery) {
  if (result.kept > 0) process.stderr.write(`logo stages kept for a later attempt: ${result.kept}\n`);
}

function reportBillDocumentStages(result: BillStageRecovery) {
  if (result.kept > 0) process.stderr.write(`bill document stages kept for a later attempt: ${result.kept}\n`);
}

function reportJobsStages(result: JobsStageRecovery) {
  if (result.kept > 0) process.stderr.write(`jobs save stages kept for a later attempt: ${result.kept}\n`);
}

function reportDrawsStages(result: JobsStageRecovery) {
  if (result.kept > 0) process.stderr.write(`draws save stages kept for a later attempt: ${result.kept}\n`);
}

function reportBillingStages(result: JobsStageRecovery) {
  if (result.kept > 0) process.stderr.write(`billing save stages kept for a later attempt: ${result.kept}\n`);
}

function reportWordingStages(result: JobsStageRecovery) {
  if (result.kept > 0) process.stderr.write(`wording save stages kept for a later attempt: ${result.kept}\n`);
}

function reportThemeStages(result: JobsStageRecovery) {
  if (result.kept > 0) process.stderr.write(`theme save stages kept for a later attempt: ${result.kept}\n`);
}

function reportScheduleStages(result: JobsStageRecovery) {
  if (result.kept > 0) process.stderr.write(`schedule save stages kept for a later attempt: ${result.kept}\n`);
}

function reportDeviceMailboxStages(result: JobsStageRecovery) {
  if (result.kept > 0) process.stderr.write(`device mailbox stages kept for a later attempt: ${result.kept}\n`);
}

function reportPaperScratch(result: ScratchRecovery) {
  if (result.kept > 0) process.stderr.write(`paper keep scratch kept for a later attempt: ${result.kept}\n`);
}

function reportPaperStages(result: ScratchRecovery) {
  if (result.kept > 0) process.stderr.write(`paper stages kept: ${result.kept}\n`);
}

/** Owned invoice and proposal stages that no committed Billing or Draws reference names, read fresh in the same turn. */
const recoverOwnedPaperStages = (directory: string) => recoverPaperStages(directory, () => committedPaperDigests(directory));

/** The idle pass: attachment stages first, then logo, bill-document, paper keep scratch, abandoned paper stages, Jobs, Draws, Billing, wording, theme and Schedule save stages and device mailbox stages, as at startup. */
function recoverStages(directory: string) {
  recoverAttachmentStages(directory);
  recoverLogoStages(directory);
  recoverBillDocumentStages(directory);
  recoverPaperScratch(directory);
  recoverOwnedPaperStages(directory);
  recoverJobsStages(directory);
  recoverDrawsStages(directory);
  recoverBillingStages(directory);
  recoverWordingStages(directory);
  recoverThemeStages(directory);
  recoverScheduleStages(directory);
  recoverDeviceMailboxStages(directory);
}

const server = createServer((request, response) => {
  if (!serving) {
    // Not reached in practice: the claim settles before the first request turn. A request is never handled unclaimed.
    response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: 'local_api_starting' }));
    return;
  }
  const path = new URL(request.url || '/', origin).pathname;
  if (appFiles && path !== '/api' && !path.startsWith('/api/')) {
    try {
      appFiles(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
    return;
  }
  handleApi(store, request, response, apiOptions).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'local_api_failed';
    response.writeHead(message === 'body_too_large' ? 413 : 500, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: message }));
  });
});

// A port already taken (another listener, or any other program) declines the start before any store work.
function declineStart(error: Error) {
  process.stderr.write(`local api did not start on ${origin}: ${error.message}\n`);
  process.exitCode = 1;
}
server.once('error', declineStart);

server.listen(options.port, '127.0.0.1', () => {
  server.off('error', declineStart);
  // The port alone does not make this the folder's only writer: another port can name the same folder, or the same
  // folder by another name. Claim the resolved folder first; a listener that cannot is stopped before any recovery,
  // catch-up or request, and the system drops the claim when this process ends, however it ends.
  claimStore(store.directory, ownStore, (error, inUse) => {
    const reason = inUse
      ? `data folder ${store.directory} is open in another listener`
      : `data folder ${store.directory} could not be claimed: ${error.message}`;
    declineStart(new Error(reason));
    server.close();
  });
});

function ownStore() {
  // The listener owns the data-directory writer role. Recover synchronously before serving
  // requests or announcing readiness, so a duplicate launch that loses the bind or the claim cannot write.
  reportAttachmentStages(recoverAttachmentStages(store.directory));
  reportLogoStages(recoverLogoStages(store.directory));
  reportBillDocumentStages(recoverBillDocumentStages(store.directory));
  reportPaperScratch(recoverPaperScratch(store.directory));
  reportPaperStages(recoverOwnedPaperStages(store.directory));
  reportJobsStages(recoverJobsStages(store.directory));
  reportDrawsStages(recoverDrawsStages(store.directory));
  reportBillingStages(recoverBillingStages(store.directory));
  reportWordingStages(recoverWordingStages(store.directory));
  reportThemeStages(recoverThemeStages(store.directory));
  reportScheduleStages(recoverScheduleStages(store.directory));
  reportDeviceMailboxStages(recoverDeviceMailboxStages(store.directory));
  // Store work is synchronous once a request body has been read, so a timer turn never lands inside an attachment,
  // logo, bill-document or paper write.
  setInterval(() => recoverStages(store.directory), attachmentRecoveryIntervalMs).unref();
  try {
    const caughtUp = catchUpDrawInvoices(billingStoreFor(store), drawsStoreFor(store), new Date().toISOString());
    for (const item of caughtUp.issued) process.stdout.write(`issued missing invoice ${item.number} for ${item.jobId} Draw ${item.drawId}\n`);
    for (const item of caughtUp.failed) process.stderr.write(`could not issue the invoice for ${item.jobId} Draw ${item.drawId}: ${item.code}\n`);
  } catch (error) {
    process.stderr.write(`invoice catch-up skipped: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  try {
    catchUpInvoicePapers(billingStoreFor(store), (invoiceId, error) => {
      process.stderr.write(`could not finish paper for invoice ${invoiceId}: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  } catch (error) {
    process.stderr.write(`invoice paper catch-up skipped: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  try {
    catchUpProposalPapers(drawsStoreFor(store), (jobId, revision, error) => {
      process.stderr.write(`could not finish accepted proposal paper for ${jobId} revision ${revision}: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  } catch (error) {
    process.stderr.write(`proposal paper catch-up skipped: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  const named = options.configured ? ` data ${store.directory}` : '';
  const app = options.webRoot ? ` app ${options.webRoot}` : '';
  const converter = options.contractConverter ? ` contract-converter ${options.contractConverter}`
    : options.contractConverterContainer ? ' contract-converter container' : '';
  serving = true;
  process.stdout.write(`local api pid ${process.pid} ${origin}${named}${app}${converter}\n`);
}
