import { callDrawsOperation } from '../draws/http-transport.ts';
import {
  contractPacketLayout,
  type ContractPacketDocument,
  type OriginalTemplatePdfVerification,
} from '../documents/contract-packet.ts';
import type { ContractPaperReadiness } from '../documents/contract-paper.ts';
import type {
  OriginalTemplateBindingIdentity,
  OriginalTemplateProofOptions,
  TemplateReadinessReport,
  TemplateExplicitSuggestion,
} from '../documents/original-contract-template.ts';
import type { RenderedContractCompletenessReceipt } from '../documents/rendered-contract-completeness.ts';
import type { PaperFile } from '../documents/paper.ts';
import {
  proposalPaper,
  proposalPaperLayout,
  validateProposalAllowanceDisclosure,
  type ProposalAllowanceDisclosureInput,
  type ProposalPaperDocument,
} from '../documents/proposal-paper.ts';
import type { Packet } from '../jobs/packet.ts';
import { canonicalJson, type JobSnapshot } from '../jobs/revision.ts';
import { sha256HexBytes } from '../draws/packet.ts';
import type { ShownPaper } from './record-signed-state.ts';

export type EstimatePaperPreviewFile = PaperFile & {
  preview: ProposalPaperDocument;
  revision: number;
  /** Set when the read named an exact accepted packet. */
  packetDigest?: string;
  accepted: boolean;
  currentAcceptance: boolean;
};

export type WorkingProposalPaperResult =
  | { ok: true; file: EstimatePaperPreviewFile }
  | { ok: false; code: string; message: string };

export type OriginalTemplatePreviewPayload = {
  templateId: string;
  title: string;
  templateSha256: string;
  pinDigest: string;
  bindingDigest: string | null;
  binding: OriginalTemplateBindingIdentity | null;
  pdfVerification: OriginalTemplatePdfVerification;
  verificationReceipt?: RenderedContractCompletenessReceipt;
  keepEligible: false;
  filledDocx: {
    fileName: string;
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    byteLength: number;
    sha256: string;
    bytesBase64: string;
  } | null;
  renderedPdfSha256: string | null;
  renderedPageCount: number;
  report: TemplateReadinessReport;
};

export type ContractPaperPreviewFile = PaperFile & {
  preview: ContractPacketDocument;
  kept: boolean;
  revision: number;
  packetDigest: string;
  proposalSha256: string;
  keptAt: string | null;
  projectName: string;
  accepted: boolean;
  currentAcceptance: boolean;
  readiness: ContractPaperReadiness;
  originalTemplate?: OriginalTemplatePreviewPayload;
};

export type ContractPaperResult =
  | { ok: true; file: ContractPaperPreviewFile }
  | { ok: false; code: string; message: string };

export type HostedWorkingContractPreview = {
  revision: number;
  packetDigest: string;
  proposalSha256: string;
  templateId: string;
  templateVersion: number;
  workingOnly: true;
  keepEligible: false;
  kept: false;
  readiness: ContractPaperReadiness;
  renderedPageCount?: number;
  fieldReport: {
    prefills: TemplateExplicitSuggestion[];
    missingExplicitInputs: string[];
    signingBlanksCount: number;
  };
  paper: PaperFile | null;
};

export async function readHostedWorkingContract(
  input: {
    jobId: string; revision: number; packetDigest: string; templateId: string; templateVersion: number;
    proposalSha256: string; projectName?: string; templateInputs?: Record<string, string>; cancellationNoticeApplies?: boolean;
  },
  fetcher?: typeof fetch,
): Promise<{ ok: true; preview: HostedWorkingContractPreview } | { ok: false; code: string; message: string }> {
  const { proposalSha256, ...request } = input;
  const answer = await callDrawsOperation('paper.contract', { ...request, preview: true }, fetcher);
  if (!answer.ok) return { ok: false, code: answer.error.code, message: answer.error.message };
  const result = answer.result as HostedWorkingContractPreview | null;
  const invalid = { ok: false as const, code: 'invalid_response', message: 'The working Contract did not match the current preview request.' };
  if (!result || result.workingOnly !== true || result.keepEligible !== false || result.kept !== false
    || result.revision !== input.revision || result.packetDigest !== input.packetDigest || result.proposalSha256 !== proposalSha256
    || result.templateId !== input.templateId || result.templateVersion !== input.templateVersion
    || result.readiness?.customerReady !== false || !Array.isArray(result.readiness.issues)
    || !Array.isArray(result.fieldReport?.prefills) || !Array.isArray(result.fieldReport.missingExplicitInputs)) return invalid;
  if (result.paper !== null) {
    const file = result.paper;
    if (!file || typeof file.fileName !== 'string' || !file.fileName.endsWith('-draft.pdf')
      || file.mediaType !== 'application/pdf' || file.layout?.name !== contractPacketLayout.name
      || file.layout.version !== contractPacketLayout.version || typeof file.bytesBase64 !== 'string') return invalid;
    try {
      const bytes = Uint8Array.from(atob(file.bytesBase64), (char) => char.charCodeAt(0));
      if (bytes.length !== file.byteLength || sha256HexBytes(bytes) !== file.sha256) return invalid;
    } catch {
      return invalid;
    }
  }
  return { ok: true, preview: result };
}

async function readProposalPaper(
  input: { jobId: string; revision?: number; packetDigest?: string; readOnly?: true; preview: true },
  fetcher?: typeof fetch,
): Promise<WorkingProposalPaperResult> {
  const answer = await callDrawsOperation('paper.estimate', input, fetcher);
  if (!answer.ok) return { ok: false, code: answer.error.code, message: answer.error.message };
  const result = answer.result as Partial<EstimatePaperPreviewFile> | null;
  if (
    !result ||
    typeof result.fileName !== 'string' ||
    result.mediaType !== 'application/pdf' ||
    typeof result.byteLength !== 'number' ||
    typeof result.sha256 !== 'string' ||
    typeof result.bytesBase64 !== 'string' ||
    result.layout?.name !== proposalPaperLayout.name ||
    result.layout.version !== proposalPaperLayout.version ||
    !result.preview ||
    result.preview.layout?.name !== proposalPaperLayout.name ||
    result.preview.layout.version !== proposalPaperLayout.version ||
    !Number.isSafeInteger(result.revision) ||
    (result.revision ?? 0) < 1 ||
    typeof result.accepted !== 'boolean' ||
    typeof result.currentAcceptance !== 'boolean'
  ) {
    return { ok: false, code: 'invalid_response', message: 'The proposal PDF response could not be read.' };
  }
  return { ok: true, file: result as EstimatePaperPreviewFile };
}

/** Read the working Condensed proposal PDF and its layout source from `paper.estimate`. */
export async function readWorkingProposalPaper(
  jobId: string,
  fetcher?: typeof fetch,
): Promise<WorkingProposalPaperResult> {
  return readProposalPaper({ jobId, preview: true }, fetcher);
}

/** Read the kept Condensed proposal PDF and frozen preview source for an accepted revision from `paper.estimate`. */
export async function readAcceptedProposalPaper(
  jobId: string,
  revision: number,
  fetcher?: typeof fetch,
): Promise<WorkingProposalPaperResult> {
  return readProposalPaper({ jobId, revision, preview: true }, fetcher);
}

/** Read the kept proposal of one exact earlier or current acceptance. An unknown digest is refused, never answered with another acceptance. */
export async function readAcceptedProposalPaperByDigest(
  jobId: string,
  revision: number,
  packetDigest: string,
  fetcher?: typeof fetch,
): Promise<WorkingProposalPaperResult> {
  return readProposalPaper({ jobId, revision, packetDigest, readOnly: true, preview: true }, fetcher);
}

/** Read a verified kept contract PDF + preview, or an unkept draft preview with setup readiness, from `paper.contract`. */
export async function readContractPaper(
  input: {
    jobId: string;
    revision?: number;
    packetDigest?: string;
    projectName?: string;
    templateId?: string;
    templateInputs?: Record<string, string>;
    cancellationNoticeApplies?: boolean;
    proofOptions?: OriginalTemplateProofOptions;
    renderedAgreementPdfBase64?: string;
    renderedAgreementBindingDigest?: string;
  },
  fetcher?: typeof fetch,
): Promise<ContractPaperResult> {
  const answer = await callDrawsOperation('paper.contract', { ...input, preview: true }, fetcher);
  if (!answer.ok) return { ok: false, code: answer.error.code, message: answer.error.message };
  const result = answer.result as Partial<ContractPaperPreviewFile> | null;
  if (
    !result ||
    typeof result.fileName !== 'string' ||
    result.mediaType !== 'application/pdf' ||
    typeof result.byteLength !== 'number' ||
    typeof result.sha256 !== 'string' ||
    typeof result.bytesBase64 !== 'string' ||
    result.layout?.name !== contractPacketLayout.name ||
    result.layout.version !== contractPacketLayout.version ||
    !result.preview ||
    result.preview.layout?.name !== contractPacketLayout.name ||
    result.preview.layout.version !== contractPacketLayout.version ||
    typeof result.kept !== 'boolean' ||
    !Number.isSafeInteger(result.revision) ||
    (result.revision ?? 0) < 1 ||
    typeof result.packetDigest !== 'string' ||
    typeof result.proposalSha256 !== 'string' ||
    typeof result.projectName !== 'string' ||
    typeof result.accepted !== 'boolean' ||
    typeof result.currentAcceptance !== 'boolean' ||
    !result.readiness ||
    typeof result.readiness.customerReady !== 'boolean' ||
    !Array.isArray(result.readiness.issues)
  ) {
    return { ok: false, code: 'invalid_response', message: 'The contract PDF response could not be read.' };
  }
  return { ok: true, file: result as ContractPaperPreviewFile };
}

/**
 * Read the kept contract of one exact acceptance, and only a kept one. The first call asks for the file without a preview,
 * which the host answers from the kept paper or refuses with paper_not_kept before it composes or renders anything. Only
 * after that does the second call ask for the kept layout, which then also comes from the kept paper. A contract that is
 * not kept is therefore never rendered as a draft for a history selection.
 */
export async function readKeptContractPaperByDigest(
  jobId: string,
  revision: number,
  packetDigest: string,
  fetcher?: typeof fetch,
): Promise<ContractPaperResult> {
  const probe = await callDrawsOperation('paper.contract', { jobId, revision, packetDigest }, fetcher);
  if (!probe.ok) return { ok: false, code: probe.error.code, message: probe.error.message };
  return readContractPaper({ jobId, revision, packetDigest }, fetcher);
}

/** Verify that a working Condensed proposal preview matches the exact canonical packet read for this visit. */
export function proposalPaperMatchesPacket(paper: ProposalPaperDocument, packet: Packet): boolean {
  try {
    let allowanceDisclosure: ProposalAllowanceDisclosureInput | undefined;
    if (paper.model.allowances?.disclosure !== undefined) {
      allowanceDisclosure = validateProposalAllowanceDisclosure(
        paper.model.allowances.note,
        paper.model.allowances.disclosure,
      );
    }
    const expected = proposalPaper({
      packet,
      business: paper.letterhead,
      logo: paper.letterhead.logo,
      date: paper.model.date,
      mode: 'working',
      ...(allowanceDisclosure ? { allowanceDisclosure } : {}),
    });
    return (
      expected.preliminary === paper.preliminary &&
      expected.title === paper.title &&
      expected.subject === paper.subject &&
      expected.shortName === paper.shortName &&
      canonicalJson(expected.model) === canonicalJson(paper.model)
    );
  } catch {
    return false;
  }
}

/** The default Preview reports the current paper. An explicit revision can return historical accepted paper. */
export async function readCurrentSigningPaper(
  jobId: string,
  expectedContractSha256?: string | null,
  fetcher?: typeof fetch,
): Promise<{ kind: 'working' } | { kind: 'accepted'; paper: ShownPaper } | null> {
  const answer = await callDrawsOperation('preview.read', { jobId }, fetcher);
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; currentAcceptance?: boolean; packet: Packet } | null;
  if (result?.jobId !== jobId || !Number.isSafeInteger(result.revision) || result.revision < 1) return null;
  const { packet, revision } = result;
  if (packet?.jobId !== jobId || packet.revision !== revision ||
      (packet.schema !== 'estimate-packet/v1' && packet.schema !== 'estimate-packet/v2') ||
      (packet.digest !== undefined && typeof packet.digest !== 'string')) return null;
  if (result.currentAcceptance === false) return { kind: 'working' };
  if (result.currentAcceptance !== true) return null;
  if (expectedContractSha256) {
    if (!packet.digest) return { kind: 'accepted', paper: { acceptedRevision: revision, packetDigest: null, contractPaperSha256: null } };
    const contractRead = await readContractPaper({ jobId, revision, packetDigest: packet.digest }, fetcher);
    if (!contractRead.ok) {
      if (contractRead.code === 'server_unreachable') return null;
      return { kind: 'accepted', paper: { acceptedRevision: revision, packetDigest: packet.digest, contractPaperSha256: null } };
    }
    const verifiedSha = contractRead.file.kept && contractRead.file.currentAcceptance && contractRead.file.packetDigest === packet.digest
      ? contractRead.file.sha256 : null;
    return { kind: 'accepted', paper: { acceptedRevision: revision, packetDigest: packet.digest, contractPaperSha256: verifiedSha } };
  }
  return { kind: 'accepted', paper: { acceptedRevision: revision, packetDigest: packet.digest ?? null } };
}

/** Keep the packet's current acceptance signal with the response that supplied it. */
export async function readPreviewSelection(jobId: string, revision: number, fetcher?: typeof fetch, working = false) {
  const answer = await callDrawsOperation('preview.read', working ? { jobId } : { jobId, revision }, fetcher);
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; currentAcceptance?: boolean; packet: Packet } | null;
  if (result?.jobId !== jobId || result.revision !== revision || result.packet?.jobId !== jobId || result.packet.revision !== revision) return null;
  if (working && result.currentAcceptance !== false) return null;
  return { packet: result.packet, currentAcceptance: result.currentAcceptance === true };
}

/** Read the saved packet the CLI and MCP tool see, including historical selections. */
export async function readPreviewPacket(jobId: string, revision: number, fetcher?: typeof fetch): Promise<Packet | null> {
  return (await readPreviewSelection(jobId, revision, fetcher))?.packet ?? null;
}

/** A locked estimate can refer to an older snapshot than the job currently has open. */
export async function readPreviewSnapshot(jobId: string, revision: number, fetcher?: typeof fetch): Promise<JobSnapshot | null> {
  const answer = await callDrawsOperation('revision.read', { jobId, revision }, fetcher);
  if (!answer.ok) return null;
  const result = answer.result as { jobId: string; revision: number; snapshot: JobSnapshot } | null;
  if (result?.jobId !== jobId || result.revision !== revision || result.snapshot?.jobId !== jobId) return null;
  return result.snapshot;
}
