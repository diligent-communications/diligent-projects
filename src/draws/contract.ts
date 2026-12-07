import type { KeptDrawPaper } from '../documents/paper.ts';
import { DrawsError, isBillingHeld, isWholeCents, maxBillDocumentBytes, type Actor, type BillDocument, type ContractSigning, type DrawBook } from './model.ts';

export type ContractStatus = 'not_accepted' | 'not_signed' | 'needs_signature' | 'signed_copy_pending' | 'signed_copy_attached';

export type ContractAcceptance = {
  acceptedRevision: number | null;
  packetDigest: string | null;
  locked: boolean;
  contractPaper?: KeptDrawPaper | null;
};

type SigningContext = { actor: Actor; now: string; requestId: string };
type SigningInput = {
  estimateRevision?: number;
  packetDigest?: string;
  contractPaperSha256?: string;
  signedBy: string;
  signedOn: string;
};

export function liveContractSigning(book: DrawBook | null, acceptance: ContractAcceptance) {
  return (book?.contract?.signings ?? []).find((signing) => {
    if (signing.void || acceptance.acceptedRevision === null) return false;
    if (acceptance.packetDigest !== null && signing.packetDigest !== null) return signing.packetDigest === acceptance.packetDigest;
    return signing.estimateRevision === acceptance.acceptedRevision;
  });
}

export function readContract(book: DrawBook | null, acceptance: ContractAcceptance) {
  const { acceptedRevision, packetDigest } = acceptance;
  const signings = book?.contract?.signings ?? [];
  const signing = liveContractSigning(book, acceptance);
  let status: ContractStatus;
  if (acceptedRevision === null) status = 'not_accepted';
  else if (signing) status = signing.document ? 'signed_copy_attached' : 'signed_copy_pending';
  else status = signings.some((item) => !item.void) ? 'needs_signature' : 'not_signed';
  const billingHold = book && isBillingHeld(book) ? book.transfer!.billingHold! : undefined;
  return {
    status, acceptedRevision, packetDigest, signings,
    ...(billingHold ? { billingHeld: true as const, billingHold } : {}),
  };
}

/** Ready for use when issuing is gated. Old books without an accepted revision can still issue. */
export function contractOpensBilling(book: DrawBook, acceptance: ContractAcceptance) {
  return acceptance.acceptedRevision === null || liveContractSigning(book, acceptance) !== undefined;
}

export function recordContractSigning(book: DrawBook, acceptance: ContractAcceptance, input: SigningInput, today: string, context: SigningContext) {
  if (isBillingHeld(book)) throw new DrawsError('carried_billing_held');
  const { acceptedRevision, packetDigest, locked, contractPaper } = acceptance;
  if (acceptedRevision === null) throw new DrawsError('estimate_not_accepted');
  if (!locked) throw new DrawsError('estimate_unlocked');
  if (input.estimateRevision !== undefined && input.estimateRevision !== acceptedRevision) {
    throw new DrawsError('estimate_revision_changed', { acceptedRevision });
  }
  if (input.packetDigest !== undefined && input.packetDigest !== packetDigest) {
    throw new DrawsError('estimate_revision_changed', { acceptedRevision, packetDigest });
  }
  if (input.contractPaperSha256 !== undefined && contractPaper?.sha256 !== input.contractPaperSha256) {
    throw new DrawsError('estimate_revision_changed', {
      acceptedRevision,
      packetDigest,
      contractPaperSha256: contractPaper?.sha256 ?? null,
    });
  }
  if (liveContractSigning(book, acceptance)) throw new DrawsError('contract_already_signed');
  const { signedBy, signedOn } = input;
  if (!signedBy.trim() || signedBy.length > 200) throw new DrawsError('signer_name_required');
  const date = new Date(`${signedOn}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(signedOn) || !Number.isFinite(date.valueOf()) ||
      date.toISOString().slice(0, 10) !== signedOn || signedOn > today) {
    throw new DrawsError('signed_date_invalid', { signedOn });
  }
  const signing: ContractSigning = {
    signingId: context.requestId, estimateRevision: acceptedRevision, packetDigest,
    ...(contractPaper ? { contractPaper } : {}),
    signedBy: signedBy.trim(), signedOn, recordedAt: context.now, actor: context.actor,
    requestId: context.requestId, document: null, void: null,
  };
  return { book: { ...book, contract: { signings: [...(book.contract?.signings ?? []), signing] } }, signing };
}

function replaceSigning(book: DrawBook, signing: ContractSigning) {
  return { book: { ...book, contract: { signings: (book.contract?.signings ?? []).map((item) => item.signingId === signing.signingId ? signing : item) } }, signing };
}

export function attachContractCopy(book: DrawBook, acceptance: ContractAcceptance, document: BillDocument) {
  if (isBillingHeld(book)) throw new DrawsError('carried_billing_held');
  const signing = liveContractSigning(book, acceptance);
  if (!signing) throw new DrawsError('contract_not_signed');
  if (signing.document) throw new DrawsError('contract_document_exists', { signingId: signing.signingId });
  return replaceSigning(book, { ...signing, document: checkedContractDocument(document) });
}

export function checkedContractDocument(document: BillDocument): BillDocument {
  const { fileName, mediaType, byteLength, sha256 } = document;
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 255) throw new DrawsError('document_invalid', { field: 'fileName' });
  if (typeof mediaType !== 'string' || !mediaType.trim() || mediaType.length > 120) throw new DrawsError('document_invalid', { field: 'mediaType' });
  if (!isWholeCents(byteLength)) throw new DrawsError('document_invalid', { field: 'byteLength' });
  if (byteLength === 0) throw new DrawsError('document_empty');
  if (byteLength > maxBillDocumentBytes) throw new DrawsError('document_too_large');
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new DrawsError('document_digest_invalid');
  return { ...document, fileName: fileName.trim(), mediaType: mediaType.trim() };
}

export function voidContractSigning(book: DrawBook, acceptance: ContractAcceptance, reason: string, context: SigningContext) {
  const signing = liveContractSigning(book, acceptance);
  if (!signing) throw new DrawsError('contract_not_signed');
  if (!reason.trim() || reason.length > 300) throw new DrawsError('void_reason_required');
  return replaceSigning(book, { ...signing, void: { voidedAt: context.now, actor: context.actor, requestId: context.requestId, reason: reason.trim() } });
}
