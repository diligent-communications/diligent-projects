import {
  createDeviceStorage,
  selectDeviceStorage,
  type DeviceDraftStorage,
  type KeyValueStorage,
} from '../offline/device-storage.ts';
import type { InstalledContractTemplate } from './contract-transport.ts';

export type ContractTemplateDraftEntry = {
  templateId: string;
  /** Last reviewed acceptance key (`jobId:revision:digest`) for this draft, or null if not yet anchored. */
  acceptanceKey: string | null;
  /** Last reviewed accepted estimate revision number. */
  estimateRevision: number | null;
  /** Last reviewed accepted estimate packet digest. */
  packetDigest: string | null;
  /** Last reviewed verified template pin digest (detects template replacement under the same ID). */
  pinDigest: string | null;
  /** Recoverable operator-edited project name, or null when using the job's default site label. */
  projectName: string | null;
  /** Recoverable operator-entered explicit_input values keyed by pin field key. */
  templateInputs: Record<string, string>;
  /** Recoverable operator-confirmed statutory cancellation notice choice. */
  cancellationNoticeApplies: boolean | null;
  /**
   * Temporary working preview PDF bytes are intentionally never persisted in browser storage.
   * When true, a preview PDF was attached before navigation/reload or before an acceptance/template change
   * invalidated it, so the UI surfaces clear recovery guidance without reusing stale bytes.
   */
  hadAttachedPdf: boolean;
  lastAttachedPdfName: string | null;
};

export type ContractTemplateJobDraft = {
  jobId: string;
  /** Explicitly selected original template ID, or '' when the operator explicitly chose Standard. */
  selectedTemplateId: string;
  /** Recoverable per-template drafts scoped strictly to this jobId. */
  templates: Record<string, ContractTemplateDraftEntry>;
};

export type TemplateDraftReviewNotice = {
  kind: 'acceptance_changed' | 'template_changed' | 'temporary_pdf_cleared';
  message: string;
  actionLabel: string;
};

export type ContractTemplateDraftStorage = DeviceDraftStorage<ContractTemplateJobDraft>;

const draftPrefix = 'projects.contract-template-draft.v1:';
const maxEntryStringLength = 10_000;
const maxTemplateInputEntries = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseNullableString(value: unknown, maxLength: number): string | null | undefined {
  if (value === null) return null;
  if (typeof value === 'string' && value.length <= maxLength) return value;
  return undefined;
}

function parseNullableWholeNumber(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  return undefined;
}

function parseEntry(expectedTemplateId: string, raw: unknown): ContractTemplateDraftEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.templateId !== 'string' || !raw.templateId.trim() || raw.templateId !== expectedTemplateId) return null;
  const acceptanceKey = parseNullableString(raw.acceptanceKey, 300);
  const estimateRevision = parseNullableWholeNumber(raw.estimateRevision);
  const packetDigest = parseNullableString(raw.packetDigest, 128);
  const pinDigest = parseNullableString(raw.pinDigest, 128);
  const projectName = parseNullableString(raw.projectName, 200);
  const lastAttachedPdfName = parseNullableString(raw.lastAttachedPdfName, 300);
  if (
    acceptanceKey === undefined
    || estimateRevision === undefined
    || packetDigest === undefined
    || pinDigest === undefined
    || projectName === undefined
    || lastAttachedPdfName === undefined
  ) {
    return null;
  }
  if (raw.cancellationNoticeApplies !== null && typeof raw.cancellationNoticeApplies !== 'boolean') return null;
  if (typeof raw.hadAttachedPdf !== 'boolean') return null;
  if (!isRecord(raw.templateInputs)) return null;
  const keys = Object.keys(raw.templateInputs);
  if (keys.length > maxTemplateInputEntries) return null;
  const templateInputs: Record<string, string> = {};
  for (const key of keys) {
    const val = raw.templateInputs[key];
    if (typeof val !== 'string' || val.length > maxEntryStringLength) return null;
    templateInputs[key] = val;
  }
  return {
    templateId: expectedTemplateId,
    acceptanceKey,
    estimateRevision,
    packetDigest,
    pinDigest,
    projectName,
    templateInputs,
    cancellationNoticeApplies: raw.cancellationNoticeApplies,
    hadAttachedPdf: raw.hadAttachedPdf,
    lastAttachedPdfName,
  };
}

function parseJobDraft(jobId: string, value: unknown): ContractTemplateJobDraft | null {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.record)) return null;
  const rec = value.record;
  if (rec.jobId !== jobId) return null;
  if (typeof rec.selectedTemplateId !== 'string' || rec.selectedTemplateId.length > 120) return null;
  if (!isRecord(rec.templates)) return null;
  const templateKeys = Object.keys(rec.templates);
  if (templateKeys.length > 20) return null;
  const templates: Record<string, ContractTemplateDraftEntry> = {};
  for (const templateId of templateKeys) {
    const parsed = parseEntry(templateId, rec.templates[templateId]);
    if (!parsed) return null;
    templates[templateId] = parsed;
  }
  return {
    jobId,
    selectedTemplateId: rec.selectedTemplateId,
    templates,
  };
}

const contractTemplateDraftFormat = {
  prefix: draftPrefix,
  parse: parseJobDraft,
  afterReload: (record: ContractTemplateJobDraft) => ({ record, recoveredFromSending: false }),
};

export function createContractTemplateDraftStorage(backing: KeyValueStorage | null): ContractTemplateDraftStorage {
  return createDeviceStorage(contractTemplateDraftFormat, backing);
}

const sessionStorageCache = new WeakMap<KeyValueStorage, ContractTemplateDraftStorage>();

/**
 * Session-scoped storage (`window.sessionStorage`) for unkept original-template contract drafts:
 * survives Settings navigation, Back, and ordinary reloads in this tab, while preventing cross-session
 * leaking of private draft entries and never storing raw PDF bytes.
 */
export function browserContractTemplateDraftStorage(): ContractTemplateDraftStorage {
  let candidate: KeyValueStorage | null = null;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      candidate = window.sessionStorage;
    }
  } catch {
    candidate = null;
  }
  if (!candidate) return createContractTemplateDraftStorage(null);
  let cached = sessionStorageCache.get(candidate);
  if (!cached) {
    cached = selectDeviceStorage(contractTemplateDraftFormat, candidate);
    sessionStorageCache.set(candidate, cached);
  }
  return cached;
}

export function emptyContractTemplateJobDraft(jobId: string): ContractTemplateJobDraft {
  return { jobId, selectedTemplateId: '', templates: {} };
}

export function createContractTemplateDraftEntry(input: {
  templateId: string;
  acceptanceKey: string | null;
  estimateRevision: number | null;
  packetDigest: string | null;
  pinDigest: string | null;
}): ContractTemplateDraftEntry {
  return {
    templateId: input.templateId,
    acceptanceKey: input.acceptanceKey,
    estimateRevision: input.estimateRevision,
    packetDigest: input.packetDigest,
    pinDigest: input.pinDigest,
    projectName: null,
    templateInputs: {},
    cancellationNoticeApplies: null,
    hadAttachedPdf: false,
    lastAttachedPdfName: null,
  };
}

export function loadContractTemplateJobDraft(
  storage: ContractTemplateDraftStorage,
  jobId: string,
): ContractTemplateJobDraft | null {
  const loaded = storage.load(jobId);
  return loaded.status === 'loaded' ? loaded.record : null;
}

export function hasPersistableContractTemplateDraft(draft: ContractTemplateJobDraft): boolean {
  if (draft.selectedTemplateId) return true;
  return Object.values(draft.templates).some((entry) => (
    Object.values(entry.templateInputs).some((val) => val.length > 0)
    || entry.cancellationNoticeApplies !== null
    || (entry.projectName !== null && entry.projectName.length > 0)
    || entry.hadAttachedPdf
  ));
}

export function saveContractTemplateJobDraft(
  storage: ContractTemplateDraftStorage,
  draft: ContractTemplateJobDraft,
): void {
  if (!hasPersistableContractTemplateDraft(draft)) {
    storage.remove(draft.jobId);
    return;
  }
  storage.save(draft);
}

/**
 * Compute why an active original-template draft needs operator review after an external re-acceptance,
 * template digest update, or navigation/reload that cleared temporary working preview PDF bytes.
 */
export function contractTemplateDraftReview(input: {
  entry: ContractTemplateDraftEntry | null;
  currentAcceptanceKey: string | null;
  currentRevision: number | null;
  activeTemplate: InstalledContractTemplate | null;
  hasActiveRenderedPdf: boolean;
}): TemplateDraftReviewNotice | null {
  const { entry, currentAcceptanceKey, currentRevision, activeTemplate, hasActiveRenderedPdf } = input;
  if (!entry) return null;

  const acceptanceChanged = Boolean(
    entry.acceptanceKey !== null
    && currentAcceptanceKey !== null
    && entry.acceptanceKey !== currentAcceptanceKey,
  );
  const templateChanged = Boolean(
    activeTemplate !== null
    && entry.pinDigest !== null
    && entry.pinDigest !== activeTemplate.pinDigest,
  );

  if (acceptanceChanged) {
    const revText = entry.estimateRevision !== null && currentRevision !== null && entry.estimateRevision !== currentRevision
      ? `The accepted estimate changed from revision ${entry.estimateRevision} to revision ${currentRevision}.`
      : 'The accepted estimate packet changed.';
    const templateAlso = templateChanged && activeTemplate
      ? ` Installed template "${activeTemplate.title}" also changed.`
      : '';
    const pdfNote = entry.hadAttachedPdf
      ? ` Previous binding and temporary working preview PDF${entry.lastAttachedPdfName ? ` (${entry.lastAttachedPdfName})` : ''} were cleared and will not be reused.`
      : ' Any prior binding or preview attachment was cleared.';
    return {
      kind: 'acceptance_changed',
      message: `${revText}${templateAlso} Your template selection and typed entries were preserved privately.${pdfNote} Review every entry against the current acceptance before downloading the updated DOCX, or switch explicitly to Standard composed contract.`,
      actionLabel: 'Mark reviewed',
    };
  }

  if (templateChanged && activeTemplate) {
    const pdfNote = entry.hadAttachedPdf
      ? ` Previous binding and temporary working preview PDF${entry.lastAttachedPdfName ? ` (${entry.lastAttachedPdfName})` : ''} were cleared and will not be reused.`
      : ' Any prior binding or preview attachment was cleared.';
    return {
      kind: 'template_changed',
      message: `Installed template "${activeTemplate.title}" changed (template digest updated). Your typed entries were preserved privately.${pdfNote} Review every entry against the updated template before downloading the filled DOCX, or switch explicitly to Standard composed contract.`,
      actionLabel: 'Mark reviewed',
    };
  }

  if (entry.hadAttachedPdf && !hasActiveRenderedPdf) {
    return {
      kind: 'temporary_pdf_cleared',
      message: `Template selection and typed entries were restored. Temporary working preview PDF${entry.lastAttachedPdfName ? ` (${entry.lastAttachedPdfName})` : ''} is not saved across navigation or reload — download the filled DOCX and re-attach a preview PDF if needed.`,
      actionLabel: 'Dismiss',
    };
  }

  return null;
}
