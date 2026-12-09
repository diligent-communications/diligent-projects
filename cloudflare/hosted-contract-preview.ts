import { jsPDF } from 'jspdf';
import type { Business } from '../src/billing/model.ts';
import { contractTemplateIdPattern } from '../src/documents/approved-source-limits.ts';
import {
  composeContractPacket, ContractCompositionError, contractPacketFileName, contractPacketTextMode,
  frameContractPacket, verifiedWorkingPreviewKeepBlockedIssue,
} from '../src/documents/contract-packet.ts';
import {
  maxContractProjectNameLength, OriginalTemplateError, validateTemplateInputValue,
} from '../src/documents/original-contract-template.ts';
import { paperFallbackFaces } from '../src/documents/paper-frame.ts';
import type { KeptDrawPaper, PaperFile, PaperLogo } from '../src/documents/paper.ts';
import { bytesToBase64 } from '../server/paper-render.ts';
import { renderPaperFrame } from '../src/documents/render-paper.ts';
import { UnsupportedPaperText } from '../src/documents/paper-text.ts';
import { proposalAllowanceDisclosurePaperId, type ProposalPaperDocument } from '../src/documents/proposal-paper.ts';
import { isBillingHeld } from '../src/draws/model.ts';
import { canonicalJson } from '../src/jobs/revision.ts';
import { inflatePdf, nodeDocxCodecs } from '../server/approved-source-codecs.ts';
import { jobIdField, OperationFailure, type OperationDefinition } from '../server/catalog.ts';
import { createFetchContractConverterTransport, createServerContractConverter, type FetchLike } from '../server/contract-converter.ts';
import {
  approvedAllowanceDisclosures, contractWordingFromEntries, parseTemplateInputs, prepareOriginalContractRender,
  resolveContractPreviewFields, type OriginalPreviewOptions,
} from '../server/contract-preview-core.ts';
import { estimateLockState } from '../server/estimate-lock-core.ts';
import { hashBytes } from '../server/job-store-types.ts';
import { acceptedPacketByDigest } from '../server/paper-read-workflow.ts';
import { readAcceptedEstimatePacket } from '../server/runtime-ports.ts';
import {
  assertWorkingContractAuthority, readContractSources, selectContractSources, type CustodyContext,
} from './approved-source-custody.ts';
import { loadHostedPaperFonts } from './paper-fonts.ts';
import { workspaceBusinessDate } from './timezone.ts';
import type { AssetFetcher } from './types.ts';
import type { HostedWorkspaceStore } from './workspace-store.ts';

export const hostedWorkingContractRequestLimit = 64 * 1024;
const maxWorkingContractPdfBytes = 16 * 1024 * 1024;

export const hostedWorkingContractOperation: OperationDefinition = {
  name: 'paper.contract', tool: 'paper_contract', title: 'Preview the working original Contract',
  description: 'Verify and render an original-template working Contract for the current accepted Estimate. The PDF cannot be kept or signed.',
  access: 'read', revisioned: false, idempotent: true, destructive: false, subject: 'working contract',
  app: 'Contract Preview', appRoutes: [],
  input: {
    additionalProperties: false,
    required: ['jobId', 'revision', 'packetDigest', 'templateId', 'templateVersion', 'preview'],
    properties: {
      jobId: jobIdField,
      revision: { type: 'integer', minimum: 1, description: 'Current accepted Estimate revision.' },
      packetDigest: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'Exact current acceptance digest.' },
      templateId: { type: 'string', pattern: contractTemplateIdPattern.source, description: 'Selected installed original template.' },
      templateVersion: { type: 'integer', minimum: 1, description: 'Selected template custody version from status.' },
      preview: { type: 'boolean', description: 'Must be true for a working preview.' },
      projectName: { type: 'string', maxLength: maxContractProjectNameLength, description: 'Optional working project name.' },
      templateInputs: { type: 'object', description: 'Confirmed values for the approved template’s explicit job fields.' },
      cancellationNoticeApplies: { type: 'boolean', description: 'Confirm whether a cancellation notice applies.' },
    },
  },
  run() {
    throw new OperationFailure('operation_not_hosted_yet', 'Working Contract preview needs hosted converter custody.');
  },
};

export type HostedContractConverter = {
  binding: FetchLike;
  latest: Map<string, symbol>;
  /** Test entrypoints may exercise the shared deadline with a shorter allowed interval. */
  timeoutMs?: number;
};

type WorkingContractContext = CustodyContext & {
  converter: HostedContractConverter;
  assets?: AssetFetcher;
  timeZone: string;
  now: string;
  readProposal: (reference: KeptDrawPaper) => Promise<{ file: PaperFile; preview: ProposalPaperDocument }>;
  readCurrentLogo: () => Promise<PaperLogo | undefined>;
};

function stale(): never {
  throw new OperationFailure('rendered_agreement_pdf_stale', 'The accepted job, approved sources, settings, or active preview request changed. Refresh Contract Preview.');
}

export async function readHostedWorkingContract(
  store: HostedWorkspaceStore,
  input: Record<string, unknown>,
  context: WorkingContractContext,
) {
  if (input.preview !== true) {
    throw new OperationFailure('operation_not_hosted_yet', 'The hosted Contract operation supports working preview only.');
  }
  if (!context.owner) {
    throw new OperationFailure('approved_source_authorization_required', 'Hosted Contract preview requires a verified owner.');
  }
  const jobId = input.jobId as string;
  const templateId = input.templateId as string;
  // A private approval names the jobs it may render. Refuse others before reading the job or any source.
  assertWorkingContractAuthority(context, jobId);
  const projectName = input.projectName as string | undefined;
  if (projectName !== undefined) {
    const issue = validateTemplateInputValue('projectName', projectName, { maxLength: maxContractProjectNameLength });
    if (issue) throw new OperationFailure('invalid_input', issue.message, { field: 'projectName' });
  }
  const options: OriginalPreviewOptions = {
    projectName, templateInputs: parseTemplateInputs(input.templateInputs),
    cancellationNoticeApplies: input.cancellationNoticeApplies as boolean | undefined,
  };

  function readState() {
    const job = store.readJob(jobId);
    const draws = store.draws.read(jobId);
    if (!job) throw new OperationFailure('unknown_job', 'The job was not found.');
    const lock = estimateLockState(store, draws, job);
    if (!draws || !lock.locked || lock.acceptedRevision === null || lock.acceptedRevision !== input.revision) {
      throw new OperationFailure('estimate_not_accepted', 'A working Contract requires the current accepted Estimate.');
    }
    if (isBillingHeld(draws.book)) throw new OperationFailure('carried_billing_held', 'Billing is held on this accepted Estimate.');
    const entry = acceptedPacketByDigest(draws.book, jobId, input.packetDigest as string, lock.acceptedRevision, 'proposal');
    const current = readAcceptedEstimatePacket(draws.book, lock.acceptedRevision);
    if (current?.packet.digest !== entry.packet.digest) stale();
    if (entry.contractPaper || entry.contractLayout || (draws.book.contract?.signings ?? []).some((signing) =>
      !signing.void && (signing.packetDigest ? signing.packetDigest === entry.packet.digest : signing.estimateRevision === entry.estimateRevision))) {
      throw new OperationFailure('operation_not_hosted_yet', 'A kept or signed acceptance is outside the working Contract preview.');
    }
    if (!entry.proposalPaper || entry.proposalPaperStaged) throw new OperationFailure('paper_not_kept', 'The exact accepted Proposal is unavailable.');
    const accepted = store.readRevision(jobId, entry.estimateRevision);
    const kept = store.readKeptPaperRecord(entry.proposalPaper.sha256);
    if (!accepted || !kept) throw new OperationFailure('paper_file_damaged', 'The accepted snapshot or kept Proposal is missing.');
    const sources = selectContractSources(store, context, templateId, jobId);
    if (sources.template.version !== input.templateVersion) stale();
    const settings = store.billingSettings.readSettings(context.now);
    const wording = store.wording.peek(context.now);
    const fingerprint = canonicalJson({
      jobRevision: job.revision, job: job.snapshot, accepted: accepted.snapshot, entry, drawsRevision: draws.revision,
      proposal: [kept.sha256, kept.previewSha256, kept.byteLength, kept.r2Key, kept.layout],
      settings, wording, template: sources.template, form: sources.form, approval: sources.approval,
    });
    return { fingerprint, entry: { ...entry, proposalPaper: entry.proposalPaper }, accepted, settings, wording, sources };
  }

  const state = readState();
  const latest = context.converter.latest;
  const token = Symbol();
  latest.set(jobId, token);
  function recheck() {
    if (latest.get(jobId) !== token) stale();
    try {
      if (readState().fingerprint !== state.fingerprint) stale();
    } catch {
      stale();
    }
  }

  try {
    const { installed, noticePage } = await readContractSources(context, state.sources);
    const proposal = await context.readProposal(state.entry.proposalPaper);
    const logo = proposal.preview.letterhead.logo ? undefined : await context.readCurrentLogo();
    recheck();

    const business: Business = state.settings.business;
    const report = resolveContractPreviewFields(
      installed, state.entry, state.accepted.snapshot, proposal.preview, business,
      workspaceBusinessDate(state.entry.acceptedAt, context.timeZone), options,
      workspaceBusinessDate(context.now, context.timeZone),
    );
    const allowedInputs = new Set(report.prefills.map(({ key }) => key));
    if (Object.entries(options.templateInputs ?? {}).some(([key, value]) => value.trim() && !allowedInputs.has(key))) {
      throw new OperationFailure('invalid_input', 'Only explicit fields on the current approved Contract template may be entered.');
    }
    const previousAllowances = store.readWordingHistory().map(({ previous }) => {
      const value = previous[proposalAllowanceDisclosurePaperId];
      return value && 'slots' in value ? value : undefined;
    });
    const wording = contractWordingFromEntries(state.wording.papers);
    const { registry } = state.sources;
    const noticeForm = { state: 'verified' as const, sha256: registry.sha256 };
    const contract = {
      accepted: state.entry, proposal: proposal.preview, proposalPaper: state.entry.proposalPaper,
      business, logo, projectName, wording, noticeForm, noticeRegistry: registry,
      approvedAllowanceDisclosures: approvedAllowanceDisclosures([
        state.wording.papers[proposalAllowanceDisclosurePaperId], ...previousAllowances,
      ]),
    };
    const template = {
      templateId: installed.templateId, title: installed.title, templateSha256: installed.pin.templateSha256,
      pinDigest: installed.pinDigest, report,
    };
    const preflight = composeContractPacket({
      ...contract, originalTemplate: {
        ...template, filledDocxSha256: null, bindingDigest: null, binding: null,
        renderedPdfSha256: null, pdfVerification: 'none', pageCount: 1,
      },
    });
    const fieldReport = {
      prefills: report.prefills.map(({ key, label, suggestion, note, confirmedValue }) =>
        ({ key, label, suggestion, note, confirmedValue, locs: [] })),
      missingExplicitInputs: report.missingExplicitInputs,
      signingBlanksCount: report.signingBlanks.length,
    };
    const result = {
      revision: state.entry.estimateRevision, packetDigest: state.entry.packet.digest, proposalSha256: proposal.file.sha256,
      templateId, templateVersion: state.sources.template.version, fieldReport,
      kept: false as const, keepEligible: false as const, workingOnly: true as const,
    };
    // The original supplies the agreement. The shared working composition must accept all
    // applicable setup besides its own Keep notice before the converter receives any bytes.
    const setupIssues = preflight.readiness.issues.slice(0, -1);
    if (!report.customerReady || setupIssues.length || preflight.readiness.sample) {
      return { ...result, readiness: { ...preflight.readiness, draft: true, issues: setupIssues }, paper: null };
    }
    const { filled, binding, bindingDigest } = prepareOriginalContractRender(
      installed, state.entry, report, options, registry, noticeForm,
    );
    const transport = createFetchContractConverterTransport({
      async fetch(url, init) {
        // workerd supports manual redirects. Refuse them without following the target or reading its body.
        const response = await context.converter.binding.fetch(url, { ...init, redirect: 'manual' });
        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          throw new OperationFailure('contract_converter_failed', 'The internal Contract converter refused the request.');
        }
        return response;
      },
    });
    const converter = createServerContractConverter({
      transport,
      codecs: { ...nodeDocxCodecs, inflatePdf }, timeoutMs: context.converter.timeoutMs,
    });
    let verified;
    try {
      verified = await converter.renderAndVerify({ filledDocxBytes: filled.docxBytes, pin: installed.pin, report, binding, bindingDigest });
    } catch (error) {
      if (!(error instanceof OperationFailure)) throw error;
      const message = error.code === 'contract_converter_timeout' ? 'The internal Contract converter timed out.'
        : error.code === 'contract_converter_busy' ? 'The internal Contract converter is busy.'
          : error.code === 'contract_converter_unavailable' ? 'The internal Contract converter is unavailable.'
            : 'The internal Contract preview did not pass verification.';
      throw new OperationFailure(error.code, message);
    }

    // Re-read bytes as well as the referenced versions after the converter yielded.
    recheck();
    await readContractSources(context, state.sources);
    await context.readProposal(state.entry.proposalPaper);
    const composed = composeContractPacket({
      ...contract, originalTemplate: {
        ...template, filledDocxSha256: filled.sha256, bindingDigest, binding,
        renderedPdfSha256: verified.renderedPdfSha256, pdfVerification: 'verified_working_preview',
        verificationReceipt: verified.receipt, pageCount: verified.importedPdf.pages.length,
      },
    });
    if (!composed.noticeForm || composed.mark !== 'DRAFT' || composed.readiness.issues.length !== 1
      || composed.readiness.issues[0] !== verifiedWorkingPreviewKeepBlockedIssue) {
      throw new OperationFailure('contract_not_ready', 'The approved Notice to Customer could not be included in the working packet.');
    }
    const frame = frameContractPacket(composed, contractPacketTextMode(composed), registry, true);
    const fonts = await loadHostedPaperFonts(context.assets, paperFallbackFaces(frame.pages));
    recheck();
    // The converter's raw PDF can carry a fresh creation timestamp. Bind its exact bytes in
    // verification, and derive the working PDF's file ID from the stable job and draft inputs.
    const identity = {
      creationDate: '2000-01-01T00:00:00Z',
      id: hashBytes(new TextEncoder().encode(canonicalJson([state.fingerprint, bindingDigest]))).slice(0, 32).toUpperCase(),
    };
    const bytes = renderPaperFrame(jsPDF, frame, identity, fonts.signatureFont(), composed.letterhead.logo,
      fonts.fallbackFont,
      (sha256) => {
        if (sha256 !== registry.sha256) stale();
        return noticePage;
      },
      (sha256) => {
        if (sha256 !== verified.renderedPdfSha256) stale();
        return verified.importedPdf;
      },
    );
    if (bytes.byteLength > maxWorkingContractPdfBytes) {
      throw new OperationFailure('paper_render_failed', 'The working Contract exceeds the PDF size limit.');
    }
    return {
      ...result, readiness: { ...composed.readiness, draft: true }, renderedPageCount: verified.receipt.pageCount,
      paper: {
        fileName: contractPacketFileName(jobId, true), mediaType: 'application/pdf' as const,
        byteLength: bytes.byteLength, sha256: hashBytes(bytes), bytesBase64: bytesToBase64(bytes), layout: composed.layout,
      },
    };
  } catch (error) {
    if (error instanceof OriginalTemplateError || error instanceof ContractCompositionError) {
      throw new OperationFailure(error.code, error.message);
    }
    if (error instanceof UnsupportedPaperText) {
      throw new OperationFailure('contract_text_unsupported', 'The working Contract contains text that cannot be rendered.');
    }
    throw error;
  } finally {
    if (latest.get(jobId) === token) latest.delete(jobId);
  }
}
