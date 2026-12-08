import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { billingBackupFiles } from './billing-store.ts';
import { invalid, OperationFailure } from './catalog.ts';
import { contractTemplateBackupFiles } from './contract-template-store.ts';
import { wordingBackupFiles } from './documents-store.ts';
import { drawsBackupFiles } from './draws-store.ts';
import { jobBackupFiles } from './job-store.ts';
import { describesKeptContract, describesKeptPdf, keepsPreview, keptPaperPaths, paperBackupFiles, stagedInvoicePaperPaths, stagedProposalPaperPaths, type PaperMetadata } from './paper-store.ts';
import { scheduleBackupFiles } from './schedule-store.ts';
import { themeBackupFiles } from './theme-store.ts';
import type { KeptDrawPaper } from '../src/documents/paper.ts';
import { checkZipSize, crc32, planZip } from './zip.ts';

export type BackupEntry = { path: string; byteLength: number; sha256: string };
export type BackupCounts = { jobs: number; schedules: number; drawBooks: number; invoices: number; customers: number; files: number };
export type BackupManifest = {
  schema: 'projects-backup/v1';
  madeAt: string;
  entries: BackupEntry[];
  unclaimed: { sourcePath: string; path: string; byteLength: number }[];
  leftOut: string[];
  counts: BackupCounts;
  totalBytes: number;
};

type InventoryEntry = { sourcePath: string; path: string; unclaimed: boolean };
type KeptEntry = InventoryEntry & { byteLength: number; sha256: string; crc: number; bytes?: Buffer };
const stores: readonly { record?: string; files?: RegExp }[] = [
  jobBackupFiles, scheduleBackupFiles, drawsBackupFiles, billingBackupFiles, wordingBackupFiles, contractTemplateBackupFiles, themeBackupFiles, paperBackupFiles,
];
export const backupRangeLimit = 8_388_608;
const chunkSize = 64 * 1024;

function leftOut(path: string) {
  const name = path.split('/').at(-1)!;
  // The device mailbox, and the fixed stage earlier versions wrote it through, are relay state, not business records.
  return path === 'device-edits.json' || path === 'device-edits.json.new'
    || name.endsWith('.tmp') || name.startsWith('.staging-') || name.startsWith('.meta-');
}

export function safeBackupPath(path: string) {
  return !/[\\:\x00-\x1f\x7f]/.test(path) && path.split('/').every((part) => part && part !== '.' && part !== '..');
}

function owned(path: string) {
  return stores.some((store) => path === store.record || store.files?.test(path));
}

function unreadable(path: string): never {
  throw new OperationFailure('backup_unreadable', 'Could not read ' + path + ' for the backup.', { path });
}

function unclaimedPath(sourcePath: string) {
  // Reserve percent escapes so unsafe source names cannot collide with literal escapes.
  return 'unclaimed/' + sourcePath.replace(/[%\\:\x00-\x1f\x7f]/g,
    (character) => '%' + character.charCodeAt(0).toString(16).padStart(2, '0'));
}

function inventory(directory: string) {
  const entries: InventoryEntry[] = [];
  const excluded: string[] = [];
  function visit(folder: string) {
    let items;
    try {
      items = readdirSync(join(directory, folder), { withFileTypes: true });
    } catch {
      unreadable(folder || 'the data folder');
    }
    for (const item of items) {
      const sourcePath = folder ? folder + '/' + item.name : item.name;
      if (leftOut(sourcePath)) {
        excluded.push(sourcePath);
      } else if (item.isDirectory()) {
        visit(sourcePath);
      } else if (!item.isFile()) {
        excluded.push(sourcePath);
      } else {
        const unclaimed = !safeBackupPath(sourcePath) || !owned(sourcePath);
        entries.push({ sourcePath, path: unclaimed ? unclaimedPath(sourcePath) : sourcePath, unclaimed });
      }
    }
  }
  visit('');
  return { entries: entries.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path)), excluded: excluded.sort() };
}

/** Read one file through bounded chunks and name the entry if disk I/O fails. */
function* fileChunks(directory: string, path: string, expected?: number): Generator<Buffer> {
  let fd: number | undefined;
  try {
    fd = openSync(join(directory, path), 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile() || (expected !== undefined && expected !== stat.size)) unreadable(path);
    checkZipSize(path, stat.size);
    for (let offset = 0; offset < stat.size;) {
      const bytes = Buffer.allocUnsafe(Math.min(chunkSize, stat.size - offset));
      const read = readSync(fd, bytes, 0, bytes.length, offset);
      if (!read) unreadable(path);
      offset += read;
      yield bytes.subarray(0, read);
    }
  } catch (error) {
    if (error instanceof RangeError) throw new OperationFailure('backup_too_large', error.message, { path });
    unreadable(path);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function fingerprint(directory: string, path: string, readChunk?: (bytes: Buffer, offset: number) => void) {
  const sha256 = createHash('sha256');
  let crc = 0;
  let byteLength = 0;
  for (const bytes of fileChunks(directory, path)) {
    sha256.update(bytes);
    crc = crc32(bytes, crc);
    readChunk?.(bytes, byteLength);
    byteLength += bytes.length;
  }
  return { byteLength, sha256: sha256.digest('hex'), crc };
}

/** Parse the bytes the preflight hashed, so counts and kept-paper checks describe the archived record. */
function record(entries: Map<string, KeptEntry>, path: string): Record<string, unknown> {
  const entry = entries.get(path);
  if (!entry || entry.unclaimed) return {};
  try {
    const value = JSON.parse(entry.bytes!.toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Inventory found this store record. An unreadable record must fail the export.
  }
  unreadable(path);
}

const held = (path: string) => stores.some((store) => store.record === path) || /^paper\/[a-f0-9]{64}\/file\.json$/.test(path);
const table = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;

type CommittedPaper = {
  reference: unknown;
  staged: boolean;
  stageKind: 'invoice' | 'proposal';
  label: string;
  details: Record<string, unknown>;
  verifyMetadata?: (metadata: PaperMetadata, reference: KeptDrawPaper) => boolean;
};

/** A Billing or Draws container that could hold a kept paper reference, present with the wrong shape. */
class MalformedPaperRecord extends Error {}

/**
 * Every kept PDF that the snapshotted Billing and Draws records commit to: each kept standalone or Draw composite
 * invoice, each Draw invoice's packet, the void copy of a voided one beside its original, each issued Draw's packet,
 * an issued Draw's prepared composite before Billing writes its invoice, and each accepted estimate's kept proposal PDF.
 * Records from before kept PDFs refer to none; a record promising a kept layout without a reference is incomplete.
 *
 * A backup reads past a container of the wrong shape, as it always has. `strict` is for removal, and throws
 * `MalformedPaperRecord` for anything that could hide or misstate a reference: a required container (`invoices`, each
 * invoice, `jobs`, each job and its `book`, `book.draws`, each Draw) missing, null or of the wrong shape; an optional
 * container (an invoice's `issue` and `void`, `acceptedPackets`, each accepted packet, a Draw's `issue` and
 * `preparedInvoice`) present with the wrong shape; a staged marker without its reference; a reference without its
 * layout or a layout without its reference; and a kept contract without its accepted proposal, or whose proposal
 * reference differs from it. Absent and null optional fields stay legitimate, a Draw's prepared invoice counts whenever
 * it is present, and a kept contract's proposal reference is itself a committed reference.
 */
function committedPapers(billing: Record<string, unknown>, draws: Record<string, unknown>, strict = false): CommittedPaper[] {
  const papers: CommittedPaper[] = [];
  const object = (value: unknown, where: string, required = false) => {
    if (!strict) return table(value);
    if (!required && (value === undefined || value === null)) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MalformedPaperRecord(where);
    return value as Record<string, unknown>;
  };
  const list = (value: unknown, where: string, required = false): unknown[] => {
    if (!strict) return Array.isArray(value) ? value : [];
    if (!required && (value === undefined || value === null)) return [];
    if (!Array.isArray(value)) throw new MalformedPaperRecord(where);
    return value;
  };
  /** Strict only: the record must hold, or it is refused. */
  const holds = (condition: boolean, where: string) => {
    if (strict && !condition) throw new MalformedPaperRecord(where);
  };
  /** A staged marker is `true` beside its reference, or absent. */
  const marked = (marker: unknown, reference: unknown) => marker === undefined || (marker === true && reference !== undefined);
  /** A kept reference and its layout version 1 are written together, or neither is. */
  const laidOut = (reference: unknown, layout: unknown) => (reference === undefined) === (layout === undefined) && (layout === undefined || layout === 1);
  const billingInvoices = object(billing.invoices, 'invoices', true);
  for (const value of Object.values(billingInvoices)) {
    const invoice = object(value, 'invoice', true);
    const named = { invoiceId: invoice.invoiceId, number: invoice.number };
    const issue = object(invoice.issue, 'invoice issue');
    const voided = object(invoice.void, 'invoice void');
    holds(marked(issue.paperStaged, issue.paper) && laidOut(issue.paper, issue.invoiceLayout), 'invoice issue paper');
    holds(marked(voided.paperStaged, voided.paper), 'invoice void paper');
    if (invoice.progressWaiver !== undefined) {
      const waiver = object(invoice.progressWaiver, 'progress waiver', true);
      papers.push({ reference: waiver.paper, staged: true, stageKind: 'invoice', label: 'progress waiver for invoice ' + String(invoice.number),
        details: { ...named, paper: 'progress waiver' }, verifyMetadata: (metadata) =>
          metadata.layout.name === 'unconditional-progress-waiver' && metadata.layout.version === 1 });
    }
    if (invoice.packetPaper !== undefined) {
      papers.push({ reference: invoice.packetPaper, staged: false, stageKind: 'invoice', label: 'invoice ' + String(invoice.number), details: { ...named, paper: 'invoice' } });
    }
    if (voided.packetPaper !== undefined) {
      papers.push({ reference: voided.packetPaper, staged: false, stageKind: 'invoice', label: 'the void copy of invoice ' + String(invoice.number), details: { ...named, paper: 'void' } });
    }
    const expectsKeptIssue = issue.paper !== undefined || issue.invoiceLayout !== undefined;
    if (expectsKeptIssue) {
      papers.push({ reference: issue.paper, staged: issue.paperStaged === true, stageKind: 'invoice', label: 'invoice ' + String(invoice.number), details: { ...named, paper: 'invoice' } });
    }
    const expectsKeptVoid = voided.paper !== undefined || (invoice.status === 'void' && expectsKeptIssue);
    if (expectsKeptVoid) {
      papers.push({ reference: voided.paper, staged: voided.paperStaged === true, stageKind: 'invoice', label: 'the void copy of invoice ' + String(invoice.number), details: { ...named, paper: 'void' } });
    }
  }
  for (const [jobId, value] of Object.entries(object(draws.jobs, 'jobs', true))) {
    const book = object(object(value, 'job', true).book, 'book', true);
    for (const entry of list(book.acceptedPackets, 'acceptedPackets')) {
      const accepted = object(entry, 'accepted packet', true);
      holds(marked(accepted.proposalPaperStaged, accepted.proposalPaper) && laidOut(accepted.proposalPaper, accepted.proposalLayout), 'accepted proposal paper');
      const contract = accepted.contractPaper !== undefined || accepted.contractLayout !== undefined || accepted.contractProposalPaper !== undefined;
      if (strict && contract) {
        // A kept contract is read only beside its accepted proposal, and the proposal it was composed from is that one.
        holds(accepted.contractPaper !== undefined && accepted.contractLayout === 1, 'kept contract paper');
        holds(accepted.proposalPaper !== undefined, 'kept contract proposal');
        if (accepted.contractProposalPaper !== undefined) {
          const composed = object(accepted.contractProposalPaper, 'kept contract proposal', true);
          const proposal = object(accepted.proposalPaper, 'accepted proposal paper', true);
          holds(composed.sha256 === proposal.sha256 && composed.previewSha256 === proposal.previewSha256, 'kept contract proposal');
          papers.push({
            reference: accepted.contractProposalPaper,
            staged: false,
            stageKind: 'proposal',
            label: 'the proposal of the kept contract for revision ' + String(accepted.estimateRevision) + ' of job ' + jobId,
            details: { jobId, revision: accepted.estimateRevision, paper: 'contract_proposal' },
          });
        }
      }
      if (accepted.proposalPaper !== undefined || accepted.proposalLayout !== undefined) {
        papers.push({
          reference: accepted.proposalPaper,
          staged: accepted.proposalPaperStaged === true,
          stageKind: 'proposal',
          label: 'the accepted proposal for revision ' + String(accepted.estimateRevision) + ' of job ' + jobId,
          details: { jobId, revision: accepted.estimateRevision, paper: 'proposal' },
        });
      }
      if (accepted.contractPaper !== undefined || accepted.contractLayout !== undefined) {
        const expectedProposal = table(accepted.proposalPaper);
        const expectedContractProposal = accepted.contractProposalPaper !== undefined ? table(accepted.contractProposalPaper) : null;
        const expectedPacket = table(accepted.packet);
        const proposalRefValid = typeof expectedProposal.sha256 === 'string'
          && /^[a-f0-9]{64}$/.test(expectedProposal.sha256)
          && typeof expectedProposal.previewSha256 === 'string'
          && /^[a-f0-9]{64}$/.test(expectedProposal.previewSha256);
        const contractProposalMatches = !expectedContractProposal || (
          expectedContractProposal.sha256 === expectedProposal.sha256
          && expectedContractProposal.previewSha256 === expectedProposal.previewSha256
        );
        papers.push({
          reference: accepted.contractPaper,
          staged: false,
          stageKind: 'proposal',
          label: 'the kept contract for revision ' + String(accepted.estimateRevision) + ' of job ' + jobId,
          details: { jobId, revision: accepted.estimateRevision, paper: 'contract' },
          verifyMetadata(metadata, reference) {
            if (!proposalRefValid || !contractProposalMatches) return false;
            if (typeof accepted.estimateRevision !== 'number' || typeof expectedPacket.digest !== 'string') return false;
            return describesKeptContract(metadata, reference, {
              jobId,
              estimateRevision: accepted.estimateRevision,
              packetDigest: expectedPacket.digest,
              proposalPaper: {
                sha256: expectedProposal.sha256 as string,
                previewSha256: expectedProposal.previewSha256 as string,
              },
            });
          },
        });
      }
    }
    for (const item of list(book.draws, 'draws', true)) {
      const draw = object(item, 'draw', true);
      const issue = object(draw.issue, 'draw issue');
      if (issue.paper !== undefined) {
        papers.push({ reference: issue.paper, staged: false, stageKind: 'invoice', label: 'Draw ' + String(issue.drawNumber) + ' of job ' + jobId, details: { jobId, drawId: draw.drawId, paper: 'draw' } });
      }
      const prepared = object(issue.preparedInvoice, 'prepared invoice');
      holds(laidOut(prepared.invoicePaper, prepared.invoiceLayout), 'prepared invoice paper');
      const inBilling = typeof issue.invoiceId === 'string' && Object.prototype.hasOwnProperty.call(billingInvoices, issue.invoiceId);
      if ((strict || (draw.status === 'issued' && !inBilling)) && (prepared.invoicePaper !== undefined || prepared.invoiceLayout !== undefined)) {
        papers.push({
          reference: prepared.invoicePaper,
          staged: true,
          stageKind: 'invoice',
          label: 'the invoice of Draw ' + String(issue.drawNumber) + ' of job ' + jobId,
          details: { jobId, drawId: draw.drawId, ...(typeof issue.invoiceId === 'string' ? { invoiceId: issue.invoiceId } : {}), paper: 'draw_invoice' },
        });
      }
    }
  }
  return papers;
}

function verifyKeptPair(
  pdf: KeptEntry | undefined,
  metadata: KeptEntry | undefined,
  reference: KeptDrawPaper,
  sha256: string,
  verifyMetadata?: (metadata: PaperMetadata, reference: KeptDrawPaper) => boolean,
) {
  if (!pdf || !metadata || pdf.sha256 !== sha256 || !metadata.bytes) return false;
  try {
    const described = JSON.parse(metadata.bytes.toString('utf8')) as unknown;
    return describesKeptPdf(described, sha256, pdf.byteLength)
      && keepsPreview(described, reference)
      && (verifyMetadata ? verifyMetadata(described, reference) : true);
  } catch {
    return false;
  }
}

/** Read and verify one deterministic staged pair without mutating disk or invoking the renderer. */
function readStagedPair(directory: string, sha256: string, reference: KeptDrawPaper, stageKind: 'invoice' | 'proposal') {
  const canonical = keptPaperPaths(sha256);
  const staged = stageKind === 'proposal' ? stagedProposalPaperPaths(sha256) : stagedInvoicePaperPaths(sha256);
  try {
    const pdfFacts = fingerprint(directory, staged.pdf);
    const metaChunks: Buffer[] = [];
    const metaFacts = fingerprint(directory, staged.metadata, (bytes) => metaChunks.push(bytes));
    const pdf: KeptEntry = { sourcePath: staged.pdf, path: canonical.pdf, unclaimed: false, ...pdfFacts };
    const metadata: KeptEntry = { sourcePath: staged.metadata, path: canonical.metadata, unclaimed: false, ...metaFacts, bytes: Buffer.concat(metaChunks) };
    if (!verifyKeptPair(pdf, metadata, reference, sha256)) return null;
    const names = readdirSync(join(directory, staged.directory)).sort();
    const cleanDirectory = names.length === 2 && names[0] === 'file.json' && names[1] === 'file.pdf';
    return { pdf, metadata, directoryPath: staged.directory, cleanDirectory };
  } catch {
    return null;
  }
}

/**
 * One store record as it is on disk now: the store's own empty record when the file does not exist yet (its store
 * starts from that), undefined when it is not a readable JSON object.
 */
function readCurrentRecord(directory: string, recordPath: string, empty: Record<string, unknown>): Record<string, unknown> | undefined {
  const info = lstatSync(join(directory, recordPath), { throwIfNoEntry: false });
  if (!info) return empty;
  if (!info.isFile()) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(directory, recordPath), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The digest of every kept PDF the current Billing and Draws records commit to (the same inventory a backup checks,
 * read strictly), staged or published, for the listener's paper stage recovery. A record that does not exist yet is its
 * store's empty record. Undefined, so nothing is reclaimed, when either record cannot be read, the strict read refuses
 * it, or any committed reference is not an object with a whole PDF digest and a whole preview digest.
 */
export function committedPaperDigests(directory: string): ReadonlySet<string> | undefined {
  const billing = readCurrentRecord(directory, billingBackupFiles.record, { invoices: {} });
  const draws = readCurrentRecord(directory, drawsBackupFiles.record, { jobs: {} });
  if (!billing || !draws) return undefined;
  let papers: CommittedPaper[];
  try {
    papers = committedPapers(billing, draws, true);
  } catch (error) {
    if (error instanceof MalformedPaperRecord) return undefined;
    throw error;
  }
  const digests = new Set<string>();
  for (const { reference } of papers) {
    if (!reference || typeof reference !== 'object' || Array.isArray(reference)) return undefined;
    const { sha256, previewSha256 } = reference as Record<string, unknown>;
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) return undefined;
    if (typeof previewSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(previewSha256)) return undefined;
    digests.add(sha256);
  }
  return digests;
}

/**
 * Refuse the whole backup unless each committed PDF and its metadata are present and verified.
 * Canonical paths win; an authorized deterministic staging pair is archived once under its canonical paths.
 */
function checkCommittedPapers(
  directory: string,
  entries: Map<string, KeptEntry>,
  kept: KeptEntry[],
  excluded: string[],
  billing: Record<string, unknown>,
  draws: Record<string, unknown>,
) {
  let promotedAny = false;
  for (const { reference, staged, stageKind, label, details, verifyMetadata } of committedPapers(billing, draws)) {
    const { sha256, previewSha256 } = table(reference);
    const valid = typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256) && typeof previewSha256 === 'string';
    const paths = valid ? keptPaperPaths(sha256) : undefined;
    const pdf = paths && entries.get(paths.pdf);
    const metadata = paths && entries.get(paths.metadata);
    let whole = valid && verifyKeptPair(pdf, metadata, reference as KeptDrawPaper, sha256, verifyMetadata);
    if (!whole && valid && staged && !pdf && !metadata) {
      const promoted = readStagedPair(directory, sha256, reference as KeptDrawPaper, stageKind);
      if (promoted) {
        entries.set(promoted.pdf.path, promoted.pdf);
        entries.set(promoted.metadata.path, promoted.metadata);
        kept.push(promoted.pdf, promoted.metadata);
        if (promoted.cleanDirectory) {
          const at = excluded.indexOf(promoted.directoryPath);
          if (at !== -1) excluded.splice(at, 1);
        }
        promotedAny = true;
        whole = true;
      }
    }
    if (!whole) {
      throw new OperationFailure('backup_incomplete_invoice_paper',
        'The backup was not made: the kept PDF of ' + label + ' is missing or damaged. Put back that file from an earlier backup, then try again.',
        { ...details, sha256 });
    }
  }
  if (promotedAny) kept.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path));
}

/**
 * Refuse the whole backup unless each filed original that a Draw carried from earlier records refers to, for its
 * current submission and each earlier version, is in the backup with the recorded SHA-256 and length.
 */
function checkCarriedOriginals(entries: Map<string, KeptEntry>, draws: Record<string, unknown>) {
  for (const [jobId, value] of Object.entries(table(draws.jobs))) {
    const book = table(table(value).book);
    for (const drawValue of Array.isArray(book.draws) ? book.draws : []) {
      const draw = table(drawValue);
      const issue = table(draw.issue);
      const priors = Array.isArray(draw.priorIssues) ? draw.priorIssues.map((prior) => table(prior).original) : [];
      for (const original of [issue.original, ...priors]) {
        // A revision carried without its original refers to no file, so there is nothing to back up for it.
        if (original === undefined || table(original).unavailable === true) continue;
        const { sha256, byteLength, fileName } = table(original);
        const entry = typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256) ? entries.get('bill-documents/' + jobId + '/' + sha256) : undefined;
        if (!entry || entry.unclaimed || entry.sha256 !== sha256 || entry.byteLength !== byteLength) {
          throw new OperationFailure('backup_incomplete_draw_original',
            'The backup was not made: the filed original ' + String(fileName) + ' of Draw ' + String(issue.drawNumber) + ' of job ' + jobId
              + ' is missing or damaged. Put back that file from an earlier backup, then try again.',
            { jobId, drawId: draw.drawId, drawNumber: issue.drawNumber, fileName, sha256 });
        }
      }
    }
  }
}

function snapshot(directory: string, madeAt: string) {
  // Inventory and preflight are synchronous like the stores' writes. Every byte
  // is checked before a response can advertise the backup as a whole.
  const { entries, excluded } = inventory(directory);
  const kept: KeptEntry[] = entries.map((entry) => {
    if (entry.unclaimed || !held(entry.path)) return { ...entry, ...fingerprint(directory, entry.sourcePath) };
    const chunks: Buffer[] = [];
    const facts = fingerprint(directory, entry.sourcePath, (bytes) => chunks.push(bytes));
    return { ...entry, ...facts, bytes: Buffer.concat(chunks) };
  });
  const byPath = new Map(kept.map((entry) => [entry.path, entry]));
  const jobs = record(byPath, jobBackupFiles.record);
  const schedules = record(byPath, scheduleBackupFiles.record);
  const draws = record(byPath, drawsBackupFiles.record);
  const billing = record(byPath, billingBackupFiles.record);
  checkCommittedPapers(directory, byPath, kept, excluded, billing, draws);
  checkCarriedOriginals(byPath, draws);
  const names = new Set(kept.filter((entry) => !entry.unclaimed).map((entry) => entry.path));
  const count = (value: unknown) => Object.keys(table(value)).length;
  const manifest: BackupManifest = {
    schema: 'projects-backup/v1',
    madeAt,
    entries: kept.map(({ path, byteLength, sha256 }) => ({ path, byteLength, sha256 })),
    unclaimed: kept.filter((entry) => entry.unclaimed).map(({ sourcePath, path, byteLength }) => ({ sourcePath, path, byteLength })),
    leftOut: excluded,
    counts: {
      jobs: count(jobs.jobs),
      schedules: count(schedules.schedules),
      drawBooks: count(draws.jobs),
      invoices: count(billing.invoices),
      customers: count(billing.customers),
      files: [...names].filter((path) => !stores.some((store) => store.record === path)).length,
    },
    totalBytes: kept.reduce((total, entry) => total + entry.byteLength, 0),
  };
  return { manifest, kept };
}

export function backupManifest(directory: string, madeAt: string): BackupManifest {
  return snapshot(directory, madeAt).manifest;
}

function readOptionalRecord(directory: string, entries: readonly InventoryEntry[], recordPath: string): Record<string, unknown> | undefined {
  const entry = entries.find((item) => !item.unclaimed && item.path === recordPath);
  if (!entry) return {};
  const chunks: Buffer[] = [];
  fingerprint(directory, entry.sourcePath, (bytes) => chunks.push(bytes));
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Resolve an authorized staged invoice or proposal paper alias when canonical publication has not finished yet. */
function stagedBackupSource(directory: string, entries: readonly InventoryEntry[], path: string): string | undefined {
  const match = /^paper\/([a-f0-9]{64})\/file\.(pdf|json)$/.exec(path);
  if (!match) return undefined;
  const [, dirSha, extension] = match as unknown as [string, string, 'pdf' | 'json'];
  const billing = readOptionalRecord(directory, entries, billingBackupFiles.record);
  const draws = readOptionalRecord(directory, entries, drawsBackupFiles.record);
  if (!billing || !draws) return undefined;
  const authorized = committedPapers(billing, draws).find((paper) => {
    if (!paper.staged) return false;
    const { sha256, previewSha256 } = table(paper.reference);
    return sha256 === dirSha && typeof previewSha256 === 'string';
  });
  if (!authorized) return undefined;
  const verified = readStagedPair(directory, dirSha, authorized.reference as KeptDrawPaper, authorized.stageKind);
  if (!verified) return undefined;
  return extension === 'pdf' ? verified.pdf.sourcePath : verified.metadata.sourcePath;
}

export function readBackupEntry(directory: string, path: string, sha256: string, offset: number, length: number) {
  if (!safeBackupPath(path)) invalid('path', 'must be a path relative to the data folder, using /');
  const { entries } = inventory(directory);
  const listed = entries.find((entry) => entry.path === path);
  const sourcePath = listed?.sourcePath ?? stagedBackupSource(directory, entries, path);
  if (!sourcePath) {
    throw new OperationFailure('backup_entry_unknown', path + ' is not in the backup.', { path });
  }
  const range: Buffer[] = [];
  const entry = fingerprint(directory, sourcePath, (bytes, start) => {
    if (start < offset + length && offset < start + bytes.length) {
      range.push(bytes.subarray(Math.max(0, offset - start), offset + length - start));
    }
  });
  if (entry.sha256 !== sha256) {
    throw new OperationFailure('backup_changed', path + ' changed. Start again with backup.export.', { path });
  }
  if (offset > entry.byteLength) invalid('offset', 'must be within the entry');
  return { path, sha256, byteLength: entry.byteLength, offset, bytesBase64: Buffer.concat(range).toString('base64') };
}

/** Stream an entry and stop before the next one, and the ZIP's directory, unless it still has the preflight's bytes. */
function* unchangedChunks(directory: string, entry: KeptEntry): Generator<Buffer> {
  const sha256 = createHash('sha256');
  for (const bytes of fileChunks(directory, entry.sourcePath, entry.byteLength)) {
    sha256.update(bytes);
    yield bytes;
  }
  if (sha256.digest('hex') !== entry.sha256) {
    throw new OperationFailure('backup_changed', entry.sourcePath + ' changed while the backup was made. Start again.', { path: entry.path });
  }
}

export function backupZip(directory: string, now: Date) {
  const { manifest, kept } = snapshot(directory, now.toISOString());
  const manifestBytes = Buffer.from(JSON.stringify(manifest) + '\n');
  let zip: ReturnType<typeof planZip>;
  try {
    zip = planZip([{ path: 'backup.json', byteLength: manifestBytes.length, crc: crc32(manifestBytes) }, ...kept]);
  } catch (error) {
    throw new OperationFailure('backup_too_large', (error as Error).message);
  }
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const date = pad(now.getFullYear(), 4) + pad(now.getMonth() + 1) + pad(now.getDate());
  const time = pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
  const fileName = 'projects-backup-' + date + '-' + time + '.zip';
  const sources = new Map(kept.map((entry) => [entry.path, entry]));
  function* chunks() {
    for (const entry of zip.local) {
      yield entry.header;
      if (entry.path === 'backup.json') yield manifestBytes;
      else yield* unchangedChunks(directory, sources.get(entry.path)!);
    }
    yield* zip.tail;
  }
  return { manifest, fileName, byteLength: zip.byteLength, chunks };
}
