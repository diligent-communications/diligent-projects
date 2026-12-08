import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { approvedFormName, checkApprovedFormShape, type ApprovedForm, type ApprovedFormState } from '../src/documents/notice-form.ts';
import { importPdfPage, maxPdfStreamUncompressedBytes, PdfImportError, type ImportedPdfPage } from '../src/documents/pdf-page-import.ts';
import { writeStage } from './billing-logo.ts';
import { OperationFailure } from './catalog.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

/**
 * Approved agency originals loaded into this install, one immutable file per original named by its SHA-256. Only the
 * exact approved bytes are ever written, so a file here is either that original or damaged; it is never replaced by
 * a different form. The originals are install data, not repository data, and are not part of a backup.
 */
export const approvedFormFolder = 'approved-forms';
export const maxApprovedFormBytes = 4 * 1024 * 1024;

const inflate = (bytes: Uint8Array, maxOutputLength = maxPdfStreamUncompressedBytes) =>
  new Uint8Array(inflateSync(bytes, { maxOutputLength }));
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const imported = new Map<string, ImportedPdfPage>();

export function approvedFormPath(directory: string, form: ApprovedForm) {
  return join(directory, approvedFormFolder, `${form.sha256}.pdf`);
}

/** Read the approved original's page, refusing a copy whose shape differs from the published form. */
function readOriginal(form: ApprovedForm, bytes: Uint8Array): ImportedPdfPage {
  const known = imported.get(form.sha256);
  if (known) return known;
  const page = importPdfPage(bytes, inflate);
  const problem = checkApprovedFormShape(form, page);
  if (problem) throw new PdfImportError(problem);
  imported.set(form.sha256, page);
  return page;
}

type Checked = { state: ApprovedFormState; page?: ImportedPdfPage };

function check(directory: string, form: ApprovedForm): Checked {
  const path = approvedFormPath(directory, form);
  if (!existsSync(path)) return { state: { state: 'missing' } };
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    return { state: { state: 'unreadable', reason: (error as NodeJS.ErrnoException).code ?? 'read_failed' } };
  }
  const sha256 = digest(bytes);
  if (sha256 !== form.sha256) return { state: { state: 'unverified', sha256 } };
  try {
    return { state: { state: 'verified', sha256 }, page: readOriginal(form, bytes) };
  } catch (error) {
    return { state: { state: 'unreadable', reason: error instanceof Error ? error.message : 'unreadable' } };
  }
}

/** The install copy's state, checked against the approved SHA-256 and the published page shape on every call. */
export function approvedFormState(directory: string, form: ApprovedForm): ApprovedFormState {
  return check(directory, form).state;
}

/** The verified original page for rendering. Refuses by name when the install copy is missing or not the original. */
export function readApprovedFormPage(directory: string, form: ApprovedForm, sha256: string): ImportedPdfPage {
  if (sha256 !== form.sha256) throw approvedFormUnavailable(form, { state: 'unverified', sha256 });
  const checked = check(directory, form);
  if (checked.state.state !== 'verified' || !checked.page) throw approvedFormUnavailable(form, checked.state);
  return checked.page;
}

export function approvedFormUnavailable(form: ApprovedForm, state: ApprovedFormState, suffix = '') {
  const name = approvedFormName(form);
  const message = state.state === 'missing'
    ? `${name} is not loaded in this install.`
    : state.state === 'unverified'
      ? `${name} in this install does not match the approved original.`
      : `${name} in this install could not be read.`;
  return new OperationFailure('notice_form_unavailable', `${message}${suffix}`, { form: form.formNumber, reason: state.state });
}

/**
 * Load the approved original from the given bytes. Anything other than the exact approved original is refused and
 * nothing is written. Loading the same original again changes nothing.
 */
export function loadApprovedForm(directory: string, form: ApprovedForm, encoded: string) {
  if (!encoded.length || encoded.length > Math.ceil(maxApprovedFormBytes / 3) * 4) {
    throw new OperationFailure('approved_form_unverified', `The file is not the approved original of ${approvedFormName(form)}. Nothing was loaded.`, { form: form.formNumber, reason: 'size' });
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) {
    throw new OperationFailure('approved_form_unverified', 'The form bytes must be base64 encoded. Nothing was loaded.', { form: form.formNumber, reason: 'encoding' });
  }
  const sha256 = digest(bytes);
  if (sha256 !== form.sha256) {
    throw new OperationFailure(
      'approved_form_unverified',
      `The file is not the approved original of ${approvedFormName(form)} (revision ${form.revision}). Nothing was loaded.`,
      { form: form.formNumber, reason: 'sha256', sha256, expectedSha256: form.sha256 },
    );
  }
  try {
    readOriginal(form, bytes);
  } catch (error) {
    throw new OperationFailure('approved_form_unverified', `${approvedFormName(form)} could not be read. Nothing was loaded.`, {
      form: form.formNumber, reason: 'shape', detail: error instanceof Error ? error.message : String(error),
    });
  }
  const before = check(directory, form).state;
  if (before.state === 'verified') return { ...formFacts(form), state: before, loaded: false };
  const path = approvedFormPath(directory, form);
  mkdirSync(join(directory, approvedFormFolder), { recursive: true });
  const stage = `${path}.${randomUUID()}.tmp`;
  writeStage(stage, bytes);
  try {
    renameStoreFile(stage, path);
  } catch (error) {
    try {
      rmSync(stage, { force: true });
    } catch {
      // Left for a later attempt; it was never published.
    }
    if (isSharingError(error)) {
      throw new OperationFailure('approved_form_save_busy', 'The form could not be saved because its file is in use by another program. Nothing was loaded. Try again.', { form: form.formNumber });
    }
    throw error;
  }
  const after = check(directory, form).state;
  if (after.state !== 'verified') throw approvedFormUnavailable(form, after);
  return { ...formFacts(form), state: after, loaded: true };
}

export function formFacts(form: ApprovedForm) {
  return {
    form: form.formNumber, title: form.title, revision: form.revision, publisher: form.publisher,
    sourceUrl: form.sourceUrl, expectedSha256: form.sha256,
  };
}
