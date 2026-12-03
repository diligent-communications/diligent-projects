import {
  attachContractCopy, liveContractSigning, readContract, recordContractSigning, voidContractSigning,
  type ContractAcceptance,
} from '../src/draws/contract.ts';
import { DrawsError, type DrawBook } from '../src/draws/model.ts';
import {
  baseRevisionField, idPattern, jobIdField, readJobOrThrow, writeFields,
  type FieldSchema, type OperationContext, type OperationDefinition, type Workflow,
} from './catalog.ts';
import { decodeBillDocument, DrawsRefusal, readAcceptedEstimatePacket, revisionedWrite, storeBillBytes, type DrawsContext } from './draws-operations.ts';
import { drawsStoreFor, sha256Bytes, type DrawsRecord } from './draws-store.ts';
import { estimateLockState } from './estimate-lock.ts';

function acceptedEstimate(context: OperationContext, record: DrawsRecord | null, jobId: string): ContractAcceptance {
  const job = readJobOrThrow(context.store, jobId);
  const { acceptedRevision, locked } = estimateLockState(context.store, record, job);
  const frozen = readAcceptedEstimatePacket(record?.book ?? null, acceptedRevision);
  return { acceptedRevision, locked, packetDigest: frozen?.packet.digest ?? null };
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
  readOperation('contract.read', 'Read contract standing', 'Read the current contract status, accepted estimate revision, packet digest and signing history.', {},
    (record, acceptance) => readContract(record?.book ?? null, acceptance)),
  writeOperation('contract.record_signed', 'Record a contract signing', 'Record a customer’s signing of the latest accepted contract. A signed copy can be included now or attached later.', {
    signedBy: { type: 'string', description: 'Name of the customer who signed, up to 200 characters.' },
    signedOn: { type: 'string', description: 'Actual signing date (YYYY-MM-DD), today or earlier.' },
    estimateRevision: { type: 'integer', minimum: 1, description: 'Accepted estimate revision the customer signed. If omitted, use the latest acceptance.' },
    ...copyFields,
  }, ['signedBy', 'signedOn'], (book, acceptance, input, context, audit, today) => {
    const recorded = recordContractSigning(book, acceptance, {
      signedBy: input.signedBy as string, signedOn: input.signedOn as string, estimateRevision: input.estimateRevision as number | undefined,
    }, today(), audit);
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
];

export const contractWorkflow: Workflow = {
  name: 'contract', operations: contractOperations, defaultRefusalStatus: 422,
  refusals: {
    unknown_document: 404,
    estimate_not_accepted: 409,
    estimate_unlocked: 409,
    contract_already_signed: 409,
    estimate_revision_changed: 409,
    contract_not_signed: 409,
    contract_document_exists: 409,
    document_too_large: 413,
    document_write_unverified: 503,
    document_write_busy: 423,
  },
};
