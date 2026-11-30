import assert from 'node:assert/strict';
import test from 'node:test';
import { saveRecord } from './browser-store.ts';
import type { LocalRecord } from './revision.ts';

function record(): LocalRecord {
  return {
    snapshot: {
      jobId: 'SYN-IDB',
      customerName: 'Synthetic Customer',
      customerPhone: '555-0100',
      siteLabel: '100 Synthetic Street',
      templateId: 'rough-bid-starter',
      draft: null,
      documents: [],
    },
    baseRevision: null,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'local',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: false,
    browserSaveError: false,
  };
}

type Handler = () => void;

function installDatabase(options: { abortError: Error | null; resultThrows?: boolean }) {
  const handlers: { abort?: Handler; complete?: Handler; error?: Handler; success?: Handler } = {};
  const getRequest = {
    error: null,
    set onsuccess(fn: Handler) { handlers.success = fn; },
    set onerror(_fn: Handler) { /* unused */ },
    get result() {
      if (options.resultThrows) throw new Error('handler blew up');
      return undefined;
    },
  };
  const transaction = {
    error: options.abortError,
    objectStore() {
      return {
        get() { return getRequest; },
        put() { throw new Error('put should not run'); },
      };
    },
    set oncomplete(fn: Handler) { handlers.complete = fn; },
    set onerror(fn: Handler) { handlers.error = fn; },
    set onabort(fn: Handler) { handlers.abort = fn; },
  };
  const database = { transaction() { return transaction; } };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      open() {
        const request: { onsuccess: Handler | null; onerror: Handler | null; onupgradeneeded: Handler | null; result: typeof database } = {
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
          result: database,
        };
        queueMicrotask(() => request.onsuccess?.());
        return request;
      },
    },
  });
  return {
    handlers,
    restore() {
      if (previous) Object.defineProperty(globalThis, 'indexedDB', previous);
      else delete (globalThis as { indexedDB?: unknown }).indexedDB;
    },
  };
}

async function whenHandlersReady(handlers: { abort?: Handler; success?: Handler }) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (handlers.abort && handlers.success) return;
  }
  throw new Error('save_handlers_missing');
}

test('saveRecord rejects when the transaction aborts', async () => {
  const installed = installDatabase({ abortError: new Error('QuotaExceededError') });
  try {
    const pending = saveRecord(record());
    await whenHandlersReady(installed.handlers);
    installed.handlers.abort?.();
    await assert.rejects(pending, /QuotaExceededError/);
  } finally {
    installed.restore();
  }
});

test('saveRecord rejects when the transaction aborts without an error object', async () => {
  const installed = installDatabase({ abortError: null });
  try {
    const pending = saveRecord(record());
    await whenHandlersReady(installed.handlers);
    installed.handlers.abort?.();
    await assert.rejects(pending, /Browser save aborted/);
  } finally {
    installed.restore();
  }
});

test('saveRecord rejects when the get success handler throws', async () => {
  const installed = installDatabase({ abortError: new Error('QuotaExceededError'), resultThrows: true });
  try {
    const pending = saveRecord(record());
    await whenHandlersReady(installed.handlers);
    installed.handlers.success?.();
    await assert.rejects(pending, /handler blew up/);
    installed.handlers.abort?.();
    await assert.rejects(Promise.resolve(pending), /handler blew up/);
  } finally {
    installed.restore();
  }
});
