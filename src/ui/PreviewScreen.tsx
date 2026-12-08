import { useEffect, useRef, useState } from 'react';
import { sampleWordingNotice } from '../billing/wording-fields.ts';
import { ContractPaperPreview, downloadContractDocument, downloadContractPdf } from '../documents/ContractPaperPreview';
import { downloadProposalPdf, ProposalPaperPreview } from '../documents/ProposalPaperPreview';
import { bytesToBase64 } from '../draws/client';
import { readEstimateLock, type EstimateLockStatus } from '../draws/http-transport';
import { previewStatusText, type Packet } from '../jobs/packet';
import { sameJobSnapshot, type LocalRecord } from '../jobs/revision';
import { ViewHead } from '../shell/AppShell';
import { AcceptanceSelect } from './AcceptanceSelect';
import { ContractBar, type ContractKeepControls } from './ContractBar';
import {
  keepContractPaper,
  readContractStanding,
  readContractTemplates,
  type ContractStanding,
  type InstalledContractTemplate,
} from './contract-transport';
import { OwnerContractFacts } from '../draws/OwnerItemAdjustment.tsx';
import { PacketPreview, type PacketView } from './PacketPreview';
import { fetchPreviewPin, previewPacketDigest, previewPacketMatches, previewPinStep } from './preview-pin';
import {
  proposalPaperMatchesPacket, readAcceptedProposalPaper, readContractPaper, readWorkingProposalPaper,
  type ContractPaperPreviewFile, type EstimatePaperPreviewFile,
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
};

/** Explicit composition refusals that fall back to the existing packet view and signing flow when no contract PDF is kept. */
const contractCompositionFallbackCodes = new Set([
  'mixed_pricing_unsupported',
  'cost_plus_allowances_unsupported',
  'cost_plus_fee_ambiguous',
]);

export function PreviewScreen({
  record, unsavedEdit, loadRefreshSettled, refreshSavedCopy, isCurrent, onPin, view, onViewChange, onDownloadProposal, onDownloadContract,
}: PreviewProps) {
  const jobId = record.snapshot.jobId;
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
    error: string | null;
    code: string | null;
  } | null>(null);
  const [lastContractPaper, setLastContractPaper] = useState<{
    acceptanceKey: string;
    expectedContractSha: string | null;
    file: ContractPaperPreviewFile;
  } | null>(null);
  const [keepBusy, setKeepBusy] = useState(false);
  const [keepError, setKeepError] = useState<{ key: string; message: string; retryable: boolean } | null>(null);
  const keepRequestRef = useRef<{ key: string; projectName: string; requestId: string } | null>(null);
  const [installedTemplates, setInstalledTemplates] = useState<InstalledContractTemplate[]>([]);
  const [selectedTemplate, setSelectedTemplate] = useState<{ key: string; templateId: string } | null>(null);
  const [templateInputsEdit, setTemplateInputsEdit] = useState<{ key: string; values: Record<string, string> } | null>(null);
  const [committedTemplateInputs, setCommittedTemplateInputs] = useState<{ key: string; values: Record<string, string> } | null>(null);
  const [cancellationChoice, setCancellationChoice] = useState<{ key: string; value: boolean | null } | null>(null);
  const [renderedPdf, setRenderedPdf] = useState<{ key: string; name: string; base64: string } | null>(null);
  const { baseRevision, snapshot } = record;

  useEffect(() => { setRecordDraft(null); }, [jobId]);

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
      contractView ? readContractTemplates() : Promise.resolve(null),
    ]).then(([, lock, standingResult, templates]) => {
      if (!live) return;
      const contractStanding = standingResult && standingResult.ok ? standingResult.value : null;
      if (templates !== null) setInstalledTemplates(templates);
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
  }, [jobId, baseRevision, snapshot, focus, loadRefreshSettled, refreshSavedCopy, contractView]);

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
  const defaultProjectName = lock?.packet?.siteLabel?.trim() || pinned?.packet?.siteLabel?.trim() || snapshot.siteLabel.trim();
  const currentProjectName = projectNameEdit?.key === acceptanceKey ? projectNameEdit.value : defaultProjectName;
  const activePreviewProjectName = previewProjectName?.key === acceptanceKey ? previewProjectName.value : defaultProjectName;
  const activeTemplateId = selectedTemplate?.key === acceptanceKey
    && installedTemplates.some((item) => item.templateId === selectedTemplate.templateId)
    ? selectedTemplate.templateId
    : '';
  const currentTemplateInputs = templateInputsEdit?.key === acceptanceKey ? templateInputsEdit.values : {};
  const activeTemplateInputs = committedTemplateInputs?.key === acceptanceKey ? committedTemplateInputs.values : {};
  const activeCancellationApplies = cancellationChoice?.key === acceptanceKey ? cancellationChoice.value : null;
  const activeRenderedPdf = renderedPdf?.key === acceptanceKey ? renderedPdf : null;
  const templateQueryKey = activeTemplateId
    ? JSON.stringify({
        templateId: activeTemplateId,
        templateInputs: activeTemplateInputs,
        cancellationNoticeApplies: activeCancellationApplies,
        renderedPdfLen: activeRenderedPdf?.base64.length ?? 0,
      })
    : '';
  const checked = attempt?.key === currentVisit?.key && attempt?.revision === revision && (!needProposalPaper || attempt.proposalChecked);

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

  const requestedPreviewKey = keptContract ? '' : `${activePreviewProjectName}::${templateQueryKey}`;
  const contractChecked = Boolean(
    currentVisit
    && contractPaperState
    && contractPaperState.visitKey === currentVisit.key
    && contractPaperState.acceptanceKey === acceptanceKey
    && contractPaperState.expectedContractSha === expectedContractSha
    && (keptContract || contractPaperState.requestedProjectName === requestedPreviewKey),
  );

  useEffect(() => {
    if (!composedContract || !standingReadyForUnkeptDraft || !currentVisit || !visitSettled || revision === null || !expectedDigest || !expectedKeptSha || contractChecked) return;
    let live = true;
    const requestedProjectName = requestedPreviewKey;
    const input = keptContract
      ? { jobId, revision, packetDigest: expectedDigest }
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
                ...(activeRenderedPdf ? { renderedAgreementPdfBase64: activeRenderedPdf.base64 } : {}),
              }
            : {}),
        };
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
        result.file.proposalSha256 !== expectedKeptSha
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
        setLastContractPaper({ acceptanceKey, expectedContractSha, file });
      }
    });
    return () => { live = false; };
  }, [
    composedContract, standingReadyForUnkeptDraft, currentVisit, visitSettled, revision, expectedDigest, expectedKeptSha,
    expectedContractSha, keptContract, acceptanceKey, activePreviewProjectName, requestedPreviewKey,
    activeTemplateId, activeTemplateInputs, activeCancellationApplies, activeRenderedPdf, contractChecked,
    jobId, record, isCurrent,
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
    composedContract
    && !keptContract
    && contractChecked
    && contractPaperState?.code
    && contractCompositionFallbackCodes.has(contractPaperState.code),
  );
  const useComposedContract = composedContract && !unsupportedContractComposition;
  const verifiedContractPaper = useComposedContract && visitSettled && contractChecked && contractPaperState?.file
    ? contractPaperState.file : null;
  const verifiedKeptContract = keptContract && verifiedContractPaper?.kept && verifiedContractPaper.sha256 === expectedContractSha
    ? verifiedContractPaper : null;
  const displayedContractPaper = useComposedContract
    ? (verifiedContractPaper ?? (
        !contractPaperState?.error && lastContractPaper && lastContractPaper.acceptanceKey === acceptanceKey && lastContractPaper.expectedContractSha === expectedContractSha
          ? lastContractPaper.file : null
      ))
    : null;
  const contractPaperError = useComposedContract
    ? (standingUnavailableForUnkeptDraft
        ? 'Preview needs the local API.'
        : contractChecked ? contractPaperState?.error ?? null : null)
    : null;
  const contractPreviewUpdating = useComposedContract && !keptContract && (
    currentProjectName !== activePreviewProjectName || (!contractChecked && !!displayedContractPaper)
  );
  const activeKeepError = keepError?.key === acceptanceKey ? keepError : null;
  const canKeepContract = Boolean(
    useComposedContract
    && !keptContract
    && standingReadyForUnkeptDraft
    && visitSettled
    && !keepBusy
    && lock?.drawRevision != null
    && revision !== null
    && expectedDigest
    && verifiedContractPaper
    && !verifiedContractPaper.kept
    && verifiedContractPaper.readiness.customerReady
    && !contractPaperError,
  );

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
            ...(activeRenderedPdf ? { renderedAgreementPdfBase64: activeRenderedPdf.base64 } : {}),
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
    setFocus((count) => count + 1);
  }

  const contractKeepControls: ContractKeepControls | null = useComposedContract ? {
    kept: keptContract,
    verified: Boolean(verifiedKeptContract),
    projectName: currentProjectName,
    defaultProjectName,
    readiness: displayedContractPaper?.readiness ?? null,
    previewUpdating: contractPreviewUpdating,
    busy: keepBusy,
    canKeep: canKeepContract,
    retryable: Boolean(activeKeepError?.retryable),
    error: activeKeepError?.message ?? null,
    onProjectNameChange(value: string) {
      setKeepError(null);
      keepRequestRef.current = null;
      setProjectNameEdit({ key: acceptanceKey, value });
    },
    onProjectNameCommit: commitProjectName,
    onKeep() { void handleKeepContract(); },
    template: installedTemplates.length > 0 ? {
      templates: installedTemplates,
      selectedTemplateId: activeTemplateId,
      onTemplateChange(templateId: string) {
        setKeepError(null);
        keepRequestRef.current = null;
        setSelectedTemplate({ key: acceptanceKey, templateId });
      },
      templateInputs: currentTemplateInputs,
      onTemplateInputChange(key: string, value: string) {
        setKeepError(null);
        keepRequestRef.current = null;
        setTemplateInputsEdit((previous) => ({
          key: acceptanceKey,
          values: { ...(previous?.key === acceptanceKey ? previous.values : {}), [key]: value },
        }));
      },
      onTemplateInputsCommit() {
        setCommittedTemplateInputs({ key: acceptanceKey, values: currentTemplateInputs });
      },
      cancellationNoticeApplies: activeCancellationApplies,
      onCancellationNoticeChange(value: boolean | null) {
        setKeepError(null);
        keepRequestRef.current = null;
        setCancellationChoice({ key: acceptanceKey, value });
      },
      renderedPdfName: activeRenderedPdf?.name ?? null,
      renderedPdfPageCount: displayedContractPaper?.originalTemplate?.renderedPageCount ?? 0,
      onAttachRenderedPdf(file: File) {
        setKeepError(null);
        keepRequestRef.current = null;
        void file.arrayBuffer().then((buffer) => {
          setRenderedPdf({ key: acceptanceKey, name: file.name, base64: bytesToBase64(new Uint8Array(buffer)) });
        });
      },
      onClearRenderedPdf() {
        setKeepError(null);
        keepRequestRef.current = null;
        setRenderedPdf(null);
      },
      onDownloadFilledDocx() {
        const docx = displayedContractPaper?.originalTemplate?.filledDocx;
        if (docx) downloadContractDocument(docx);
      },
      preview: displayedContractPaper?.originalTemplate ?? null,
    } : null,
  } : null;

  const canPrint = !condensedProposal && !useComposedContract && !heldContractBlocked && !!packet && !sampleContract;
  const paperStatus = view === 'contract' && digest ? `Accepted estimate · ${digest}`
    : view === 'contract' && lock?.locked === false ? 'Not accepted' : lockLabel;
  const emptyState = readFailed || (currentVisit && !lock && baseRevision !== null) ? 'Preview needs the local API.'
    : lock?.locked && revision === null ? 'The accepted packet is unavailable.'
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
          ) : useComposedContract ? (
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
        paper={!heldContractBlocked && packet && !working ? {
          acceptedRevision: packet.revision,
          packetDigest: digest,
          ...(useComposedContract ? { contractPaperSha256: verifiedKeptContract?.sha256 ?? null } : {}),
        } : null}
        verifiedPaper={!heldContractBlocked && signingLock && checked && attempt.verifiedPaper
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
