import { billDocumentFromReadAnswer, bytesToBase64 } from '../draws/client.ts';
import type { ContractStatus } from '../draws/contract.ts';
import { readChosenFile } from '../draws/draws-documents.ts';
import { callDrawsOperation } from '../draws/http-transport.ts';
import { messageForCode, type ContractSigning } from '../draws/model.ts';
import { sha256HexBytes } from '../draws/packet.ts';

export type ContractStanding = {
  jobId: string;
  revision: number | null;
  data: {
    status: ContractStatus;
    acceptedRevision: number | null;
    packetDigest: string | null;
    signings: ContractSigning[];
  };
};

type Outcome<T> = { ok: true; value: T } | { ok: false; code: string; message: string };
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

export async function readContractStanding(jobId: string, fetcher?: typeof fetch): Promise<Outcome<ContractStanding>> {
  const answer = await callDrawsOperation('contract.read', { jobId }, fetcher);
  if (!answer.ok) return fromAnswer(answer);
  const result = answer.result as ContractStanding | null;
  if (result?.jobId !== jobId || !Array.isArray(result.data?.signings)) {
    return refused('contract_unreadable', 'The contract record could not be read.');
  }
  return { ok: true, value: result };
}

export async function changeContract(standing: ContractStanding, change: Change, fetcher?: typeof fetch): Promise<Outcome<null>> {
  const { jobId, revision, data } = standing;
  if (revision === null || data.acceptedRevision === null) return refused('estimate_not_accepted', 'Accept the estimate first.');
  const requestId = change.kind === 'record' && change.requestId ? change.requestId : crypto.randomUUID();
  const input = { jobId, baseRevision: revision, requestId };
  if (change.kind === 'void') {
    const answer = await callDrawsOperation('contract.void_signing', { ...input, reason: change.reason }, fetcher);
    return answer.ok ? { ok: true, value: null } : fromAnswer(answer);
  }

  let attachment = {};
  if (change.file) {
    try {
      const chosen = await readChosenFile(change.file, 'signed-contract');
      if (typeof chosen === 'string') {
        const code = (['document_empty', 'document_too_large'] as const).find((item) => messageForCode(item) === chosen) ?? 'document_invalid';
        return refused(code, chosen);
      }
      if (chosen) {
        const { bytes, document: { fileName, mediaType } } = chosen;
        attachment = { document: { fileName, mediaType }, documentBase64: bytesToBase64(bytes) };
      }
    } catch {
      return refused('document_unreadable', 'The selected file could not be read.');
    }
  }
  const answer = change.kind === 'record'
    ? await callDrawsOperation('contract.record_signed', {
      ...input, ...attachment, estimateRevision: data.acceptedRevision, signedBy: change.signedBy, signedOn: change.signedOn,
    }, fetcher)
    : await callDrawsOperation('contract.attach_signed_copy', { ...input, ...attachment }, fetcher);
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
