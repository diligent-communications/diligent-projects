import {
  maxContractProjectNameLength,
  maxTemplateInputLength,
} from '../documents/original-contract-template.ts';
import {
  createDeviceStorage,
  selectDeviceStorage,
  type DeviceDraftStorage,
  type KeyValueStorage,
} from '../offline/device-storage.ts';
import type { InstalledContractTemplate } from './contract-transport.ts';

export type ContractTemplateDraftRecovery = {
  /** Explicit-input keys whose stored text exceeded the bounded storage cap and was bounded for persistence. */
  oversizedFields: string[];
  /** Explicit-input keys whose stored value was not a valid string (or exceeded entry count bounds) and were cleared. */
  invalidFields: string[];
  /** True when stored projectName was unreadable or exceeded the storage bound and was recovered. */
  projectNameRecovered: boolean;
  /** True when other stored draft metadata was unreadable and defaulted safely. */
  metadataRecovered: boolean;
};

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
  /** Present when stored fields exceeded bounds or had invalid types and were recovered without dropping the draft. */
  recovery?: ContractTemplateDraftRecovery;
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
export const maxStoredEntryStringLength = 10_000;
const maxTemplateInputEntries = 200;
const maxTemplatesPerJob = 20;
const maxRecordedRecoveryKeys = 20;
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);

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

function normalizeRecovery(recovery: ContractTemplateDraftRecovery | undefined): ContractTemplateDraftRecovery | undefined {
  if (!recovery) return undefined;
  const oversizedFields = [...new Set(recovery.oversizedFields.filter((key) => typeof key === 'string' && key.length > 0 && key.length <= 120))]
    .slice(0, maxRecordedRecoveryKeys);
  const invalidFields = [...new Set(recovery.invalidFields.filter((key) => typeof key === 'string' && key.length > 0 && key.length <= 120))]
    .slice(0, maxRecordedRecoveryKeys);
  if (
    oversizedFields.length === 0
    && invalidFields.length === 0
    && !recovery.projectNameRecovered
    && !recovery.metadataRecovered
  ) {
    return undefined;
  }
  return {
    oversizedFields,
    invalidFields,
    projectNameRecovered: recovery.projectNameRecovered,
    metadataRecovered: recovery.metadataRecovered,
  };
}

function parseEntry(expectedTemplateId: string, raw: unknown): ContractTemplateDraftEntry {
  const oversizedFields: string[] = [];
  const invalidFields: string[] = [];
  let projectNameRecovered = false;
  let metadataRecovered = false;

  if (!isRecord(raw)) {
    return {
      ...createContractTemplateDraftEntry({
        templateId: expectedTemplateId,
        acceptanceKey: null,
        estimateRevision: null,
        packetDigest: null,
        pinDigest: null,
      }),
      recovery: {
        oversizedFields: [],
        invalidFields: [],
        projectNameRecovered: false,
        metadataRecovered: true,
      },
    };
  }

  const parsedAcceptanceKey = parseNullableString(raw.acceptanceKey, 300);
  if (parsedAcceptanceKey === undefined) metadataRecovered = true;
  const parsedEstimateRevision = parseNullableWholeNumber(raw.estimateRevision);
  if (parsedEstimateRevision === undefined) metadataRecovered = true;
  const parsedPacketDigest = parseNullableString(raw.packetDigest, 128);
  if (parsedPacketDigest === undefined) metadataRecovered = true;
  const parsedPinDigest = parseNullableString(raw.pinDigest, 128);
  if (parsedPinDigest === undefined) metadataRecovered = true;

  let projectName: string | null = null;
  if (raw.projectName === null || raw.projectName === undefined) {
    projectName = null;
    if (raw.projectName === undefined) metadataRecovered = true;
  } else if (typeof raw.projectName === 'string') {
    if (raw.projectName.length > maxStoredEntryStringLength) {
      // Bound strictly above the 200-char server limit so it remains visibly invalid & editable rather than silently passing.
      projectName = raw.projectName.slice(0, maxStoredEntryStringLength);
      projectNameRecovered = true;
    } else {
      projectName = raw.projectName;
    }
  } else {
    projectName = null;
    projectNameRecovered = true;
  }

  let cancellationNoticeApplies: boolean | null = null;
  if (raw.cancellationNoticeApplies === null || typeof raw.cancellationNoticeApplies === 'boolean') {
    cancellationNoticeApplies = raw.cancellationNoticeApplies;
  } else {
    metadataRecovered = true;
  }

  const hadAttachedPdf = typeof raw.hadAttachedPdf === 'boolean' ? raw.hadAttachedPdf : false;
  if (typeof raw.hadAttachedPdf !== 'boolean') metadataRecovered = true;
  const parsedPdfName = parseNullableString(raw.lastAttachedPdfName, 300);
  const lastAttachedPdfName = hadAttachedPdf && parsedPdfName !== undefined ? parsedPdfName : null;

  const templateInputs: Record<string, string> = {};
  if (isRecord(raw.templateInputs)) {
    let keptCount = 0;
    for (const key of Object.keys(raw.templateInputs)) {
      if (forbiddenKeys.has(key) || key.length === 0 || key.length > 120) {
        metadataRecovered = true;
        continue;
      }
      if (keptCount >= maxTemplateInputEntries) {
        if (invalidFields.length < maxRecordedRecoveryKeys) invalidFields.push(key);
        continue;
      }
      const val = raw.templateInputs[key];
      if (typeof val !== 'string') {
        if (invalidFields.length < maxRecordedRecoveryKeys) invalidFields.push(key);
        continue;
      }
      if (val.length > maxStoredEntryStringLength) {
        // Bound strictly above the 4,000-char server limit so the entry stays editable and cannot silently pass.
        templateInputs[key] = val.slice(0, maxStoredEntryStringLength);
        if (oversizedFields.length < maxRecordedRecoveryKeys) oversizedFields.push(key);
      } else {
        templateInputs[key] = val;
      }
      keptCount += 1;
    }
  } else {
    metadataRecovered = true;
  }

  // Carry forward prior persisted recovery markers when still relevant (e.g. an oversized entry saved bounded before reload).
  if (isRecord(raw.recovery)) {
    if (Array.isArray(raw.recovery.oversizedFields)) {
      for (const item of raw.recovery.oversizedFields) {
        if (
          typeof item === 'string'
          && Object.hasOwn(templateInputs, item)
          && templateInputs[item]!.length > maxTemplateInputLength
          && !oversizedFields.includes(item)
          && oversizedFields.length < maxRecordedRecoveryKeys
        ) {
          oversizedFields.push(item);
        }
      }
    }
    if (Array.isArray(raw.recovery.invalidFields)) {
      for (const item of raw.recovery.invalidFields) {
        if (
          typeof item === 'string'
          && item.length > 0
          && item.length <= 120
          && !invalidFields.includes(item)
          && invalidFields.length < maxRecordedRecoveryKeys
        ) {
          invalidFields.push(item);
        }
      }
    }
    if (raw.recovery.projectNameRecovered === true && (projectName === null || projectName.length > maxContractProjectNameLength)) {
      projectNameRecovered = true;
    }
    if (raw.recovery.metadataRecovered === true) {
      metadataRecovered = true;
    }
  }

  const recovery = normalizeRecovery({
    oversizedFields,
    invalidFields,
    projectNameRecovered,
    metadataRecovered,
  });

  return {
    templateId: expectedTemplateId,
    acceptanceKey: parsedAcceptanceKey ?? null,
    estimateRevision: parsedEstimateRevision ?? null,
    packetDigest: parsedPacketDigest ?? null,
    pinDigest: parsedPinDigest ?? null,
    projectName,
    templateInputs,
    cancellationNoticeApplies,
    hadAttachedPdf,
    lastAttachedPdfName,
    ...(recovery ? { recovery } : {}),
  };
}

function parseJobDraft(jobId: string, value: unknown): ContractTemplateJobDraft | null {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.record)) return null;
  const rec = value.record;
  if (rec.jobId !== jobId) return null;
  if (typeof rec.selectedTemplateId !== 'string' || rec.selectedTemplateId.length > 120) return null;
  const selectedTemplateId = rec.selectedTemplateId;
  const templates: Record<string, ContractTemplateDraftEntry> = {};

  if (isRecord(rec.templates)) {
    const rawKeys = Object.keys(rec.templates).filter((key) => !forbiddenKeys.has(key) && key.trim().length > 0 && key.length <= 120);
    // Prioritize the actively selected template first so an oversized template map never evicts active selection intent.
    const orderedKeys = selectedTemplateId && rawKeys.includes(selectedTemplateId)
      ? [selectedTemplateId, ...rawKeys.filter((key) => key !== selectedTemplateId)]
      : rawKeys;
    for (const templateId of orderedKeys.slice(0, maxTemplatesPerJob)) {
      templates[templateId] = parseEntry(templateId, rec.templates[templateId]);
    }
  }

  if (selectedTemplateId && !Object.hasOwn(templates, selectedTemplateId)) {
    templates[selectedTemplateId] = parseEntry(selectedTemplateId, null);
  }

  return {
    jobId,
    selectedTemplateId,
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

function boundEntryForStorage(entry: ContractTemplateDraftEntry): ContractTemplateDraftEntry {
  const oversizedFields = new Set(entry.recovery?.oversizedFields ?? []);
  const invalidFields = [...(entry.recovery?.invalidFields ?? [])];
  let projectNameRecovered = entry.recovery?.projectNameRecovered ?? false;
  const metadataRecovered = entry.recovery?.metadataRecovered ?? false;

  let projectName = entry.projectName;
  if (typeof projectName === 'string' && projectName.length > maxStoredEntryStringLength) {
    projectName = projectName.slice(0, maxStoredEntryStringLength);
    projectNameRecovered = true;
  }

  const templateInputs: Record<string, string> = {};
  let keptCount = 0;
  for (const [key, val] of Object.entries(entry.templateInputs)) {
    if (forbiddenKeys.has(key) || keptCount >= maxTemplateInputEntries) continue;
    if (val.length > maxStoredEntryStringLength) {
      templateInputs[key] = val.slice(0, maxStoredEntryStringLength);
      oversizedFields.add(key);
    } else {
      templateInputs[key] = val;
      if (val.length <= maxTemplateInputLength) oversizedFields.delete(key);
    }
    keptCount += 1;
  }
  for (const key of [...oversizedFields]) {
    if (!Object.hasOwn(templateInputs, key) || templateInputs[key]!.length <= maxTemplateInputLength) {
      oversizedFields.delete(key);
    }
  }

  const recovery = normalizeRecovery({
    oversizedFields: [...oversizedFields],
    invalidFields,
    projectNameRecovered,
    metadataRecovered,
  });

  return {
    templateId: entry.templateId,
    acceptanceKey: entry.acceptanceKey,
    estimateRevision: entry.estimateRevision,
    packetDigest: entry.packetDigest,
    pinDigest: entry.pinDigest,
    projectName,
    templateInputs,
    cancellationNoticeApplies: entry.cancellationNoticeApplies,
    hadAttachedPdf: entry.hadAttachedPdf,
    lastAttachedPdfName: entry.lastAttachedPdfName,
    ...(recovery ? { recovery } : {}),
  };
}

export function saveContractTemplateJobDraft(
  storage: ContractTemplateDraftStorage,
  draft: ContractTemplateJobDraft,
): void {
  if (!hasPersistableContractTemplateDraft(draft)) {
    storage.remove(draft.jobId);
    return;
  }
  const templates: Record<string, ContractTemplateDraftEntry> = {};
  const keys = Object.keys(draft.templates);
  const orderedKeys = draft.selectedTemplateId && keys.includes(draft.selectedTemplateId)
    ? [draft.selectedTemplateId, ...keys.filter((key) => key !== draft.selectedTemplateId)]
    : keys;
  for (const templateId of orderedKeys.slice(0, maxTemplatesPerJob)) {
    templates[templateId] = boundEntryForStorage(draft.templates[templateId]!);
  }
  storage.save({
    jobId: draft.jobId,
    selectedTemplateId: draft.selectedTemplateId,
    templates,
  });
}

export function formatContractTemplateRecoveryNotice(
  recovery: ContractTemplateDraftRecovery | undefined,
  labelForKey?: (key: string) => string,
): string | null {
  if (!recovery) return null;
  const parts: string[] = [];
  if (recovery.oversizedFields.length > 0) {
    const names = recovery.oversizedFields.slice(0, 4).map((key) => labelForKey ? labelForKey(key) : key);
    const more = recovery.oversizedFields.length > 4 ? ` and ${recovery.oversizedFields.length - 4} more` : '';
    parts.push(
      `Stored text for ${names.join(', ')}${more} exceeded the ${maxStoredEntryStringLength.toLocaleString('en-US')}-character draft storage limit and was bounded to ${maxStoredEntryStringLength.toLocaleString('en-US')} characters; shorten each entry to ${maxTemplateInputLength.toLocaleString('en-US')} characters or fewer.`,
    );
  }
  if (recovery.invalidFields.length > 0) {
    const names = recovery.invalidFields.slice(0, 4).map((key) => labelForKey ? labelForKey(key) : key);
    const more = recovery.invalidFields.length > 4 ? ` and ${recovery.invalidFields.length - 4} more` : '';
    parts.push(`Unreadable stored ${recovery.invalidFields.length === 1 ? 'value' : 'values'} for ${names.join(', ')}${more} could not be restored and ${recovery.invalidFields.length === 1 ? 'was' : 'were'} cleared.`);
  }
  if (recovery.projectNameRecovered) {
    parts.push('Stored project name exceeded bounds or was unreadable and was recovered.');
  }
  if (recovery.metadataRecovered) {
    parts.push('Some stored draft metadata was unreadable and reset safely.');
  }
  if (parts.length === 0) return null;
  return `Your template selection and other entries were preserved. ${parts.join(' ')}`;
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
