import { displayDate } from './display-date.ts';
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ContractPaperReadiness } from '../documents/contract-paper.ts';
import type { TemplateExplicitSuggestion } from '../documents/original-contract-template.ts';
import { showDocument } from '../draws/draws-documents';
import type { EstimateLockStatus } from '../draws/http-transport';
import { readBillDocumentView } from '../draws/vendor-bills';
import { removeStatusItem, setStatusItem } from '../shell/status';
import { changeContract, readContractStanding, readRecordAcceptance, readSignedCopy, type ContractStanding, type InstalledContractTemplate, type RecordAcceptance } from './contract-transport';
import type { TemplateDraftReviewNotice } from './contract-template-draft.ts';
import type { OriginalTemplatePreviewPayload } from './preview-read';
import { RecordSignedDialog, type UnconfirmedSigning } from './RecordSignedDialog';
import type { RecordDraft, ShownPaper } from './record-signed-state';

export function contractBarState(standing: ContractStanding) {
  const { status, signings, acceptedRevision, packetDigest, billingHeld } = standing.data;
  if (billingHeld) {
    if (status === 'signed_copy_attached') {
      const signing = signings.find((item) => !item.void && (packetDigest !== null && item.packetDigest !== null
        ? item.packetDigest === packetDigest : item.estimateRevision === acceptedRevision));
      if (signing) {
        return {
          label: `Billing held · historic signed copy (${signing.signedBy} · ${displayDate(signing.signedOn)})`,
          action: 'open' as const,
          signing,
          readOnly: true as const,
        };
      }
    }
    return { label: 'Billing held · signing unavailable', action: null, readOnly: true as const } as const;
  }
  switch (status) {
    case 'not_accepted': return { label: 'Not accepted', action: null };
    case 'not_signed': return { label: 'Not signed', action: 'record' } as const;
    case 'needs_signature': {
      const prior = [...signings].reverse().find((signing) => !signing.void);
      return { label: prior ? `Signed revision ${prior.estimateRevision} · needs a new signature`
        : 'Needs a new signature', action: 'record' } as const;
    }
    case 'signed_copy_pending':
    case 'signed_copy_attached': {
      const signing = signings.find((item) => !item.void && (packetDigest !== null && item.packetDigest !== null
        ? item.packetDigest === packetDigest : item.estimateRevision === acceptedRevision));
      if (!signing) return { label: 'Signing unavailable', action: null };
      const attached = status === 'signed_copy_attached';
      return {
        label: `Signed by ${signing.signedBy} · ${displayDate(signing.signedOn)} · ${attached ? 'signed copy attached' : 'copy pending'}`,
        action: attached ? 'open' as const : 'attach' as const,
        signing,
      };
    }
  }
}

type Confirmation = { kind: 'record' | 'void'; standing: ContractStanding };

export function activeContractConfirmation(confirm: Confirmation | null, current: ContractStanding | null) {
  if (!confirm || !current) return null;
  const opened = confirm.standing;
  if (opened.jobId !== current.jobId || opened.revision !== current.revision ||
      opened.data.acceptedRevision !== current.data.acceptedRevision || opened.data.packetDigest !== current.data.packetDigest) return null;
  const state = contractBarState(current);
  return (confirm.kind === 'record' ? state.action === 'record' : Boolean(state.signing)) ? confirm : null;
}

export type ContractTemplateControls = {
  templates: readonly InstalledContractTemplate[];
  selectedTemplateId: string;
  selectionIssue?: { kind: 'read_failed' | 'missing' | 'unreadable'; message: string } | null;
  templatesReadError?: string | null;
  draftReview?: TemplateDraftReviewNotice | null;
  onAcknowledgeDraftReview?: () => void;
  draftRecoveryNotice?: string | null;
  onDismissDraftRecovery?: () => void;
  onTemplateChange: (templateId: string) => void;
  templateInputs: Record<string, string>;
  onTemplateInputChange: (key: string, value: string) => void;
  onTemplateInputsCommit: () => void;
  prefills?: readonly TemplateExplicitSuggestion[];
  signingBlanksCount?: number;
  inputErrors?: Readonly<Record<string, string>>;
  projectNameError?: string | null;
  validationSummaryError?: string | null;
  cancellationNoticeApplies: boolean | null;
  onCancellationNoticeChange: (value: boolean | null) => void;
  renderedPdfName: string | null;
  renderedPdfPageCount: number;
  hostedVerified?: boolean;
  onAttachRenderedPdf: (file: File) => void;
  onClearRenderedPdf: () => void;
  onDownloadFilledDocx: () => void;
  preview: OriginalTemplatePreviewPayload | null;
};

export type ContractKeepControls = {
  kept: boolean;
  workingOnly?: boolean;
  verified: boolean;
  projectName: string;
  defaultProjectName: string;
  readiness: ContractPaperReadiness | null;
  previewUpdating: boolean;
  busy: boolean;
  canKeep: boolean;
  retryable: boolean;
  error: string | null;
  onProjectNameChange: (value: string) => void;
  onProjectNameCommit: () => void;
  onKeep: () => void;
  template?: ContractTemplateControls | null;
};

export function ContractBar({ jobId, refreshKey, locked, acceptedRevision, signingLock, paper, verifiedPaper, draft, setDraft, contractKeep, onRefreshPreview, signingUnavailable = false }: {
  jobId: string; refreshKey: number; locked: boolean | null; acceptedRevision: number | null;
  paper: ShownPaper | null;
  signingUnavailable?: boolean;
  verifiedPaper: ShownPaper | null;
  signingLock: EstimateLockStatus | null;
  draft: RecordDraft | null;
  setDraft: Dispatch<SetStateAction<RecordDraft | null>>;
  contractKeep?: ContractKeepControls | null;
  onRefreshPreview?: () => void;
}) {
  const [read, setRead] = useState<{ key: number; standing: ContractStanding | null } | null>(null);
  const [reload, setReload] = useState(0);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [recording, setRecording] = useState<RecordAcceptance | null>(null);
  const [inputsOpenOverride, setInputsOpenOverride] = useState<boolean | null>(null);
  const unconfirmed = useRef<UnconfirmedSigning | undefined>(undefined);
  const opener = useRef<HTMLButtonElement>(null);
  const alive = useRef(false);
  const working = useRef(false);

  const templatePrefills = contractKeep?.template?.prefills ?? contractKeep?.template?.preview?.report.prefills ?? [];
  const templateSigningBlanksCount = contractKeep?.template?.signingBlanksCount ?? contractKeep?.template?.preview?.report.signingBlanks.length ?? 0;
  const templateInputErrors = contractKeep?.template?.inputErrors ?? {};
  const templateErrorCount = Object.keys(templateInputErrors).length;
  const hasTemplateFieldErrors = templateErrorCount > 0;
  const prevHasTemplateFieldErrors = useRef(hasTemplateFieldErrors);

  useEffect(() => {
    if (hasTemplateFieldErrors && !prevHasTemplateFieldErrors.current) {
      setInputsOpenOverride(true);
    }
    prevHasTemplateFieldErrors.current = hasTemplateFieldErrors;
  }, [hasTemplateFieldErrors]);

  const templateInputsOpen = inputsOpenOverride ?? hasTemplateFieldErrors;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; removeStatusItem('contract'); };
  }, []);

  useEffect(() => {
    let live = true;
    void readContractStanding(jobId).then((result) => {
      if (!live) return;
      const standing = result.ok ? result.value : null;
      setRead({ key: refreshKey, standing });
      setConfirm((opened) => activeContractConfirmation(opened, standing));
      const attempt = unconfirmed.current;
      if (attempt && standing?.data.signings.some((signing) => signing.requestId === attempt.requestId)) {
        unconfirmed.current = undefined;
        setDraft((held) => held === attempt.draft ? null : held);
      }
    });
    return () => { live = false; };
  }, [jobId, refreshKey, reload, setDraft]);

  useEffect(() => {
    if (problem) {
      setStatusItem({ key: 'contract', name: 'Contract', short: 'Check status', detail: problem, tone: 'attention', state: 'attention' });
    } else {
      removeStatusItem('contract');
    }
  }, [problem]);

  const saved = read?.standing;
  const current = locked && saved?.jobId === jobId && saved.data.acceptedRevision === acceptedRevision ? saved : null;
  const held = Boolean(current?.data.billingHeld || signingLock?.billingHeld);
  const state = current ? contractBarState(current) : null;
  const readOnlyHeld = held || Boolean(state && 'readOnly' in state && state.readOnly);
  const form = readOnlyHeld || signingUnavailable ? null : activeContractConfirmation(confirm, current);
  const recordBlockedByContract = Boolean(readOnlyHeld || signingUnavailable || (contractKeep && (!contractKeep.kept || !contractKeep.verified)));

  function openVoid() {
    if (!current) return;
    setReason('');
    setProblem('');
    setConfirm({ kind: 'void', standing: current });
  }

  async function openRecord() {
    if (state?.action !== 'record' || recordBlockedByContract || recording || working.current) return;
    working.current = true;
    setBusy(true);
    setProblem('');
    const result = await readRecordAcceptance(jobId);
    if (!alive.current) return;
    working.current = false;
    setBusy(false);
    if (!result.ok) {
      setProblem(result.message);
      return;
    }
    if (contractKeep && (!result.value.contractPaperSha256 || (verifiedPaper?.contractPaperSha256 && result.value.contractPaperSha256 !== verifiedPaper.contractPaperSha256))) {
      setProblem('The kept contract changed. Reload Preview and try again.');
      onRefreshPreview?.();
      return;
    }
    setRecording(result.value);
  }

  function refreshStanding() {
    setRead(null);
    setReload((count) => count + 1);
  }

  async function save(change: Parameters<typeof changeContract>[1], target: ContractStanding | undefined) {
    if (!target || working.current) return;
    working.current = true;
    setBusy(true);
    setProblem('');
    const result = await changeContract(target, change);
    if (!alive.current) return;
    working.current = false;
    setBusy(false);
    setConfirm(null);
    if (!result.ok) setProblem(result.message);
    else if (change.kind === 'void') onRefreshPreview?.();
    refreshStanding();
  }

  async function openCopy() {
    if (!current || !state?.signing || working.current) return;
    const signing = state.signing;
    working.current = true;
    setBusy(true);
    setProblem('');
    const result = await readSignedCopy(current.jobId, signing);
    if (!alive.current) return;
    working.current = false;
    setBusy(false);
    if (!result.ok) {
      setProblem(result.message);
      return;
    }
    const { fileName, mode, blobType } = readBillDocumentView(signing.document, result.value);
    showDocument(result.value.bytes, fileName, mode, blobType);
  }

  const baseLabel = locked === false ? 'Not accepted'
    : held && !state ? 'Billing held · signing unavailable'
      : state?.label ?? (read?.key !== refreshKey ? 'Checking contract…' : 'Contract status unavailable');
  const label = signingUnavailable && state?.action === 'record' ? 'Signing unavailable'
    : !readOnlyHeld && contractKeep && !contractKeep.kept && state?.action === 'record' ? 'Contract not kept yet' : baseLabel;
  return (
    <section className="contract-bar no-print" aria-label="Contract signing">
      <div className="contract-bar-row">
        <span className="status-word" role="status">{label}</span>
        <div className="contract-bar-actions">
          {!readOnlyHeld && !signingUnavailable && state?.action === 'record' && (
            <button
              ref={opener}
              type="button"
              className="button"
              disabled={busy || !!form || recordBlockedByContract}
              title={recordBlockedByContract ? (contractKeep?.kept ? 'Verify the kept contract PDF before recording signing.' : 'Keep the contract PDF before recording signing.') : undefined}
              onClick={() => void openRecord()}
            >Record signed</button>
          )}
          {!readOnlyHeld && !signingUnavailable && state?.action === 'attach' && <label className="button contract-file-action">
            Attach signed copy
            <input type="file" aria-label="Attach signed copy" disabled={busy || !!form} onChange={(event) => {
              const chosen = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (chosen) void save({ kind: 'attach', file: chosen }, current ?? undefined);
            }} />
          </label>}
          {state?.action === 'open' && <button type="button" className="button" disabled={busy || !!form} onClick={() => void openCopy()}>Open</button>}
          {!readOnlyHeld && !signingUnavailable && state?.signing && <button type="button" className="button" disabled={busy || !!form} onClick={openVoid}>Void signing…</button>}
        </div>
      </div>
      {!readOnlyHeld && contractKeep && !contractKeep.kept && !state?.signing && (
        <div className="contract-keep-row" data-contract-keep="">
          <label className="contract-keep-field">
            <span>Project name</span>
            <input
              className="input"
              type="text"
              maxLength={200}
              value={contractKeep.projectName}
              placeholder={contractKeep.defaultProjectName}
              aria-invalid={contractKeep.template?.projectNameError ? 'true' : undefined}
              disabled={contractKeep.busy}
              onChange={(event) => contractKeep.onProjectNameChange(event.target.value)}
              onBlur={contractKeep.onProjectNameCommit}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  contractKeep.onProjectNameCommit();
                }
              }}
            />
          </label>
          {contractKeep.template && (contractKeep.template.templates.length > 0 || Boolean(contractKeep.template.selectedTemplateId)) ? (
            <label className="contract-keep-field" data-contract-template-select="">
              <span>Template</span>
              <select
                className="input"
                value={contractKeep.template.selectedTemplateId}
                disabled={contractKeep.busy}
                onChange={(event) => contractKeep.template?.onTemplateChange(event.target.value)}
              >
                <option value="">{contractKeep.workingOnly ? 'Choose an original template' : 'Standard composed contract'}</option>
                {contractKeep.template.selectedTemplateId
                  && !contractKeep.template.templates.some((item) => item.templateId === contractKeep.template!.selectedTemplateId) ? (
                  <option value={contractKeep.template.selectedTemplateId}>
                    {`${contractKeep.template.selectedTemplateId} (${contractKeep.template.selectionIssue?.kind === 'missing' ? 'missing' : 'unavailable'})`}
                  </option>
                ) : null}
                {contractKeep.template.templates.map((item) => (
                  <option key={item.templateId} value={item.templateId}>{item.title}</option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="contract-keep-actions">
            {contractKeep.previewUpdating ? <span className="contract-keep-note" role="status">Updating preview…</span> : null}
            {!contractKeep.workingOnly && <button
              type="button"
              className="button button-main"
              disabled={!contractKeep.canKeep || contractKeep.busy}
              onClick={contractKeep.onKeep}
            >
              {contractKeep.busy ? 'Keeping…' : contractKeep.retryable ? 'Retry keep' : 'Keep contract'}
            </button>}
          </div>
        </div>
      )}
      {!readOnlyHeld && contractKeep && !contractKeep.kept && !state?.signing && contractKeep.template?.selectionIssue ? (
        <p
          className="alert-strip is-danger contract-keep-alert"
          role="alert"
          data-contract-template-issue={contractKeep.template.selectionIssue.kind}
        >
          {contractKeep.template.selectionIssue.message}
        </p>
      ) : !readOnlyHeld && contractKeep && !contractKeep.kept && !state?.signing && contractKeep.template?.templatesReadError ? (
        <p className="contract-keep-note" role="status" data-contract-template-read-error="">
          Original contract templates could not be read ({contractKeep.template.templatesReadError}). Standard composed contract remains available.
        </p>
      ) : null}
      {!readOnlyHeld && contractKeep && !contractKeep.kept && !state?.signing && contractKeep.template?.draftReview ? (
        <div
          className={`alert-strip ${contractKeep.template.draftReview.kind === 'temporary_pdf_cleared' ? 'is-attention' : 'is-danger'} contract-keep-alert`}
          role="alert"
          data-contract-template-review={contractKeep.template.draftReview.kind}
        >
          <p>{contractKeep.template.draftReview.message}</p>
          {contractKeep.template.onAcknowledgeDraftReview ? (
            <button
              type="button"
              className="button"
              disabled={contractKeep.busy}
              onClick={contractKeep.template.onAcknowledgeDraftReview}
            >{contractKeep.template.draftReview.actionLabel}</button>
          ) : null}
        </div>
      ) : null}
      {!readOnlyHeld && contractKeep && !contractKeep.kept && !state?.signing && contractKeep.template?.draftRecoveryNotice ? (
        <div
          className="alert-strip is-attention contract-keep-alert"
          role="alert"
          data-contract-template-recovery=""
        >
          <p>{contractKeep.template.draftRecoveryNotice}</p>
          {contractKeep.template.onDismissDraftRecovery ? (
            <button
              type="button"
              className="button"
              disabled={contractKeep.busy}
              onClick={contractKeep.template.onDismissDraftRecovery}
            >Dismiss</button>
          ) : null}
        </div>
      ) : null}
      {!readOnlyHeld && contractKeep && !contractKeep.kept && !state?.signing && contractKeep.template?.validationSummaryError ? (
        <p
          className="alert-strip is-danger contract-keep-alert"
          role="alert"
          data-contract-template-validation-error=""
        >
          {contractKeep.template.validationSummaryError}
        </p>
      ) : null}
      {!readOnlyHeld && contractKeep && !contractKeep.kept && !state?.signing && contractKeep.template?.selectedTemplateId && !contractKeep.template.selectionIssue ? (
        <div className="contract-template-bar" data-contract-template-controls="">
          <div className="contract-template-row">
            <label className="contract-keep-field">
              <span>Cancellation notice</span>
              <select
                className="input"
                aria-label="Cancellation notice applicability"
                disabled={contractKeep.busy}
                value={
                  contractKeep.template.cancellationNoticeApplies === null
                    ? ''
                    : contractKeep.template.cancellationNoticeApplies
                      ? 'yes'
                      : 'no'
                }
                onChange={(event) => {
                  const raw = event.target.value;
                  contractKeep.template?.onCancellationNoticeChange(raw === '' ? null : raw === 'yes');
                }}
              >
                <option value="">Confirm applicability…</option>
                <option value="no">Does not apply to this signing</option>
                <option value="yes">Applies (blocks until form is held)</option>
              </select>
            </label>
            {!contractKeep.workingOnly && <div className="contract-keep-actions">
              {contractKeep.template.preview?.filledDocx ? (
                <button
                  type="button"
                  className="button"
                  disabled={contractKeep.busy}
                  onClick={contractKeep.template.onDownloadFilledDocx}
                >Download filled DOCX</button>
              ) : null}
              <label className="button contract-file-action">
                {contractKeep.template.renderedPdfName ? 'Replace preview PDF' : 'Attach preview PDF (unverified)'}
                <input
                  type="file"
                  accept="application/pdf,.pdf"
                  aria-label="Attach unverified working preview PDF"
                  disabled={
                    contractKeep.busy
                    || !contractKeep.template.preview?.bindingDigest
                    || contractKeep.template.draftReview?.kind === 'acceptance_changed'
                    || contractKeep.template.draftReview?.kind === 'template_changed'
                  }
                  onChange={(event) => {
                    const chosen = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (chosen) contractKeep.template?.onAttachRenderedPdf(chosen);
                  }}
                />
              </label>
              {contractKeep.template.renderedPdfName ? (
                <button
                  type="button"
                  className="button"
                  disabled={contractKeep.busy}
                  onClick={contractKeep.template.onClearRenderedPdf}
                >Clear PDF</button>
              ) : null}
            </div>}
          </div>
          {contractKeep.template.renderedPdfName ? (
            <p className="contract-keep-note" role="status">
              Unverified working preview PDF: {contractKeep.template.renderedPdfName}
              {contractKeep.template.renderedPdfPageCount > 0 ? ` (${contractKeep.template.renderedPdfPageCount} pages)` : ''} — not verified against filled DOCX; cannot be kept or signed.
            </p>
          ) : contractKeep.template.hostedVerified ? (
            <p className="contract-keep-note" role="status" data-contract-verified-preview="">
              Verified working preview PDF — draft, unavailable for Keep or signing.
            </p>
          ) : contractKeep.template.preview?.pdfVerification === 'verified_working_preview' ? (
            <p className="contract-keep-note" role="status" data-contract-verified-preview="">
              Verified working preview PDF
              {contractKeep.template.renderedPdfPageCount > 0 ? ` (${contractKeep.template.renderedPdfPageCount} pages` : ''}
              {contractKeep.template.preview.verificationReceipt
                ? `${contractKeep.template.renderedPdfPageCount > 0 ? ' · ' : ' ('}receipt ${contractKeep.template.preview.verificationReceipt.receiptDigest.slice(0, 12)})`
                : contractKeep.template.renderedPdfPageCount > 0
                  ? ')'
                  : ''}
              {' — checked against filled DOCX; working preview only, cannot be kept or signed.'}
            </p>
          ) : null}
          {templatePrefills.length > 0 ? (
            <details
              className="contract-template-inputs"
              data-contract-template-inputs=""
              open={templateInputsOpen}
              onToggle={(event) => setInputsOpenOverride(event.currentTarget.open)}
            >
              <summary>
                {contractKeep.template.preview
                  ? `Explicit template entries (${contractKeep.template.preview.report.prefills.length - contractKeep.template.preview.report.missingExplicitInputs.length} of ${contractKeep.template.preview.report.prefills.length} confirmed · ${templateSigningBlanksCount} signing blanks)`
                  : `Explicit template entries (${templatePrefills.filter((item) => (contractKeep.template!.templateInputs[item.key]?.trim().length ?? 0) > 0 && !templateInputErrors[item.key]).length} of ${templatePrefills.length} entered · ${templateSigningBlanksCount} signing blanks${templateErrorCount > 0 ? ` · ${templateErrorCount} ${templateErrorCount === 1 ? 'entry needs' : 'entries need'} attention` : ''})`}
              </summary>
              <div className="contract-template-grid">
                {templatePrefills.map((item) => {
                  const currentValue = contractKeep.template!.templateInputs[item.key] ?? '';
                  const fieldError = templateInputErrors[item.key] ?? null;
                  return (
                    <label key={item.key} className="contract-template-entry">
                      <span className="contract-template-key">{item.label ?? item.key}</span>
                      <input
                        className="input"
                        type="text"
                        value={currentValue}
                        placeholder={item.suggestion ?? item.note}
                        aria-invalid={fieldError ? 'true' : undefined}
                        disabled={contractKeep.busy}
                        onChange={(event) => contractKeep.template?.onTemplateInputChange(item.key, event.target.value)}
                        onBlur={contractKeep.template?.onTemplateInputsCommit}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            contractKeep.template?.onTemplateInputsCommit();
                          }
                        }}
                      />
                      {fieldError ? (
                        <span
                          className="contract-template-entry-error"
                          role="alert"
                          data-contract-template-input-error={item.key}
                        >{fieldError}</span>
                      ) : null}
                      <span className="contract-keep-note">{item.note}</span>
                    </label>
                  );
                })}
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
      {contractKeep?.error ? (
        <p className="alert-strip is-danger contract-keep-alert" role="alert" data-contract-keep-error="">{contractKeep.error}</p>
      ) : null}
      {contractKeep && !contractKeep.kept && !state?.signing && contractKeep.readiness && !contractKeep.readiness.customerReady ? (
        <div
          className={`alert-strip contract-keep-alert${contractKeep.readiness.sample ? ' is-danger' : ''}`}
          role={contractKeep.readiness.sample ? 'alert' : 'status'}
          data-contract-readiness=""
        >
          <div className="contract-readiness-head">
            <strong>{contractKeep.workingOnly ? 'Complete the working preview setup'
              : contractKeep.readiness.sample ? 'Sample wording cannot be kept' : 'Complete setup before keeping this contract'}</strong>
            <a className="button" href="#/settings">Open Settings</a>
          </div>
          <ul className="contract-readiness-list">
            {contractKeep.readiness.issues.map((issue) => <li key={issue}>{issue}</li>)}
          </ul>
        </div>
      ) : null}
      {form?.kind === 'void' && (
        <div className="confirm-panel" role="group" aria-label="Void signing">
          <label>Reason<input className="input" value={reason} maxLength={300} onChange={(event) => setReason(event.target.value)} /></label>
          <button type="button" className="button" disabled={busy || !reason.trim()} onClick={() => void save({ kind: 'void', reason }, form.standing)}>
            Void signing
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => setConfirm(null)}>Cancel</button>
        </div>
      )}
      {recording && <RecordSignedDialog acceptance={recording} lock={signingLock} paper={paper} verifiedPaper={verifiedPaper} initialDraft={draft} returnFocusRef={opener} onDraftChange={setDraft} onClose={(attempt) => {
        if (attempt) unconfirmed.current = attempt;
        setRecording(null);
        refreshStanding();
        onRefreshPreview?.();
      }} onRecorded={(signed, closed) => {
        setDraft((held) => held === signed ? null : held);
        if (closed && alive.current) refreshStanding();
      }} />}
    </section>
  );
}
