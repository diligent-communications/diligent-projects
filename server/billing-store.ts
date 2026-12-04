import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultContract } from '../src/billing/contract-wording.ts';
import { BillingError, defaultNextNumber, defaultPrefix, invoiceNumberText, type Actor, type BillingSettings, type Business, type BusinessSigner, type Customer, type Invoice, type InvoiceLayoutVersion } from '../src/billing/model.ts';
import { defaultWaivers } from '../src/billing/waiver.ts';
import type { KeptDrawPaper } from '../src/documents/paper.ts';
import { sampleWordingNotice, type PaperEntry } from '../src/documents/wording.ts';
import { createWordingStore, type WordingStore } from './documents-store.ts';
import { ownTable, ownValue } from './draws-store.ts';
import type { JobStore } from './job-store.ts';
import { stageBillingDatabase } from './jobs-stage.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

export const billingBackupFiles = { record: 'billing.json', files: /^billing-logos\/[a-f0-9]{64}$/ };

/**
 * File-backed Billing store: one `billing.json` beside the other stores, holding the number series settings, every
 * customer and every invoice, a request journal for idempotent replay, and the write history.
 *
 * Billing is a ledger, not one document per job, so revisions are per record (settings, each customer, each invoice):
 * an edit to one customer never makes an edit to an invoice stale. The change function checks the record's base
 * revision itself. Each write is one synchronous read, check and save (temporary file, then rename), the same contract
 * as `server/draws-store.ts`: the change may throw to refuse the write, and nothing is saved then.
 */

export type BillingHistoryEntry = {
  requestId: string; operation: string; actor: Actor; at: string; subject: string; revision: number;
  relatedSubject?: string;
  note?: { kind: 'legacy_contract_signer'; signerName: string; signerTitle: string };
};

type StoredSettings = Omit<BillingSettings, 'waivers' | 'contract'>;
type LegacySettings = Omit<StoredSettings, 'business' | 'logo'> & {
  business: Partial<Business>;
  logo?: StoredSettings['logo'];
  waivers?: Partial<BillingSettings['waivers']>;
  contract?: Partial<BillingSettings['contract']>;
};

export type BillingJournalEntry = { operation: string; payloadHash: string; subject: string; revision: number; data: unknown };

export type StoredInvoice = Invoice & {
  progressWaiver?: import('../src/documents/progress-waiver-paper.ts').KeptProgressWaiver;
  issue: (NonNullable<Invoice['issue']> & { paper?: KeptDrawPaper; paperStaged?: true; invoiceLayout?: InvoiceLayoutVersion }) | null;
  void: (NonNullable<Invoice['void']> & { paper?: KeptDrawPaper; paperStaged?: true }) | null;
};

export type BillingDatabase = {
  schema: 'billing-store/v1';
  settings: StoredSettings;
  customers: Record<string, Customer>;
  invoices: Record<string, StoredInvoice>;
  requests: Record<string, BillingJournalEntry>;
  history: BillingHistoryEntry[];
};

export type BillingWriteRequest = { requestId: string; contentHash: string; meta: { actor: Actor; operation: string; at: string } };

/** What a change returns: the record it wrote (as `subject`, such as `invoice:inv-1`), that record's new revision, and the answer a replay returns. */
export type BillingChange = { subject: string; relatedSubject?: string; revision: number; data: unknown };

export type BillingApplyResult =
  | { status: 'accepted'; replayed: boolean; requestId: string; subject: string; revision: number; entry: BillingHistoryEntry | null; data: unknown }
  | { status: 'rejected'; reason: 'request_id_reused' };

export type BillingStore = {
  directory: string;
  wording: WordingStore;
  readProfile: () => Pick<StoredSettings, 'business' | 'logo'>;
  /** A private copy of the whole database. */
  read: () => BillingDatabase & { settings: BillingSettings };
  /** Replay check, then `change` on a private copy of the database, which it edits in place; saved only if it returns. */
  write: (request: BillingWriteRequest, change: (database: BillingDatabase) => BillingChange) => BillingApplyResult;
  attachInvoicePaper: (invoiceId: string, reference: KeptDrawPaper) => KeptDrawPaper;
  markInvoicePaperPublished: (invoiceId: string, record: 'issue' | 'void', sha256: string) => void;
};

/** Wording comes from the install's document store. Keep the three old Billing read fields for existing readers. */
export function settingsWithWording(settings: StoredSettings, wording: ReturnType<WordingStore['read']>): BillingSettings {
  const progress = wording.papers['waiver.conditional_progress'];
  const final = wording.papers['waiver.conditional_final'];
  const terms = wording.papers['contract.terms'];
  const preview = (entry?: PaperEntry) => entry ? { title: entry.slots.title, sample: entry.sample } : undefined;
  const { signerName, signerTitle } = settings.business;
  return {
    ...settings,
    waivers: {
      signerName, signerTitle, progressText: progress?.slots.body ?? '', finalText: final?.slots.body ?? '',
      progress: preview(progress), final: preview(final), enabled: wording.waiverOnEveryDraw,
    },
    contract: {
      signerName, signerTitle,
      text: terms?.sample ? `${sampleWordingNotice}\n\n${terms.slots.body}` : terms?.slots.body ?? '',
    },
  };
}

const emptyBusiness: Business = { name: '', address: '', phone: '', email: '', website: '', signerName: '', signerTitle: '' };

export function defaultSettings(): StoredSettings {
  return { revision: 1, prefix: defaultPrefix, nextNumber: defaultNextNumber, business: { ...emptyBusiness }, logo: null };
}

function legacySignerValue(waivers: Partial<BusinessSigner> | undefined, contract: Partial<BusinessSigner> | undefined, key: keyof BusinessSigner): string {
  const waiverValue = waivers?.[key];
  return waiverValue?.trim() ? waiverValue : contract?.[key] ?? '';
}

/** Select stored settings fields explicitly so old aliases never carry their wording into a new journal entry. */
export function storedSettings({ revision, prefix, nextNumber, business, logo, waivers, contract }: LegacySettings): StoredSettings {
  return {
    revision, prefix, nextNumber, logo: logo ?? null,
    business: {
      ...emptyBusiness, ...business,
      signerName: business.signerName ?? legacySignerValue(waivers, contract, 'signerName'),
      signerTitle: business.signerTitle ?? legacySignerValue(waivers, contract, 'signerTitle'),
    },
  };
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
  const databasePath = join(directory, billingBackupFiles.record);

  function load(): { database: BillingDatabase; legacy?: LegacySettings } {
    if (!existsSync(databasePath)) return { database: emptyDatabase() };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(databasePath, 'utf8'));
    } catch {
      throw new Error('store_damaged');
    }
    if (!isRecord(parsed) || parsed.schema !== 'billing-store/v1' || !isRecord(parsed.settings) || !isRecord(parsed.customers) || !isRecord(parsed.invoices) || !isRecord(parsed.requests) || !Array.isArray(parsed.history)) {
      throw new Error('store_damaged');
    }
    const database = parsed as unknown as Omit<BillingDatabase, 'settings'> & { settings: LegacySettings };
    return {
      legacy: database.settings,
      database: {
        schema: 'billing-store/v1',
        settings: storedSettings(database.settings),
        customers: ownTable(database.customers),
        invoices: ownTable(database.invoices),
        requests: ownTable(database.requests),
        history: database.history,
      },
    };
  }

  /**
   * `markHeld` is set by `write`, by `attachInvoicePaper` and by `markInvoicePaperPublished`. Then a sharing-class error
   * from the final rename, which the shared retry rethrows after its last attempt, is marked `billingSaveHeld` and
   * rethrown as the same object, so the operation or paper boundary can answer with a retryable refusal. The temp write
   * and any other error are not marked.
   */
  function save(database: BillingDatabase, markHeld = false) {
    // This save's own stage, owned by a record (see jobs-stage): never an earlier or unrecognized temp file.
    const stage = stageBillingDatabase(directory, `${JSON.stringify(database)}\n`);
    // The shared bounded retry: EPERM, EBUSY and EACCES are retried on its short schedule and the last one is rethrown
    // unchanged; any other error is thrown at once. A failed save leaves the previous billing.json and its journal in
    // place. This save's stage is removed now if Windows allows it; otherwise it stays with its record for the
    // listener's startup and idle passes.
    try {
      renameStoreFile(stage.path, databasePath);
    } catch (error) {
      stage.release();
      if (markHeld && isSharingError(error)) Object.defineProperty(error, 'billingSaveHeld', { value: true });
      throw error;
    }
    stage.published();
  }

  const wording = createWordingStore(directory, () => {
    const { legacy } = load();
    return {
      waivers: { ...defaultWaivers, ...legacy?.waivers },
      contract: { ...defaultContract, ...legacy?.contract },
    };
  });
  return {
    directory,
    wording,
    readProfile() {
      const { business, logo } = load().database.settings;
      return { business, logo };
    },
    read() {
      const { database } = load();
      return { ...database, settings: settingsWithWording(database.settings, wording.read(new Date().toISOString())) };
    },
    attachInvoicePaper(invoiceId, reference) {
      const { database } = load();
      const invoice = ownValue(database.invoices, invoiceId);
      if (!invoice?.issue?.invoiceLayout) throw new Error('invoice_layout_missing');
      if (invoice.issue.paper) return invoice.issue.paper;
      invoice.issue.paper = reference;
      invoice.issue.paperStaged = true;
      save(database, true);
      return reference;
    },
    markInvoicePaperPublished(invoiceId, record, sha256) {
      const { database } = load();
      const paper = ownValue(database.invoices, invoiceId)?.[record];
      if (!paper?.paperStaged || paper.paper?.sha256 !== sha256) return;
      delete paper.paperStaged;
      save(database, true);
    },
    write(request, change) {
      const { database, legacy } = load();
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
      if (result.relatedSubject) entry.relatedSubject = result.relatedSubject;
      if (legacy?.business.signerName === undefined && legacy?.business.signerTitle === undefined && legacy?.contract) {
        const { signerName = '', signerTitle = '' } = legacy.contract;
        const waiver = legacy.waivers;
        if ((waiver?.signerName?.trim() && signerName.trim() && waiver.signerName !== signerName) ||
            (waiver?.signerTitle?.trim() && signerTitle.trim() && waiver.signerTitle !== signerTitle)) {
          entry.note = { kind: 'legacy_contract_signer', signerName, signerTitle };
        }
      }
      // Import directly typed legacy settings before the first write drops the old settings fields. A settings change
      // also needs the wording for its answer: set the wording file up here, after the change was validated and before
      // billing.json is saved, so a refused setup leaves this request uncommitted and the same request can be sent again.
      if (legacy?.waivers?.progressText || legacy?.waivers?.finalText || legacy?.contract?.text ||
          request.meta.operation === 'billing.update_settings') wording.read(request.meta.at);
      database.requests[request.requestId] = { operation: request.meta.operation, payloadHash: request.contentHash, subject: result.subject, revision: result.revision, data: result.data };
      database.history.push(entry);
      save(database, true);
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
