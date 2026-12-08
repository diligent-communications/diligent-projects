/**
 * Hosted Cloudflare catalog runner.
 *
 * Runs enabled operations through the exact shared catalog workflows (`server/job-workflow.ts`,
 * `server/estimate-workflow.ts`, `server/draws-workflow.ts`, `server/paper-read-workflow.ts`,
 * `server/hosted-reads.ts`, `server/schedule-workflow.ts`, `server/theme-workflow.ts`)
 * using small concrete runtime ports for the hosted Durable Object + R2 + Static Assets environment
 * and a narrow operation allowlist. Operations outside the allowlist fail closed with HTTP 501
 * (`operation_not_hosted_yet`).
 *
 * Async custody boundary (`runHostedOperationAsync`):
 * - `estimate.accept` runs in 3 strict phases:
 *   1. Synchronous DO SQLite replay check, source/revision pinning, pure `buildAcceptEstimatePlan`,
 *      and synchronous proposal framing (catching unsupported Unicode before any async I/O).
 *   2. Async `ASSETS` font prefetch, bounded PDF render, write-once R2 put, and mandatory R2 readback
 *      verifying exact byteLength, `%PDF-` header, and SHA-256 digest (no byte substitution).
 *   3. One single synchronous SQLite transaction (`store.transaction`) re-checking replay, revalidating
 *      source job, schedule, and draws revisions, and committing `kept_papers`, `draws_books`,
 *      `draws_revisions`, and `draws_requests` atomically.
 * - `paper.estimate`, `paper.draw`, and `draws.read_history_original` prefetch only the bounded
 *   verified R2 blobs or `ASSETS` fonts needed for that single request, then execute the exact
 *   shared synchronous catalog operation.
 */
import { maxLogoBytes, type BillingSettings, type BusinessLogo } from '../src/billing/model.ts';
import type { Actor, JobSnapshot, SubmitResult } from '../src/jobs/revision.ts';
import { drawPaper, drawPaperTextMode, drawPaperUnsupportedTextMessage, frameDrawPaper } from '../src/documents/draw-paper.ts';
import type { KeptDrawPaper, PaperFile, PaperLogo } from '../src/documents/paper.ts';
import { paperFallbackFaces } from '../src/documents/paper-frame.ts';
import { UnsupportedPaperText } from '../src/documents/paper-text.ts';
import {
  frameProposalPaper,
  proposalAllowanceDisclosurePaperId,
  proposalPaperFileName,
  proposalPaperIdentity,
  proposalPaperLayout,
  proposalTextMode,
  type ProposalPaperDocument,
} from '../src/documents/proposal-paper.ts';
import type { DrawCommandType } from '../src/draws/commands.ts';
import { isBillingHeld, isFiledOriginal, maxBillDocumentBytes } from '../src/draws/model.ts';
import { buildDraftPacketPreview } from '../src/draws/packet.ts';
import { logoMediaType, parseBusinessLogo, verifyBusinessLogoBytes } from '../server/billing-logo-core.ts';
import { billingSettingsRefusals, createBillingSettingsOperations } from '../server/billing-settings-workflow.ts';
import {
  OperationFailure,
  executeOperation,
  formatCatalogView,
  validActor,
  validateInput,
  workflowHttpStatus,
  type OperationAnswer,
  type OperationContext,
  type OperationDefinition,
  type OperationRefusal,
  type Workflow,
} from '../server/catalog.ts';
import { createDocumentsWordingOperations, documentsWordingRefusals } from '../server/documents-workflow.ts';
import {
  approvedSourceOperations, approvedSourceRefusals, createApprovedSourceOperations, isApprovedSourceOperation,
} from '../server/approved-source-workflow.ts';
import { runApprovedSourceOperation, type CustodyContext } from './approved-source-custody.ts';
import { retryR2 } from './r2-retry.ts';
import {
  DrawsRefusal,
  buildAcceptEstimatePlan,
  createDrawsWorkflow,
  drawsRefusals,
  writeRequest,
} from '../server/draws-workflow.ts';
import { badSnapshot } from '../server/estimate-core.ts';
import { createEstimateWorkflow } from '../server/estimate-workflow.ts';
import {
  createContractReadOperation,
  createReadHistoryOriginalOperation,
  referencedHistoryOriginal,
} from '../server/hosted-reads.ts';
import { hashBytes, type JobStore } from '../server/job-store-types.ts';
import { createJobWorkflow } from '../server/job-workflow.ts';
import { acceptedPacketByDigest, buildWorkingProposalPaper, createPaperDrawOperation, createPaperEstimateOperation } from '../server/paper-read-workflow.ts';
import { bytesToBase64, previewDigest, renderProposalPaperFile } from '../server/paper-render.ts';
import {
  ownValue,
  type BillingSettingsStorePort,
  type DatedScheduleReadPort,
  type DrawsReadPort,
  type DrawsStorePort,
  type KeptProposalPaperPort,
  type PaperFontPort,
  type PaperProfilePort,
  type PreviewSettingsPort,
  type ScheduleStorePort,
  type StoredDocumentVerifyPort,
  type ThemeStorePort,
  type WordingDatabaseView,
  type WordingStorePort,
} from '../server/runtime-ports.ts';
import { readDatedScheduleFromPort } from '../server/schedule-read.ts';
import { createScheduleWorkflow } from '../server/schedule-workflow.ts';
import { createThemeWorkflow } from '../server/theme-workflow.ts';
import {
  hostedWorkingContractOperation, readHostedWorkingContract, type HostedContractConverter,
} from './hosted-contract-preview.ts';
import { loadHostedPaperFonts } from './paper-fonts.ts';
import { DEFAULT_WORKSPACE_TIMEZONE, resolveWorkspaceTimeZone, workspaceBusinessDate } from './timezone.ts';
import type { AssetFetcher, R2BucketLike } from './types.ts';
import type { HostedWorkspaceStore } from './workspace-store.ts';

/** Bounded maximum size of a rendered or read kept paper PDF (16 MiB). */
export const MAX_KEPT_PAPER_BYTES = 16 * 1024 * 1024;

/**
 * The sole documented synthetic preview workspace identity (`wrangler.jsonc` -> `env.preview.vars.WORKSPACE_ID`).
 * Every other workspace ID is treated as a real-class workspace and fails closed on acceptance until required
 * Business Settings and approved applicable wording are configured.
 */
export const SYNTHETIC_PREVIEW_WORKSPACE_ID = 'synthetic-preview';

export function isSyntheticPreviewWorkspace(workspaceId: string): boolean {
  return workspaceId === SYNTHETIC_PREVIEW_WORKSPACE_ID;
}

/** Exact Business Settings fields required before a real-class hosted workspace can freeze an accepted estimate. */
export const REQUIRED_HOSTED_ACCEPT_BUSINESS_FIELDS = [
  ['name', 'Business name', 'business'],
  ['address', 'Address', 'business'],
  ['phone', 'Phone', 'business'],
  ['email', 'Email', 'business'],
  ['signerName', 'Signer', 'documents'],
  ['signerTitle', "Signer's title", 'documents'],
] as const;

/**
 * Server-side hosted acceptance setup gate.
 * On real-class workspaces (every workspace other than exact `'synthetic-preview'`), refuses `estimate.accept`
 * with an actionable `acceptance_setup_required` (409) or `wording_is_sample` (422) before freezing an empty
 * business profile or missing/unapproved applicable wording (including `proposal.allowance_disclosure` on an
 * allowance job). Missing `contract.terms` does not block Estimate acceptance; loaded sample wording is still refused.
 */
export function checkHostedRealWorkspaceAcceptSetup(params: {
  workspaceId: string;
  settings: BillingSettings;
  wording: WordingDatabaseView;
  hasAllowances: boolean;
}): void {
  if (isSyntheticPreviewWorkspace(params.workspaceId)) return;

  const missingBusinessKeys: string[] = [];
  const missingBusinessLabels: string[] = [];
  const missingSignerLabels: string[] = [];
  for (const [key, label, section] of REQUIRED_HOSTED_ACCEPT_BUSINESS_FIELDS) {
    if (!params.settings.business[key].trim()) {
      missingBusinessKeys.push(key);
      if (section === 'business') missingBusinessLabels.push(label);
      else missingSignerLabels.push(label);
    }
  }

  const missingWordingKeys: string[] = [];
  const missingWordingLabels: string[] = [];
  const contractTerms = params.wording.papers['contract.terms'];
  if (contractTerms?.sample) {
    throw new DrawsRefusal('wording_is_sample', 'Wording for contract.terms is sample wording and cannot be accepted.', {
      paper: 'contract.terms',
    });
  }

  if (params.hasAllowances) {
    const allowanceWording = params.wording.papers[proposalAllowanceDisclosurePaperId];
    if (!allowanceWording || !allowanceWording.slots.body.trim()) {
      missingWordingKeys.push(proposalAllowanceDisclosurePaperId);
      missingWordingLabels.push('Proposal allowance disclosure');
    } else if (allowanceWording.sample) {
      throw new DrawsRefusal('wording_is_sample', undefined, {
        paper: proposalAllowanceDisclosurePaperId,
      });
    }
  }

  if (missingBusinessKeys.length === 0 && missingWordingKeys.length === 0) return;

  const sections: string[] = [];
  const issues: string[] = [];
  if (missingBusinessLabels.length > 0) {
    const detail = `Settings → Business: ${missingBusinessLabels.join(', ')}.`;
    sections.push(detail);
    issues.push(`Complete ${detail}`);
  }
  const documentsMissing = [...missingSignerLabels, ...missingWordingLabels];
  if (documentsMissing.length > 0) {
    const detail = `Settings → Documents: ${documentsMissing.join(', ')}.`;
    sections.push(detail);
    issues.push(`Complete ${detail}`);
  }

  throw new DrawsRefusal(
    'acceptance_setup_required',
    `Complete required workspace setup before accepting this estimate. Missing in ${sections.join(' Missing in ')}`,
    {
      missingBusinessFields: missingBusinessKeys,
      missingWording: missingWordingKeys,
      issues,
    },
  );
}

const HOSTED_DRAW_COMMANDS: readonly DrawCommandType[] = [
  'create_draft',
  'remove_draft',
  'mark_draw_final',
  'set_line_amount',
  'apply_percent_complete',
  'bill_remainder',
  'apply_suggestion',
  'set_line_note',
  'set_manual_cost',
  'set_cost_override',
  'set_markup',
  'mark_line_done',
  'finish_line',
  'reopen_line',
];

/** Narrow hosted operation allowlist. Unlisted operations fail closed with 501 `operation_not_hosted_yet`. */
export const HOSTED_OPERATION_ALLOWLIST: ReadonlySet<string> = new Set([
  'job.list',
  'template.read',
  'job.create',
  'job.read',
  'revision.read',
  'job.update_details',
  'estimate.start',
  'estimate.read',
  'estimate.import',
  'estimate.set_quantity',
  'estimate.set_manual_cost',
  'estimate.reconnect',
  'estimate.set_default_markup',
  'estimate.set_tax_rate',
  'estimate.set_taxable',
  'estimate.put_category',
  'estimate.move_category',
  'estimate.remove_category',
  'estimate.put_item',
  'estimate.move_item',
  'estimate.remove_item',
  'estimate.put_line',
  'estimate.move_line',
  'estimate.remove_line',
  'estimate.rename_category',
  'estimate.rename_item',
  'estimate.rename_line',
  'proposal.put_row',
  'proposal.remove_row',
  'proposal.set_overview',
  'proposal.set_schedule_template',
  'proposal.set_plans',
  'preview.read',
  'estimate.accept',
  'estimate.lock_status',
  'draws.get_book',
  'draws.get_draw',
  'draws.history',
  'draws.line_finish_quote',
  'draws.read_history_original',
  'draws.create_draft',
  'draws.remove_draft',
  'draws.mark_draw_final',
  'draws.set_line_amount',
  'draws.apply_percent_complete',
  'draws.bill_remainder',
  'draws.apply_suggestion',
  'draws.set_line_note',
  'draws.set_manual_cost',
  'draws.set_cost_override',
  'draws.set_markup',
  'draws.mark_line_done',
  'draws.finish_line',
  'draws.reopen_line',
  'paper.estimate',
  'paper.draw',
  'billing.get_settings',
  'billing.update_settings',
  'billing.set_logo',
  'billing.remove_logo',
  'billing.read_logo',
  'documents.wording_status',
  'documents.read_wording',
  'documents.load_wording',
  'documents.remove_wording',
  'documents.update_settings',
  ...approvedSourceOperations,
  'contract.read',
  'schedule.templates',
  'schedule.read',
  'schedule.calendar',
  'schedule.start',
  'schedule.anchor.set',
  'schedule.task.start',
  'schedule.task.duration',
  'schedule.task.finish',
  'schedule.task.link',
  'schedule.task.mode',
  'schedule.task.confirmation',
  'schedule.task.assign',
  'schedule.task.completion',
  'schedule.task.rename',
  'schedule.task.add',
  'schedule.task.remove',
  'schedule.save',
  'theme.list',
  'theme.choose',
]);

export type HostedRuntimePorts = {
  drawsFor: (store: JobStore) => DrawsReadPort | DrawsStorePort;
  schedulesFor: (store: JobStore) => ScheduleStorePort;
  billingSettingsFor?: (store: JobStore) => BillingSettingsStorePort;
  wordingFor?: (store: JobStore) => WordingStorePort;
  readBillingSettings: PreviewSettingsPort;
  readDatedSchedule: DatedScheduleReadPort;
  verifyStoredDocument: StoredDocumentVerifyPort;
  themeStoreFor: (store: JobStore) => ThemeStorePort;
  paperProfile?: PaperProfilePort;
  fonts?: () => PaperFontPort;
  keptProposals?: KeptProposalPaperPort;
  timeZone?: string;
};

export type HostedAsyncContext = CustodyContext & {
  contractConverter?: HostedContractConverter;
  assets?: AssetFetcher;
  timeZone?: string;
};

type RequestScopedState = {
  timeZone: string;
  now: () => string;
  fonts?: PaperFontPort;
  stagedProposal?: {
    reference: KeptDrawPaper;
    expectedPreviewSha256: string;
  };
  stagedLogo?: {
    document: BusinessLogo;
    encoded: string;
  };
  prefetchedLogos: Map<string, { document: BusinessLogo; bytesBase64: string }>;
  prefetchedProposals: Map<string, { file: PaperFile; preview: ProposalPaperDocument }>;
  prefetchedHistoryOriginals: Map<string, Uint8Array | 'damaged'>;
};

function hasPdfHeader(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 5
    && bytes[0] === 0x25
    && bytes[1] === 0x50
    && bytes[2] === 0x44
    && bytes[3] === 0x46
    && bytes[4] === 0x2d;
}

function base64ToBytes(encoded: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(encoded, 'base64'));
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function unsupportedProposalFailure(error: UnsupportedPaperText): OperationFailure {
  const hex = error.codePoint.toString(16).toUpperCase().padStart(4, '0');
  return new OperationFailure(
    'proposal_text_unsupported',
    `The proposal PDF cannot print Unicode U+${hex}. The source text is still saved.`,
    { ...(error.field ? { field: error.field } : {}), codePoint: error.codePoint, unicode: `U+${hex}` },
  );
}

function unsupportedDrawFailure(error: UnsupportedPaperText): OperationFailure {
  const hex = error.codePoint.toString(16).toUpperCase().padStart(4, '0');
  return new OperationFailure(
    'draw_text_unsupported',
    drawPaperUnsupportedTextMessage(error),
    { ...(error.field ? { field: error.field } : {}), codePoint: error.codePoint, unicode: `U+${hex}` },
  );
}

function isDrawsStorePort(port: DrawsReadPort | DrawsStorePort): port is DrawsStorePort {
  return typeof (port as DrawsStorePort).create === 'function' && typeof (port as DrawsStorePort).apply === 'function';
}

function asDrawsStorePort(port: DrawsReadPort | DrawsStorePort): DrawsStorePort {
  if (isDrawsStorePort(port)) return port;
  const unsupported = (): never => {
    throw new OperationFailure('operation_not_hosted_yet', 'Draws write store is not configured on this read-only port.');
  };
  return {
    read: port.read,
    jobIds: port.jobIds,
    readRevision: () => null,
    create: unsupported,
    apply: unsupported,
    writeBillDocument: unsupported,
    readBillDocument: () => null,
  };
}

function hostedDrawsStore(store: JobStore): DrawsStorePort {
  return (store as HostedWorkspaceStore).draws;
}

function hostedScheduleStore(store: JobStore): ScheduleStorePort {
  return (store as HostedWorkspaceStore).schedules;
}

function hostedBillingSettingsStore(store: JobStore): BillingSettingsStorePort {
  return (store as HostedWorkspaceStore).billingSettings;
}

function hostedWordingStore(store: JobStore): WordingStorePort {
  return (store as HostedWorkspaceStore).wording;
}

function hostedThemeStore(store: JobStore): ThemeStorePort {
  const workspace = store as HostedWorkspaceStore;
  const unsupported = (): never => {
    throw new OperationFailure('operation_not_hosted_yet', 'Custom theme management is not enabled in the hosted workspace yet.');
  };
  return {
    list: () => workspace.listAppearance(),
    get: unsupported,
    save: unsupported,
    remove: unsupported,
    choose: (write) => workspace.chooseAppearance(write),
  };
}

function defaultHostedPaperProfile(store: JobStore): { business: BillingSettings['business']; logo?: PaperLogo } {
  const settings = hostedBillingSettingsStore(store).readStoredSettings();
  if (!settings.logo) return { business: settings.business, logo: undefined };
  const logo = hostedBillingSettingsStore(store).readLogo(settings.logo);
  return {
    business: settings.business,
    logo: { ...settings.logo, bytesBase64: logo.bytesBase64 },
  };
}

const unprefetchedFonts: PaperFontPort = {
  signatureFont() {
    throw new OperationFailure('paper_render_failed', 'Paper fonts must be prefetched from static assets before rendering.');
  },
  fallbackFont(id) {
    throw new OperationFailure('paper_render_failed', `Fallback paper font ${id} must be prefetched from static assets before rendering.`);
  },
};

const unprefetchedProposals: KeptProposalPaperPort = {
  stageProposal() {
    throw new OperationFailure('paper_not_saved', 'Accepted proposal PDFs must be staged to private R2 custody before SQLite commit.');
  },
  readProposal() {
    throw new OperationFailure('paper_file_damaged', 'Kept proposal PDFs must be prefetched and verified from private R2 custody.');
  },
};

export const defaultHostedPorts: HostedRuntimePorts = {
  drawsFor: hostedDrawsStore,
  schedulesFor: hostedScheduleStore,
  billingSettingsFor: hostedBillingSettingsStore,
  wordingFor: hostedWordingStore,
  readBillingSettings: (store) => hostedBillingSettingsStore(store).readSettings(new Date().toISOString()),
  readDatedSchedule: (store, jobId, damagedMessage) => readDatedScheduleFromPort(hostedScheduleStore(store), jobId, damagedMessage),
  verifyStoredDocument(store, jobId, document) {
    const workspace = store as HostedWorkspaceStore;
    const stored = workspace.readDocumentRecord(jobId, document.id);
    if (!stored || stored.document.byteLength !== document.byteLength || stored.document.sha256 !== document.sha256) {
      badSnapshot(`document ${document.id} must match a file already stored on the hosted API`);
    }
    if (stored.document.name !== document.name || stored.document.mediaType !== document.mediaType) {
      badSnapshot(`document ${document.id} name and mediaType must match the stored file`);
    }
  },
  themeStoreFor: hostedThemeStore,
  paperProfile: defaultHostedPaperProfile,
  fonts: () => unprefetchedFonts,
  keptProposals: unprefetchedProposals,
};

const hostedRefusalOverrides: Record<string, number> = {
  operation_not_hosted_yet: 501,
  contract_converter_timeout: 504,
  contract_converter_unavailable: 503,
  contract_converter_busy: 503,
  contract_converter_failed: 502,
  rendered_agreement_pdf_stale: 409,
  docx_digest_mismatch: 422,
  pdf_digest_mismatch: 422,
  unsupported_extraction_evidence: 422,
  rendered_agreement_pdf_unverifiable: 422,
  rendered_agreement_pdf_incomplete: 422,
  invalid_workspace_timezone: 500,
};

const paperWorkflowRefusals: Record<string, number> = {
  paper_file_damaged: 500,
  logo_digest_mismatch: 500,
  logo_unavailable: 503,
  paper_render_failed: 500,
  paper_not_saved: 503,
  invoice_face_mismatch: 503,
  paper_not_kept: 404,
  unknown_draw: 404,
  unknown_invoice: 404,
  estimate_not_accepted: 409,
  estimate_unlocked: 409,
  estimate_tax_inclusive_required: 422,
  carried_billing_held: 422,
  invoice_text_unsupported: 422,
  proposal_text_unsupported: 422,
  contract_text_unsupported: 422,
  draw_text_unsupported: 422,
  packet_digest_mismatch: 422,
  legacy_packet_unsupported: 422,
  mixed_pricing_unsupported: 422,
  cost_plus_allowances_unsupported: 422,
  cost_plus_fee_missing: 422,
  cost_plus_fee_ambiguous: 422,
  cost_plus_lines_mismatch: 422,
  allowance_mismatch: 422,
  proposal_damaged: 422,
  proposal_mismatch: 422,
  logo_conflict: 422,
  wording_invalid: 422,
  acceptance_invalid: 422,
  composed_document_invalid: 422,
  notice_form_unavailable: 409,
  notice_form_value_too_long: 422,
  details_required: 409,
  estimate_not_started: 409,
  accepted_revision_unavailable: 409,
  forbidden: 403,
  billing_save_busy: 423,
  wording_not_loaded: 409,
  wording_is_sample: 409,
  waiver_confirmation_changed: 409,
  waiver_already_kept: 409,
  waiver_receipt_changed: 409,
  waiver_source_damaged: 503,
  waiver_source_ineligible: 422,
  waiver_payment_unconfirmed: 422,
  waiver_full_payment_required: 422,
  waiver_layout_invalid: 422,
  unknown_document: 404,
  document_integrity_mismatch: 503,
};

const historyTransferRefusals: Record<string, number> = {
  book_exists: 409,
  forbidden: 403,
  history_job_changed: 409,
  history_review_changed: 409,
  history_original_unavailable: 404,
  unknown_draw: 404,
  unknown_document: 404,
  document_too_large: 413,
  document_write_unverified: 503,
  document_write_busy: 423,
  draws_save_busy: 423,
};

const documentsWorkflowRefusals: Record<string, number> = {
  ...documentsWordingRefusals,
  ...approvedSourceRefusals,
};

const contractWorkflowRefusals: Record<string, number> = {
  unknown_document: 404,
  notice_form_unavailable: 409,
  estimate_not_accepted: 409,
  estimate_unlocked: 409,
  accepted_revision_unavailable: 409,
  contract_already_signed: 409,
  contract_paper_exists: 409,
  proposal_missing: 409,
  estimate_revision_changed: 409,
  contract_not_signed: 409,
  contract_document_exists: 409,
  document_too_large: 413,
  paper_file_damaged: 500,
  logo_digest_mismatch: 500,
  paper_render_failed: 500,
  paper_not_saved: 503,
  document_write_unverified: 503,
  document_write_busy: 423,
  draws_save_busy: 423,
};

function refusalAnswer(operation: string, error: unknown): OperationAnswer {
  if (error instanceof OperationFailure) {
    const refusal: OperationRefusal = { code: error.code, message: error.message };
    if (error.details) refusal.details = error.details;
    return { ok: false, operation, error: refusal };
  }
  if (error instanceof Error && error.message === 'store_damaged') {
    return { ok: false, operation, error: { code: 'store_damaged', message: 'The local store could not be read. It was not replaced.' } };
  }
  if (error instanceof Error && error.message === 'invalid_id') {
    return { ok: false, operation, error: { code: 'invalid_input', message: 'An ID has characters IDs do not allow.' } };
  }
  throw error;
}

/**
 * Assemble the hosted catalog from the shared workflows over concrete runtime ports.
 * Accepts optional port overrides so tests can exercise locked/accepted/signed Draw books and schedules
 * through the exact same hosted catalog path.
 */
export function createHostedCatalog(portOverrides?: Partial<HostedRuntimePorts>) {
  const schedulesFor = portOverrides?.schedulesFor ?? defaultHostedPorts.schedulesFor;
  const rawDrawsFor = portOverrides?.drawsFor ?? defaultHostedPorts.drawsFor;
  const rawBillingSettingsFor = portOverrides?.billingSettingsFor ?? defaultHostedPorts.billingSettingsFor!;
  const rawWordingFor = portOverrides?.wordingFor ?? defaultHostedPorts.wordingFor!;
  const baseFonts = portOverrides?.fonts ?? defaultHostedPorts.fonts!;
  const baseKeptProposals = portOverrides?.keptProposals ?? defaultHostedPorts.keptProposals!;
  const defaultTimeZone = resolveWorkspaceTimeZone(portOverrides?.timeZone ?? DEFAULT_WORKSPACE_TIMEZONE);

  // Active request-scoped state while one synchronous operation executes inside the single-threaded DO.
  let activeRequest: RequestScopedState | null = null;
  let activeWorkspaceId: string | null = null;

  const activeTimeZone = () => activeRequest?.timeZone ?? defaultTimeZone;
  const activeNow = () => activeRequest?.now() ?? new Date().toISOString();
  const activeBusinessDate = (at: string) => workspaceBusinessDate(at, activeTimeZone());
  const activeFonts = (): PaperFontPort => activeRequest?.fonts ?? baseFonts();

  const wordingStoreFor = (store: JobStore): WordingStorePort => rawWordingFor(store);

  const billingSettingsStoreFor = (store: JobStore): BillingSettingsStorePort => {
    const base = rawBillingSettingsFor(store);
    if (!activeRequest) return base;
    const req = activeRequest;
    return {
      ...base,
      storeLogo(encoded, metadata) {
        if (req.stagedLogo && req.stagedLogo.encoded === encoded) {
          return req.stagedLogo.document;
        }
        return base.storeLogo(encoded, metadata);
      },
      readLogo(document) {
        const hit = req.prefetchedLogos.get(document.sha256);
        if (hit) return hit;
        return base.readLogo(document);
      },
    };
  };

  const paperProfile: PaperProfilePort = portOverrides?.paperProfile
    ?? ((store: JobStore) => {
      const settingsPort = billingSettingsStoreFor(store);
      const settings = settingsPort.readStoredSettings();
      if (!settings.logo) return { business: settings.business, logo: undefined };
      const logo = settingsPort.readLogo(settings.logo);
      return {
        business: settings.business,
        logo: { ...settings.logo, bytesBase64: logo.bytesBase64 },
      };
    });

  const drawsStoreFor = (store: JobStore): DrawsStorePort => {
    const base = asDrawsStorePort(rawDrawsFor(store));
    if (!activeRequest) return base;
    const prefetched = activeRequest.prefetchedHistoryOriginals;
    return {
      ...base,
      readBillDocument(jobId: string, sha256: string): Uint8Array | null {
        const key = `${jobId}\u0000${sha256}`;
        const hit = prefetched.get(key);
        if (hit === 'damaged') throw new Error('store_damaged');
        if (hit) return hit;
        return base.readBillDocument(jobId, sha256);
      },
    };
  };

  const keptProposalsPort: KeptProposalPaperPort = {
    stageProposal(store, preview, jobId, acceptedAt) {
      if (activeRequest?.stagedProposal) {
        const expected = activeRequest.stagedProposal.expectedPreviewSha256;
        if (previewDigest(preview) !== expected) {
          throw new OperationFailure(
            'estimate_revision_changed',
            'The proposal preview changed before acceptance committed. Retry acceptance.',
            { jobId },
          );
        }
        return { reference: activeRequest.stagedProposal.reference };
      }
      return baseKeptProposals.stageProposal(store, preview, jobId, acceptedAt);
    },
    readProposal(store, reference, options) {
      const hit = activeRequest?.prefetchedProposals.get(`${reference.sha256}\u0000${reference.previewSha256}`);
      if (hit) return hit;
      return baseKeptProposals.readProposal(store, reference, options);
    },
  };

  const readBillingSettingsPort: PreviewSettingsPort = portOverrides?.readBillingSettings
    ?? ((store) => billingSettingsStoreFor(store).readSettings(activeNow()));

  const ports: HostedRuntimePorts = {
    ...defaultHostedPorts,
    ...portOverrides,
    drawsFor: drawsStoreFor,
    schedulesFor,
    billingSettingsFor: billingSettingsStoreFor,
    wordingFor: wordingStoreFor,
    readBillingSettings: readBillingSettingsPort,
    readDatedSchedule: portOverrides?.readDatedSchedule
      ?? ((store, jobId, damagedMessage) => readDatedScheduleFromPort(schedulesFor(store), jobId, damagedMessage)),
    paperProfile,
    fonts: activeFonts,
    keptProposals: keptProposalsPort,
  };

  const settingsReadPort = {
    readSettings: (store: JobStore, at: string) => billingSettingsStoreFor(store).readSettings(at),
    readWording: (store: JobStore, at: string) => wordingStoreFor(store).peek(at),
  };

  const requireHostedAcceptSetupFor = (store: JobStore) => (ctx: {
    settings: BillingSettings;
    wording: WordingDatabaseView;
    hasAllowances: boolean;
  }) => {
    const workspaceId = (store as HostedWorkspaceStore).workspaceId ?? 'default';
    checkHostedRealWorkspaceAcceptSetup({ workspaceId, ...ctx });
  };

  const jobWorkflow = createJobWorkflow({ drawsFor: ports.drawsFor });
  const estimate = createEstimateWorkflow({
    drawsFor: ports.drawsFor,
    readBillingSettings: ports.readBillingSettings,
    readDatedSchedule: ports.readDatedSchedule,
    verifyStoredDocument: ports.verifyStoredDocument,
  });
  const drawsWorkflow = createDrawsWorkflow({
    drawsFor: drawsStoreFor,
    settings: settingsReadPort,
    paperProfile,
    readDatedSchedule: ports.readDatedSchedule,
    keptProposals: keptProposalsPort,
    businessDate: activeBusinessDate,
    ownerItemTimeZone: activeTimeZone,
    commandTypes: HOSTED_DRAW_COMMANDS,
    requireAcceptSetup: (ctx) => {
      // Uses the active operation's store workspaceId via closure when called from runOperation / runOperationAsync.
      // Fallback workspaceId is 'default' (fail-closed real-class).
      checkHostedRealWorkspaceAcceptSetup({ workspaceId: activeWorkspaceId ?? 'default', ...ctx });
    },
  });
  const historyTransferWorkflow: Workflow = {
    name: 'history-transfer',
    refusals: historyTransferRefusals,
    defaultRefusalStatus: 422,
    operations: [createReadHistoryOriginalOperation({ drawsFor: drawsStoreFor })],
  };
  const billingWorkflow: Workflow = {
    name: 'billing',
    refusals: billingSettingsRefusals,
    defaultRefusalStatus: 422,
    operations: createBillingSettingsOperations({ settingsFor: billingSettingsStoreFor }),
  };
  function custodyRequiresAsync(): never {
    throw new OperationFailure('approved_source_unavailable', 'Approved source custody requires hosted object storage.');
  }
  const documentsWorkflow: Workflow = {
    name: 'documents',
    refusals: documentsWorkflowRefusals,
    operations: [
      ...createDocumentsWordingOperations({ wordingFor: wordingStoreFor }),
      ...createApprovedSourceOperations({
        'documents.template_status': custodyRequiresAsync,
        'documents.load_contract_template': custodyRequiresAsync,
        'documents.form_status': custodyRequiresAsync,
        'documents.load_form': custodyRequiresAsync,
      }),
    ],
  };
  const contractWorkflow: Workflow = {
    name: 'contract',
    refusals: contractWorkflowRefusals,
    defaultRefusalStatus: 422,
    operations: [createContractReadOperation({ drawsFor: ports.drawsFor })],
  };
  const paperWorkflow: Workflow = {
    name: 'paper',
    refusals: paperWorkflowRefusals,
    operations: [
      createPaperEstimateOperation({
        drawsFor: drawsStoreFor,
        keptProposals: keptProposalsPort,
        paperProfile,
        readWording: settingsReadPort.readWording,
        fonts: activeFonts,
        resolvePreviewRead: (context, input, options) => estimate.resolvePreviewRead(context, input, options),
      }),
      createPaperDrawOperation({
        drawsFor: drawsStoreFor,
        paperProfile,
        readWording: settingsReadPort.readWording,
        fonts: activeFonts,
        readIssuedDrawPaper() {
          throw new OperationFailure('operation_not_hosted_yet', 'Reading issued Draw PDFs is not enabled in the hosted workspace yet.');
        },
      }),
    ],
  };
  const scheduleWorkflow = createScheduleWorkflow({ scheduleStoreFor: ports.schedulesFor });
  const themeWorkflow = createThemeWorkflow({ themeStoreFor: ports.themeStoreFor });

  const workflows: readonly Workflow[] = [
    jobWorkflow,
    estimate.workflow,
    scheduleWorkflow,
    drawsWorkflow,
    historyTransferWorkflow,
    billingWorkflow,
    contractWorkflow,
    documentsWorkflow,
    themeWorkflow,
    paperWorkflow,
  ];
  const allOperations: readonly OperationDefinition[] = workflows.flatMap((workflow) => workflow.operations);
  const hostedOperations: readonly OperationDefinition[] = allOperations.filter((op) => HOSTED_OPERATION_ALLOWLIST.has(op.name));
  const workflowByOperation = new Map<string, Workflow>(
    workflows.flatMap((workflow) => workflow.operations.map((op) => [op.name, workflow] as const)),
  );

  function httpStatus(answer: OperationAnswer): number {
    if (!answer.ok && answer.operation === hostedWorkingContractOperation.name) {
      const code = answer.error.code;
      const status = paperWorkflowRefusals[code] ?? approvedSourceRefusals[code];
      if (status) return status;
    }
    return workflowHttpStatus(workflows, workflowByOperation, answer, hostedRefusalOverrides);
  }

  function findHostedOperation(name: string, workingContractAvailable = false): OperationDefinition | undefined {
    if (workingContractAvailable && (name === hostedWorkingContractOperation.name || name === hostedWorkingContractOperation.tool)) {
      return hostedWorkingContractOperation;
    }
    return hostedOperations.find((op) => op.name === name || op.tool === name);
  }

  function withRequestState<T>(state: RequestScopedState, workspaceId: string, fn: () => T): T {
    const previous = activeRequest;
    const previousWorkspace = activeWorkspaceId;
    activeRequest = state;
    activeWorkspaceId = workspaceId;
    try {
      return fn();
    } finally {
      activeRequest = previous;
      activeWorkspaceId = previousWorkspace;
    }
  }

  function runOperation(
    store: HostedWorkspaceStore,
    name: string,
    rawInput: unknown,
    actor: Actor,
    now: () => string = () => new Date().toISOString(),
    timeZone?: string,
  ): OperationAnswer {
    const definition = findHostedOperation(name);
    if (!definition) {
      return {
        ok: false,
        operation: name,
        error: {
          code: 'operation_not_hosted_yet',
          message: `Operation ${name} is not enabled in the hosted workspace yet.`,
        },
      };
    }
    let resolvedZone: string;
    try {
      resolvedZone = resolveWorkspaceTimeZone(timeZone ?? defaultTimeZone);
    } catch (error) {
      return refusalAnswer(definition.name, error);
    }
    const state: RequestScopedState = {
      timeZone: resolvedZone,
      now,
      prefetchedLogos: new Map(),
      prefetchedProposals: new Map(),
      prefetchedHistoryOriginals: new Map(),
    };
    return withRequestState(state, store.workspaceId, () =>
      executeOperation(definition, store, rawInput, actor, {
        now,
        today: () => workspaceBusinessDate(now(), resolvedZone),
        owner: true,
      }),
    );
  }

async function readR2BytesWithRetry(
  bucket: R2BucketLike,
  key: string,
  maxBytes: number,
): Promise<{ status: 'ok'; bytes: Uint8Array } | { status: 'missing' } | { status: 'oversize' }> {
  return retryR2(async () => {
    const obj = await bucket.get(key);
    if (!obj) return { status: 'missing' as const };
    if (obj.size > maxBytes) return { status: 'oversize' as const };
    return { status: 'ok' as const, bytes: new Uint8Array(await obj.arrayBuffer()) };
  });
}

  async function prefetchCurrentLogo(
    store: HostedWorkspaceStore,
    bucket: R2BucketLike,
    state: RequestScopedState,
  ): Promise<void> {
    const settings = store.billingSettings.readStoredSettings();
    const logo = settings.logo;
    if (!logo) return;
    if (state.prefetchedLogos.has(logo.sha256)) return;
    const record = store.readLogoRecord(logo.sha256);
    if (!record) {
      throw new OperationFailure('logo_digest_mismatch', 'The stored logo is missing or its bytes do not match its fingerprint.');
    }
    let readResult;
    try {
      readResult = await readR2BytesWithRetry(bucket, record.r2Key, maxLogoBytes);
    } catch {
      throw new OperationFailure(
        'logo_unavailable',
        'The stored business logo could not be read from object storage right now. Try again.',
      );
    }
    if (readResult.status !== 'ok') {
      throw new OperationFailure('logo_digest_mismatch', 'The stored logo is missing or its bytes do not match its fingerprint.');
    }
    const verified = verifyBusinessLogoBytes(logo, readResult.bytes);
    if (logoMediaType(readResult.bytes) !== logo.mediaType) {
      throw new OperationFailure('logo_digest_mismatch', 'The stored logo is missing or its bytes do not match its fingerprint.');
    }
    state.prefetchedLogos.set(logo.sha256, verified);
  }

  async function prefetchKeptProposal(
    store: HostedWorkspaceStore,
    bucket: R2BucketLike,
    reference: KeptDrawPaper,
    options?: { workspaceOnly: true },
  ): Promise<{ file: PaperFile; preview: ProposalPaperDocument }> {
    const kept = store.readKeptPaperRecord(reference.sha256);
    if (!kept) {
      throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF record is missing from workspace storage.', {
        sha256: reference.sha256,
      });
    }
    const expectedKey = store.workspaceId + '/papers/' + reference.sha256 + '.pdf';
    if (kept.previewSha256 !== reference.previewSha256 || !kept.preview
      || (options?.workspaceOnly && (kept.sha256 !== reference.sha256 || kept.r2Key !== expectedKey
        || kept.layout.name !== proposalPaperLayout.name || kept.layout.version !== proposalPaperLayout.version))) {
      throw new OperationFailure('paper_file_damaged', 'The kept proposal preview metadata does not match the accepted reference.', {
        sha256: reference.sha256,
      });
    }
    if (previewDigest(kept.preview) !== reference.previewSha256) {
      throw new OperationFailure('paper_file_damaged', 'The kept proposal preview content no longer matches its fingerprint.', {
        sha256: reference.sha256,
      });
    }
    let obj;
    try {
      obj = await retryR2(() => bucket.get(kept.r2Key));
    } catch {
      throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF could not be read from object storage.', {
        sha256: reference.sha256,
      });
    }
    if (!obj) {
      throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF bytes are missing from object storage.', {
        sha256: reference.sha256,
      });
    }
    if (obj.size > MAX_KEPT_PAPER_BYTES || (options?.workspaceOnly
      && (obj.key !== expectedKey || obj.httpMetadata?.contentType !== 'application/pdf' || obj.size !== kept.byteLength || obj.size <= 0))) {
      throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF storage metadata did not match the accepted paper.', {
        sha256: reference.sha256,
      });
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await obj.arrayBuffer());
    } catch {
      throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF bytes could not be read from object storage.', {
        sha256: reference.sha256,
      });
    }
    if (bytes.byteLength !== kept.byteLength || hashBytes(bytes) !== kept.sha256 || !hasPdfHeader(bytes)) {
      throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF bytes no longer match their stored SHA-256.', {
        sha256: reference.sha256,
      });
    }
    const file: PaperFile = {
      fileName: kept.fileName,
      mediaType: 'application/pdf',
      byteLength: kept.byteLength,
      sha256: kept.sha256,
      bytesBase64: bytesToBase64(bytes),
      layout: kept.layout,
    };
    return { file, preview: kept.preview as ProposalPaperDocument };
  }

  /**
   * Async hosted operation executor with bounded R2/ASSETS prefetch and 3-phase `estimate.accept` / `billing.set_logo` custody.
   */
  async function runOperationAsync(
    store: HostedWorkspaceStore,
    name: string,
    rawInput: unknown,
    actor: Actor,
    asyncContext: HostedAsyncContext,
    now: () => string = () => new Date().toISOString(),
  ): Promise<OperationAnswer> {
    const definition = findHostedOperation(name, Boolean(asyncContext.contractConverter));
    if (!definition) {
      return {
        ok: false,
        operation: name,
        error: {
          code: 'operation_not_hosted_yet',
          message: `Operation ${name} is not enabled in the hosted workspace yet.`,
        },
      };
    }

    const checkedActor = validActor(actor);
    if (!checkedActor) {
      return {
        ok: false,
        operation: definition.name,
        error: { code: 'invalid_input', message: 'actor must be { "kind": "person" | "agent", "label"?: string }.', details: { field: 'actor' } },
      };
    }

    let resolvedZone: string;
    try {
      resolvedZone = resolveWorkspaceTimeZone(asyncContext.timeZone ?? defaultTimeZone);
    } catch (error) {
      return refusalAnswer(definition.name, error);
    }

    let input: Record<string, unknown>;
    try {
      input = validateInput(definition, rawInput ?? {});
    } catch (error) {
      return refusalAnswer(definition.name, error);
    }

    const pinnedAt = now();
    const pinnedNow = () => pinnedAt;
    const today = () => workspaceBusinessDate(pinnedAt, resolvedZone);
    const workspaceId = store.workspaceId;
    const state: RequestScopedState = {
      timeZone: resolvedZone,
      now: pinnedNow,
      prefetchedLogos: new Map(),
      prefetchedProposals: new Map(),
      prefetchedHistoryOriginals: new Map(),
    };

    try {
      if (definition === hostedWorkingContractOperation && asyncContext.contractConverter) {
        const result = await readHostedWorkingContract(store, input, {
          ...asyncContext, converter: asyncContext.contractConverter, now: pinnedAt, timeZone: resolvedZone,
          readProposal: (reference) => prefetchKeptProposal(store, asyncContext.bucket, reference, { workspaceOnly: true }),
          async readCurrentLogo() {
            await prefetchCurrentLogo(store, asyncContext.bucket, state);
            return withRequestState(state, workspaceId, () => paperProfile(store).logo);
          },
        });
        return { ok: true, operation: definition.name, result };
      }

      if (isApprovedSourceOperation(definition.name)) {
        const result = await runApprovedSourceOperation(store, definition.name, input, checkedActor, {
          ...asyncContext, contractPreviewAvailable: Boolean(asyncContext.contractConverter),
        }, pinnedAt);
        return { ok: true, operation: definition.name, result };
      }
      if (definition.name === 'billing.set_logo') {
        const requestId = input.requestId as string;

        // Phase 1: Replay check, baseRevision check, and strict logo validation BEFORE any R2 I/O.
        if (store.readBillingSettingsRequest(requestId)) {
          return withRequestState(state, workspaceId, () =>
            executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
          );
        }
        const currentSettings = store.billingSettings.readStoredSettings();
        if (input.baseRevision !== currentSettings.revision) {
          return withRequestState(state, workspaceId, () =>
            executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
          );
        }
        const parsed = parseBusinessLogo(input.documentBase64 as string, input.document as Record<string, unknown>);

        // Phase 2: Write-once conditional R2 put with bounded retry + mandatory R2 readback digest verification.
        const r2Key = `${asyncContext.workspaceId}/billing-logos/${parsed.document.sha256}`;
        try {
          await retryR2(() =>
            asyncContext.bucket.put(r2Key, parsed.bytes, {
              onlyIf: { etagDoesNotMatch: '*' },
              httpMetadata: { contentType: parsed.document.mediaType },
              customMetadata: { sha256: parsed.document.sha256 },
              sha256: parsed.document.sha256,
            }),
          );
        } catch {
          throw new OperationFailure(
            'logo_save_busy',
            'The logo could not be saved to object storage. Nothing was saved. Try again.',
          );
        }

        let readBackResult;
        try {
          readBackResult = await readR2BytesWithRetry(asyncContext.bucket, r2Key, maxLogoBytes);
        } catch {
          throw new OperationFailure(
            'logo_save_busy',
            'The logo could not be read back from object storage. Nothing was saved. Try again.',
          );
        }
        if (readBackResult.status === 'missing') {
          throw new OperationFailure(
            'logo_save_busy',
            'The logo could not be verified in object storage. Nothing was saved. Try again.',
          );
        }
        if (readBackResult.status === 'oversize') {
          throw new OperationFailure(
            'logo_digest_mismatch',
            'The stored logo exceeds the allowed size limit. Nothing was saved.',
          );
        }
        const verifiedBytes = readBackResult.bytes;
        if (
          verifiedBytes.byteLength !== parsed.bytes.byteLength
          || hashBytes(verifiedBytes) !== parsed.document.sha256
          || logoMediaType(verifiedBytes) !== parsed.document.mediaType
        ) {
          throw new OperationFailure(
            'logo_digest_mismatch',
            'The stored logo bytes did not match the uploaded image digest. Nothing was saved.',
          );
        }

        // Phase 3: Single synchronous SQLite transaction re-checking replay/revision and committing logo metadata + settings atomically.
        return store.transaction(() => {
          if (store.readBillingSettingsRequest(requestId)) {
            return withRequestState(state, workspaceId, () =>
              executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
            );
          }
          const latestSettings = store.billingSettings.readStoredSettings();
          if (input.baseRevision !== latestSettings.revision) {
            return withRequestState(state, workspaceId, () =>
              executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
            );
          }
          store.commitLogoRecord({
            sha256: parsed.document.sha256,
            mediaType: parsed.document.mediaType,
            byteLength: parsed.document.byteLength,
            width: parsed.document.width,
            height: parsed.document.height,
            r2Key,
            createdAt: pinnedAt,
          });
          state.stagedLogo = {
            document: parsed.document,
            encoded: input.documentBase64 as string,
          };
          const answer = withRequestState(state, workspaceId, () =>
            executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
          );
          if (!answer.ok) {
            throw new OperationFailure(answer.error.code, answer.error.message, answer.error.details);
          }
          return answer;
        });
      }

      if (definition.name === 'billing.read_logo') {
        await prefetchCurrentLogo(store, asyncContext.bucket, state);
        return withRequestState(state, workspaceId, () =>
          executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
        );
      }

      if (definition.name === 'estimate.accept') {
        const jobId = input.jobId as string;
        const req = writeRequest({ actor: checkedActor, now: pinnedNow }, 'estimate.accept', input);
        const draws = drawsStoreFor(store);
        const existing = draws.read(jobId);

        // Phase 1a: Exact replay or requestId reuse resolves synchronously with zero fonts/rendering/R2 I/O.
        if (existing && ownValue(existing.journal, req.requestId)) {
          return withRequestState(state, workspaceId, () =>
            executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
          );
        }

        // Phase 1b: Pin source revisions (job, schedule, draws, settings, wording) and prefetch verified logo before pure domain dry-run.
        const sourceJob = store.readJob(jobId);
        const sourceJobRevision = sourceJob?.revision ?? null;
        const sourceScheduleRevision = schedulesFor(store).read(jobId)?.revision ?? null;
        const sourceDrawsRevision = existing?.revision ?? null;
        const sourceSettingsRevision = billingSettingsStoreFor(store).readStoredSettings().revision;
        const sourceWordingRevision = wordingStoreFor(store).peek(pinnedAt).revision;

        if (sourceJob && !(existing && isBillingHeld(existing.book))) {
          await prefetchCurrentLogo(store, asyncContext.bucket, state);
        }

        const opCtx: OperationContext = { store, actor: checkedActor, now: pinnedNow, today, owner: true };
        const plan = withRequestState(state, workspaceId, () =>
          buildAcceptEstimatePlan(opCtx, input, existing, existing?.book, pinnedAt, {
            settings: settingsReadPort,
            paperProfile,
            readDatedSchedule: ports.readDatedSchedule,
            businessDate: activeBusinessDate,
            requireAcceptSetup: requireHostedAcceptSetupFor(store),
          }),
        );

        // Unchanged reacceptance needs no new proposal PDF; commit atomically right away.
        if (plan.unchanged || !plan.newPacket) {
          return store.transaction(() =>
            withRequestState(state, workspaceId, () =>
              executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
            ),
          );
        }

        // Phase 1c: Frame proposal synchronously to validate Unicode and identify exact fallback fonts needed.
        let neededFaces;
        try {
          const framed = frameProposalPaper(plan.newPacket.proposalDoc, proposalTextMode(plan.newPacket.proposalDoc));
          neededFaces = paperFallbackFaces(framed.pages);
        } catch (error) {
          if (error instanceof UnsupportedPaperText) throw unsupportedProposalFailure(error);
          throw error;
        }

        // Phase 2: Async font prefetch, bounded PDF render, write-once R2 put with retry, and mandatory R2 readback.
        const fonts = await loadHostedPaperFonts(asyncContext.assets, neededFaces);
        const file = renderProposalPaperFile(
          plan.newPacket.proposalDoc,
          proposalPaperFileName(jobId, plan.newPacket.proposalDoc.preliminary),
          proposalPaperIdentity(plan.newPacket.proposalDoc),
          fonts,
        );
        const bytes = base64ToBytes(file.bytesBase64);
        if (
          bytes.byteLength !== file.byteLength
          || bytes.byteLength < 5
          || bytes.byteLength > MAX_KEPT_PAPER_BYTES
          || !hasPdfHeader(bytes)
          || hashBytes(bytes) !== file.sha256
        ) {
          throw new OperationFailure('paper_render_failed', 'The rendered proposal PDF failed integrity validation.');
        }

        const previewSha = previewDigest(plan.newPacket.proposalDoc);
        const r2Key = `${asyncContext.workspaceId}/papers/${file.sha256}.pdf`;

        try {
          await retryR2(() =>
            asyncContext.bucket.put(r2Key, bytes, {
              onlyIf: { etagDoesNotMatch: '*' },
              httpMetadata: { contentType: 'application/pdf' },
              customMetadata: { sha256: file.sha256, previewSha256: previewSha },
              sha256: file.sha256,
            }),
          );
        } catch {
          throw new OperationFailure(
            'paper_not_saved',
            'The accepted proposal PDF could not be saved to object storage. The estimate was not accepted.',
          );
        }

        // Mandatory readback verification: catches missing objects, transient failures, and byte substitution.
        let readBack;
        try {
          readBack = await retryR2(() => asyncContext.bucket.get(r2Key));
        } catch {
          throw new OperationFailure(
            'paper_not_saved',
            'The accepted proposal PDF could not be read back from object storage. The estimate was not accepted.',
          );
        }
        if (!readBack || readBack.size > MAX_KEPT_PAPER_BYTES) {
          throw new OperationFailure(
            'paper_not_saved',
            'The accepted proposal PDF could not be verified in object storage. The estimate was not accepted.',
          );
        }
        let verifiedBytes: Uint8Array;
        try {
          verifiedBytes = new Uint8Array(await readBack.arrayBuffer());
        } catch {
          throw new OperationFailure(
            'paper_not_saved',
            'The accepted proposal PDF could not be verified in object storage. The estimate was not accepted.',
          );
        }
        if (
          verifiedBytes.byteLength !== bytes.byteLength
          || hashBytes(verifiedBytes) !== file.sha256
          || !hasPdfHeader(verifiedBytes)
        ) {
          throw new OperationFailure(
            'paper_not_saved',
            'The stored proposal PDF bytes did not match the rendered digest. The estimate was not accepted.',
          );
        }

        // Phase 3: Single synchronous SQLite transaction re-checking replay, source revisions, and committing metadata + book + receipt.
        return store.transaction(() => {
          const latestDraws = draws.read(jobId);
          if (latestDraws && ownValue(latestDraws.journal, req.requestId)) {
            return withRequestState(state, workspaceId, () =>
              executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
            );
          }

          const latestJob = store.readJob(jobId);
          if (!latestJob || latestJob.revision !== sourceJobRevision) {
            throw new DrawsRefusal('estimate_revision_changed', undefined, { serverRevision: latestJob?.revision ?? null });
          }
          const latestScheduleRevision = schedulesFor(store).read(jobId)?.revision ?? null;
          if (latestScheduleRevision !== sourceScheduleRevision) {
            throw new DrawsRefusal(
              'estimate_revision_changed',
              'The saved Schedule changed while accepting the estimate. Retry acceptance.',
              { serverRevision: latestJob.revision },
            );
          }
          const latestSettingsRevision = billingSettingsStoreFor(store).readStoredSettings().revision;
          if (latestSettingsRevision !== sourceSettingsRevision) {
            throw new DrawsRefusal(
              'estimate_revision_changed',
              'Business Settings changed while accepting the estimate. Retry acceptance.',
              { serverRevision: latestJob.revision },
            );
          }
          const latestWordingRevision = wordingStoreFor(store).peek(pinnedAt).revision;
          if (latestWordingRevision !== sourceWordingRevision) {
            throw new DrawsRefusal(
              'estimate_revision_changed',
              'Document wording changed while accepting the estimate. Retry acceptance.',
              { serverRevision: latestJob.revision },
            );
          }
          const latestDrawsRevision = latestDraws?.revision ?? null;
          if (latestDrawsRevision !== sourceDrawsRevision) {
            if (sourceDrawsRevision === null && latestDrawsRevision !== null) {
              throw new DrawsRefusal('book_exists', 'This estimate is already accepted. Unlock it in Settings before accepting again.');
            }
            throw new DrawsRefusal(
              'stale_base_revision',
              'These Draws changed while accepting the estimate. Retry acceptance.',
              { baseRevision: sourceDrawsRevision, serverRevision: latestDrawsRevision },
            );
          }

          store.commitKeptPaperRecord({
            sha256: file.sha256,
            fileName: file.fileName,
            mediaType: 'application/pdf',
            byteLength: file.byteLength,
            layout: file.layout,
            previewSha256: previewSha,
            preview: plan.newPacket!.proposalDoc,
            r2Key,
            createdAt: plan.acceptedAt,
          });

          state.stagedProposal = {
            reference: { sha256: file.sha256, previewSha256: previewSha },
            expectedPreviewSha256: previewSha,
          };

          const answer = withRequestState(state, workspaceId, () =>
            executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
          );
          if (!answer.ok) {
            // Roll back kept_papers if the shared operation refused for any reason.
            throw new OperationFailure(answer.error.code, answer.error.message, answer.error.details);
          }
          return answer;
        });
      }

      if (definition.name === 'paper.estimate') {
        const jobId = input.jobId as string;
        const requestedDigest = input.packetDigest as string | undefined;
        const requestedRevision = input.revision as number | undefined;
        if (input.readOnly && requestedDigest === undefined) {
          throw new OperationFailure('invalid_input', 'readOnly needs packetDigest.', { field: 'readOnly' });
        }

        if (requestedDigest !== undefined) {
          const draws = drawsStoreFor(store);
          const record = draws.read(jobId);
          if (record && store.readJob(jobId)) {
            const entry = acceptedPacketByDigest(record.book, jobId, requestedDigest, requestedRevision, 'proposal');
            if (entry.proposalPaper) {
              const prefetched = await prefetchKeptProposal(store, asyncContext.bucket, entry.proposalPaper);
              state.prefetchedProposals.set(
                `${entry.proposalPaper.sha256}\u0000${entry.proposalPaper.previewSha256}`,
                prefetched,
              );
            }
          }
        } else {
          const opCtx: OperationContext = { store, actor: checkedActor, now: pinnedNow, today, owner: true };
          const resolved = withRequestState(state, workspaceId, () =>
            estimate.resolvePreviewRead(opCtx, input, { includeExplicitCurrentWorkingDatedSchedule: true }),
          );
          if (resolved.frozen || resolved.currentAcceptance || (!resolved.working && resolved.accepted)) {
            const entry = resolved.frozen ? resolved.acceptedEntry : null;
            if (entry?.proposalPaper) {
              const prefetched = await prefetchKeptProposal(store, asyncContext.bucket, entry.proposalPaper);
              state.prefetchedProposals.set(
                `${entry.proposalPaper.sha256}\u0000${entry.proposalPaper.previewSha256}`,
                prefetched,
              );
            }
          } else {
            await prefetchCurrentLogo(store, asyncContext.bucket, state);
            const { business, logo } = withRequestState(state, workspaceId, () => paperProfile(store));
            const wording = resolved.packet.allowances?.length
              ? settingsReadPort.readWording(store, pinnedAt)
              : undefined;
            const paper = buildWorkingProposalPaper(resolved.packet, business, logo, today(), wording);
            let neededFaces;
            try {
              const framed = frameProposalPaper(paper, proposalTextMode(paper));
              neededFaces = paperFallbackFaces(framed.pages);
            } catch (error) {
              if (error instanceof UnsupportedPaperText) throw unsupportedProposalFailure(error);
              throw error;
            }
            state.fonts = await loadHostedPaperFonts(asyncContext.assets, neededFaces);
          }
        }
        return withRequestState(state, workspaceId, () =>
          executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
        );
      }

      if (definition.name === 'paper.draw') {
        const jobId = input.jobId as string;
        const drawId = input.drawId as string;
        const invoiceId = input.invoiceId as string | undefined;
        const record = drawsStoreFor(store).read(jobId);
        const draw = record?.book.draws.find((item) => item.drawId === drawId);
        if (record && draw && draw.status === 'draft' && !invoiceId && !isBillingHeld(record.book) && record.book.amountsIncludeTax) {
          await prefetchCurrentLogo(store, asyncContext.bucket, state);
          const { business, logo } = withRequestState(state, workspaceId, () => paperProfile(store));
          const wordings = settingsReadPort.readWording(store, pinnedAt).papers;
          const wording = wordings['draw.authorization'];
          const orderWording = wordings['change_order.authorization'];
          const packet = buildDraftPacketPreview(
            record.book,
            drawId,
            wording && { body: wording.slots.body, sample: wording.sample },
            orderWording && { body: orderWording.slots.body, sample: orderWording.sample },
          );
          const paper = drawPaper(packet, business, logo);
          let neededFaces;
          try {
            const framed = frameDrawPaper(paper, drawPaperTextMode(paper));
            neededFaces = paperFallbackFaces(framed.pages);
          } catch (error) {
            if (error instanceof UnsupportedPaperText) throw unsupportedDrawFailure(error);
            throw error;
          }
          state.fonts = await loadHostedPaperFonts(asyncContext.assets, neededFaces);
        }
        return withRequestState(state, workspaceId, () =>
          executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
        );
      }

      if (definition.name === 'draws.read_history_original') {
        const jobId = input.jobId as string;
        const drawId = input.drawId as string;
        const requestedSha = input.sha256 as string | undefined;
        const record = drawsStoreFor(store).read(jobId);
        const draw = record?.book.draws.find((item) => item.drawId === drawId);
        if (record && draw) {
          const found = referencedHistoryOriginal(draw, requestedSha);
          if (found && isFiledOriginal(found.original)) {
            const targetSha = found.original.sha256;
            const fileRecord = store.readDrawsFileRecord(jobId, targetSha);
            if (fileRecord) {
              const key = `${jobId}\u0000${targetSha}`;
              try {
                const obj = await retryR2(() => asyncContext.bucket.get(fileRecord.r2Key));
                if (obj) {
                  if (obj.size > maxBillDocumentBytes) {
                    state.prefetchedHistoryOriginals.set(key, 'damaged');
                  } else {
                    const bytes = new Uint8Array(await obj.arrayBuffer());
                    if (bytes.byteLength !== fileRecord.byteLength || hashBytes(bytes) !== targetSha) {
                      state.prefetchedHistoryOriginals.set(key, 'damaged');
                    } else {
                      state.prefetchedHistoryOriginals.set(key, bytes);
                    }
                  }
                }
              } catch {
                state.prefetchedHistoryOriginals.set(key, 'damaged');
              }
            }
          }
        }
        return withRequestState(state, workspaceId, () =>
          executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
        );
      }

      return withRequestState(state, workspaceId, () =>
        executeOperation(definition, store, input, checkedActor, { now: pinnedNow, today, owner: true }),
      );
    } catch (error) {
      return refusalAnswer(definition.name, error);
    }
  }

  function checkAppCreate(store: HostedWorkspaceStore, jobId: string, value: unknown): JobSnapshot {
    return estimate.checkAppCreate(store, jobId, value);
  }

  function saveAppSnapshot(
    store: HostedWorkspaceStore,
    jobId: string,
    request: { opId: string; baseRevision: number; snapshot: unknown },
    actor: Actor,
    now: () => string = () => new Date().toISOString(),
  ): SubmitResult {
    return estimate.saveAppSnapshot(store, jobId, request, actor, now);
  }

  return {
    operations: hostedOperations,
    catalogView: (workingContractAvailable = false) => formatCatalogView(workingContractAvailable ? [...hostedOperations, hostedWorkingContractOperation] : hostedOperations),
    httpStatus,
    runOperation,
    runOperationAsync,
    checkAppCreate,
    saveAppSnapshot,
    checkSnapshotTransition: estimate.checkSnapshotTransition,
  };
}

const defaultHostedCatalog = createHostedCatalog();

export const hostedOperations = defaultHostedCatalog.operations;
export const hostedCatalogView = defaultHostedCatalog.catalogView;
export const hostedHttpStatus = defaultHostedCatalog.httpStatus;
export const runHostedOperation = defaultHostedCatalog.runOperation;
export const runHostedOperationAsync = defaultHostedCatalog.runOperationAsync;
export const checkHostedAppCreate = defaultHostedCatalog.checkAppCreate;
export const saveHostedAppSnapshot = defaultHostedCatalog.saveAppSnapshot;
export const checkHostedSnapshotTransition = defaultHostedCatalog.checkSnapshotTransition;
