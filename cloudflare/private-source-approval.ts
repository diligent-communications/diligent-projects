/**
 * One exact private Contract source approval, read only from a protected server-side Worker value.
 *
 * The value names one workspace, one stable approval ID, one Agreement DOCX and canonical pin, one supported
 * Notice to Customer edition and its original PDF, and two independently bounded authorities: an intake window
 * for one verified submitter and a read-only working render window for named jobs. Approval of the bytes comes
 * only from this value. A request body, browser state, caller header or synthetic test policy never supplies it.
 *
 * Nothing parsed here is returned to callers. Status reports open/closed states only.
 */
import { contractTemplateIdPattern } from '../src/documents/approved-source-limits.ts';
import { noticeToCustomerForm, type ApprovedForm } from '../src/documents/notice-form.ts';
import { canonicalJson } from '../src/jobs/revision.ts';
import { hashBytes, isStorageId } from '../server/job-store-types.ts';

export const privateSourceApprovalSchema = 'projects-private-source-approval/v1';
/** Below the provider's 5 KB limit for one protected Worker value. */
export const maxPrivateSourceApprovalBytes = 4096;
export const maxIntakeWindowMs = 7 * 24 * 60 * 60 * 1000;
export const maxRenderWindowMs = 31 * 24 * 60 * 60 * 1000;
const maxRenderJobs = 4;

export type PrivateSourceLoad = 'documents.load_contract_template' | 'documents.load_form';
const loads: readonly PrivateSourceLoad[] = ['documents.load_contract_template', 'documents.load_form'];

export type PrivateSourceGrant = {
  generation: number;
  workspaceId: string;
  approvalId: string;
  agreement: { templateId: string; edition: string; docxSha256: string; pinDigest: string };
  notice: { pdfSha256: string; edition: string };
  intake?: { submitter: string; operations: readonly PrivateSourceLoad[]; notBefore: number; notAfter: number };
  render?: { jobs: readonly string[]; notBefore: number; notAfter: number };
};

/** `off`: no protected value is installed. `unavailable`: one is installed but it cannot authorize anything here. */
export type PrivateSourceApproval =
  | { mode: 'off' }
  | { mode: 'unavailable' }
  | { mode: 'active'; grant: PrivateSourceGrant; registry: ApprovedForm };

/** Code-owned field map of a supported agency edition. The fingerprint excludes the original's own digest and URL. */
export function noticeDescriptorFingerprint(form: ApprovedForm = noticeToCustomerForm) {
  const { id, formNumber, revision, title, publisher, box, fill, customer, fields } = form;
  return hashBytes(new TextEncoder().encode(canonicalJson({ id, formNumber, revision, title, publisher, box, fill, customer, fields })));
}

const sha256 = /^[0-9a-f]{64}$/;
const approvalIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const editionPattern = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,39}$/;
const emailPattern = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

class Malformed extends Error {}

function object(value: unknown, keys: readonly string[], optional: readonly string[] = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Malformed();
  const record = value as Record<string, unknown>;
  const present = Object.keys(record);
  if (keys.some((key) => !present.includes(key)) || present.some((key) => !keys.includes(key) && !optional.includes(key))) {
    throw new Malformed();
  }
  return record;
}

function text(value: unknown, pattern: RegExp) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Malformed();
  return value;
}

function window(value: Record<string, unknown>, limit: number) {
  const notBefore = Date.parse(text(value.notBefore, instantPattern));
  const notAfter = Date.parse(text(value.notAfter, instantPattern));
  if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter) || notAfter <= notBefore || notAfter - notBefore > limit) {
    throw new Malformed();
  }
  return { notBefore, notAfter };
}

function distinct<T>(values: T[]) {
  if (new Set(values).size !== values.length) throw new Malformed();
  return values;
}

/** Strictly parse the protected value. Unknown, missing or out-of-range fields refuse the whole value. */
export function parsePrivateSourceApproval(raw: string): PrivateSourceGrant | null {
  if (new TextEncoder().encode(raw).byteLength > maxPrivateSourceApprovalBytes) return null;
  try {
    const value = object(JSON.parse(raw), ['schema', 'generation', 'workspace', 'approval', 'agreement', 'notice'], ['intake', 'render']);
    if (value.schema !== privateSourceApprovalSchema) throw new Malformed();
    const generation = value.generation;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) throw new Malformed();
    const workspace = object(value.workspace, ['id', 'class']);
    const workspaceId = text(workspace.id, /^.{1,128}$/);
    if (!isStorageId(workspaceId) || workspace.class !== 'real') throw new Malformed();
    const approval = object(value.approval, ['id', 'reference']);
    const approvalId = text(approval.id, approvalIdPattern);
    // The opaque reference records the independent owner approval. It is required here and never leaves the server.
    text(approval.reference, /^[\x21-\x7e][\x20-\x7e]{0,255}$/);
    const agreement = object(value.agreement, ['templateId', 'edition', 'docxSha256', 'pinDigest']);
    const notice = object(value.notice, ['publisher', 'form', 'edition', 'pdfSha256', 'descriptor']);
    const grant: PrivateSourceGrant = {
      generation, workspaceId, approvalId,
      agreement: {
        templateId: text(agreement.templateId, contractTemplateIdPattern),
        edition: text(agreement.edition, editionPattern),
        docxSha256: text(agreement.docxSha256, sha256),
        pinDigest: text(agreement.pinDigest, sha256),
      },
      notice: { pdfSha256: text(notice.pdfSha256, sha256), edition: text(notice.edition, editionPattern) },
    };
    // Only a code-owned descriptor may map fields. A different edition or layout needs its own reviewed descriptor.
    if (notice.publisher !== noticeToCustomerForm.publisher || notice.form !== noticeToCustomerForm.formNumber
      || notice.edition !== noticeToCustomerForm.revision || text(notice.descriptor, sha256) !== noticeDescriptorFingerprint()) {
      throw new Malformed();
    }
    if (value.intake !== undefined) {
      const intake = object(value.intake, ['submitter', 'operations', 'notBefore', 'notAfter']);
      const submitter = text(intake.submitter, emailPattern);
      if (submitter !== submitter.toLowerCase() || submitter.length > 254) throw new Malformed();
      if (!Array.isArray(intake.operations) || !intake.operations.length
        || intake.operations.some((operation) => !loads.includes(operation as PrivateSourceLoad))) throw new Malformed();
      grant.intake = {
        submitter, operations: distinct(intake.operations as PrivateSourceLoad[]), ...window(intake, maxIntakeWindowMs),
      };
    }
    if (value.render !== undefined) {
      const render = object(value.render, ['jobs', 'notBefore', 'notAfter']);
      if (!Array.isArray(render.jobs) || !render.jobs.length || render.jobs.length > maxRenderJobs
        || render.jobs.some((job) => typeof job !== 'string' || !isStorageId(job))) throw new Malformed();
      grant.render = { jobs: distinct(render.jobs as string[]), ...window(render, maxRenderWindowMs) };
    }
    return grant;
  } catch {
    return null;
  }
}

/**
 * Resolve the installed value for this Durable Object. A value for another workspace, the retained synthetic
 * preview workspace or a different class is unavailable rather than off, so it fails closed.
 */
export function resolvePrivateSourceApproval(raw: string | undefined, workspaceId: string): PrivateSourceApproval {
  if (raw === undefined || raw === '') return { mode: 'off' };
  const grant = parsePrivateSourceApproval(raw);
  // `synthetic-preview` is the retained synthetic root (see SYNTHETIC_PREVIEW_WORKSPACE_ID); it is never a real class.
  if (!grant || grant.workspaceId !== workspaceId || workspaceId === 'synthetic-preview') return { mode: 'unavailable' };
  const registry: ApprovedForm = { ...noticeToCustomerForm, sha256: grant.notice.pdfSha256 };
  return { mode: 'active', grant, registry };
}

const within = (bounds: { notBefore: number; notAfter: number }, nowMs: number) =>
  Number.isFinite(nowMs) && nowMs >= bounds.notBefore && nowMs < bounds.notAfter;

/** Authorization to submit. It never approves bytes, which must still match the approved tuple exactly. */
export function intakeOpen(approval: PrivateSourceApproval, operation: string, owner: string | undefined, nowMs: number) {
  if (approval.mode !== 'active' || !owner) return false;
  const { intake } = approval.grant;
  return Boolean(intake && intake.operations.includes(operation as PrivateSourceLoad)
    && owner.trim().toLowerCase() === intake.submitter && within(intake, nowMs));
}

/** Read-only working render authority for the named jobs only. Without a job, reports whether any render is open. */
export function renderOpen(approval: PrivateSourceApproval, nowMs: number, jobId?: string) {
  if (approval.mode !== 'active') return false;
  const { render } = approval.grant;
  return Boolean(render && within(render, nowMs) && (jobId === undefined || render.jobs.includes(jobId)));
}

/** The identity bound into request hashes, custody records and render rechecks. */
export function grantIdentity(approval: PrivateSourceApproval) {
  return approval.mode === 'active'
    ? { approvalId: approval.grant.approvalId, generation: approval.grant.generation, workspaceId: approval.grant.workspaceId }
    : null;
}
