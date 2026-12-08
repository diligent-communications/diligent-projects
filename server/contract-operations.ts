import {
  attachContractCopy, liveContractSigning, readContract, recordContractSigning, voidContractSigning,
  type ContractAcceptance,
} from '../src/draws/contract.ts';
import { DrawsError, isBillingHeld, messageForCode, type DrawBook } from '../src/draws/model.ts';
import { ownerContractAmounts } from '../src/draws/owner-items.ts';
import {
  baseRevisionField, idPattern, jobIdField, OperationFailure, readJobOrThrow, writeFields,
  type FieldSchema, type OperationContext, type OperationDefinition, type Workflow,
} from './catalog.ts';
import { decodeBillDocument, DrawsRefusal, readAcceptedEstimatePacket, revisionedWrite, storeBillBytes, type DrawsContext } from './draws-operations.ts';
import { drawsStoreFor, ownValue, sha256Bytes, type DrawsRecord } from './draws-store.ts';
import { estimateLockState } from './estimate-lock.ts';
import { contractTemplateIdPattern, maxRenderedAgreementPdfBytes } from './contract-template-store.ts';
import { finishProposalPaper, keepContractPaper, parseProofOptions, parseTemplateInputs, verifyKeptContractPaper } from './paper-operations.ts';

function acceptedEstimate(context: OperationContext, record: DrawsRecord | null, jobId: string): ContractAcceptance {
  const job = readJobOrThrow(context.store, jobId);
  const { acceptedRevision, locked } = estimateLockState(context.store, record, job);
  const frozen = readAcceptedEstimatePacket(record?.book ?? null, acceptedRevision);
  return {
    acceptedRevision,
    locked,
    packetDigest: frozen?.packet.digest ?? null,
    contractPaper: frozen?.contractPaper ?? null,
  };
}

function readOperation(
  name: string, title: string, description: string, fields: Record<string, FieldSchema>,
  read: (record: DrawsRecord | null, acceptance: ContractAcceptance, context: OperationContext, input: Record<string, unknown>) => unknown,
): OperationDefinition {
  return {
    name, tool: name.replace('.', '_'), title, description, access: 'read', revisioned: false, idempotent: true,
    destructive: false, subject: 'Draw book', app: 'Agents only for now', appRoutes: [],
    input: { properties: { jobId: jobIdField, ...fields }, required: ['jobId'] },
    run(context, input) {
      const jobId = input.jobId as string;
      const record = drawsStoreFor(context.store).read(jobId);
      return { jobId, revision: record?.revision ?? null, data: read(record, acceptedEstimate(context, record, jobId), context, input) };
    },
  };
}

const copyFields = {
  documentBase64: { type: 'string', description: 'Signed copy bytes in base64, from 1 byte to 8 MB.' },
  document: { type: 'object', description: 'The signed copy details: { fileName, mediaType }. Size and digest come from its bytes.' },
} satisfies Record<string, FieldSchema>;

function attachCopy(book: DrawBook, acceptance: ContractAcceptance, context: DrawsContext, input: Record<string, unknown>) {
  if (isBillingHeld(book)) throw new DrawsError('carried_billing_held');
  const metadata = input.document as Record<string, unknown> | undefined;
  if (input.documentBase64 === undefined || !metadata || Object.keys(metadata).some((key) => key !== 'fileName' && key !== 'mediaType')) {
    throw new DrawsError('document_invalid');
  }
  const bytes = decodeBillDocument(input.documentBase64 as string);
  const result = attachContractCopy(book, acceptance, {
    fileName: metadata.fileName as string, mediaType: metadata.mediaType as string, byteLength: bytes.byteLength, sha256: sha256Bytes(bytes),
  });
  storeBillBytes(context, book.jobId, bytes);
  return result;
}

type Change = (
  book: DrawBook, acceptance: ContractAcceptance, input: Record<string, unknown>, context: DrawsContext,
  audit: { actor: OperationContext['actor']; now: string; requestId: string }, today: () => string,
) => ReturnType<typeof recordContractSigning>;

function writeOperation(
  name: string, title: string, description: string, fields: Record<string, FieldSchema>, required: string[],
  change: Change, destructive = false,
): OperationDefinition {
  const baseRevision = baseRevisionField('Saved Draw book revision from contract.read or draws.get_book.');
  return {
    name, tool: name.replace('.', '_'), title, description, access: 'write', revisioned: true, idempotent: true,
    destructive, subject: 'Draw book', app: 'Agents only for now', appRoutes: [],
    input: { properties: writeFields(baseRevision, fields), required: ['jobId', 'baseRevision', 'requestId', ...required] },
    run(context, input) {
      const now = context.now();
      const draws: DrawsContext = { store: drawsStoreFor(context.store), actor: context.actor, now: () => now };
      const jobId = input.jobId as string;
      return revisionedWrite(context.store, draws, name, input, (book) => {
        const acceptance = acceptedEstimate(context, draws.store.read(jobId), jobId);
        const audit = { actor: context.actor, now, requestId: input.requestId as string };
        const next = change(book, acceptance, input, draws, audit, context.today);
        return { book: next.book, data: { signing: next.signing } };
      });
    },
  };
}

export const contractOperations: readonly OperationDefinition[] = [
  readOperation('contract.read', 'Read contract standing', 'Read the current contract status, accepted estimate revision, packet digest and signing history. On a job whose carried billing is held, billingHeld is true and billingHold explains the hold.', {},
    (record, acceptance) => ({ ...readContract(record?.book ?? null, acceptance),
      ...(record?.book.ownerItemAdjustments?.length ? { ownerContract: ownerContractAmounts(record.book) } : {}) })),
  writeOperation('contract.record_signed', 'Record a contract signing', 'Record a customer’s signing of the latest accepted contract. Optionally bind exact packetDigest and contractPaperSha256 so a stale or damaged candidate cannot sign a different paper. A signed copy can be included now or attached later. Refused with carried_billing_held when carried billing is held.', {
    signedBy: { type: 'string', description: 'Name of the customer who signed, up to 200 characters.' },
    signedOn: { type: 'string', description: 'Actual signing date (YYYY-MM-DD), today or earlier.' },
    estimateRevision: { type: 'integer', minimum: 1, description: 'Accepted estimate revision the customer signed. If omitted, use the latest acceptance.' },
    packetDigest: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Optional SHA-256 digest of the accepted estimate packet being signed. Refused with estimate_revision_changed if the current acceptance differs.' },
    contractPaperSha256: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Optional SHA-256 of the kept composed contract PDF being signed. Verified against the current acceptance and stored bytes before recording.' },
    ...copyFields,
  }, ['signedBy', 'signedOn'], (book, acceptance, input, context, audit, today) => {
    const recorded = recordContractSigning(book, acceptance, {
      signedBy: input.signedBy as string,
      signedOn: input.signedOn as string,
      estimateRevision: input.estimateRevision as number | undefined,
      packetDigest: input.packetDigest as string | undefined,
      contractPaperSha256: input.contractPaperSha256 as string | undefined,
    }, today(), audit);
    const frozen = readAcceptedEstimatePacket(book, acceptance.acceptedRevision);
    if (frozen && (frozen.contractPaper !== undefined || frozen.contractLayout !== undefined)) {
      verifyKeptContractPaper(context.store.directory, book.jobId, frozen);
    }
    return input.documentBase64 === undefined && input.document === undefined ? recorded : attachCopy(recorded.book, acceptance, context, input);
  }),
  writeOperation('contract.attach_signed_copy', 'Attach a signed contract copy', 'Attach the first copy to the current signing.', copyFields, ['documentBase64', 'document'],
    (book, acceptance, input, context) => attachCopy(book, acceptance, context, input)),
  readOperation('contract.read_signed_copy', 'Read a signed contract copy', 'Read the signed copy and its bytes (base64), checked against its SHA-256.', {
    signingId: { type: 'string', pattern: idPattern, description: 'Signing ID. If omitted, use the live signing for the latest acceptance. An explicit ID can read a historical or voided copy.' },
  }, (record, acceptance, context, input) => {
    const jobId = input.jobId as string;
    const signingId = input.signingId;
    const signing = signingId === undefined
      ? liveContractSigning(record?.book ?? null, acceptance)
      : record?.book.contract?.signings.find((item) => item.signingId === signingId);
    const document = signing?.document;
    const bytes = document && drawsStoreFor(context.store).readBillDocument(jobId, document.sha256);
    if (!bytes || !signing || !document) throw new DrawsRefusal('unknown_document', 'That signed contract copy is not stored.');
    if (bytes.byteLength !== document.byteLength) throw new DrawsRefusal('store_damaged');
    return { signingId: signing.signingId, document, sha256: document.sha256, bytesBase64: Buffer.from(bytes).toString('base64') };
  }),
  writeOperation('contract.void_signing', 'Void a contract signing', 'Void the current signing with a reason. Keep its record and signed copy for history.', {
    reason: { type: 'string', description: 'Reason for voiding the signing, up to 300 characters.' },
  }, ['reason'], (book, acceptance, input, _context, audit) => voidContractSigning(book, acceptance, input.reason as string, audit), true),
  {
    name: 'contract.keep_paper',
    tool: 'contract_keep_paper',
    title: 'Keep a verified contract PDF',
    description: 'Compose, verify, and keep the immutable contract PDF (contract-composed v1) for the current locked estimate acceptance, bound by accepted revision, packet digest, and its kept proposal PDF. Refuses missing or sample setup, carried_billing_held when carried billing is held, stale revisions, or duplicate keeps; replays the exact receipt by requestId.',
    access: 'write',
    revisioned: true,
    idempotent: true,
    destructive: false,
    subject: 'Draw book',
    app: 'Preview → Contract → Keep contract',
    appRoutes: [],
    input: {
      properties: writeFields(
        baseRevisionField('Saved Draw book revision from contract.read or draws.get_book.'),
        {
          estimateRevision: { type: 'integer', minimum: 1, description: 'Current locked accepted estimate revision to bind and keep.' },
          packetDigest: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'SHA-256 digest of the current locked accepted estimate packet.' },
          projectName: { type: 'string', maxLength: 200, description: 'Optional project name frozen on the kept contract. Defaults to the accepted site label when omitted or blank.' },
          additionalOwnerName: { type: 'string', maxLength: 200, description: 'Optional additional owner name printed on the signature block.' },
          includeAdditionalOwner: { type: 'boolean', description: 'Whether to print the optional additional owner signature line (defaults to true).' },
          templateId: { type: 'string', pattern: contractTemplateIdPattern.source, description: 'Optional installed original contract template ID. Omit to keep the standard composed contract.' },
          templateInputs: { type: 'object', description: 'Operator-confirmed explicit_input entries keyed by pin field key (for original-template keep).' },
          cancellationNoticeApplies: { type: 'boolean', description: 'Operator confirmation on whether a statutory cancellation notice applies to this signing (must be false while no form is held).' },
          proofOptions: { type: 'object', description: 'Optional proof-stage presentation choices: unusedRowMode, zeroAllowanceMode, signingBlankMode.' },
          renderedAgreementPdfBase64: { type: 'string', maxLength: Math.ceil(maxRenderedAgreementPdfBytes / 3) * 4, description: 'Optional base64 US Letter PDF. Manually supplied PDFs remain unverified working previews and are refused on Keep until trusted PDF correspondence is available.' },
          renderedAgreementBindingDigest: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Server-owned bindingDigest for the exact approval revision, template pin, filled DOCX, resolved inputs, and notice/attachment options.' },
        },
      ),
      required: ['jobId', 'baseRevision', 'requestId', 'estimateRevision', 'packetDigest'],
      additionalProperties: false,
    },
    run(context, input) {
      const now = context.now();
      const draws: DrawsContext = { store: drawsStoreFor(context.store), actor: context.actor, now: () => now };
      const jobId = input.jobId as string;
      const requestId = input.requestId as string;
      const existing = draws.store.read(jobId);
      if (existing && !isBillingHeld(existing.book) && !ownValue(existing.journal, requestId) && existing.revision === input.baseRevision) {
        const target = existing.book.acceptedPackets?.slice().reverse().find((item) => item.estimateRevision === input.estimateRevision);
        const alreadySigned = target && liveContractSigning(existing.book, {
          acceptedRevision: target.estimateRevision,
          packetDigest: target.packet.digest,
          locked: true,
        });
        if (target?.proposalPaperStaged && !alreadySigned) finishProposalPaper(draws.store, jobId, target);
      }
      return revisionedWrite(context.store, draws, 'contract.keep_paper', input, (book) => {
        if (isBillingHeld(book)) {
          throw new DrawsRefusal('carried_billing_held', messageForCode('carried_billing_held'), { jobId });
        }
        const job = readJobOrThrow(context.store, jobId);
        const lock = estimateLockState(context.store, draws.store.read(jobId), job);
        if (!lock.locked) {
          throw new DrawsRefusal('estimate_unlocked', 'Accept and lock the estimate before keeping the contract PDF.');
        }
        if (lock.acceptedRevision === null) {
          throw new OperationFailure('accepted_revision_unavailable', 'The accepted estimate revision is unavailable.', { jobId });
        }
        const requestedRevision = input.estimateRevision as number;
        const requestedDigest = input.packetDigest as string;
        if (requestedRevision !== lock.acceptedRevision) {
          throw new DrawsRefusal(
            'estimate_revision_changed',
            `The current locked acceptance is revision ${lock.acceptedRevision}, not ${requestedRevision}. Reload and try again.`,
            { acceptedRevision: lock.acceptedRevision, estimateRevision: requestedRevision },
          );
        }
        const entry = readAcceptedEstimatePacket(book, lock.acceptedRevision);
        if (!entry) {
          throw new OperationFailure(
            'proposal_missing',
            'This accepted estimate has no frozen acceptance packet or kept proposal PDF to compose into a contract.',
            { jobId, revision: lock.acceptedRevision },
          );
        }
        if (entry.packet.digest !== requestedDigest) {
          throw new DrawsRefusal(
            'estimate_revision_changed',
            'The current locked acceptance packet changed. Reload the acceptance before keeping the contract PDF.',
            { acceptedRevision: lock.acceptedRevision, packetDigest: entry.packet.digest, requestedPacketDigest: requestedDigest },
          );
        }
        if (entry.contractPaper !== undefined || entry.contractLayout !== undefined) {
          throw new OperationFailure(
            'contract_paper_exists',
            'This accepted estimate already has a kept contract PDF. Its first kept copy is immutable.',
            {
              jobId,
              estimateRevision: entry.estimateRevision,
              packetDigest: entry.packet.digest,
              sha256: entry.contractPaper?.sha256 ?? null,
            },
          );
        }
        const liveSigning = liveContractSigning(book, {
          acceptedRevision: entry.estimateRevision,
          packetDigest: entry.packet.digest,
          locked: true,
        });
        if (liveSigning) {
          throw new DrawsRefusal(
            'contract_already_signed',
            'This accepted estimate already has a live signing without a kept contract PDF. Void that signing before keeping a new contract PDF.',
            {
              jobId,
              estimateRevision: entry.estimateRevision,
              packetDigest: entry.packet.digest,
              signingId: liveSigning.signingId,
            },
          );
        }

        const parsedInputs = parseTemplateInputs(input.templateInputs);
        const parsedProof = parseProofOptions(input.proofOptions);
        const kept = keepContractPaper(context.store, jobId, entry, now, {
          ...(input.projectName !== undefined ? { projectName: input.projectName as string } : {}),
          ...(input.additionalOwnerName !== undefined ? { additionalOwnerName: input.additionalOwnerName as string } : {}),
          ...(input.includeAdditionalOwner !== undefined ? { includeAdditionalOwner: input.includeAdditionalOwner as boolean } : {}),
          ...(input.templateId !== undefined ? { templateId: input.templateId as string } : {}),
          ...(parsedInputs !== undefined ? { templateInputs: parsedInputs } : {}),
          ...(input.cancellationNoticeApplies !== undefined ? { cancellationNoticeApplies: input.cancellationNoticeApplies as boolean } : {}),
          ...(parsedProof !== undefined ? { proofOptions: parsedProof } : {}),
          ...(input.renderedAgreementPdfBase64 !== undefined ? { renderedAgreementPdfBase64: input.renderedAgreementPdfBase64 as string } : {}),
          ...(input.renderedAgreementBindingDigest !== undefined ? { renderedAgreementBindingDigest: input.renderedAgreementBindingDigest as string } : {}),
          today: context.today(),
        });

        const entries = book.acceptedPackets ?? [];
        let targetIndex = -1;
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const candidate = entries[i]!;
          if (
            candidate.estimateRevision === entry.estimateRevision
            && candidate.acceptedAt === entry.acceptedAt
            && candidate.packet.digest === entry.packet.digest
          ) {
            targetIndex = i;
            break;
          }
        }
        if (targetIndex === -1) {
          throw new OperationFailure('paper_file_damaged', 'The accepted estimate entry disappeared before commit.', {
            jobId,
            revision: entry.estimateRevision,
          });
        }
        const updatedEntries = entries.map((item, index) => (index === targetIndex
          ? {
              ...item,
              contractPaper: kept.reference,
              contractLayout: 1 as const,
              contractProposalPaper: kept.proposalPaper,
              contractProjectName: kept.projectName,
              contractKeptAt: now,
            }
          : item));
        const nextBook: DrawBook = { ...book, acceptedPackets: updatedEntries };
        return {
          book: nextBook,
          data: {
            estimateRevision: entry.estimateRevision,
            packetDigest: entry.packet.digest,
            proposalSha256: kept.proposalPaper.sha256,
            keptAt: now,
            projectName: kept.projectName,
            paper: kept.reference,
            fileName: kept.fileName,
            byteLength: kept.byteLength,
            layout: kept.layout,
          },
        };
      });
    },
  },
];

export const contractWorkflow: Workflow = {
  name: 'contract', operations: contractOperations, defaultRefusalStatus: 422,
  refusals: {
    unknown_document: 404,
    contract_template_unavailable: 404,
    contract_template_unverified: 422,
    rendered_agreement_pdf_required: 422,
    rendered_agreement_pdf_invalid: 422,
    rendered_agreement_pdf_stale: 409,
    rendered_agreement_pdf_unverified: 422,
    cost_plus_cap_unsupported: 422,
    contingency_not_supported_in_template: 422,
    tax_rate_missing: 422,
    reconciliation_mismatch: 422,
    sov_reconciliation_mismatch: 422,
    allowance_reconciliation_mismatch: 422,
    template_pin_invalid: 422,
    template_digest_mismatch: 422,
    template_structure_mismatch: 422,
    template_token_not_found: 422,
    template_docx_invalid: 422,
    template_fill_incomplete: 422,
    template_text_unsupported: 422,
    notice_form_unavailable: 409,
    estimate_not_accepted: 409,
    estimate_unlocked: 409,
    accepted_revision_unavailable: 409,
    contract_already_signed: 409,
    contract_paper_exists: 409,
    proposal_missing: 409,
    estimate_revision_changed: 409,
    contract_not_signed: 409,
    contract_document_exists: 409,
    document_too_large: 413,
    paper_file_damaged: 500,
    logo_digest_mismatch: 500,
    paper_render_failed: 500,
    paper_not_saved: 503,
    document_write_unverified: 503,
    document_write_busy: 423,
    draws_save_busy: 423,
  },
};
