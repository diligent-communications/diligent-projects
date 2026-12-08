import { Buffer } from 'node:buffer';
import {
  maxApprovedFormBytes, maxContractPinBytes, maxContractTemplateBytes,
} from '../src/documents/approved-source-limits.ts';
import { noticeToCustomerForm, type ApprovedForm } from '../src/documents/notice-form.ts';
import {
  originalContractPinSchema,
  originalTemplatePinDigest, templatePinClassCounts, validateOriginalTemplatePin, verifyOriginalTemplateDocx,
} from '../src/documents/original-contract-template.ts';
import { canonicalJson, type Actor } from '../src/jobs/revision.ts';
import { nodeDocxCodecs, verifyApprovedFormPage } from '../server/approved-source-codecs.ts';
import type { ApprovedSourceOperation } from '../server/approved-source-workflow.ts';
import { invalid, OperationFailure, requestHash } from '../server/catalog.ts';
import { hashBytes, isStorageId } from '../server/job-store-types.ts';
import type { ApprovedSource, ApprovedSourceVersion, SourceObject } from './approved-source-store.ts';
import { retryR2 } from './r2-retry.ts';
import type { R2BucketLike } from './types.ts';
import type { HostedWorkspaceStore } from './workspace-store.ts';

const mediaTypes = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pin: 'application/json',
  pdf: 'application/pdf',
} as const;
const sourceLimits = { docx: maxContractTemplateBytes, pin: maxContractPinBytes, pdf: maxApprovedFormBytes };
const encode = (value: string) => new TextEncoder().encode(value);

export type CustodyPolicy = {
  form: ApprovedForm;
  formScope: 'agency_registry' | 'synthetic_fixture';
  templates: readonly { templateId: string; sha256: string; pinDigest: string; reference: string }[];
};

// The production agency registry is independent of request input. Private DOCX approval intake is deferred.
const productionPolicy: CustodyPolicy = {
  form: noticeToCustomerForm, formScope: 'agency_registry', templates: [],
};

export type CustodyContext = {
  bucket: R2BucketLike;
  workspaceId: string;
  owner?: string;
  policy?: CustodyPolicy;
  contractPreviewAvailable?: boolean;
};

type ObjectRole = keyof typeof mediaTypes;
type StagedSource = { role: ObjectRole; bytes: Uint8Array; object: SourceObject };
type Verification = 'verified' | 'missing' | 'unverified' | 'unreadable';

function unverified(kind: ApprovedSource['kind'], reason: string) {
  return new OperationFailure(
    kind === 'template' ? 'contract_template_unverified' : 'approved_form_unverified',
    kind === 'template' ? 'The DOCX and pin could not be verified.' : 'The PDF could not be verified against the form registry.',
    { reason },
  );
}

function strictBytes(encoded: string, limit: number, kind: ApprovedSource['kind']) {
  if (!encoded.length || encoded.length > Math.ceil(limit / 3) * 4) throw unverified(kind, 'size');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > limit) throw unverified(kind, 'size');
  if (bytes.toString('base64') !== encoded) throw unverified(kind, 'encoding');
  return bytes;
}

function stage(role: ObjectRole, bytes: Uint8Array): StagedSource {
  return { role, bytes, object: { sha256: hashBytes(bytes), byteLength: bytes.byteLength, mediaType: mediaTypes[role] } };
}

function prepareTemplate(input: Record<string, unknown>) {
  const sourceId = input.templateId as string;
  const docx = stage('docx', strictBytes(input.docxBase64 as string, maxContractTemplateBytes, 'template'));
  // Count the raw JSON before normalization, including properties that the pin validator discards.
  let pinText: string;
  try {
    pinText = JSON.stringify(input.pin);
  } catch {
    throw unverified('template', 'pin_invalid');
  }
  if (encode(pinText).byteLength > maxContractPinBytes) throw unverified('template', 'pin_size');
  let suppliedPin;
  try {
    suppliedPin = validateOriginalTemplatePin(input.pin);
  } catch {
    throw unverified('template', 'pin_invalid');
  }
  if (suppliedPin.templateId !== undefined && suppliedPin.templateId !== sourceId) throw unverified('template', 'pin_identity');
  if (suppliedPin.templateByteLength !== undefined && suppliedPin.templateByteLength !== docx.object.byteLength) {
    throw unverified('template', 'byte_length');
  }
  const pin = { ...suppliedPin, schema: originalContractPinSchema, templateId: sourceId, templateByteLength: docx.object.byteLength };
  const pinObject = stage('pin', encode(canonicalJson(pin)));
  if (pinObject.object.byteLength > maxContractPinBytes) throw unverified('template', 'pin_size');
  return { sourceId, objects: [docx, pinObject], digest: docx.object.sha256, pinDigest: pinObject.object.sha256,
    verify(policy: CustodyPolicy): ApprovedSource {
      try {
        verifyOriginalTemplateDocx(docx.bytes, pin, nodeDocxCodecs);
      } catch {
        throw unverified('template', 'docx_pin_mismatch');
      }
      const tuple = policy.templates.find((entry) =>
        entry.templateId === sourceId && entry.sha256 === docx.object.sha256 && entry.pinDigest === pinObject.object.sha256,
      );
      if (!tuple) {
        throw new OperationFailure('approved_source_authorization_required', 'This DOCX and pin have no independent hosted approval.');
      }
      return {
        kind: 'template', sourceId, docx: docx.object, pin: pinObject.object, schema: pin.schema,
        bodyParagraphs: pin.bodyParagraphs, tables: pin.tables, places: pin.places, classCounts: templatePinClassCounts(pin),
        approval: { scope: 'synthetic_fixture', reference: tuple.reference },
      };
    },
  };
}

function formRegistryDigest(policy: CustodyPolicy) {
  return hashBytes(encode(canonicalJson({ form: policy.form, scope: policy.formScope })));
}

function prepareForm(input: Record<string, unknown>) {
  const sourceId = input.form as string;
  const pdf = stage('pdf', strictBytes(input.bytesBase64 as string, maxApprovedFormBytes, 'form'));
  return { sourceId, objects: [pdf], digest: pdf.object.sha256, pinDigest: undefined,
    verify(policy: CustodyPolicy): ApprovedSource {
      const { form, formScope } = policy;
      if (form.formNumber !== sourceId || form.sha256 !== pdf.object.sha256) throw unverified('form', 'registry_digest');
      try {
        verifyApprovedFormPage(form, pdf.bytes);
      } catch {
        throw unverified('form', 'shape');
      }
      return { kind: 'form', sourceId, pdf: pdf.object, formRevision: form.revision,
        approval: { scope: formScope, reference: form.sourceUrl, registryDigest: formRegistryDigest(policy) } };
    },
  };
}

function objectKey(workspaceId: string, role: ObjectRole, object: SourceObject) {
  if (!isStorageId(workspaceId) || !/^[0-9a-f]{64}$/.test(object.sha256) || object.mediaType !== mediaTypes[role]
    || !Number.isSafeInteger(object.byteLength) || object.byteLength <= 0 || object.byteLength > sourceLimits[role]) {
    throw new OperationFailure('approved_source_damaged', 'The approved source record failed verification.');
  }
  return `${workspaceId}/approved-sources/${role}/${object.sha256}`;
}

async function readStoredObject(context: CustodyContext, role: ObjectRole, expected: SourceObject): Promise<Uint8Array> {
  const key = objectKey(context.workspaceId, role, expected);
  let bytes: Uint8Array | null;
  try {
    bytes = await retryR2(async () => {
      const object = await context.bucket.get(key);
      if (!object || object.key !== key || object.size !== expected.byteLength
        || object.httpMetadata?.contentType !== expected.mediaType || object.customMetadata?.sha256 !== expected.sha256) {
        return null;
      }
      return new Uint8Array(await object.arrayBuffer());
    });
  } catch {
    throw new OperationFailure('approved_source_unavailable', 'The source could not be read from private storage.');
  }
  if (!bytes || bytes.byteLength !== expected.byteLength || hashBytes(bytes) !== expected.sha256) {
    throw new OperationFailure('approved_source_damaged', 'Private storage did not return the expected source.');
  }
  return bytes;
}

async function storedObjectState(context: CustodyContext, role: ObjectRole, expected: SourceObject): Promise<Verification> {
  try {
    await readStoredObject(context, role, expected);
    return 'verified';
  } catch (error) {
    return error instanceof OperationFailure && error.code === 'approved_source_damaged' ? 'unverified' : 'unreadable';
  }
}

export function selectContractSources(store: HostedWorkspaceStore, context: CustodyContext, templateId: string) {
  if (!context.owner) throw new OperationFailure('approved_source_authorization_required', 'Hosted Contract preview requires a verified owner.');
  if (store.workspaceId !== context.workspaceId || !isStorageId(context.workspaceId)) {
    throw new OperationFailure('approved_source_unavailable', 'Hosted Contract preview was routed to the wrong workspace.');
  }
  const policy = context.policy ?? productionPolicy;
  const custody = store.approvedSources;
  const template = custody.current('template', templateId)[0];
  if (template?.kind !== 'template') {
    throw new OperationFailure('contract_template_unavailable', 'The selected original contract template is missing.');
  }
  const tuple = policy.templates.find((entry) =>
    entry.templateId === template.sourceId && entry.sha256 === template.docx.sha256 && entry.pinDigest === template.pin.sha256,
  );
  if (template.sourceId !== templateId || !tuple || template.approval.scope !== 'synthetic_fixture'
    || template.approval.reference !== tuple.reference) {
    throw new OperationFailure('approved_source_authorization_required', 'The selected DOCX and pin have no current hosted approval.');
  }
  const form = custody.current('form', policy.form.formNumber)[0];
  if (form?.kind !== 'form') {
    throw new OperationFailure('approved_form_unverified', 'The approved Notice to Customer original is missing.');
  }
  if (form.sourceId !== policy.form.formNumber || form.formRevision !== policy.form.revision
    || form.pdf.sha256 !== policy.form.sha256 || form.approval.registryDigest !== formRegistryDigest(policy)
    || form.approval.scope !== policy.formScope || form.approval.reference !== policy.form.sourceUrl) {
    throw unverified('form', 'registry_digest');
  }
  return { template, form, registry: policy.form };
}

export async function readContractSources(context: CustodyContext, selected: ReturnType<typeof selectContractSources>) {
  const { template, form, registry } = selected;
  const docxBytes = await readStoredObject(context, 'docx', template.docx);
  const pinBytes = await readStoredObject(context, 'pin', template.pin);
  let pin;
  try {
    pin = validateOriginalTemplatePin(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pinBytes)));
    if (pin.templateId !== template.sourceId || pin.templateByteLength !== template.docx.byteLength
      || pin.templateSha256 !== template.docx.sha256 || originalTemplatePinDigest(pin) !== template.pin.sha256) {
      throw unverified('template', 'pin_identity');
    }
    verifyOriginalTemplateDocx(docxBytes, pin, nodeDocxCodecs);
  } catch {
    throw unverified('template', 'docx_pin_mismatch');
  }
  const formBytes = await readStoredObject(context, 'pdf', form.pdf);
  let noticePage;
  try {
    noticePage = verifyApprovedFormPage(registry, formBytes);
  } catch {
    throw unverified('form', 'shape');
  }
  return {
    installed: { templateId: template.sourceId, title: pin.title ?? template.sourceId, pin, pinDigest: template.pin.sha256, docxBytes },
    noticePage,
  };
}

async function stageObject(context: CustodyContext, { role, bytes, object }: StagedSource) {
  const key = objectKey(context.workspaceId, role, object);
  try {
    await retryR2(() => context.bucket.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' }, sha256: object.sha256,
      httpMetadata: { contentType: object.mediaType }, customMetadata: { sha256: object.sha256 },
    }));
  } catch {
    throw new OperationFailure('approved_source_unavailable', 'The source could not be saved to private storage. Retry the same request.');
  }
  const state = await storedObjectState(context, role, object);
  if (state === 'unreadable') throw new OperationFailure('approved_source_unavailable', 'The source could not be read back. Retry the same request.');
  if (state !== 'verified') throw new OperationFailure('approved_source_damaged', 'Private storage did not return the expected source.');
}

function templateView(record: ApprovedSourceVersion & { kind: 'template' }, state: Verification) {
  return {
    version: record.version, state, selected: true, loadedAt: record.at,
    templateByteLength: record.docx.byteLength, bodyParagraphs: record.bodyParagraphs,
    tables: record.tables, places: record.places, classCounts: record.classCounts,
    verificationScope: 'installed_pin', approvalScope: record.approval.scope,
  };
}

function formView(policy: CustodyPolicy, state: Verification, record?: ApprovedSourceVersion & { kind: 'form' }) {
  const { form } = policy;
  return {
    form: form.formNumber, title: form.title, publisher: form.publisher, revision: record?.formRevision ?? form.revision,
    registryRevision: form.revision,
    approvalScope: record?.approval.scope ?? policy.formScope, state, selected: Boolean(record),
    ...(record && { version: record.version, loadedAt: record.at }),
  };
}

function loadedFormView(policy: CustodyPolicy, record: ApprovedSourceVersion & { kind: 'form' }) {
  const { revision: formRevision, ...form } = formView(policy, 'verified', record);
  return { ...form, formRevision, state: { state: 'verified' } };
}

function staleBase(currentRevision: number): never {
  throw new OperationFailure('stale_base_revision', 'Approved sources changed. Reload their status before submitting a new request.', { currentRevision });
}

function reused(): never {
  throw new OperationFailure('request_id_reused', 'This request ID was already used with different input or attribution.');
}

export async function runApprovedSourceOperation(
  store: HostedWorkspaceStore, name: ApprovedSourceOperation, input: Record<string, unknown>,
  actor: Actor, context: CustodyContext, at: string,
) {
  const { owner, policy = productionPolicy } = context;
  if (!owner) throw new OperationFailure('approved_source_authorization_required', 'Hosted source custody requires a verified owner.');
  if (store.workspaceId !== context.workspaceId || !isStorageId(context.workspaceId)) {
    throw new OperationFailure('approved_source_unavailable', 'Hosted source custody was routed to the wrong workspace.');
  }
  const custody = store.approvedSources;
  const revision = custody.revision();
  const templateIntakeAvailable = policy.templates.length > 0;
  if (name === 'documents.template_status') {
    const templates = [];
    const previewTemplates = [];
    for (const record of custody.current('template')) {
      if (record.kind !== 'template') continue;
      const docxState = await storedObjectState(context, 'docx', record.docx);
      const state = docxState === 'verified' ? await storedObjectState(context, 'pin', record.pin) : docxState;
      const view = templateView(record, state);
      templates.push(view);
      if (context.contractPreviewAvailable && policy.templates.some((entry) =>
        entry.templateId === record.sourceId && entry.sha256 === record.docx.sha256
        && entry.pinDigest === record.pin.sha256 && entry.reference === record.approval.reference)) {
        previewTemplates.push({ ...view, templateId: record.sourceId, title: record.sourceId, pinDigest: record.pin.sha256 });
      }
    }
    return { revision, templates, templateIntakeAvailable, ...(context.contractPreviewAvailable ? { previewTemplates } : {}) };
  }
  if (name === 'documents.form_status') {
    const record = custody.current('form', policy.form.formNumber)[0];
    if (record?.kind !== 'form') return { revision, forms: [formView(policy, 'missing')] };
    const state = record.approval.registryDigest === formRegistryDigest(policy)
      ? await storedObjectState(context, 'pdf', record.pdf) : 'unverified';
    return { revision, forms: [formView(policy, state, record)] };
  }

  if (input.baseRevision === undefined) throw new OperationFailure('base_revision_required', 'Read approved source status and send its revision.');
  if (typeof input.requestId !== 'string') invalid('requestId', 'is required for hosted source custody');
  const { baseRevision, requestId } = input;
  const saved = custody.receipt(requestId);
  if (!saved && baseRevision !== revision) staleBase(revision);
  if (!saved && name === 'documents.load_contract_template' && !templateIntakeAvailable) {
    throw new OperationFailure('approved_source_authorization_required', 'Original contract template intake is unavailable.');
  }

  let prepared;
  try {
    prepared = name === 'documents.load_contract_template' ? prepareTemplate(input) : prepareForm(input);
  } catch (error) {
    if (saved && error instanceof OperationFailure) reused();
    throw error;
  }
  const hash = requestHash(name, { baseRevision, owner, workspaceId: context.workspaceId,
    sourceId: prepared.sourceId, digest: prepared.digest, pinDigest: prepared.pinDigest ?? null }, actor);
  function replay(receipt: NonNullable<typeof saved>) {
    if (receipt.hash !== hash) reused();
    return receipt.result;
  }
  if (saved) return replay(saved);
  const source = prepared.verify(policy);
  const current = custody.current(source.kind, source.sourceId)[0];
  if (!current && source.kind === 'template' && custody.current('template').length >= 8) {
    throw new OperationFailure('approved_source_inventory_full', 'This workspace already has eight original contract templates.');
  }
  for (const object of prepared.objects) await stageObject(context, object);

  return store.transaction(() => {
    const receipt = custody.receipt(requestId);
    if (receipt) return replay(receipt);
    const latest = custody.revision();
    if (store.workspaceId !== context.workspaceId || latest !== baseRevision) staleBase(latest);
    const { version: _version, actor: _actor, owner: _owner, at: _at, ...currentSource } = current ?? {};
    const unchanged = current && canonicalJson(source) === canonicalJson(currentSource);
    const record = unchanged ? current : { ...source, version: latest + 1, actor, owner, at };
    const result = {
      revision: record.version > latest ? record.version : latest,
      requestId, loaded: !unchanged,
      ...(record.kind === 'template' ? { template: templateView(record, 'verified') } : loadedFormView(policy, record)),
    };
    if (!unchanged) custody.append(record);
    custody.saveReceipt(requestId, { hash, result });
    return result;
  });
}
