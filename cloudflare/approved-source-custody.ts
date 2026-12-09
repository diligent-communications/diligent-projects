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
import type { ApprovedSource, ApprovedSourceVersion, FormSource, SourceObject, TemplateSource } from './approved-source-store.ts';
import {
  grantIdentity, intakeOpen, noticeDescriptorFingerprint, renderOpen, type PrivateSourceApproval,
} from './private-source-approval.ts';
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
  /**
   * The protected private approval for this workspace, resolved again at every check. When one is installed
   * (even an unusable one), it alone governs custody and preview, and a synthetic `policy` is ignored.
   */
  privateApproval?: () => PrivateSourceApproval;
  /** Current time for intake and render windows; read again inside the final commit. */
  clock?: () => number;
};

const loadTemplateOperation = 'documents.load_contract_template';
const loadFormOperation = 'documents.load_form';

function installedApproval(context: CustodyContext): Exclude<PrivateSourceApproval, { mode: 'off' }> | null {
  const approval = context.privateApproval?.() ?? { mode: 'off' as const };
  return approval.mode === 'off' ? null : approval;
}

const clockOf = (context: CustodyContext) => (context.clock ?? Date.now)();

function privateRefusal(message: string): never {
  throw new OperationFailure('approved_source_authorization_required', message);
}

type TemplateTuple = { sourceId: string; sha256: string; pinDigest: string };

/**
 * One source of approval: the synthetic test policy, the code-owned agency registry, or the protected private
 * approval. Each decides which uploads it approves and which saved records it still recognises.
 */
type Authority = {
  approvalId: string | null;
  templateIntake: boolean;
  formIntake: boolean;
  formRegistry: ApprovedForm;
  approveTemplate(tuple: TemplateTuple): TemplateSource['approval'] | undefined;
  approveForm(sha256: string): FormSource['approval'];
  templateQualifies(record: TemplateSource): boolean;
  formQualifies(record: FormSource): boolean;
};

function legacyAuthority(policy: CustodyPolicy): Authority {
  const tupleFor = (tuple: TemplateTuple) => policy.templates.find((entry) =>
    entry.templateId === tuple.sourceId && entry.sha256 === tuple.sha256 && entry.pinDigest === tuple.pinDigest);
  const registryDigest = formRegistryDigest(policy);
  return {
    approvalId: null,
    templateIntake: policy.templates.length > 0,
    formIntake: true,
    formRegistry: policy.form,
    approveTemplate(tuple) {
      const entry = tupleFor(tuple);
      return entry && { scope: 'synthetic_fixture', reference: entry.reference };
    },
    approveForm(sha256) {
      if (policy.form.sha256 !== sha256) throw unverified('form', 'registry_digest');
      return { scope: policy.formScope, reference: policy.form.sourceUrl, registryDigest };
    },
    templateQualifies(record) {
      const entry = tupleFor({ sourceId: record.sourceId, sha256: record.docx.sha256, pinDigest: record.pin.sha256 });
      return Boolean(entry && record.approval.scope === 'synthetic_fixture' && record.approval.reference === entry.reference);
    },
    formQualifies(record) {
      const { approval } = record;
      return approval.scope !== 'private_approval' && record.sourceId === policy.form.formNumber
        && record.formRevision === policy.form.revision && record.pdf.sha256 === policy.form.sha256
        && approval.registryDigest === registryDigest && approval.scope === policy.formScope
        && approval.reference === policy.form.sourceUrl;
    },
  };
}

function privateAuthority(approval: Exclude<PrivateSourceApproval, { mode: 'off' }>, owner: string | undefined, nowMs: number): Authority {
  const active = approval.mode === 'active' ? approval : null;
  const descriptor = noticeDescriptorFingerprint();
  return {
    approvalId: active?.grant.approvalId ?? null,
    templateIntake: intakeOpen(approval, loadTemplateOperation, owner, nowMs),
    formIntake: intakeOpen(approval, loadFormOperation, owner, nowMs),
    formRegistry: active?.registry ?? noticeToCustomerForm,
    approveTemplate(tuple) {
      const agreement = active?.grant.agreement;
      return agreement && agreement.templateId === tuple.sourceId && agreement.docxSha256 === tuple.sha256
        && agreement.pinDigest === tuple.pinDigest
        ? { scope: 'private_approval', approvalId: active.grant.approvalId, edition: agreement.edition } : undefined;
    },
    approveForm(sha256) {
      if (!active || active.grant.notice.pdfSha256 !== sha256) privateRefusal('This PDF has no independent hosted approval.');
      return { scope: 'private_approval', approvalId: active.grant.approvalId, edition: active.grant.notice.edition, descriptor };
    },
    templateQualifies(record) {
      const agreement = active?.grant.agreement;
      return Boolean(agreement && record.approval.scope === 'private_approval'
        && record.approval.approvalId === active.grant.approvalId && record.approval.edition === agreement.edition
        && record.sourceId === agreement.templateId && record.docx.sha256 === agreement.docxSha256
        && record.pin.sha256 === agreement.pinDigest);
    },
    formQualifies(record) {
      if (!active) return false;
      const { approval: provenance } = record;
      return provenance.scope === 'private_approval' && provenance.approvalId === active.grant.approvalId
        && provenance.edition === active.grant.notice.edition && provenance.descriptor === descriptor
        && record.sourceId === active.registry.formNumber && record.formRevision === active.registry.revision
        && record.pdf.sha256 === active.grant.notice.pdfSha256;
    },
  };
}

function authorityFor(context: CustodyContext): Authority {
  const approval = installedApproval(context);
  return approval ? privateAuthority(approval, context.owner, clockOf(context)) : legacyAuthority(context.policy ?? productionPolicy);
}

/**
 * Refuse a working Contract outside the private approval's render authority before any job, source or
 * converter work. Without an installed private approval, the existing synthetic or production policy applies.
 */
export function assertWorkingContractAuthority(context: CustodyContext, jobId: string) {
  const approval = installedApproval(context);
  if (approval && !renderOpen(approval, clockOf(context), jobId)) {
    privateRefusal('A working Contract is not approved for this job.');
  }
}

/** Whether ordinary capability discovery may offer the working Contract (the converter binding is checked separately). */
export function workingContractCapability(context: Pick<CustodyContext, 'privateApproval' | 'clock'>) {
  const approval = context.privateApproval?.() ?? { mode: 'off' as const };
  return approval.mode === 'off' || renderOpen(approval, (context.clock ?? Date.now)());
}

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
    /** The cheap exact-tuple check, without parsing: whether this authority approves these bytes at all. */
    approvedBy(authority: Authority) {
      return Boolean(authority.approveTemplate({ sourceId, sha256: docx.object.sha256, pinDigest: pinObject.object.sha256 }));
    },
    verify(authority: Authority): ApprovedSource {
      try {
        verifyOriginalTemplateDocx(docx.bytes, pin, nodeDocxCodecs);
      } catch {
        throw unverified('template', 'docx_pin_mismatch');
      }
      const approval = authority.approveTemplate({ sourceId, sha256: docx.object.sha256, pinDigest: pinObject.object.sha256 });
      if (!approval) privateRefusal('This DOCX and pin have no independent hosted approval.');
      return {
        kind: 'template', sourceId, docx: docx.object, pin: pinObject.object, schema: pin.schema,
        bodyParagraphs: pin.bodyParagraphs, tables: pin.tables, places: pin.places, classCounts: templatePinClassCounts(pin),
        approval,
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
    approvedBy(authority: Authority) {
      if (authority.formRegistry.formNumber !== sourceId) return false;
      try {
        authority.approveForm(pdf.object.sha256);
        return true;
      } catch {
        return false;
      }
    },
    verify(authority: Authority): ApprovedSource {
      const form = authority.formRegistry;
      if (form.formNumber !== sourceId) throw unverified('form', 'registry_digest');
      const approval = authority.approveForm(pdf.object.sha256);
      try {
        verifyApprovedFormPage(form, pdf.bytes);
      } catch {
        throw unverified('form', 'shape');
      }
      return { kind: 'form', sourceId, pdf: pdf.object, formRevision: form.revision, approval };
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

export function selectContractSources(store: HostedWorkspaceStore, context: CustodyContext, templateId: string, jobId?: string) {
  if (!context.owner) throw new OperationFailure('approved_source_authorization_required', 'Hosted Contract preview requires a verified owner.');
  if (store.workspaceId !== context.workspaceId || !isStorageId(context.workspaceId)) {
    throw new OperationFailure('approved_source_unavailable', 'Hosted Contract preview was routed to the wrong workspace.');
  }
  const approval = installedApproval(context);
  if (approval && (jobId === undefined || !renderOpen(approval, clockOf(context), jobId))) {
    privateRefusal('A working Contract is not approved for this job.');
  }
  const authority = authorityFor(context);
  const custody = store.approvedSources;
  const template = custody.current('template', templateId)[0];
  if (template?.kind !== 'template') {
    throw new OperationFailure('contract_template_unavailable', 'The selected original contract template is missing.');
  }
  if (template.sourceId !== templateId || !authority.templateQualifies(template)) {
    throw new OperationFailure('approved_source_authorization_required', 'The selected DOCX and pin have no current hosted approval.');
  }
  const registry = authority.formRegistry;
  const form = custody.current('form', registry.formNumber)[0];
  if (form?.kind !== 'form') {
    throw new OperationFailure('approved_form_unverified', 'The approved Notice to Customer original is missing.');
  }
  if (!authority.formQualifies(form)) throw unverified('form', 'registry_digest');
  // Bound into the render fingerprint, so a changed approval or release generation invalidates an in-flight render.
  return { template, form, registry, approval: approval ? grantIdentity(approval) : null };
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

function templateView(record: ApprovedSourceVersion & { kind: 'template' }, state: Verification, approved?: boolean) {
  return {
    version: record.version, state, selected: true, loadedAt: record.at,
    templateByteLength: record.docx.byteLength, bodyParagraphs: record.bodyParagraphs,
    tables: record.tables, places: record.places, classCounts: record.classCounts,
    verificationScope: 'installed_pin', approvalScope: record.approval.scope,
    ...(approved === undefined ? {} : { approved }),
  };
}

function formView(
  form: ApprovedForm, defaultScope: FormSource['approval']['scope'], state: Verification,
  record?: ApprovedSourceVersion & { kind: 'form' }, approved?: boolean,
) {
  return {
    form: form.formNumber, title: form.title, publisher: form.publisher, revision: record?.formRevision ?? form.revision,
    registryRevision: form.revision,
    approvalScope: record?.approval.scope ?? defaultScope, state, selected: Boolean(record),
    ...(record && { version: record.version, loadedAt: record.at }),
    ...(approved === undefined ? {} : { approved }),
  };
}

function loadedFormView(form: ApprovedForm, record: ApprovedSourceVersion & { kind: 'form' }, approved?: boolean) {
  const { revision: formRevision, ...view } = formView(form, record.approval.scope, 'verified', record, approved);
  return { ...view, formRevision, state: { state: 'verified' } };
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
  const { owner } = context;
  if (!owner) throw new OperationFailure('approved_source_authorization_required', 'Hosted source custody requires a verified owner.');
  if (store.workspaceId !== context.workspaceId || !isStorageId(context.workspaceId)) {
    throw new OperationFailure('approved_source_unavailable', 'Hosted source custody was routed to the wrong workspace.');
  }
  const custody = store.approvedSources;
  const revision = custody.revision();
  const approval = installedApproval(context);
  const authority = authorityFor(context);
  const legacyScope = (context.policy ?? productionPolicy).formScope;
  if (name === 'documents.template_status') {
    const templates = [];
    const previewTemplates = [];
    let complete = false;
    for (const record of custody.current('template')) {
      if (record.kind !== 'template') continue;
      const docxState = await storedObjectState(context, 'docx', record.docx);
      const state = docxState === 'verified' ? await storedObjectState(context, 'pin', record.pin) : docxState;
      const qualifies = authority.templateQualifies(record);
      const view = templateView(record, state, approval ? qualifies : undefined);
      templates.push(view);
      if (!qualifies) continue;
      if (approval) {
        // A private preview needs the complete approved set, verified in storage, under an open render window.
        const form = custody.current('form', authority.formRegistry.formNumber)[0];
        complete = state === 'verified' && form?.kind === 'form' && authority.formQualifies(form)
          && await storedObjectState(context, 'pdf', form.pdf) === 'verified';
        if (!complete || !renderOpen(approval, clockOf(context))) continue;
      }
      // Hosted selection uses the template ID and custody version. Digests stay private.
      if (context.contractPreviewAvailable) previewTemplates.push({ ...view, templateId: record.sourceId, title: record.sourceId });
    }
    return {
      revision, templates, templateIntakeAvailable: authority.templateIntake,
      ...(approval ? {
        privateApproval: {
          state: approval.mode, intake: authority.templateIntake || authority.formIntake,
          render: renderOpen(approval, clockOf(context)), complete,
        },
      } : {}),
      ...(context.contractPreviewAvailable ? { previewTemplates } : {}),
    };
  }
  if (name === 'documents.form_status') {
    const form = authority.formRegistry;
    const scope = approval ? 'private_approval' : legacyScope;
    const record = custody.current('form', form.formNumber)[0];
    const formIntakeAvailable = authority.formIntake;
    if (record?.kind !== 'form') return { revision, formIntakeAvailable, forms: [formView(form, scope, 'missing', undefined, approval ? false : undefined)] };
    const qualifies = authority.formQualifies(record);
    const state = approval
      ? await storedObjectState(context, 'pdf', record.pdf)
      : qualifies ? await storedObjectState(context, 'pdf', record.pdf) : 'unverified';
    return { revision, formIntakeAvailable, forms: [formView(form, scope, state, record, approval ? qualifies : undefined)] };
  }

  if (input.baseRevision === undefined) throw new OperationFailure('base_revision_required', 'Read approved source status and send its revision.');
  if (typeof input.requestId !== 'string') invalid('requestId', 'is required for hosted source custody');
  const { baseRevision, requestId } = input;
  // A private approval authorizes this submitter and operation before any bytes are decoded or a receipt is replayed.
  if (approval && !(name === loadTemplateOperation ? authority.templateIntake : authority.formIntake)) {
    privateRefusal('Private source intake is not open for this account.');
  }
  const saved = custody.receipt(requestId);
  if (!saved && baseRevision !== revision) staleBase(revision);
  if (!saved && name === loadTemplateOperation && !authority.templateIntake) {
    throw new OperationFailure('approved_source_authorization_required', 'Original contract template intake is unavailable.');
  }

  let prepared;
  try {
    prepared = name === loadTemplateOperation ? prepareTemplate(input) : prepareForm(input);
  } catch (error) {
    if (saved && error instanceof OperationFailure) reused();
    throw error;
  }
  const { approvalId } = authority;
  // A private request is bound to the exact grant release (approval ID and generation) it was made under, so a
  // receipt saved under an earlier generation is stale even when the approval ID is reused. Legacy hashes are unchanged.
  const generation = approval ? grantIdentity(approval)?.generation : undefined;
  const hash = requestHash(name, { baseRevision, owner, workspaceId: context.workspaceId,
    sourceId: prepared.sourceId, digest: prepared.digest, pinDigest: prepared.pinDigest ?? null,
    ...(approvalId ? { approvalId, generation } : {}) }, actor);
  function replay(receipt: NonNullable<typeof saved>) {
    if (receipt.hash !== hash) reused();
    return receipt.result;
  }
  // A saved success never implies that the current grant approves these bytes: under a private approval, the exact
  // tuple is matched again before any receipt is returned.
  if (saved) {
    if (approval && !prepared.approvedBy(authority)) privateRefusal('These bytes are not approved by the current private approval.');
    return replay(saved);
  }
  const source = prepared.verify(authority);
  const current = custody.current(source.kind, source.sourceId)[0];
  if (!current && source.kind === 'template' && custody.current('template').length >= 8) {
    throw new OperationFailure('approved_source_inventory_full', 'This workspace already has eight original contract templates.');
  }
  for (const object of prepared.objects) await stageObject(context, object);

  return store.transaction(() => {
    if (approval) {
      // R2 I/O yielded. Before a receipt is replayed or a version saved, the approval release, the submitter's
      // intake window for this operation, and the exact approved tuple must all still hold.
      const again = installedApproval(context);
      const identity = again && grantIdentity(again);
      const nowMs = clockOf(context);
      if (!again || identity?.approvalId !== approvalId || identity.generation !== generation
        || !intakeOpen(again, name, owner, nowMs) || !prepared.approvedBy(privateAuthority(again, owner, nowMs))) {
        privateRefusal('Private source intake closed before this request was saved.');
      }
    }
    const receipt = custody.receipt(requestId);
    if (receipt) return replay(receipt);
    const latest = custody.revision();
    if (store.workspaceId !== context.workspaceId || latest !== baseRevision) staleBase(latest);
    const { version: _version, actor: _actor, owner: _owner, at: _at, ...currentSource } = current ?? {};
    const unchanged = current && canonicalJson(source) === canonicalJson(currentSource);
    const record = unchanged ? current : { ...source, version: latest + 1, actor, owner, at };
    const approved = approval ? true : undefined;
    const result = {
      revision: record.version > latest ? record.version : latest,
      requestId, loaded: !unchanged,
      ...(record.kind === 'template' ? { template: templateView(record, 'verified', approved) }
        : loadedFormView(authority.formRegistry, record, approved)),
    };
    if (!unchanged) custody.append(record);
    custody.saveReceipt(requestId, { hash, result });
    return result;
  });
}
