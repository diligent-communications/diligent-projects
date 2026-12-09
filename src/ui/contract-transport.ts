import { billDocumentFromReadAnswer, bytesToBase64 } from '../draws/client.ts';
import type { ContractStatus } from '../draws/contract.ts';
import { readChosenFile } from '../draws/draws-documents.ts';
import { callDrawsOperation, type EstimateLockStatus } from '../draws/http-transport.ts';
import { messageForCode, type ContractSigning, type HistoryTransfer, type OwnerContractAmounts } from '../draws/model.ts';
import { sha256HexBytes } from '../draws/packet.ts';

export type ContractStanding = {
  jobId: string;
  revision: number | null;
  data: {
    status: ContractStatus;
    acceptedRevision: number | null;
    packetDigest: string | null;
    signings: ContractSigning[];
    billingHeld?: true;
    billingHold?: NonNullable<HistoryTransfer['billingHold']>;
    ownerContract?: OwnerContractAmounts;
  };
};

type Outcome<T> = { ok: true; value: T } | { ok: false; code: string; message: string };
export type RecordAcceptance = {
  jobId: string;
  baseRevision: number;
  acceptedRevision: number;
  packetDigest: string | null;
  amountCents?: number | null;
  contractPaperSha256?: string | null;
  projectName?: string | null;
};

type SignedCopy = { document?: { fileName: string; mediaType: string }; documentBase64?: string };
export type RecordSignedRequest = SignedCopy & {
  jobId: string;
  baseRevision: number;
  requestId: string;
  estimateRevision: number;
  packetDigest?: string;
  contractPaperSha256?: string;
  signedBy: string;
  signedOn: string;
};

import type { OriginalTemplateProofOptions } from '../documents/original-contract-template.ts';

export type InstalledContractTemplate = {
  templateId: string;
  title: string;
  version?: number;
  templateSha256?: string;
  pinDigest: string;
  templateByteLength: number;
  bodyParagraphs: number;
  tables: number;
  places: number;
  state: 'verified' | 'unverified' | 'unreadable';
  verificationScope: 'installed_pin';
  reason?: string;
};

export type KeepContractRequest = {
  jobId: string;
  baseRevision: number;
  requestId: string;
  estimateRevision: number;
  packetDigest: string;
  projectName?: string;
  templateId?: string;
  templateInputs?: Record<string, string>;
  cancellationNoticeApplies?: boolean;
  proofOptions?: OriginalTemplateProofOptions;
  renderedAgreementPdfBase64?: string;
  renderedAgreementBindingDigest?: string;
};

export type KeptContractResult = {
  revision: number;
  projectName: string;
  sha256: string;
  replayed: boolean;
};

type Change =
  | { kind: 'record'; signedBy: string; signedOn: string; file?: File; requestId?: string }
  | { kind: 'attach'; file: File }
  | { kind: 'void'; reason: string };

function refused(code: string, message: string): Outcome<never> {
  return { ok: false, code, message };
}

function fromAnswer(answer: { ok: false; error: { code: string; message: string } }): Outcome<never> {
  return refused(answer.error.code, answer.error.message);
}

export async function readContractTemplates(fetcher?: typeof fetch, hosted = false): Promise<Outcome<InstalledContractTemplate[]>> {
  const answer = await callDrawsOperation('documents.template_status', {}, fetcher);
  if (!answer.ok) return fromAnswer(answer);
  const result = answer.result as { templates?: unknown; revision?: number; previewTemplates?: unknown } | null;
  if (!hosted && typeof result?.revision === 'number') return { ok: true, value: [] };
  const inventory = hosted ? result?.previewTemplates : result?.templates;
  if (!Array.isArray(inventory)) {
    return refused('contract_templates_unreadable', 'Installed contract templates could not be read.');
  }
  const templates: InstalledContractTemplate[] = [];
  for (const item of inventory) {
    if (
      !item
      || typeof item !== 'object'
      || typeof (item as InstalledContractTemplate).templateId !== 'string'
      || typeof (item as InstalledContractTemplate).title !== 'string'
      || (hosted && (!Number.isSafeInteger(item.version) || item.version < 1))
      || ((item as InstalledContractTemplate).state !== 'verified'
        && (item as InstalledContractTemplate).state !== 'unverified'
        && (item as InstalledContractTemplate).state !== 'unreadable')
    ) {
      return refused('contract_templates_unreadable', 'Installed contract template status could not be read.');
    }
    const template = item as InstalledContractTemplate;
    // Hosted status keeps source and pin digests private. The custody version identifies the exact selected
    // source set, so it keys draft invalidation in place of the local listener's pin digest.
    templates.push(hosted ? { ...template, pinDigest: hostedTemplateSelectionKey(template.templateId, template.version!) } : template);
  }
  return { ok: true, value: templates };
}

/** Version-scoped selection key for a hosted template. It is never a digest and never leaves this browser tab. */
export function hostedTemplateSelectionKey(templateId: string, version: number) {
  return `hosted:${templateId}:v${version}`;
}

export async function readHostedWorkingTemplateCapability(fetcher = fetch): Promise<boolean> {
  try {
    const response = await fetcher('/api/operations', { cache: 'no-store' });
    if (!response.ok) return false;
    const body = await response.json() as { operations?: { name?: string; inputSchema?: unknown }[] };
    return body.operations?.some((operation) => operation.name === 'paper.contract') === true;
  } catch {
    return false;
  }
}

export async function readContractStanding(jobId: string, fetcher?: typeof fetch): Promise<Outcome<ContractStanding>> {
  const answer = await callDrawsOperation('contract.read', { jobId }, fetcher);
  if (!answer.ok) return fromAnswer(answer);
  const result = answer.result as ContractStanding | null;
  if (result?.jobId !== jobId || !Array.isArray(result.data?.signings)) {
    return refused('contract_unreadable', 'The contract record could not be read.');
  }
  return { ok: true, value: result };
}

/** Read the write base and the accepted paper together when Record signed is opened. */
export async function readRecordAcceptance(jobId: string, fetcher?: typeof fetch): Promise<Outcome<RecordAcceptance>> {
  const answer = await callDrawsOperation('estimate.lock_status', { jobId }, fetcher);
  if (!answer.ok) return fromAnswer(answer);
  const lock = answer.result as EstimateLockStatus | null;
  if (!lock?.locked || lock.drawRevision == null || lock.acceptedRevision == null) {
    return refused('estimate_not_accepted', 'Accept the estimate first.');
  }
  if (lock.billingHeld) {
    return refused('carried_billing_held', messageForCode('carried_billing_held'));
  }
  const { packet, acceptedRevision } = lock;
  if (packet && (packet.jobId !== jobId || packet.revision !== acceptedRevision)) {
    return refused('contract_unreadable', 'The accepted contract could not be read.');
  }
  const contractPaperSha256 = lock.contractPaper?.sha256 ?? undefined;
  const projectName = lock.contractProjectName ?? undefined;
  return { ok: true, value: {
    jobId, baseRevision: lock.drawRevision, acceptedRevision,
    packetDigest: packet?.digest ?? null, amountCents: packet?.contractorChargeCents,
    ...(contractPaperSha256 ? { contractPaperSha256 } : {}),
    ...(projectName ? { projectName } : {}),
  } };
}

export async function keepContractPaper(
  request: KeepContractRequest,
  fetcher?: typeof fetch,
): Promise<Outcome<KeptContractResult>> {
  const answer = await callDrawsOperation('contract.keep_paper', request, fetcher);
  if (!answer.ok) return fromAnswer(answer);
  const result = answer.result as {
    revision?: number;
    replayed?: boolean;
    data?: { projectName?: string; paper?: { sha256?: string } };
  } | null;
  if (
    !result ||
    !Number.isSafeInteger(result.revision) ||
    typeof result.data?.projectName !== 'string' ||
    typeof result.data.paper?.sha256 !== 'string'
  ) {
    return refused('contract_unreadable', 'The kept contract response could not be read.');
  }
  return {
    ok: true,
    value: {
      revision: result.revision!,
      projectName: result.data.projectName,
      sha256: result.data.paper.sha256,
      replayed: result.replayed === true,
    },
  };
}

async function prepareSignedCopy(file?: File): Promise<Outcome<SignedCopy>> {
  try {
    const chosen = await readChosenFile(file, 'signed-contract');
    if (typeof chosen === 'string') {
      const code = (['document_empty', 'document_too_large'] as const).find((item) => messageForCode(item) === chosen) ?? 'document_invalid';
      return refused(code, chosen);
    }
    if (!chosen) return { ok: true, value: {} };
    const { bytes, document: { fileName, mediaType } } = chosen;
    return { ok: true, value: { document: { fileName, mediaType }, documentBase64: bytesToBase64(bytes) } };
  } catch {
    return refused('document_unreadable', 'The selected file could not be read.');
  }
}

export async function prepareRecordSigned(
  { jobId, baseRevision, acceptedRevision, packetDigest, contractPaperSha256 }: RecordAcceptance,
  requestId: string,
  { signedBy, signedOn, file }: { signedBy: string; signedOn: string; file?: File },
): Promise<Outcome<RecordSignedRequest>> {
  const copy = await prepareSignedCopy(file);
  if (!copy.ok) return copy;
  return {
    ok: true,
    value: {
      jobId,
      baseRevision,
      requestId,
      estimateRevision: acceptedRevision,
      ...(packetDigest ? { packetDigest } : {}),
      ...(contractPaperSha256 ? { contractPaperSha256 } : {}),
      signedBy,
      signedOn,
      ...copy.value,
    },
  };
}

export async function sendRecordSigned(request: RecordSignedRequest, fetcher?: typeof fetch): Promise<Outcome<null>> {
  const answer = await callDrawsOperation('contract.record_signed', request, fetcher);
  return answer.ok ? { ok: true, value: null } : fromAnswer(answer);
}

export async function changeContract(standing: ContractStanding, change: Change, fetcher?: typeof fetch): Promise<Outcome<null>> {
  const { jobId, revision, data } = standing;
  if (revision === null || data.acceptedRevision === null) return refused('estimate_not_accepted', 'Accept the estimate first.');
  if (change.kind === 'record') {
    const prepared = await prepareRecordSigned({
      jobId, baseRevision: revision, acceptedRevision: data.acceptedRevision, packetDigest: data.packetDigest,
    }, change.requestId ?? crypto.randomUUID(), change);
    return prepared.ok ? sendRecordSigned(prepared.value, fetcher) : prepared;
  }
  const input = { jobId, baseRevision: revision, requestId: crypto.randomUUID() };
  if (change.kind === 'void') {
    const answer = await callDrawsOperation('contract.void_signing', { ...input, reason: change.reason }, fetcher);
    return answer.ok ? { ok: true, value: null } : fromAnswer(answer);
  }
  const copy = await prepareSignedCopy(change.file);
  if (!copy.ok) return copy;
  const answer = await callDrawsOperation('contract.attach_signed_copy', { ...input, ...copy.value }, fetcher);
  return answer.ok ? { ok: true, value: null } : fromAnswer(answer);
}

export async function readSignedCopy(jobId: string, signing: ContractSigning, fetcher?: typeof fetch) {
  const answer = await callDrawsOperation('contract.read_signed_copy', { jobId, signingId: signing.signingId }, fetcher);
  if (!answer.ok) return { ok: false as const, code: answer.error.code, message: answer.error.message };
  const result = answer.result as { jobId?: string; data?: { signingId?: string } } | null;
  const copy = result?.jobId === jobId && result.data?.signingId === signing.signingId && signing.document
    ? billDocumentFromReadAnswer(answer, sha256HexBytes, signing.document.sha256) : null;
  return copy ? { ok: true as const, value: copy }
    : { ok: false as const, code: 'document_digest_mismatch', message: 'The signed copy did not match the saved record.' };
}
