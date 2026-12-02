import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultContract } from '../src/billing/contract-wording.ts';
import { BillingError, defaultNextNumber, defaultPrefix, invoiceNumberText, type Actor, type BillingSettings, type Customer, type Invoice } from '../src/billing/model.ts';
import { defaultWaivers } from '../src/billing/waiver.ts';
import { sampleWordingNotice, type PaperEntry } from '../src/documents/wording.ts';
import { createWordingStore, type WordingStore } from './documents-store.ts';
import { ownTable, ownValue } from './draws-store.ts';
import type { JobStore } from './job-store.ts';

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
  wording: WordingStore;
  /** A private copy of the whole database. */
  read: () => BillingDatabase;
  /** Replay check, then `change` on a private copy of the database, which it edits in place; saved only if it returns. */
  write: (request: BillingWriteRequest, change: (database: BillingDatabase) => BillingChange) => BillingApplyResult;
};

/** Wording comes from the install's document store. Keep the three old Billing read fields for existing readers. */
export function settingsWithWording(settings: BillingSettings, wording: ReturnType<WordingStore['read']>): BillingSettings {
  const progress = wording.papers['waiver.conditional_progress'];
  const final = wording.papers['waiver.conditional_final'];
  const terms = wording.papers['contract.terms'];
  const preview = (entry?: PaperEntry) => entry ? { title: entry.slots.title, sample: entry.sample } : undefined;
  return {
    ...settings,
    waivers: {
      ...settings.waivers, progressText: progress?.slots.body ?? '', finalText: final?.slots.body ?? '',
      progress: preview(progress), final: preview(final), enabled: wording.waiverOnEveryDraw,
    },
    contract: {
      ...settings.contract,
      text: terms?.sample ? `${sampleWordingNotice}\n\n${terms.slots.body}` : terms?.slots.body ?? '',
    },
  };
}

export function defaultSettings(): BillingSettings {
  return { revision: 1, prefix: defaultPrefix, nextNumber: defaultNextNumber, business: { name: '', address: '', phone: '', email: '' }, waivers: { ...defaultWaivers }, contract: { ...defaultContract } };
}

function emptyDatabase(): BillingDatabase {
  return { schema: 'billing-store/v1', settings: defaultSettings(), customers: ownTable(), invoices: ownTable(), requests: ownTable(), history: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The number the next issued invoice would print, and the invoice that already prints it, if any. */
export function nextNumberHolder(database: BillingDatabase): { sequence: number; number: string; heldBy: Invoice | null } {
  const sequence = database.settings.nextNumber;
  const number = invoiceNumberText(database.settings.prefix, sequence);
  return { sequence, number, heldBy: Object.values(database.invoices).find((invoice) => invoice.number === number) ?? null };
}

/**
 * Take the next number in the one series, inside the store write that freezes the invoice. Both invoice kinds call
 * this and nothing else moves the counter. The sequence never repeats, and neither does the printed text: two
 * prefixes can print the same text (prefix "INV-1" with sequence 5 and prefix "INV-" with sequence 10005 both print
 * INV-10005), so a number text any invoice already holds is refused, and nothing is saved.
 */
export function allocateInvoiceNumber(database: BillingDatabase): { sequence: number; number: string } {
  const { sequence, number, heldBy } = nextNumberHolder(database);
  if (heldBy) throw new BillingError('invoice_number_taken', { number, invoiceId: heldBy.invoiceId });
  // The counter moves with the issue in the same save. It is not a settings edit, so the settings revision stays.
  database.settings.nextNumber = sequence + 1;
  return { sequence, number };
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
      settings: {
        ...database.settings,
        waivers: { ...defaultWaivers, ...database.settings.waivers },
        // An older record has no contract block. Reading fills the empty default and does not rewrite the file.
        contract: { ...defaultContract, ...database.settings.contract },
      },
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

  const wording = createWordingStore(directory, () => load().settings);
  return {
    directory,
    wording,
    read() {
      const database = load();
      database.settings = settingsWithWording(database.settings, wording.read(new Date().toISOString()));
      return database;
    },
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

const billingByJobStore = new WeakMap<JobStore, BillingStore>();

/** The Billing store beside a job store, in the same data directory. Opened once per job store. */
export function billingStoreFor(store: JobStore): BillingStore {
  let found = billingByJobStore.get(store);
  if (!found) {
    found = createBillingStore(store.directory);
    billingByJobStore.set(store, found);
  }
  return found;
}
