import { useEffect, useRef, useState } from 'react';
import { sampleWordingNotice } from '../billing/wording-fields.ts';
import { ContractPaperPreview, downloadContractDocument, downloadContractPdf } from '../documents/ContractPaperPreview';
import { downloadProposalPdf, ProposalPaperPreview } from '../documents/ProposalPaperPreview';
import { bytesToBase64 } from '../draws/client';
import { readEstimateLock, type EstimateLockStatus } from '../draws/http-transport';
import { sha256HexBytes } from '../draws/packet';
import { previewStatusText, type Packet } from '../jobs/packet';
import { sameJobSnapshot, type LocalRecord } from '../jobs/revision';
import { ViewHead } from '../shell/AppShell';
import { AcceptanceSelect } from './AcceptanceSelect';
import { ContractBar, type ContractKeepControls } from './ContractBar';
import { getHostedRuntimeStatus } from './hosted-session.ts';
import {
  keepContractPaper,
  readContractStanding,
  readContractTemplates,
  readHostedWorkingTemplateCapability,
  type ContractStanding,
  type InstalledContractTemplate,
} from './contract-transport';
import {
  maxContractProjectNameLength,
  maxTemplateInputLength,
  validateTemplateInputValue,
  type TemplateExplicitSuggestion,
} from '../documents/original-contract-template.ts';
import {
  browserContractTemplateDraftStorage,
  contractTemplateDraftReview,
  createContractTemplateDraftEntry,
  createContractTemplateDraftStorage,
  emptyContractTemplateJobDraft,
  formatContractTemplateRecoveryNotice,
  loadContractTemplateJobDraft,
  maxStoredEntryStringLength,
  saveContractTemplateJobDraft,
  type ContractTemplateDraftRecovery,
  type ContractTemplateDraftStorage,
  type ContractTemplateJobDraft,
} from './contract-template-draft.ts';
import { OwnerContractFacts } from '../draws/OwnerItemAdjustment.tsx';
import { PacketPreview, type PacketView } from './PacketPreview';
import { fetchPreviewPin, previewPacketDigest, previewPacketMatches, previewPinStep } from './preview-pin';
import {
  proposalPaperMatchesPacket, readAcceptedProposalPaper, readContractPaper, readHostedWorkingContract, readWorkingProposalPaper,
  type ContractPaperPreviewFile, type EstimatePaperPreviewFile, type HostedWorkingContractPreview,
} from './preview-read';
import type { RecordDraft, ShownPaper } from './record-signed-state';

type PreviewProps = {
  record: LocalRecord;
  unsavedEdit: boolean;
  loadRefreshSettled: boolean;
  refreshSavedCopy: () => Promise<void>;
  isCurrent: (record: LocalRecord) => boolean;
  onPin: (record: LocalRecord) => void;
  view: PacketView;
  onViewChange: (view: PacketView) => void;
  onDownloadProposal?: (file: EstimatePaperPreviewFile) => void;
  onDownloadContract?: (file: ContractPaperPreviewFile) => void;
  templateDraftStorage?: ContractTemplateDraftStorage;
};

/** Explicit composition refusals that fall back to the existing packet view and signing flow when no contract PDF is kept. */
const contractCompositionFallbackCodes = new Set([
  'mixed_pricing_unsupported',
  'cost_plus_allowances_unsupported',
  'cost_plus_fee_ambiguous',
]);

/**
 * Server refusals that depend on operator-editable inputs or server converter/verification failures
 * and must not automatically reattempt on focus until edited or explicitly refreshed.
 */
const templateValidationRefusalCodes = new Set([
  'invalid_input',
  'template_text_unsupported',
  'reconciliation_mismatch',
  'contract_text_unsupported',
  'contract_converter_unavailable',
  'contract_converter_busy',
  'contract_converter_timeout',
  'contract_converter_failed',
  'docx_digest_mismatch',
  'pdf_digest_mismatch',
  'rendered_agreement_pdf_invalid',
  'rendered_agreement_pdf_stale',
  'unsupported_extraction_evidence',
  'rendered_agreement_pdf_unverifiable',
  'rendered_agreement_pdf_incomplete',
]);

function pruneRecovery(recovery: ContractTemplateDraftRecovery | undefined): ContractTemplateDraftRecovery | undefined {
  if (!recovery) return undefined;
  if (
    recovery.oversizedFields.length === 0
    && recovery.invalidFields.length === 0
    && !recovery.projectNameRecovered
    && !recovery.metadataRecovered
  ) {
    return undefined;
  }
  return recovery;
}

export type TemplateSelectionResolution =
  | { kind: 'standard' }
  | { kind: 'selected'; template: InstalledContractTemplate }
  | { kind: 'read_failed'; templateId: string; message: string }
  | { kind: 'missing'; templateId: string; message: string }
  | { kind: 'unreadable'; templateId: string; template: InstalledContractTemplate; message: string };

/** Resolve selected original-template intent fail-closed: preserve selection and distinguish read failure, missing, and unreadable. */
export function resolveTemplateSelection(
  requestedTemplateId: string,
  templatesState: { ok: true; templates: readonly InstalledContractTemplate[] } | { ok: false; message: string } | null,
): TemplateSelectionResolution {
  if (!requestedTemplateId) return { kind: 'standard' };
  if (!templatesState) {
    return {
      kind: 'read_failed',
      templateId: requestedTemplateId,
      message: 'Installed contract templates could not be read. Refresh Preview or switch explicitly to Standard composed contract.',
    };
  }
  if (!templatesState.ok) {
    return {
      kind: 'read_failed',
      templateId: requestedTemplateId,
      message: `${templatesState.message || 'Installed contract templates could not be read.'} Refresh Preview or switch explicitly to Standard composed contract.`,
    };
  }
  const found = templatesState.templates.find((item) => item.templateId === requestedTemplateId);
  if (!found) {
    return {
      kind: 'missing',
      templateId: requestedTemplateId,
      message: `Selected template "${requestedTemplateId}" is missing from this install. Reinstall it or switch explicitly to Standard composed contract.`,
    };
  }
  if (found.state !== 'verified') {
    return {
      kind: 'unreadable',
      templateId: requestedTemplateId,
      template: found,
      message: `Selected template "${found.title}" is ${found.state}${found.reason ? ` (${found.reason})` : ''}. Repair it or switch explicitly to Standard composed contract.`,
    };
  }
  return { kind: 'selected', template: found };
}

/** Canonical client identity key for clearing stale working-preview PDF attachments when any binding input changes. */
export function templateAttachmentIdentityKey(input: {
  acceptanceKey: string;
  projectName: string;
  templateId: string;
  pinDigest: string;
  templateInputs: Record<string, string>;
  cancellationNoticeApplies: boolean | null;
}): string {
  const sortedInputs = Object.keys(input.templateInputs)
    .sort()
    .map((key) => [key, input.templateInputs[key] ?? ''] as const);
  return JSON.stringify({
    acceptanceKey: input.acceptanceKey,
    projectName: input.projectName.trim(),
    templateId: input.templateId,
    pinDigest: input.pinDigest,
    templateInputs: sortedInputs,
    cancellationNoticeApplies: input.cancellationNoticeApplies,
  });
}

/** Canonical query key for original-template preview refreshes, keyed by validated PDF SHA-256 digest (never byte length). */
export function templatePreviewQueryKey(input: {
  templateId: string;
  pinDigest: string;
  templateInputs: Record<string, string>;
  cancellationNoticeApplies: boolean | null;
  renderedPdfSha256: string | null;
  renderedPdfBindingDigest: string | null;
}): string {
  const sortedInputs = Object.keys(input.templateInputs)
    .sort()
    .map((key) => [key, input.templateInputs[key] ?? ''] as const);
  return JSON.stringify({
    templateId: input.templateId,
    pinDigest: input.pinDigest,
    templateInputs: sortedInputs,
    cancellationNoticeApplies: input.cancellationNoticeApplies,
    renderedPdfSha256: input.renderedPdfSha256,
    renderedPdfBindingDigest: input.renderedPdfBindingDigest,
  });
}

export function PreviewScreen({
  record, unsavedEdit, loadRefreshSettled, refreshSavedCopy, isCurrent, onPin, view, onViewChange, onDownloadProposal, onDownloadContract, templateDraftStorage,
}: PreviewProps) {
  const runtime = getHostedRuntimeStatus();
  const localContract = runtime.kind === 'active' && runtime.mode === 'local';
  const connectedContract = runtime.kind === 'active' && runtime.mode === 'cloudflare_access';
  const [hostedTemplateEnabled, setHostedTemplateEnabled] = useState(false);
  const connectedWorkingOnly = connectedContract && hostedTemplateEnabled;
  const originalTemplateEnabled = localContract || connectedWorkingOnly;
  const jobId = record.snapshot.jobId;
  const [fallbackDraftStorage] = useState<ContractTemplateDraftStorage>(() => browserContractTemplateDraftStorage());
  const [hostedDraftStorage] = useState(() => createContractTemplateDraftStorage(null));
  const draftStorage = templateDraftStorage ?? (connectedContract ? hostedDraftStorage : fallbackDraftStorage);
  const [visit, setVisit] = useState<{
    jobId: string;
    lock: EstimateLockStatus | null;
    contractStanding: ContractStanding | null;
    contractStandingChecked: boolean;
    key: number;
    focus: number;
    snapshot: LocalRecord['snapshot'];
    baseRevision: number | null;
  } | null>(null);
  const [attempt, setAttempt] = useState<{
    key: number;
    revision: number;
    failed: boolean;
    verifiedPaper: ShownPaper | null;
    workingPacket: Packet | null;
    proposalChecked: boolean;
    proposalPaper: EstimatePaperPreviewFile | null;
    proposalPaperError: string | null;
  } | null>(null);
  const [lastWorkingPaper, setLastWorkingPaper] = useState<{
    jobId: string;
    revision: number;
    file: EstimatePaperPreviewFile;
  } | null>(null);
  const [lastKeptPaper, setLastKeptPaper] = useState<{
    jobId: string;
    revision: number;
    sha256: string;
    file: EstimatePaperPreviewFile;
  } | null>(null);
  const [focus, setFocus] = useState(0);
  const [recordDraft, setRecordDraft] = useState<RecordDraft | null>(null);
  const [projectNameEdit, setProjectNameEdit] = useState<{ key: string; value: string } | null>(null);
  const [previewProjectName, setPreviewProjectName] = useState<{ key: string; value: string } | null>(null);
  const [contractPaperState, setContractPaperState] = useState<{
    visitKey: number;
    acceptanceKey: string;
    expectedContractSha: string | null;
    requestedProjectName: string;
    file: ContractPaperPreviewFile | null;
    hosted?: HostedWorkingContractPreview;
    error: string | null;
    code: string | null;
  } | null>(null);
  const [lastContractPaper, setLastContractPaper] = useState<{
    acceptanceKey: string;
    expectedContractSha: string | null;
    file: ContractPaperPreviewFile;
  } | null>(null);
  const [templateSchemaCache, setTemplateSchemaCache] = useState<{
    acceptanceKey: string;
    templateId: string;
    pinDigest: string;
    prefills: readonly TemplateExplicitSuggestion[];
    signingBlanksCount: number;
  } | null>(null);
  const [keepBusy, setKeepBusy] = useState(false);
  const [keepError, setKeepError] = useState<{ key: string; message: string; retryable: boolean } | null>(null);
  const keepRequestRef = useRef<{ key: string; projectName: string; requestId: string } | null>(null);
  const [templatesState, setTemplatesState] = useState<
    | { ok: true; templates: InstalledContractTemplate[] }
    | { ok: false; message: string }
    | null
  >(null);
  const [jobDraft, setJobDraft] = useState<ContractTemplateJobDraft | null>(() => loadContractTemplateJobDraft(draftStorage, jobId));
  const jobDraftRef = useRef<ContractTemplateJobDraft | null>(jobDraft);
  const [committedInputsState, setCommittedInputsState] = useState<{
    jobId: string;
    templateId: string;
    inputs: Record<string, string>;
  } | null>(() => {
    const initialTemplateId = jobDraft?.selectedTemplateId ?? '';
    if (!initialTemplateId) return null;
    return {
      jobId,
      templateId: initialTemplateId,
      inputs: { ...(jobDraft?.templates[initialTemplateId]?.templateInputs ?? {}) },
    };
  });
  const [renderedPdf, setRenderedPdf] = useState<{
    key: string;
    identityKey: string;
    bindingDigest: string;
    sha256: string;
    name: string;
    base64: string;
  } | null>(null);
  const latestAttachmentIdentityRef = useRef<string>('');
  const { baseRevision, snapshot } = record;

  useEffect(() => {
    setRecordDraft(null);
    setRenderedPdf(null);
    setProjectNameEdit(null);
    setPreviewProjectName(null);
    setKeepError(null);
    setTemplateSchemaCache(null);
    keepRequestRef.current = null;
    const loaded = loadContractTemplateJobDraft(draftStorage, jobId);
    jobDraftRef.current = loaded;
    setJobDraft(loaded);
    const restoredTemplateId = loaded?.selectedTemplateId ?? '';
    setCommittedInputsState(
      restoredTemplateId
        ? { jobId, templateId: restoredTemplateId, inputs: { ...(loaded?.templates[restoredTemplateId]?.templateInputs ?? {}) } }
        : null,
    );
  }, [jobId, draftStorage]);

  useEffect(() => {
    const onFocus = () => setFocus((count) => count + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const contractView = view === 'contract';

  useEffect(() => {
    if (!loadRefreshSettled) return;
    let live = true;
    // Refresh the saved copy, lock, and (on Contract view) signing standing together before choosing a revision.
    void Promise.all([
      refreshSavedCopy(),
      readEstimateLock(jobId),
      contractView ? readContractStanding(jobId) : Promise.resolve(null),
      !contractView ? Promise.resolve(null) : localContract ? readContractTemplates()
        : connectedContract ? readHostedWorkingTemplateCapability().then((available) =>
            available ? readContractTemplates(undefined, true) : null) : Promise.resolve(null),
    ]).then(([, lock, standingResult, templates]) => {
      if (!live) return;
      const contractStanding = standingResult && standingResult.ok ? standingResult.value : null;
      setHostedTemplateEnabled(connectedContract && templates !== null);
      if (templates !== null) {
        setTemplatesState(templates.ok ? { ok: true, templates: templates.value } : { ok: false, message: templates.message });
      }
      setVisit((previous) => ({
        jobId,
        lock,
        contractStanding,
        contractStandingChecked: contractView,
        key: (previous?.key ?? 0) + 1,
        focus,
        snapshot,
        baseRevision,
      }));
    });
    return () => { live = false; };
  }, [jobId, baseRevision, snapshot, focus, loadRefreshSettled, refreshSavedCopy, contractView, localContract, connectedContract]);

  const currentVisit = visit?.jobId === jobId ? visit : null;
  const lock = currentVisit?.lock;
  const contractStandingChecked = currentVisit?.contractStandingChecked === true;
  const contractStanding = currentVisit?.contractStanding ?? null;
  const visitSettled = loadRefreshSettled && currentVisit?.focus === focus && currentVisit.snapshot === snapshot &&
    currentVisit.baseRevision === baseRevision;
  const signingLock = visitSettled ? lock ?? null : null;
  const revision = lock?.locked ? lock.acceptedRevision : baseRevision;
  const pinned = record.pinnedPreview;
  const working = lock?.locked === false;
  const workingVisitReady = !working || visitSettled;
  const expectedDigest = working ? null : previewPacketDigest(lock?.packet) ?? undefined;
  const wrongPacket = (!!lock?.locked && pinned?.revision !== revision) || !previewPacketMatches(pinned?.packet, expectedDigest);
  const expectedKeptSha = lock?.locked ? (lock.proposalPaper?.sha256 ?? null) : null;
  const expectedContractSha = lock?.locked ? (lock.contractPaper?.sha256 ?? null) : null;
  const liveUnboundSigning = Boolean(
    contractView
    && lock?.locked
    && expectedKeptSha !== null
    && expectedContractSha === null
    && contractStandingChecked
    && contractStanding
    && contractStanding.jobId === jobId
    && contractStanding.data.acceptedRevision === revision
    && (expectedDigest === undefined || contractStanding.data.packetDigest === null || contractStanding.data.packetDigest === expectedDigest)
    && contractStanding.data.signings.some((signing) =>
      !signing.void
      && !signing.contractPaper
      && (expectedDigest !== undefined && signing.packetDigest !== null
        ? signing.packetDigest === expectedDigest
        : signing.estimateRevision === revision)),
  );
  const keptAcceptedProposal = view === 'proposal' && !!lock?.locked && expectedKeptSha !== null;
  const needProposalPaper = view === 'proposal' && (working || keptAcceptedProposal);
  const billingHeld = Boolean(lock?.billingHeld);
  const composedContract = contractView && !!lock?.locked && expectedKeptSha !== null && !liveUnboundSigning && (!billingHeld || expectedContractSha !== null);
  const keptContract = composedContract && expectedContractSha !== null;
  const heldContractBlocked = contractView && billingHeld && !keptContract;
  const standingReadyForUnkeptDraft = keptContract || (contractStandingChecked && Boolean(contractStanding));
  const standingUnavailableForUnkeptDraft = composedContract && !keptContract && contractStandingChecked && !contractStanding;
  const acceptanceKey = `${jobId}:${revision ?? ''}:${expectedDigest ?? ''}`;
  const lockedAcceptanceKey = lock?.locked && revision !== null && expectedDigest ? acceptanceKey : null;
  const activeJobDraft = jobDraft && jobDraft.jobId === jobId ? jobDraft : loadContractTemplateJobDraft(draftStorage, jobId);
  if (jobDraftRef.current?.jobId !== jobId) {
    jobDraftRef.current = activeJobDraft;
  }
  const requestedTemplateId = originalTemplateEnabled && !keptContract ? (activeJobDraft?.selectedTemplateId ?? '') : '';
  const activeTemplateEntry = requestedTemplateId ? (activeJobDraft?.templates[requestedTemplateId] ?? null) : null;
  const defaultProjectName = lock?.packet?.siteLabel?.trim() || pinned?.packet?.siteLabel?.trim() || snapshot.siteLabel.trim();
  const savedTemplateProjectName = activeTemplateEntry?.projectName ?? null;
  const currentProjectName = requestedTemplateId
    ? (savedTemplateProjectName ?? defaultProjectName)
    : (projectNameEdit?.key === acceptanceKey ? projectNameEdit.value : defaultProjectName);
  const activePreviewProjectName = previewProjectName?.key === acceptanceKey
    ? previewProjectName.value
    : (requestedTemplateId ? (savedTemplateProjectName ?? defaultProjectName) : defaultProjectName);
  const installedTemplates = templatesState?.ok ? templatesState.templates : [];
  const verifiedTemplates = installedTemplates.filter((item) => item.state === 'verified');
  const templateLoading = Boolean(requestedTemplateId && templatesState === null && !currentVisit?.contractStandingChecked);
  const templateResolution = resolveTemplateSelection(requestedTemplateId, templatesState);
  const templateBlocked = templateResolution.kind === 'read_failed'
    || templateResolution.kind === 'missing'
    || templateResolution.kind === 'unreadable';
  const visibleSelectionIssue = !templateLoading && templateBlocked
    ? { kind: templateResolution.kind, message: templateResolution.message }
    : null;
  const activeTemplateRecord = templateResolution.kind === 'selected' ? templateResolution.template : null;
  const activeTemplateId = activeTemplateRecord?.templateId ?? '';
  const activeTemplatePinDigest = activeTemplateRecord?.pinDigest ?? '';
  const hostedTemplateVersion = connectedContract ? activeTemplateRecord?.version : undefined;
  const currentTemplateInputs = activeTemplateEntry?.templateInputs ?? {};
  const activeTemplateInputs = requestedTemplateId
    ? (committedInputsState && committedInputsState.jobId === jobId && committedInputsState.templateId === requestedTemplateId
        ? committedInputsState.inputs
        : currentTemplateInputs)
    : {};
  const activeCancellationApplies = activeTemplateEntry?.cancellationNoticeApplies ?? null;
  const cachedTemplateSchema = templateSchemaCache
    && templateSchemaCache.acceptanceKey === acceptanceKey
    && templateSchemaCache.templateId === activeTemplateId
    && templateSchemaCache.pinDigest === activeTemplatePinDigest
    ? templateSchemaCache
    : null;
  const labelByTemplateKey = new Map<string, string>(
    (cachedTemplateSchema?.prefills ?? []).map((item) => [item.key, item.label ?? item.key] as const),
  );
  const labelForTemplateKey = (key: string) => labelByTemplateKey.get(key) ?? key;
  const projectNameValidationIssue = !keptContract && requestedTemplateId
    ? validateTemplateInputValue('projectName', currentProjectName, {
        fieldLabel: 'Project name',
        maxLength: maxContractProjectNameLength,
      })
    : null;
  const projectNameValidationError = projectNameValidationIssue?.message ?? null;
  const localTemplateInputErrors: Record<string, string> = {};
  if (!keptContract && requestedTemplateId) {
    for (const [key, val] of Object.entries(currentTemplateInputs)) {
      const issue = validateTemplateInputValue(key, val, { fieldLabel: labelForTemplateKey(key) });
      if (!issue) continue;
      if (issue.kind === 'too_long' && activeTemplateEntry?.recovery?.oversizedFields.includes(key)) {
        localTemplateInputErrors[key] = `${labelForTemplateKey(key)} exceeded the ${maxStoredEntryStringLength.toLocaleString('en-US')}-character draft storage limit and was bounded to ${val.length.toLocaleString('en-US')} / ${maxTemplateInputLength.toLocaleString('en-US')} characters. Shorten this entry to ${maxTemplateInputLength.toLocaleString('en-US')} characters or fewer to update the preview.`;
      } else if (issue.kind === 'too_long' && val.length > maxStoredEntryStringLength) {
        localTemplateInputErrors[key] = `${issue.message} Draft storage keeps up to ${maxStoredEntryStringLength.toLocaleString('en-US')} characters per field across reload.`;
      } else {
        localTemplateInputErrors[key] = issue.message;
      }
    }
  }
  const hasLocalTemplateInputErrors = projectNameValidationError !== null || Object.keys(localTemplateInputErrors).length > 0;
  const committedProjectNameIssue = !keptContract && requestedTemplateId
    ? validateTemplateInputValue('projectName', activePreviewProjectName, {
        fieldLabel: 'Project name',
        maxLength: maxContractProjectNameLength,
      })
    : null;
  const hasCommittedTemplateInputErrors = Boolean(
    !keptContract
    && requestedTemplateId
    && (
      committedProjectNameIssue !== null
      || Object.entries(activeTemplateInputs).some(([key, val]) => validateTemplateInputValue(key, val) !== null)
    ),
  );
  const validationSummaryMessages = [
    ...(projectNameValidationError ? [projectNameValidationError] : []),
    ...Object.values(localTemplateInputErrors),
  ];
  const validationSummaryError = validationSummaryMessages.length > 0
    ? (validationSummaryMessages.length === 1
        ? validationSummaryMessages[0]!
        : `${validationSummaryMessages.length} template entries need correction before updating the preview: ${validationSummaryMessages[0]}`)
    : null;
  const draftRecoveryNotice = composedContract && !keptContract && requestedTemplateId
    ? formatContractTemplateRecoveryNotice(activeTemplateEntry?.recovery, labelForTemplateKey)
    : null;
  const currentTemplateIdentityKey = activeTemplateId
    ? templateAttachmentIdentityKey({
        acceptanceKey,
        projectName: currentProjectName,
        templateId: activeTemplateId,
        pinDigest: activeTemplatePinDigest,
        templateInputs: currentTemplateInputs,
        cancellationNoticeApplies: activeCancellationApplies,
      })
    : '';
  latestAttachmentIdentityRef.current = currentTemplateIdentityKey;
  const currentServerBindingDigest = contractPaperState?.acceptanceKey === acceptanceKey
    ? (contractPaperState.file?.originalTemplate?.bindingDigest ?? null)
    : null;
  const rawActiveRenderedPdf = renderedPdf
    && !templateBlocked
    && !templateLoading
    && !hasLocalTemplateInputErrors
    && !hasCommittedTemplateInputErrors
    && renderedPdf.key === acceptanceKey
    && renderedPdf.identityKey === currentTemplateIdentityKey
    && (!currentServerBindingDigest || renderedPdf.bindingDigest === currentServerBindingDigest)
    ? renderedPdf
    : null;
  const draftReview = composedContract && !keptContract && requestedTemplateId
    ? contractTemplateDraftReview({
        entry: activeTemplateEntry,
        currentAcceptanceKey: lockedAcceptanceKey,
        currentRevision: revision,
        activeTemplate: activeTemplateRecord,
        hasActiveRenderedPdf: Boolean(rawActiveRenderedPdf),
      })
    : null;
  const draftNeedsReviewConfirmation = draftReview?.kind === 'acceptance_changed' || draftReview?.kind === 'template_changed';
  const activeRenderedPdf = draftNeedsReviewConfirmation ? null : rawActiveRenderedPdf;
  const templateSchemaOnlyFetch = Boolean(
    !keptContract
    && activeTemplateId
    && hasCommittedTemplateInputErrors
    && !cachedTemplateSchema,
  );
  const skipServerFetchForLocalErrors = Boolean(
    !keptContract
    && activeTemplateId
    && hasCommittedTemplateInputErrors
    && cachedTemplateSchema,
  );
  const templateQueryKey = activeTemplateId
    ? templatePreviewQueryKey({
        templateId: activeTemplateId,
        pinDigest: activeTemplatePinDigest,
        templateInputs: activeTemplateInputs,
        cancellationNoticeApplies: activeCancellationApplies,
        renderedPdfSha256: activeRenderedPdf?.sha256 ?? null,
        renderedPdfBindingDigest: activeRenderedPdf?.bindingDigest ?? null,
      })
    : '';
  const checked = attempt?.key === currentVisit?.key && attempt?.revision === revision && (!needProposalPaper || attempt.proposalChecked);

  function mutateJobDraft(updater: (previous: ContractTemplateJobDraft) => ContractTemplateJobDraft) {
    const base = jobDraftRef.current && jobDraftRef.current.jobId === jobId
      ? jobDraftRef.current
      : (loadContractTemplateJobDraft(draftStorage, jobId) ?? emptyContractTemplateJobDraft(jobId));
    const next = updater(base);
    jobDraftRef.current = next;
    setJobDraft(next);
    saveContractTemplateJobDraft(draftStorage, next);
  }

  useEffect(() => {
    if (
      renderedPdf
      && (
        templateBlocked
        || templateLoading
        || hasLocalTemplateInputErrors
        || hasCommittedTemplateInputErrors
        || draftNeedsReviewConfirmation
        || renderedPdf.key !== acceptanceKey
        || renderedPdf.identityKey !== currentTemplateIdentityKey
        || (currentServerBindingDigest !== null && renderedPdf.bindingDigest !== currentServerBindingDigest)
      )
    ) {
      setRenderedPdf(null);
    }
  }, [
    renderedPdf, templateBlocked, templateLoading, hasLocalTemplateInputErrors, hasCommittedTemplateInputErrors,
    draftNeedsReviewConfirmation, acceptanceKey, currentTemplateIdentityKey, currentServerBindingDigest,
  ]);

  useEffect(() => {
    if (!composedContract || keptContract) return;
    const handle = window.setTimeout(() => {
      setPreviewProjectName((previous) => (
        previous?.key === acceptanceKey && previous.value === currentProjectName
          ? previous
          : { key: acceptanceKey, value: currentProjectName }
      ));
    }, 250);
    return () => window.clearTimeout(handle);
  }, [composedContract, keptContract, acceptanceKey, currentProjectName]);

  useEffect(() => {
    setLastWorkingPaper((previous) => (
      previous && previous.jobId === jobId && previous.revision === revision && !lock?.locked ? previous : null
    ));
    setLastKeptPaper((previous) => (
      previous && previous.jobId === jobId && previous.revision === revision && previous.sha256 === expectedKeptSha ? previous : null
    ));
    setLastContractPaper((previous) => (
      previous && previous.acceptanceKey === acceptanceKey && previous.expectedContractSha === expectedContractSha ? previous : null
    ));
  }, [jobId, revision, lock?.locked, expectedKeptSha, acceptanceKey, expectedContractSha]);

  const requestedPreviewKey = keptContract
    ? ''
    : templateSchemaOnlyFetch
      ? `schema-only::${activeTemplateId}::${activeTemplatePinDigest}::${hostedTemplateVersion ?? ''}`
      : `${activePreviewProjectName}::${templateQueryKey}::${hostedTemplateVersion ?? ''}`;
  const isPinnedValidationRefusal = Boolean(
    !keptContract
    && contractPaperState
    && contractPaperState.error
    && contractPaperState.code
    && templateValidationRefusalCodes.has(contractPaperState.code)
    && contractPaperState.acceptanceKey === acceptanceKey
    && contractPaperState.expectedContractSha === expectedContractSha
    && contractPaperState.requestedProjectName === requestedPreviewKey,
  );
  const contractChecked = Boolean(
    skipServerFetchForLocalErrors
    || isPinnedValidationRefusal
    || (
      currentVisit
      && contractPaperState
      && contractPaperState.visitKey === currentVisit.key
      && contractPaperState.acceptanceKey === acceptanceKey
      && contractPaperState.expectedContractSha === expectedContractSha
      && (keptContract || contractPaperState.requestedProjectName === requestedPreviewKey)
    ),
  );

  useEffect(() => {
    if (
      !composedContract
      || !standingReadyForUnkeptDraft
      || !currentVisit
      || !visitSettled
      || revision === null
      || !expectedDigest
      || !expectedKeptSha
      || (!keptContract && (templateBlocked || templateLoading || skipServerFetchForLocalErrors))
      || contractChecked
      || (connectedWorkingOnly && (!hostedTemplateVersion || keptContract || draftNeedsReviewConfirmation))
    ) return;
    let live = true;
    const requestedProjectName = requestedPreviewKey;
    const input = keptContract
      ? { jobId, revision, packetDigest: expectedDigest }
      : templateSchemaOnlyFetch
        ? {
            jobId,
            revision,
            packetDigest: expectedDigest,
            templateId: activeTemplateId,
          }
        : {
            jobId,
            revision,
            packetDigest: expectedDigest,
            ...(activePreviewProjectName.trim() ? { projectName: activePreviewProjectName } : {}),
            ...(activeTemplateId
              ? {
                  templateId: activeTemplateId,
                  ...(Object.keys(activeTemplateInputs).length ? { templateInputs: activeTemplateInputs } : {}),
                  ...(activeCancellationApplies !== null ? { cancellationNoticeApplies: activeCancellationApplies } : {}),
                  ...(activeRenderedPdf
                    ? {
                        renderedAgreementPdfBase64: activeRenderedPdf.base64,
                        renderedAgreementBindingDigest: activeRenderedPdf.bindingDigest,
                      }
                    : {}),
                }
              : {}),
          };
    if (connectedContract && hostedTemplateVersion) {
      void readHostedWorkingContract({
        jobId, revision, packetDigest: expectedDigest, proposalSha256: expectedKeptSha,
        templateId: activeTemplateId, templateVersion: hostedTemplateVersion,
        ...(templateSchemaOnlyFetch ? {} : {
          projectName: activePreviewProjectName.trim() || undefined,
          templateInputs: activeTemplateInputs,
          cancellationNoticeApplies: activeCancellationApplies ?? undefined,
        }),
      }).then((result) => {
        if (!live || !isCurrent(record)) return;
        setContractPaperState({
          visitKey: currentVisit.key, acceptanceKey, expectedContractSha, requestedProjectName, file: null,
          ...(result.ok ? { hosted: result.preview } : {}),
          error: result.ok ? null : result.message,
          code: result.ok ? null : result.code,
        });
        if (result.ok) {
          setTemplateSchemaCache({
            acceptanceKey, templateId: activeTemplateId, pinDigest: activeTemplatePinDigest,
            prefills: result.preview.fieldReport.prefills,
            signingBlanksCount: result.preview.fieldReport.signingBlanksCount,
          });
        }
      });
      return () => { live = false; };
    }
    void readContractPaper(input).then((result) => {
      if (!live || !isCurrent(record)) return;
      let file: ContractPaperPreviewFile | null = null;
      let error: string | null = null;
      let code: string | null = null;
      if (!result.ok) {
        error = result.message || 'Preview needs the local API.';
        code = result.code;
      } else if (keptContract) {
        if (
          result.file.kept !== true ||
          result.file.revision !== revision ||
          result.file.packetDigest !== expectedDigest ||
          result.file.currentAcceptance !== true ||
          result.file.sha256 !== expectedContractSha ||
          result.file.proposalSha256 !== expectedKeptSha
        ) {
          error = 'The kept contract PDF did not match this accepted estimate. Refresh Preview to try again.';
        } else {
          file = result.file;
        }
      } else if (
        result.file.kept !== false ||
        result.file.revision !== revision ||
        result.file.packetDigest !== expectedDigest ||
        result.file.currentAcceptance !== true ||
        result.file.proposalSha256 !== expectedKeptSha ||
        (!templateSchemaOnlyFetch && activeRenderedPdf && (
          result.file.originalTemplate?.renderedPdfSha256 !== activeRenderedPdf.sha256
          || result.file.originalTemplate?.bindingDigest !== activeRenderedPdf.bindingDigest
        ))
      ) {
        error = 'The contract preview changed while loading. Reopen or refocus Preview to refresh.';
      } else {
        file = result.file;
      }
      setContractPaperState({
        visitKey: currentVisit.key,
        acceptanceKey,
        expectedContractSha,
        requestedProjectName,
        file,
        error,
        code,
      });
      if (file) {
        if (!templateSchemaOnlyFetch) {
          setLastContractPaper({ acceptanceKey, expectedContractSha, file });
        }
        if (file.originalTemplate) {
          setTemplateSchemaCache({
            acceptanceKey,
            templateId: file.originalTemplate.templateId,
            pinDigest: file.originalTemplate.pinDigest,
            prefills: file.originalTemplate.report.prefills,
            signingBlanksCount: file.originalTemplate.report.signingBlanks.length,
          });
        }
      }
    });
    return () => { live = false; };
  }, [
    composedContract, standingReadyForUnkeptDraft, currentVisit, visitSettled, revision, expectedDigest, expectedKeptSha,
    expectedContractSha, keptContract, acceptanceKey, activePreviewProjectName, requestedPreviewKey, templateBlocked,
    templateLoading, skipServerFetchForLocalErrors, templateSchemaOnlyFetch, activeTemplateId, activeTemplateInputs,
    activeCancellationApplies, activeRenderedPdf, contractChecked, jobId, record, isCurrent,
    connectedContract, connectedWorkingOnly, hostedTemplateVersion, activeTemplatePinDigest, draftNeedsReviewConfirmation,
  ]);

  useEffect(() => {
    if (!currentVisit || checked || revision === null || !workingVisitReady) return;
    const step = previewPinStep(record, unsavedEdit, true, revision, expectedDigest);
    // Working wording and proposal PDFs can change without a new estimate revision, and kept accepted PDFs are read per visit.
    if (step !== 'pin' && !((working || keptAcceptedProposal) && step === 'shown')) return;
    let live = true;
    const stillCurrent = () => live && isCurrent(record);
    const paperPromise = needProposalPaper
      ? (keptAcceptedProposal ? readAcceptedProposalPaper(jobId, revision) : readWorkingProposalPaper(jobId))
      : Promise.resolve(null);
    void Promise.all([
      fetchPreviewPin(record, revision, stillCurrent, undefined, working),
      paperPromise,
    ]).then(([result, paperResult]) => {
      if (!stillCurrent() || result.kind === 'moved') return;
      const packet = result.kind === 'ready' ? result.record.pinnedPreview?.packet : null;
      const failed = !packet || !previewPacketMatches(packet, expectedDigest);
      const packetDigest = previewPacketDigest(packet);
      const verifiedPaper = !failed && result.kind === 'ready' && result.currentAcceptance && lock?.locked &&
        packetDigest === previewPacketDigest(lock.packet) ? { acceptedRevision: revision, packetDigest } : null;
      let proposalPaper: EstimatePaperPreviewFile | null = null;
      let proposalPaperError: string | null = null;
      if (needProposalPaper) {
        if (failed || !packet) {
          proposalPaperError = 'Preview needs the local API.';
        } else if (!paperResult || !paperResult.ok) {
          proposalPaperError = !keptAcceptedProposal && paperResult?.code === 'paper_not_kept'
            ? 'This estimate was accepted while the preview was loading. Refresh Preview to view the accepted estimate.'
            : paperResult?.message || 'Preview needs the local API.';
        } else if (keptAcceptedProposal) {
          if (
            !verifiedPaper ||
            paperResult.file.revision !== revision ||
            paperResult.file.accepted !== true ||
            paperResult.file.currentAcceptance !== true ||
            paperResult.file.sha256 !== expectedKeptSha
          ) {
            proposalPaperError = 'The accepted proposal PDF did not match this accepted estimate. Refresh Preview to try again.';
          } else {
            proposalPaper = paperResult.file;
          }
        } else if (
          paperResult.file.revision !== revision ||
          paperResult.file.accepted !== false ||
          paperResult.file.currentAcceptance !== false ||
          !proposalPaperMatchesPacket(paperResult.file.preview, packet)
        ) {
          proposalPaperError = 'The proposal preview changed while loading. Reopen or refocus Preview to refresh.';
        } else {
          proposalPaper = paperResult.file;
        }
      }
      setAttempt({
        key: currentVisit.key,
        revision,
        failed,
        verifiedPaper,
        workingPacket: working && !failed ? packet : null,
        proposalChecked: needProposalPaper,
        proposalPaper,
        proposalPaperError,
      });
      if (proposalPaper && !keptAcceptedProposal) setLastWorkingPaper({ jobId, revision, file: proposalPaper });
      if (proposalPaper && keptAcceptedProposal && expectedKeptSha) {
        setLastKeptPaper({ jobId, revision, sha256: expectedKeptSha, file: proposalPaper });
      }
      if (!failed && result.kind === 'ready') onPin(result.record);
    });
    return () => { live = false; };
  }, [record, unsavedEdit, currentVisit, revision, checked, expectedDigest, expectedKeptSha, working, workingVisitReady, keptAcceptedProposal, needProposalPaper, jobId, lock, isCurrent, onPin]);

  const readFailed = checked && attempt?.failed;
  const packet = wrongPacket || (readFailed && pinned?.revision !== revision) ? null : pinned?.packet;
  const lockLabel = lock?.locked ? (billingHeld ? 'Historic estimate · billing held' : 'Accepted estimate')
    : lock ? lock.acceptedRevision === null ? 'Not accepted' : (billingHeld ? 'Unlocked working copy · billing held' : 'Unlocked working copy') : 'Acceptance status unavailable';
  const laterEdits = !lock?.locked && pinned && !sameJobSnapshot(record.snapshot, pinned.snapshot);
  const digest = previewPacketDigest(packet);
  const sampleContract = view === 'contract' && !digest && packet?.contract?.wording.startsWith(`${sampleWordingNotice}\n`);
  const workingProposal = view === 'proposal' && (working || (!lock?.locked && !digest));
  const condensedProposal = workingProposal || keptAcceptedProposal;
  const verifiedWorkingPacket = working && visitSettled && checked && attempt?.workingPacket === packet && !unsavedEdit;
  const verifiedWorkingPaper = workingProposal && verifiedWorkingPacket && attempt?.proposalChecked && attempt.proposalPaper
    ? attempt.proposalPaper : null;
  const verifiedKeptPaper = keptAcceptedProposal && visitSettled && checked && attempt?.proposalChecked &&
    attempt.proposalPaper && attempt.proposalPaper.sha256 === expectedKeptSha
    ? attempt.proposalPaper : null;
  const verifiedProposalPaper = keptAcceptedProposal ? verifiedKeptPaper : verifiedWorkingPaper;
  const displayedProposalPaper = keptAcceptedProposal
    ? (verifiedKeptPaper ?? (lastKeptPaper && lastKeptPaper.jobId === jobId && lastKeptPaper.revision === revision && lastKeptPaper.sha256 === expectedKeptSha
      ? lastKeptPaper.file : null))
    : workingProposal
      ? (verifiedWorkingPaper ?? (lastWorkingPaper && lastWorkingPaper.jobId === jobId && lastWorkingPaper.revision === revision
        ? lastWorkingPaper.file : null))
      : null;
  const proposalPaperError = condensedProposal && checked ? attempt?.proposalPaperError ?? null : null;
  const unsupportedContractComposition = Boolean(
    !connectedWorkingOnly && composedContract
    && !keptContract
    && contractChecked
    && contractPaperState?.code
    && contractCompositionFallbackCodes.has(contractPaperState.code),
  );
  const useComposedContract = composedContract && !unsupportedContractComposition
    && (!connectedWorkingOnly || Boolean(requestedTemplateId));
  const hostedPreview = connectedWorkingOnly && useComposedContract && visitSettled && contractChecked && !templateSchemaOnlyFetch
    && !templateBlocked && !templateLoading && !draftNeedsReviewConfirmation
    && !hasLocalTemplateInputErrors && !hasCommittedTemplateInputErrors
    && currentProjectName === activePreviewProjectName
    && sameTemplateDraftInputs(currentTemplateInputs, activeTemplateInputs)
    ? contractPaperState?.hosted ?? null : null;
  const hostedPaper = hostedPreview?.paper ?? null;
  const verifiedContractPaper = useComposedContract
    && !(!keptContract && (templateBlocked || hasLocalTemplateInputErrors || hasCommittedTemplateInputErrors))
    && visitSettled
    && contractChecked
    && !templateSchemaOnlyFetch
    && !skipServerFetchForLocalErrors
    && contractPaperState?.file
    ? contractPaperState.file : null;
  const verifiedKeptContract = keptContract && verifiedContractPaper?.kept && verifiedContractPaper.sha256 === expectedContractSha
    ? verifiedContractPaper : null;
  const displayedContractPaper = useComposedContract
    && !(!keptContract && (templateBlocked || hasLocalTemplateInputErrors || hasCommittedTemplateInputErrors))
    ? (verifiedContractPaper ?? (
        !contractPaperState?.error
        && lastContractPaper
        && lastContractPaper.acceptanceKey === acceptanceKey
        && lastContractPaper.expectedContractSha === expectedContractSha
        && (lastContractPaper.file.originalTemplate?.templateId ?? '') === activeTemplateId
        && (!activeRenderedPdf || lastContractPaper.file.originalTemplate?.renderedPdfSha256 === activeRenderedPdf.sha256)
          ? lastContractPaper.file : null
      ))
    : null;
  const contractPaperError = useComposedContract
    ? (standingUnavailableForUnkeptDraft
        ? 'Preview needs the local API.'
        : !keptContract && visibleSelectionIssue
          ? visibleSelectionIssue.message
          : !keptContract && hasLocalTemplateInputErrors
            ? null
            : contractChecked ? contractPaperState?.error ?? null : null)
    : null;
  const contractPreviewUpdating = useComposedContract && !keptContract && !templateBlocked && !templateLoading && !hasLocalTemplateInputErrors && (
    currentProjectName !== activePreviewProjectName || (!contractChecked && (!!displayedContractPaper || (connectedWorkingOnly && !draftNeedsReviewConfirmation)))
  );
  const activeKeepError = keepError?.key === acceptanceKey ? keepError : null;
  const canKeepContract = Boolean(
    localContract
    && useComposedContract
    && !keptContract
    && !templateBlocked
    && !templateLoading
    && !requestedTemplateId
    && !hasLocalTemplateInputErrors
    && !hasCommittedTemplateInputErrors
    && standingReadyForUnkeptDraft
    && visitSettled
    && !keepBusy
    && lock?.drawRevision != null
    && revision !== null
    && expectedDigest
    && verifiedContractPaper
    && !verifiedContractPaper.kept
    && verifiedContractPaper.readiness.customerReady
    && verifiedContractPaper.originalTemplate?.keepEligible !== false
    && !contractPaperError,
  );
  const effectiveTemplatePreview = hasLocalTemplateInputErrors || hasCommittedTemplateInputErrors || Boolean(contractPaperError)
    ? null
    : (displayedContractPaper?.originalTemplate ?? null);
  const baseTemplatePrefills = effectiveTemplatePreview?.report.prefills ?? cachedTemplateSchema?.prefills ?? [];
  const basePrefillKeys = new Set(baseTemplatePrefills.map((item) => item.key));
  const extraEditablePrefills: TemplateExplicitSuggestion[] = Object.keys(currentTemplateInputs)
    .filter((key) => !basePrefillKeys.has(key) && (baseTemplatePrefills.length === 0 || Object.hasOwn(localTemplateInputErrors, key)))
    .sort()
    .map((key) => ({
      key,
      locs: [],
      suggestion: null,
      note: 'Stored draft entry.',
      confirmedValue: currentTemplateInputs[key]?.trim() ? currentTemplateInputs[key]!.trim() : null,
    }));
  const visibleTemplatePrefills = [...baseTemplatePrefills, ...extraEditablePrefills];
  const visibleSigningBlanksCount = effectiveTemplatePreview?.report.signingBlanks.length ?? cachedTemplateSchema?.signingBlanksCount ?? 0;

  function commitProjectName() {
    setPreviewProjectName({ key: acceptanceKey, value: currentProjectName });
  }

  async function handleKeepContract() {
    if (!canKeepContract || !lock || lock.drawRevision == null || revision === null || !expectedDigest) return;
    const trimmed = currentProjectName.trim();
    const pending = keepRequestRef.current;
    const requestId = pending && pending.key === acceptanceKey && pending.projectName === trimmed
      ? pending.requestId
      : crypto.randomUUID();
    keepRequestRef.current = { key: acceptanceKey, projectName: trimmed, requestId };
    setKeepBusy(true);
    setKeepError(null);
    const result = await keepContractPaper({
      jobId,
      baseRevision: lock.drawRevision,
      requestId,
      estimateRevision: revision,
      packetDigest: expectedDigest,
      ...(trimmed ? { projectName: trimmed } : {}),
      ...(activeTemplateId
        ? {
            templateId: activeTemplateId,
            ...(Object.keys(currentTemplateInputs).length ? { templateInputs: currentTemplateInputs } : {}),
            ...(activeCancellationApplies !== null ? { cancellationNoticeApplies: activeCancellationApplies } : {}),
            ...(activeRenderedPdf
              ? {
                  renderedAgreementPdfBase64: activeRenderedPdf.base64,
                  renderedAgreementBindingDigest: activeRenderedPdf.bindingDigest,
                }
              : {}),
          }
        : {}),
    });
    if (!isCurrent(record)) return;
    setKeepBusy(false);
    if (!result.ok) {
      const retryable = result.code === 'server_unreachable';
      if (!retryable) keepRequestRef.current = null;
      setKeepError({ key: acceptanceKey, message: result.message, retryable });
      return;
    }
    keepRequestRef.current = null;
    setKeepError(null);
    draftStorage.remove(jobId);
    jobDraftRef.current = null;
    setJobDraft(null);
    setCommittedInputsState(null);
    setFocus((count) => count + 1);
  }

  const contractKeepControls: ContractKeepControls | null = (useComposedContract || (composedContract && hostedTemplateEnabled)) ? {
    workingOnly: connectedWorkingOnly,
    kept: keptContract,
    verified: Boolean(verifiedKeptContract),
    projectName: currentProjectName,
    defaultProjectName,
    readiness: !hostedPaper ? (hostedPreview?.readiness ?? displayedContractPaper?.readiness ?? null) : null,
    previewUpdating: contractPreviewUpdating,
    busy: keepBusy,
    canKeep: canKeepContract,
    retryable: Boolean(activeKeepError?.retryable),
    error: activeKeepError?.message ?? null,
    onProjectNameChange(value: string) {
      setKeepError(null);
      keepRequestRef.current = null;
      setRenderedPdf(null);
      if (requestedTemplateId) {
        mutateJobDraft((previous) => {
          const existing = previous.templates[requestedTemplateId] ?? createContractTemplateDraftEntry({
            templateId: requestedTemplateId,
            acceptanceKey: lockedAcceptanceKey,
            estimateRevision: revision,
            packetDigest: expectedDigest ?? null,
            pinDigest: activeTemplateRecord?.pinDigest ?? null,
          });
          const nextRecovery = existing.recovery
            ? pruneRecovery({
                ...existing.recovery,
                projectNameRecovered: value.length <= maxContractProjectNameLength ? false : existing.recovery.projectNameRecovered,
              })
            : undefined;
          return {
            ...previous,
            templates: {
              ...previous.templates,
              [requestedTemplateId]: {
                ...existing,
                projectName: value,
                hadAttachedPdf: false,
                lastAttachedPdfName: null,
                ...(nextRecovery ? { recovery: nextRecovery } : { recovery: undefined }),
              },
            },
          };
        });
      } else {
        setProjectNameEdit({ key: acceptanceKey, value });
      }
    },
    onProjectNameCommit: commitProjectName,
    onKeep() { void handleKeepContract(); },
    template: originalTemplateEnabled && (verifiedTemplates.length > 0 || Boolean(requestedTemplateId) || templatesState?.ok === false) ? {
      templates: verifiedTemplates,
      selectedTemplateId: requestedTemplateId,
      selectionIssue: visibleSelectionIssue,
      templatesReadError: templatesState?.ok === false ? templatesState.message : null,
      draftReview,
      onAcknowledgeDraftReview() {
        if (!requestedTemplateId) return;
        mutateJobDraft((previous) => {
          const existing = previous.templates[requestedTemplateId];
          if (!existing) return previous;
          return {
            ...previous,
            templates: {
              ...previous.templates,
              [requestedTemplateId]: {
                ...existing,
                acceptanceKey: lockedAcceptanceKey ?? existing.acceptanceKey,
                estimateRevision: revision ?? existing.estimateRevision,
                packetDigest: expectedDigest ?? existing.packetDigest,
                pinDigest: activeTemplateRecord?.pinDigest ?? existing.pinDigest,
                hadAttachedPdf: false,
                lastAttachedPdfName: null,
              },
            },
          };
        });
      },
      draftRecoveryNotice,
      onDismissDraftRecovery() {
        if (!requestedTemplateId) return;
        mutateJobDraft((previous) => {
          const existing = previous.templates[requestedTemplateId];
          if (!existing?.recovery) return previous;
          return {
            ...previous,
            templates: {
              ...previous.templates,
              [requestedTemplateId]: {
                ...existing,
                recovery: undefined,
              },
            },
          };
        });
      },
      onTemplateChange(templateId: string) {
        setKeepError(null);
        keepRequestRef.current = null;
        setRenderedPdf(null);
        setPreviewProjectName(null);
        const chosenRecord = verifiedTemplates.find((item) => item.templateId === templateId) ?? null;
        mutateJobDraft((previous) => {
          if (!templateId) {
            return { ...previous, selectedTemplateId: '' };
          }
          const existing = previous.templates[templateId];
          const nextEntry = existing
            ? {
                ...existing,
                ...(existing.acceptanceKey === null && lockedAcceptanceKey !== null
                  ? {
                      acceptanceKey: lockedAcceptanceKey,
                      estimateRevision: revision,
                      packetDigest: expectedDigest ?? null,
                    }
                  : {}),
                ...(existing.pinDigest === null && chosenRecord
                  ? { pinDigest: chosenRecord.pinDigest }
                  : {}),
              }
            : createContractTemplateDraftEntry({
                templateId,
                acceptanceKey: lockedAcceptanceKey,
                estimateRevision: revision,
                packetDigest: expectedDigest ?? null,
                pinDigest: chosenRecord?.pinDigest ?? null,
              });
          return {
            ...previous,
            selectedTemplateId: templateId,
            templates: { ...previous.templates, [templateId]: nextEntry },
          };
        });
        if (templateId) {
          const nextInputs = jobDraftRef.current?.templates[templateId]?.templateInputs ?? {};
          setCommittedInputsState({ jobId, templateId, inputs: { ...nextInputs } });
        } else {
          setCommittedInputsState(null);
        }
      },
      templateInputs: currentTemplateInputs,
      onTemplateInputChange(key: string, value: string) {
        if (!requestedTemplateId) return;
        setKeepError(null);
        keepRequestRef.current = null;
        setRenderedPdf(null);
        mutateJobDraft((previous) => {
          const existing = previous.templates[requestedTemplateId] ?? createContractTemplateDraftEntry({
            templateId: requestedTemplateId,
            acceptanceKey: lockedAcceptanceKey,
            estimateRevision: revision,
            packetDigest: expectedDigest ?? null,
            pinDigest: activeTemplateRecord?.pinDigest ?? null,
          });
          const nextRecovery = existing.recovery
            ? pruneRecovery({
                ...existing.recovery,
                oversizedFields: existing.recovery.oversizedFields.filter((item) => item !== key),
                invalidFields: existing.recovery.invalidFields.filter((item) => item !== key),
              })
            : undefined;
          return {
            ...previous,
            templates: {
              ...previous.templates,
              [requestedTemplateId]: {
                ...existing,
                templateInputs: { ...existing.templateInputs, [key]: value },
                hadAttachedPdf: false,
                lastAttachedPdfName: null,
                ...(nextRecovery ? { recovery: nextRecovery } : { recovery: undefined }),
              },
            },
          };
        });
      },
      onTemplateInputsCommit() {
        if (!requestedTemplateId) return;
        const latestInputs = jobDraftRef.current?.templates[requestedTemplateId]?.templateInputs ?? currentTemplateInputs;
        setCommittedInputsState({ jobId, templateId: requestedTemplateId, inputs: { ...latestInputs } });
      },
      prefills: visibleTemplatePrefills,
      signingBlanksCount: visibleSigningBlanksCount,
      inputErrors: localTemplateInputErrors,
      projectNameError: projectNameValidationError,
      validationSummaryError,
      cancellationNoticeApplies: activeCancellationApplies,
      onCancellationNoticeChange(value: boolean | null) {
        if (!requestedTemplateId) return;
        setKeepError(null);
        keepRequestRef.current = null;
        setRenderedPdf(null);
        mutateJobDraft((previous) => {
          const existing = previous.templates[requestedTemplateId] ?? createContractTemplateDraftEntry({
            templateId: requestedTemplateId,
            acceptanceKey: lockedAcceptanceKey,
            estimateRevision: revision,
            packetDigest: expectedDigest ?? null,
            pinDigest: activeTemplateRecord?.pinDigest ?? null,
          });
          return {
            ...previous,
            templates: {
              ...previous.templates,
              [requestedTemplateId]: {
                ...existing,
                cancellationNoticeApplies: value,
                hadAttachedPdf: false,
                lastAttachedPdfName: null,
              },
            },
          };
        });
      },
      renderedPdfName: activeRenderedPdf?.name ?? null,
      renderedPdfPageCount: hostedPreview?.renderedPageCount ?? displayedContractPaper?.originalTemplate?.renderedPageCount ?? 0,
      hostedVerified: Boolean(hostedPaper),
      onAttachRenderedPdf(file: File) {
        const bindingDigest = verifiedContractPaper?.originalTemplate?.bindingDigest;
        if (!bindingDigest || !currentTemplateIdentityKey || templateBlocked || templateLoading || hasLocalTemplateInputErrors || hasCommittedTemplateInputErrors || draftNeedsReviewConfirmation || !requestedTemplateId) return;
        const expectedIdentityKey = currentTemplateIdentityKey;
        const expectedAcceptanceKey = acceptanceKey;
        const attachTemplateId = requestedTemplateId;
        setKeepError(null);
        keepRequestRef.current = null;
        void file.arrayBuffer().then((buffer) => {
          if (latestAttachmentIdentityRef.current !== expectedIdentityKey) return;
          const bytes = new Uint8Array(buffer);
          setRenderedPdf({
            key: expectedAcceptanceKey,
            identityKey: expectedIdentityKey,
            bindingDigest,
            sha256: sha256HexBytes(bytes),
            name: file.name,
            base64: bytesToBase64(bytes),
          });
          mutateJobDraft((previous) => {
            const existing = previous.templates[attachTemplateId];
            if (!existing) return previous;
            return {
              ...previous,
              templates: {
                ...previous.templates,
                [attachTemplateId]: {
                  ...existing,
                  hadAttachedPdf: true,
                  lastAttachedPdfName: file.name,
                },
              },
            };
          });
        });
      },
      onClearRenderedPdf() {
        setKeepError(null);
        keepRequestRef.current = null;
        setRenderedPdf(null);
        if (requestedTemplateId) {
          mutateJobDraft((previous) => {
            const existing = previous.templates[requestedTemplateId];
            if (!existing || (!existing.hadAttachedPdf && existing.lastAttachedPdfName === null)) return previous;
            return {
              ...previous,
              templates: {
                ...previous.templates,
                [requestedTemplateId]: {
                  ...existing,
                  hadAttachedPdf: false,
                  lastAttachedPdfName: null,
                },
              },
            };
          });
        }
      },
      onDownloadFilledDocx() {
        const docx = effectiveTemplatePreview?.filledDocx;
        if (docx) downloadContractDocument(docx);
      },
      preview: effectiveTemplatePreview,
    } : null,
  } : null;

  const canPrint = !condensedProposal && !useComposedContract && !heldContractBlocked && !!packet && !sampleContract;
  const paperStatus = view === 'contract' && digest ? `Accepted estimate · ${digest}`
    : view === 'contract' && lock?.locked === false ? 'Not accepted' : lockLabel;
  const emptyState = draftNeedsReviewConfirmation && connectedContract ? 'Review the draft inputs before rendering a new working Contract.'
    : readFailed || (currentVisit && !lock && baseRevision !== null) ? 'Preview needs the local API.'
    : lock?.locked && revision === null ? 'The accepted packet is unavailable.'
      : useComposedContract && !keptContract && hasLocalTemplateInputErrors
        ? 'Fix the highlighted template entries above to update the working contract preview.'
      : revision !== null && (wrongPacket || !currentVisit || previewPinStep(record, unsavedEdit, true, revision) === 'pin' ||
        (needProposalPaper && !checked && (keptAcceptedProposal || !unsavedEdit)) ||
        (useComposedContract && (!standingReadyForUnkeptDraft || !contractChecked) && !standingUnavailableForUnkeptDraft))
        ? `Loading preview of revision ${revision}…` : previewStatusText(record);

  return (
    <>
      <ViewHead title="Preview" meta={(
        <>
          <span className="status-word">{lockLabel}</span>
          {packet ? (
            <span data-preview-status="" title={previewStatusText(record)}>
              Saved revision {packet.revision}{laterEdits ? ' · later edits not shown' : ''}
              {workingProposal && displayedProposalPaper && !verifiedWorkingPaper ? ' · last verified display' : ''}
            </span>
          ) : null}
        </>
      )} actions={(
        <>
          <AcceptanceSelect jobId={jobId} lock={lock ?? null} selected={null} />
          <span className="segmented" role="group" aria-label="Preview">
            <button type="button" className="button" aria-pressed={view === 'proposal'} onClick={() => onViewChange('proposal')}>Proposal</button>
            <button type="button" className="button" aria-pressed={view === 'contract'} onClick={() => onViewChange('contract')}>Contract</button>
          </span>
          {condensedProposal ? (
            <button type="button" className="button" disabled={!verifiedProposalPaper} onClick={() => {
              if (verifiedProposalPaper && isCurrent(record)) (onDownloadProposal ?? downloadProposalPdf)(verifiedProposalPaper);
            }}>Download PDF</button>
          ) : hostedPaper ? (
            <button type="button" className="button" onClick={() => {
              if (isCurrent(record)) downloadContractPdf(hostedPaper);
            }}>Download working PDF</button>
          ) : connectedWorkingOnly ? null : useComposedContract ? (
            <button type="button" className="button" disabled={!verifiedKeptContract} onClick={() => {
              if (verifiedKeptContract && isCurrent(record)) (onDownloadContract ?? downloadContractPdf)(verifiedKeptContract);
            }}>Download PDF</button>
          ) : (
            <button type="button" className="button" disabled={!canPrint} onClick={() => {
              if (canPrint) window.print();
            }}>Print</button>
          )}
        </>
      )} />
      {view === 'contract' && <ContractBar key={jobId} jobId={jobId} refreshKey={currentVisit?.key ?? 0}
        locked={lock?.locked ?? null} acceptedRevision={lock?.acceptedRevision ?? null}
        signingLock={signingLock}
        signingUnavailable={connectedContract}
        paper={!connectedContract && !heldContractBlocked && packet && !working ? {
          acceptedRevision: packet.revision,
          packetDigest: digest,
          ...(useComposedContract ? { contractPaperSha256: verifiedKeptContract?.sha256 ?? null } : {}),
        } : null}
        verifiedPaper={!connectedContract && !heldContractBlocked && signingLock && checked && attempt.verifiedPaper
          ? (useComposedContract
              ? (verifiedKeptContract ? { ...attempt.verifiedPaper, contractPaperSha256: verifiedKeptContract.sha256 } : null)
              : attempt.verifiedPaper)
          : null}
        contractKeep={heldContractBlocked ? null : contractKeepControls}
        onRefreshPreview={() => setFocus((count) => count + 1)}
        draft={recordDraft} setDraft={setRecordDraft} />}
      <div className="estimate-app preview-shell">
        {view === 'contract' && contractStanding?.data.ownerContract && <OwnerContractFacts amounts={contractStanding.data.ownerContract} />}
        {heldContractBlocked ? (
          <p className="draws-meta" role="note" data-contract-held="">
            Billing on this job is held until a contract and funding basis is approved, so no new contract is prepared or signed against this carried estimate.
          </p>
        ) : condensedProposal ? (
          proposalPaperError || displayedProposalPaper ? (
            <div className="draws-paper">
              {proposalPaperError ? (
                <p className="alert-strip is-danger" role="alert" data-preview-error="">{proposalPaperError}</p>
              ) : null}
              {displayedProposalPaper ? (
                <div
                  data-proposal-preview=""
                  data-preview-revision={String(displayedProposalPaper.revision)}
                  data-kept-proposal-sha256={keptAcceptedProposal ? displayedProposalPaper.sha256 : undefined}
                >
                  <ProposalPaperPreview paper={displayedProposalPaper.preview} />
                </div>
              ) : null}
            </div>
          ) : (
            <p className="page-state" role={emptyState.startsWith('Loading preview') ? 'status' : undefined} data-preview-status="">
              {workingProposal && unsavedEdit && packet ? 'Save your edits to view the proposal PDF.' : emptyState}
            </p>
          )
        ) : hostedPaper ? (
          <HostedContractPdf paper={hostedPaper} />
        ) : connectedWorkingOnly && !requestedTemplateId ? (
          <p className="page-state">Choose an approved original template to preview the working Contract.</p>
        ) : connectedContract && hostedPreview ? (
          <p className="page-state">Complete the working Contract fields and approved setup to view the PDF.</p>
        ) : useComposedContract ? (
          contractPaperError || displayedContractPaper ? (
            <div className="draws-paper">
              {contractPaperError ? (
                <p className="alert-strip is-danger" role="alert" data-preview-error="">{contractPaperError}</p>
              ) : null}
              {displayedContractPaper ? (
                <div
                  data-contract-preview=""
                  data-contract-kept={displayedContractPaper.kept ? 'true' : 'false'}
                  data-preview-revision={String(displayedContractPaper.revision)}
                  data-kept-contract-sha256={displayedContractPaper.kept ? displayedContractPaper.sha256 : undefined}
                  data-kept-proposal-sha256={displayedContractPaper.proposalSha256}
                  data-contract-project-name={displayedContractPaper.projectName}
                >
                  <ContractPaperPreview paper={displayedContractPaper.preview} />
                </div>
              ) : null}
            </div>
          ) : (
            <p className="page-state" role={emptyState.startsWith('Loading preview') ? 'status' : undefined} data-preview-status="">
              {emptyState}
            </p>
          )
        ) : packet ? (
          <PacketPreview packet={packet} view={view} estimateStatus={paperStatus} />
        ) : (
          <p className="page-state" role={emptyState.startsWith('Loading preview') ? 'status' : undefined} data-preview-status="">{emptyState}</p>
        )}
      </div>
    </>
  );
}

function sameTemplateDraftInputs(first: Record<string, string>, second: Record<string, string>) {
  const keys = Object.keys(first);
  return keys.length === Object.keys(second).length && keys.every((key) => first[key] === second[key]);
}

function HostedContractPdf({ paper }: { paper: NonNullable<HostedWorkingContractPreview['paper']> }) {
  const [active, setActive] = useState<{ sha256: string; url: string } | null>(null);
  useEffect(() => {
    const bytes = Uint8Array.from(atob(paper.bytesBase64), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: paper.mediaType }));
    setActive({ sha256: paper.sha256, url });
    return () => URL.revokeObjectURL(url);
  }, [paper]);
  return active?.sha256 === paper.sha256 ? (
    <iframe title="Working Contract PDF" src={active.url} data-contract-preview="" data-contract-kept="false"
      style={{ width: '100%', minHeight: '70vh', border: 0 }} />
  ) : null;
}
