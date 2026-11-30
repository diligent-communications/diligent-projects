import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultNextNumber, defaultPrefix, type Actor, type BillingSettings, type Customer, type Invoice } from '../src/billing/model.ts';
import { ownTable, ownValue } from './draws-store.ts';

/**
 * File-backed Billing store: one `billing.json` beside the other stores, holding the number series settings, every
 * customer and every invoice, a request journal for idempotent replay, and the write history.
 *
 * Billing is a ledger, not one document per job, so revisions are per record (settings, each customer, each invoice):
 * an edit to one customer never makes an edit to an invoice stale. The change function checks the record's base
 * revision itself. Each write is one synchronous read, check and save (temporary file, then rename), the same contract
 * as `server/draws-store.ts`: the change may throw to refuse the write, and nothing is saved then.
 */

export type BillingHistoryEntry = { requestId: string; operation: string; actor: Actor; at: string; subject: string; revision: number };

export type BillingJournalEntry = { operation: string; payloadHash: string; subject: string; revision: number; data: unknown };

export type BillingDatabase = {
  schema: 'billing-store/v1';
  settings: BillingSettings;
  customers: Record<string, Customer>;
  invoices: Record<string, Invoice>;
  requests: Record<string, BillingJournalEntry>;
  history: BillingHistoryEntry[];
};

export type BillingWriteRequest = { requestId: string; contentHash: string; meta: { actor: Actor; operation: string; at: string } };

/** What a change returns: the record it wrote (as `subject`, such as `invoice:inv-1`), that record's new revision, and the answer a replay returns. */
export type BillingChange = { subject: string; revision: number; data: unknown };

export type BillingApplyResult =
  | { status: 'accepted'; replayed: boolean; requestId: string; subject: string; revision: number; entry: BillingHistoryEntry | null; data: unknown }
  | { status: 'rejected'; reason: 'request_id_reused' };

export type BillingStore = {
  directory: string;
  /** A private copy of the whole database. */
  read: () => BillingDatabase;
  /** Replay check, then `change` on a private copy of the database, which it edits in place; saved only if it returns. */
  write: (request: BillingWriteRequest, change: (database: BillingDatabase) => BillingChange) => BillingApplyResult;
};

export function defaultSettings(): BillingSettings {
  return { revision: 1, prefix: defaultPrefix, nextNumber: defaultNextNumber, business: { name: '', address: '', phone: '', email: '' } };
}

function emptyDatabase(): BillingDatabase {
  return { schema: 'billing-store/v1', settings: defaultSettings(), customers: ownTable(), invoices: ownTable(), requests: ownTable(), history: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function createBillingStore(directory: string): BillingStore {
  mkdirSync(directory, { recursive: true });
  const databasePath = join(directory, 'billing.json');

  function load(): BillingDatabase {
    if (!existsSync(databasePath)) return emptyDatabase();
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(databasePath, 'utf8'));
    } catch {
      throw new Error('store_damaged');
    }
    if (!isRecord(parsed) || parsed.schema !== 'billing-store/v1' || !isRecord(parsed.settings) || !isRecord(parsed.customers) || !isRecord(parsed.invoices) || !isRecord(parsed.requests) || !Array.isArray(parsed.history)) {
      throw new Error('store_damaged');
    }
    const database = parsed as unknown as BillingDatabase;
    return {
      schema: 'billing-store/v1',
      settings: database.settings,
      customers: ownTable(database.customers),
      invoices: ownTable(database.invoices),
      requests: ownTable(database.requests),
      history: database.history,
    };
  }

  function save(database: BillingDatabase) {
    const tempPath = `${databasePath}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(database)}\n`);
    renameSync(tempPath, databasePath);
  }

  return {
    directory,
    read: () => load(),
    write(request, change) {
      const database = load();
      const earlier = ownValue(database.requests, request.requestId);
      if (earlier) {
        if (earlier.payloadHash !== request.contentHash || earlier.operation !== request.meta.operation) return { status: 'rejected', reason: 'request_id_reused' };
        return {
          status: 'accepted',
          replayed: true,
          requestId: request.requestId,
          subject: earlier.subject,
          revision: earlier.revision,
          entry: database.history.find((item) => item.requestId === request.requestId) ?? null,
          data: earlier.data,
        };
      }
      const result = change(database);
      const entry: BillingHistoryEntry = { requestId: request.requestId, operation: request.meta.operation, actor: request.meta.actor, at: request.meta.at, subject: result.subject, revision: result.revision };
      database.requests[request.requestId] = { operation: request.meta.operation, payloadHash: request.contentHash, subject: result.subject, revision: result.revision, data: result.data };
      database.history.push(entry);
      save(database);
      return { status: 'accepted', replayed: false, requestId: request.requestId, subject: result.subject, revision: result.revision, entry, data: result.data };
    },
  };
}
