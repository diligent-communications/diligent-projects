/**
 * Shared read-only catalog operations decoupled from `node:fs` via runtime ports.
 * Used by both local Node (`server/*-operations.ts`) and Cloudflare Workers (`cloudflare/hosted-operations.ts`)
 * so adjacent screen reads (`billing.get_settings`, `documents.wording_status`, `documents.read_wording`,
 * `contract.read`, `draws.read_history_original`) share one exact catalog definition with zero drift.
 */
import {
  defaultNextNumber,
  defaultPrefix,
  invoiceNumberText,
  type BillingSettings,
  type Business,
} from '../src/billing/model.ts';
import {
  exclusionsId,
  isPaperId,
  paperIds,
  type ListEntry,
  type LoadFacts,
  type PaperEntry,
  type Slot,
  type WordingId,
  type WordingRead,
  type WordingStatus,
} from '../src/documents/wording.ts';
import { readContract, type ContractAcceptance } from '../src/draws/contract.ts';
import { findDraw } from '../src/draws/engine.ts';
import { DrawsError, errorMessage, isFiledOriginal, messageForCode, type CarriedOriginal, type Draw } from '../src/draws/model.ts';
import { ownerContractAmounts } from '../src/draws/owner-items.ts';
import {
  invalid,
  jobIdField,
  OperationFailure,
  readJobOrThrow,
  type FieldSchema,
  type OperationContext,
  type OperationDefinition,
} from './catalog.ts';
import { estimateLockState } from './estimate-lock-core.ts';
import type { JobStore } from './job-store-types.ts';
import { bytesToBase64 } from './paper-render.ts';
import {
  readAcceptedEstimatePacket,
  type DrawsReadPort,
  type DrawsRecord,
  type DrawsStorePort,
  type WordingDatabaseView,
} from './runtime-ports.ts';

const emptyBusiness: Business = {
  name: '',
  address: '',
  phone: '',
  email: '',
  website: '',
  signerName: '',
  signerTitle: '',
};

/** Default unconfigured read-only Billing settings (no settings writes hosted yet). */
export function defaultReadOnlyBillingSettings(): BillingSettings {
  return {
    revision: 1,
    prefix: defaultPrefix,
    nextNumber: defaultNextNumber,
    business: { ...emptyBusiness },
    logo: null,
    waivers: {
      signerName: '',
      signerTitle: '',
      progressText: '',
      finalText: '',
      enabled: false,
    },
    contract: {
      signerName: '',
      signerTitle: '',
      text: '',
    },
  };
}

/** Default empty read-only Wording state (no wording writes hosted yet). */
export function defaultReadOnlyWordingDatabase(): WordingDatabaseView {
  return {
    revision: 1,
    waiverOnEveryDraw: false,
    papers: {},
    lists: {},
  };
}

function statusFacts(entry?: LoadFacts) {
  return {
    loaded: entry !== undefined,
    sample: entry?.sample ?? null,
    source: entry?.source ?? null,
    loadedAt: entry?.loadedAt ?? null,
    loadedBy: entry?.loadedBy ?? null,
    sha256: entry?.sha256 ?? null,
  };
}

export function paperStatusView(entry?: PaperEntry) {
  const filledSlots = entry ? (Object.keys(entry.slots) as Slot[]).filter((slot) => entry.slots[slot]?.trim()) : [];
  return { ...statusFacts(entry), filledSlots };
}

export function listStatusView(entry?: ListEntry) {
  return { ...statusFacts(entry), rowCount: entry?.rows.length ?? 0 };
}

export function wordingStatusView(database: WordingDatabaseView): WordingStatus {
  return {
    revision: database.revision,
    waiverOnEveryDraw: database.waiverOnEveryDraw,
    papers: Object.fromEntries(paperIds.map((id) => [id, paperStatusView(database.papers[id])])) as WordingStatus['papers'],
    lists: { [exclusionsId]: listStatusView(database.lists[exclusionsId]) },
  };
}

/** Shared `billing.get_settings` operation over a Billing settings read port. */
export function createBillingGetSettingsOperation(ports: {
  readSettings: (store: JobStore, at: string) => BillingSettings;
}): OperationDefinition {
  return {
    name: 'billing.get_settings',
    tool: 'billing_get_settings',
    title: 'Read Billing settings',
    description: 'Read the invoice number settings, business profile and logo facts, Washington Notice to Customer details, document wording and signer, and settings revision.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'Billing settings',
    app: 'Settings',
    appRoutes: [],
    input: { properties: {}, required: [] },
    run(context) {
      const settings = ports.readSettings(context.store, context.now());
      return { ...settings, nextNumberText: invoiceNumberText(settings.prefix, settings.nextNumber) };
    },
  };
}

function missingWording(id: WordingId): never {
  throw new OperationFailure('wording_not_loaded', `Wording for ${id} is not loaded.`, { paper: id });
}

/** Shared `documents.wording_status` and `documents.read_wording` operations over a wording read port. */
export function createDocumentsReadOperations(ports: {
  readWording: (store: JobStore, at: string) => WordingDatabaseView;
}): readonly OperationDefinition[] {
  const paper: FieldSchema = { type: 'string', enum: [...paperIds, exclusionsId], description: 'Paper or list ID.' };

  const status: OperationDefinition = {
    name: 'documents.wording_status',
    tool: 'documents_wording_status',
    access: 'read',
    title: 'Read wording status',
    description: 'Read the revision, waiver switch and load facts without the text.',
    app: 'Settings: Documents status',
    appRoutes: [],
    subject: 'document wording status',
    revisioned: false,
    idempotent: true,
    destructive: false,
    input: { properties: {}, required: [] },
    run(context) {
      return wordingStatusView(ports.readWording(context.store, context.now()));
    },
  };

  const read: OperationDefinition = {
    name: 'documents.read_wording',
    tool: 'documents_read_wording',
    access: 'read',
    title: 'Read a paper or list',
    description: 'Read wording and its source information.',
    app: 'Settings: Documents: View',
    appRoutes: [],
    subject: 'document wording status',
    revisioned: false,
    idempotent: true,
    destructive: false,
    input: { properties: { paper }, required: ['paper'] },
    run(context, input): WordingRead {
      const database = ports.readWording(context.store, context.now());
      const id = input.paper as string;
      if (id === exclusionsId) {
        const entry = database.lists[id];
        if (!entry) missingWording(id);
        return { ...listStatusView(entry), ...entry, paper: id };
      }
      if (!isPaperId(id)) invalid('paper', 'is not a paper or list ID');
      const entry = database.papers[id];
      if (!entry) missingWording(id);
      return { ...paperStatusView(entry), ...entry, paper: id };
    },
  };

  return [status, read];
}

function acceptedEstimateStanding(context: OperationContext, record: DrawsRecord | null, jobId: string): ContractAcceptance {
  const job = readJobOrThrow(context.store, jobId);
  const { acceptedRevision, locked } = estimateLockState(context.store, record, job);
  const frozen = readAcceptedEstimatePacket(record?.book ?? null, acceptedRevision);
  return {
    acceptedRevision,
    locked,
    packetDigest: frozen?.packet.digest ?? null,
    contractPaper: frozen?.contractPaper ?? null,
  };
}

/** Shared `contract.read` operation over a Draws read port. */
export function createContractReadOperation(ports: {
  drawsFor: (store: JobStore) => DrawsReadPort;
}): OperationDefinition {
  return {
    name: 'contract.read',
    tool: 'contract_read',
    title: 'Read contract standing',
    description: 'Read the current contract status, accepted estimate revision, packet digest and signing history. On a job whose carried billing is held, billingHeld is true and billingHold explains the hold.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'Draw book',
    app: 'Agents only for now',
    appRoutes: [],
    input: { properties: { jobId: jobIdField }, required: ['jobId'] },
    run(context, input) {
      const jobId = input.jobId as string;
      const record = ports.drawsFor(context.store).read(jobId);
      const acceptance = acceptedEstimateStanding(context, record, jobId);
      return {
        jobId,
        revision: record?.revision ?? null,
        data: {
          ...readContract(record?.book ?? null, acceptance),
          ...(record?.book.ownerItemAdjustments?.length ? { ownerContract: ownerContractAmounts(record.book) } : {}),
        },
      };
    },
  };
}

/**
 * The original a Draw refers to: its current submission, or the earlier version with this SHA-256.
 * Shared by local `history-transfer-operations.ts` and hosted read-only carried original reads.
 */
export function referencedHistoryOriginal(
  draw: Draw,
  sha256: string | undefined,
): { version: 'current' | 'earlier'; submittedOn: string; original: CarriedOriginal } | null {
  const current = draw.issue?.original;
  if (!current) return null;
  if (sha256 === undefined || (isFiledOriginal(current) && sha256 === current.sha256)) {
    return { version: 'current', submittedOn: draw.issue!.snapshot.issueDate, original: current };
  }
  const earlier = (draw.priorIssues ?? []).find((prior) => isFiledOriginal(prior.original) && prior.original.sha256 === sha256);
  return earlier ? { version: 'earlier', submittedOn: earlier.issueDate, original: earlier.original! } : null;
}

const sha256Field: FieldSchema = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'SHA-256 of the file bytes, 64 lowercase hex characters.' };

/** Shared read-only `draws.read_history_original` operation over a Draws store port. */
export function createReadHistoryOriginalOperation(ports: {
  drawsFor: (store: JobStore) => Pick<DrawsStorePort, 'read' | 'readBillDocument'>;
}): OperationDefinition {
  return {
    name: 'draws.read_history_original',
    tool: 'draws_read_history_original',
    title: 'Read a filed Draw original',
    description: 'Read the filed original of a Draw carried from earlier records, or of one of its earlier versions by sha256, with its bytes (base64) checked against the SHA-256. Refused with unknown_document when the Draw has no such original, and history_original_unavailable when its file is missing or does not match, or (reason not_in_source) when the Draw was carried without one.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'Draw book',
    app: 'Draws: a carried Draw’s Packet view, Open or Download the filed original',
    appRoutes: [],
    input: {
      properties: {
        jobId: jobIdField,
        drawId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$', description: 'Draw ID.' },
        sha256: { ...sha256Field, description: 'An earlier version’s SHA-256. Left out, the current submission.' },
      },
      required: ['jobId', 'drawId'],
    },
    run(context, input) {
      const jobId = input.jobId as string;
      const draws = ports.drawsFor(context.store);
      const record = draws.read(jobId);
      if (!record) {
        if (context.store.readJob(jobId)) {
          throw new OperationFailure(
            'estimate_not_accepted',
            `Job ${jobId} is still a Prospect: its estimate is not accepted, so it has no Draws yet. Accept the estimate first (estimate.accept).`,
            { jobId },
          );
        }
        throw new OperationFailure('unknown_job', messageForCode('unknown_job'), { jobId });
      }
      try {
        const draw = findDraw(record.book, input.drawId as string);
        const found = referencedHistoryOriginal(draw, input.sha256 as string | undefined);
        if (!found) {
          throw new OperationFailure('unknown_document', 'This Draw has no filed original with that SHA-256.', {
            drawId: draw.drawId,
            sha256: input.sha256 ?? null,
          });
        }
        const { original, version, submittedOn } = found;
        if (!isFiledOriginal(original)) {
          throw new OperationFailure(
            'history_original_unavailable',
            `Draw ${draw.issue!.drawNumber} was carried without its original: the source records hold no file for revision ${original.sourceRevision}. Projects keeps no copy and makes none in its place.`,
            { drawId: draw.drawId, drawNumber: draw.issue!.drawNumber, sourceRevision: original.sourceRevision, reason: 'not_in_source' },
          );
        }
        const details = { drawId: draw.drawId, drawNumber: draw.issue!.drawNumber, fileName: original.fileName, sha256: original.sha256 };
        let bytes: Uint8Array | null;
        try {
          bytes = draws.readBillDocument(record.book.jobId, original.sha256);
        } catch {
          throw new OperationFailure(
            'history_original_unavailable',
            `The filed original ${original.fileName} of Draw ${details.drawNumber} does not match its SHA-256, so it is not shown. Restore it from a backup.`,
            { ...details, reason: 'damaged' },
          );
        }
        if (!bytes) {
          throw new OperationFailure(
            'history_original_unavailable',
            `The filed original ${original.fileName} of Draw ${details.drawNumber} is not stored. Restore it from a backup.`,
            { ...details, reason: 'missing' },
          );
        }
        if (bytes.byteLength !== original.byteLength) {
          throw new OperationFailure(
            'history_original_unavailable',
            `The filed original ${original.fileName} of Draw ${details.drawNumber} is not the recorded size, so it is not shown. Restore it from a backup.`,
            { ...details, reason: 'damaged' },
          );
        }
        return {
          jobId,
          revision: record.revision,
          data: {
            ...details,
            version,
            submittedOn,
            document: original,
            mediaType: original.mediaType,
            byteLength: original.byteLength,
            bytesBase64: bytesToBase64(bytes),
          },
        };
      } catch (error) {
        if (error instanceof DrawsError) {
          throw new OperationFailure(error.code, errorMessage(error), Object.keys(error.details).length > 0 ? error.details : undefined);
        }
        throw error;
      }
    },
  };
}
