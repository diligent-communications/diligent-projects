import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { recoverAttachmentStages } from './attachment-stage.ts';
import { billingStoreFor } from './billing-store.ts';
import { catchUpDrawInvoices } from './draw-invoices.ts';
import { drawsStoreFor } from './draws-store.ts';
import { createJobStore, type JobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';

export function startLocalApi(directory: string, port: number) {
  let store: JobStore;
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'local_api_failed';
      response.writeHead(message === 'body_too_large' ? 413 : 500, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: message }));
    });
  });

  server.listen(port, '127.0.0.1', () => {
    // Binding grants this listener the writer role. Do no store work before the bind succeeds.
    store = createJobStore(directory);
    recoverAttachmentStages(store.directory);
    const timer = setInterval(() => recoverAttachmentStages(store.directory), 30_000).unref();
    server.once('close', () => clearInterval(timer));
    try {
      const caughtUp = catchUpDrawInvoices(billingStoreFor(store), drawsStoreFor(store), new Date().toISOString());
      for (const item of caughtUp.issued) process.stdout.write(`issued missing invoice ${item.number} for ${item.jobId} Draw ${item.drawId}\n`);
      for (const item of caughtUp.failed) process.stderr.write(`could not issue the invoice for ${item.jobId} Draw ${item.drawId}: ${item.code}\n`);
    } catch (error) {
      process.stderr.write(`invoice catch-up skipped: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    const address = server.address();
    if (address && typeof address !== 'string') {
      process.stdout.write(`local api pid ${process.pid} http://127.0.0.1:${address.port}\n`);
    }
  });
  return server;
}

if (import.meta.main) startLocalApi(resolve(process.cwd(), 'data'), 5199);
