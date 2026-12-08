import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync, inflateSync } from 'node:zlib';
import {
  OriginalTemplateError,
  originalTemplatePinDigest,
  templatePinClassCounts,
  validateOriginalTemplatePin,
  verifyOriginalTemplateDocx,
  type OriginalContractTemplatePin,
  type TemplateFieldClass,
} from '../src/documents/original-contract-template.ts';
import {
  importPdfDocument,
  maxPdfStreamUncompressedBytes,
  maxPdfTotalUncompressedBytes,
  PdfImportError,
  type ImportedPdfDocument,
} from '../src/documents/pdf-page-import.ts';
import { maxDocxPartUncompressedBytes } from '../src/documents/docx-zip.ts';
import { writeStage } from './billing-logo.ts';
import { OperationFailure } from './catalog.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

/**
 * Private install-local custody for owner-supplied original contract templates (`.docx` + reviewed pin JSON).
 * Never shipped in this repository and never returned in status or logs.
 */
export const contractTemplateFolder = 'contract-templates';
export const maxContractTemplateBytes = 8 * 1024 * 1024;
export const maxRenderedAgreementPdfBytes = 8 * 1024 * 1024;
export const contractTemplateIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;

export const contractTemplateBackupFiles = {
  files: new RegExp(`^${contractTemplateFolder}/[A-Za-z0-9][A-Za-z0-9._-]{0,60}/(template\\.docx|pin\\.json)$`),
};

export const nodeDocxCodecs = {
  inflateRaw: (bytes: Uint8Array, maxOutputLength = maxDocxPartUncompressedBytes) =>
    new Uint8Array(inflateRawSync(bytes, { maxOutputLength: Math.min(maxOutputLength, maxDocxPartUncompressedBytes) })),
  deflateRaw: (bytes: Uint8Array) => new Uint8Array(deflateRawSync(bytes)),
};

const inflatePdf = (bytes: Uint8Array, maxOutputLength = maxPdfStreamUncompressedBytes) =>
  new Uint8Array(inflateSync(bytes, { maxOutputLength: Math.min(maxOutputLength, maxPdfStreamUncompressedBytes) }));

export const nodeContractConverterCodecs = {
  inflateRaw: nodeDocxCodecs.inflateRaw,
  inflatePdf,
};
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export type ContractTemplateSummary = {
  templateId: string;
  title: string;
  templateSha256: string;
  pinDigest: string;
  templateByteLength: number;
  bodyParagraphs: number;
  tables: number;
  places: number;
  classCounts: Record<TemplateFieldClass, number>;
  state: 'verified' | 'unverified' | 'unreadable';
  /** Clarifies that verification checks the installed DOCX against its caller-supplied pin JSON, not a hardcoded agency registry. */
  verificationScope: 'installed_pin';
  reason?: string;
};

export type LoadedContractTemplate = {
  templateId: string;
  title: string;
  pinDigest: string;
  pin: OriginalContractTemplatePin;
  docxBytes: Uint8Array;
};

function templateDirectory(directory: string, templateId: string) {
  if (!contractTemplateIdPattern.test(templateId)) {
    throw new OperationFailure('invalid_input', 'templateId must be 1 to 61 safe identifier characters.', { field: 'templateId' });
  }
  return join(directory, contractTemplateFolder, templateId);
}

export function contractTemplatePaths(directory: string, templateId: string) {
  const root = templateDirectory(directory, templateId);
  return { root, docx: join(root, 'template.docx'), pin: join(root, 'pin.json') };
}

function inspectInstalled(directory: string, templateId: string): {
  summary: ContractTemplateSummary;
  loaded?: LoadedContractTemplate;
} {
  const paths = contractTemplatePaths(directory, templateId);
  let pinRaw: unknown;
  try {
    pinRaw = JSON.parse(readFileSync(paths.pin, 'utf8'));
  } catch {
    return {
      summary: {
        templateId,
        title: templateId,
        templateSha256: '',
        pinDigest: '',
        templateByteLength: 0,
        bodyParagraphs: 0,
        tables: 0,
        places: 0,
        classCounts: { app_value: 0, calculated: 0, explicit_input: 0, blank_until_signing: 0 },
        state: 'unreadable',
        verificationScope: 'installed_pin',
        reason: 'pin_unreadable',
      },
    };
  }
  let pin: OriginalContractTemplatePin;
  try {
    pin = validateOriginalTemplatePin(pinRaw);
  } catch (error) {
    return {
      summary: {
        templateId,
        title: templateId,
        templateSha256: '',
        pinDigest: '',
        templateByteLength: 0,
        bodyParagraphs: 0,
        tables: 0,
        places: 0,
        classCounts: { app_value: 0, calculated: 0, explicit_input: 0, blank_until_signing: 0 },
        state: 'unreadable',
        verificationScope: 'installed_pin',
        reason: error instanceof Error ? error.message : 'pin_invalid',
      },
    };
  }
  const title = pin.title ?? templateId;
  const pinDigest = originalTemplatePinDigest(pin);
  const classCounts = templatePinClassCounts(pin);
  let docxBytes: Uint8Array;
  try {
    docxBytes = new Uint8Array(readFileSync(paths.docx));
  } catch {
    return {
      summary: {
        templateId,
        title,
        templateSha256: pin.templateSha256,
        pinDigest,
        templateByteLength: pin.templateByteLength ?? 0,
        bodyParagraphs: pin.bodyParagraphs,
        tables: pin.tables,
        places: pin.places,
        classCounts,
        state: 'unreadable',
        verificationScope: 'installed_pin',
        reason: 'docx_missing',
      },
    };
  }
  try {
    const verified = verifyOriginalTemplateDocx(docxBytes, pin, nodeDocxCodecs);
    return {
      summary: {
        templateId,
        title,
        templateSha256: verified.sha256,
        pinDigest,
        templateByteLength: verified.byteLength,
        bodyParagraphs: pin.bodyParagraphs,
        tables: pin.tables,
        places: pin.places,
        classCounts,
        state: 'verified',
        verificationScope: 'installed_pin',
      },
      loaded: { templateId, title, pinDigest, pin, docxBytes },
    };
  } catch (error) {
    const isDigest = error instanceof OriginalTemplateError && error.code === 'template_digest_mismatch';
    return {
      summary: {
        templateId,
        title,
        templateSha256: pin.templateSha256,
        pinDigest,
        templateByteLength: docxBytes.byteLength,
        bodyParagraphs: pin.bodyParagraphs,
        tables: pin.tables,
        places: pin.places,
        classCounts,
        state: isDigest ? 'unverified' : 'unreadable',
        verificationScope: 'installed_pin',
        reason: error instanceof Error ? error.message : 'verification_failed',
      },
    };
  }
}

/** List all installed contract templates with metadata and verification status only (never raw DOCX bytes). */
export function listContractTemplates(directory: string): ContractTemplateSummary[] {
  const folder = join(directory, contractTemplateFolder);
  if (!existsSync(folder)) return [];
  const entries = readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && contractTemplateIdPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  return entries.map((templateId) => inspectInstalled(directory, templateId).summary);
}

/** Read one verified installed contract template. Refuses missing, tampered, or damaged copies by name. */
export function readContractTemplate(directory: string, templateId: string): LoadedContractTemplate {
  const paths = contractTemplatePaths(directory, templateId);
  if (!existsSync(paths.pin) && !existsSync(paths.docx)) {
    throw new OperationFailure('contract_template_unavailable', `Original contract template "${templateId}" is not loaded in this install.`, {
      templateId,
      reason: 'missing',
    });
  }
  const checked = inspectInstalled(directory, templateId);
  if (checked.summary.state !== 'verified' || !checked.loaded) {
    throw new OperationFailure(
      'contract_template_unavailable',
      checked.summary.state === 'unverified'
        ? `Original contract template "${templateId}" does not match its pinned SHA-256 digest.`
        : `Original contract template "${templateId}" could not be read (${checked.summary.reason ?? 'unreadable'}).`,
      { templateId, reason: checked.summary.state },
    );
  }
  return checked.loaded;
}

function writeAtomic(targetPath: string, bytes: Uint8Array | string, templateId: string) {
  const stage = `${targetPath}.${randomUUID()}.tmp`;
  writeStage(stage, typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes));
  try {
    renameStoreFile(stage, targetPath);
  } catch (error) {
    try {
      rmSync(stage, { force: true });
    } catch {
      // Never published; left for later cleanup if held.
    }
    if (isSharingError(error)) {
      throw new OperationFailure(
        'contract_template_save_busy',
        'The contract template could not be saved because its file is in use by another program. Try again.',
        { templateId },
      );
    }
    throw error;
  }
}

/**
 * Load and verify an original DOCX contract template + reviewed pin into private install custody.
 * Refuses digest mismatch, byte-length mismatch, structural mismatch, or split/missing tokens before writing anything.
 */
export function loadContractTemplate(
  directory: string,
  templateId: string,
  pinInput: unknown,
  docxBase64: string,
): { template: ContractTemplateSummary; loaded: boolean } {
  if (!contractTemplateIdPattern.test(templateId)) {
    throw new OperationFailure('invalid_input', 'templateId must be 1 to 61 safe identifier characters.', { field: 'templateId' });
  }
  if (!docxBase64.length || docxBase64.length > Math.ceil(maxContractTemplateBytes / 3) * 4) {
    throw new OperationFailure('contract_template_unverified', 'Template DOCX size is invalid or exceeds the 8 MB limit. Nothing was loaded.', {
      templateId,
      reason: 'size',
    });
  }
  const bytes = Buffer.from(docxBase64, 'base64');
  if (bytes.toString('base64') !== docxBase64) {
    throw new OperationFailure('contract_template_unverified', 'Template DOCX bytes must be strict base64. Nothing was loaded.', {
      templateId,
      reason: 'encoding',
    });
  }
  const docxBytes = new Uint8Array(bytes);
  let pin: OriginalContractTemplatePin;
  try {
    pin = validateOriginalTemplatePin(pinInput);
    const verified = verifyOriginalTemplateDocx(docxBytes, pin, nodeDocxCodecs);
    pin = { ...pin, templateId, templateByteLength: verified.byteLength };
  } catch (error) {
    if (error instanceof OriginalTemplateError) {
      throw new OperationFailure('contract_template_unverified', `${error.message} Nothing was loaded.`, {
        templateId,
        reason: error.code,
        ...error.details,
      });
    }
    throw error;
  }

  const paths = contractTemplatePaths(directory, templateId);
  if (existsSync(paths.docx) && existsSync(paths.pin)) {
    const existing = inspectInstalled(directory, templateId);
    if (
      existing.summary.state === 'verified'
      && existing.summary.templateSha256 === pin.templateSha256
      && JSON.stringify(existing.loaded?.pin) === JSON.stringify(pin)
    ) {
      return { template: existing.summary, loaded: false };
    }
  }

  mkdirSync(paths.root, { recursive: true });
  writeAtomic(paths.docx, docxBytes, templateId);
  writeAtomic(paths.pin, `${JSON.stringify(pin, null, 2)}\n`, templateId);

  const after = inspectInstalled(directory, templateId);
  if (after.summary.state !== 'verified') {
    throw new OperationFailure('contract_template_unavailable', `Original contract template "${templateId}" could not be verified after saving.`, {
      templateId,
      reason: after.summary.state,
    });
  }
  return { template: after.summary, loaded: true };
}

/** Remove an installed contract template. Already-kept contract PDFs in `paper/` remain immutable. */
export function removeContractTemplate(directory: string, templateId: string): { templateId: string; removed: true } {
  const paths = contractTemplatePaths(directory, templateId);
  if (!existsSync(paths.root)) {
    throw new OperationFailure('contract_template_unavailable', `Original contract template "${templateId}" is not loaded in this install.`, {
      templateId,
      reason: 'missing',
    });
  }
  rmSync(paths.root, { recursive: true, force: true });
  return { templateId, removed: true };
}

/** Decode and structurally inspect a multi-page US Letter working-preview PDF within bounded expansion limits. */
export function decodeRenderedAgreementPdf(pdfBase64: string): {
  bytes: Uint8Array;
  sha256: string;
  document: ImportedPdfDocument;
} {
  if (!pdfBase64.length || pdfBase64.length > Math.ceil(maxRenderedAgreementPdfBytes / 3) * 4) {
    throw new OperationFailure('rendered_agreement_pdf_invalid', 'Working preview PDF is empty or exceeds the 8 MB limit.');
  }
  const buffer = Buffer.from(pdfBase64, 'base64');
  if (buffer.toString('base64') !== pdfBase64) {
    throw new OperationFailure('rendered_agreement_pdf_invalid', 'Working preview PDF must be strict base64.');
  }
  const bytes = new Uint8Array(buffer);
  let document: ImportedPdfDocument;
  try {
    document = importPdfDocument(bytes, inflatePdf, {
      allowGroup: true,
      maxStreamUncompressedBytes: maxPdfStreamUncompressedBytes,
      maxTotalUncompressedBytes: maxPdfTotalUncompressedBytes,
    });
  } catch (error) {
    throw new OperationFailure(
      'rendered_agreement_pdf_invalid',
      error instanceof PdfImportError ? `Working preview PDF could not be imported: ${error.message}` : 'Working preview PDF could not be read.',
    );
  }
  for (const page of document.pages) {
    const [x1, y1, width, height] = page.box;
    if (Math.abs(x1) > 0.01 || Math.abs(y1) > 0.01 || Math.abs(width - 612) > 0.5 || Math.abs(height - 792) > 0.5) {
      throw new OperationFailure(
        'rendered_agreement_pdf_invalid',
        `Working preview PDF page ${page.pageIndex + 1} is ${width}x${height} pt, not US Letter (612x792 pt).`,
        { page: page.pageIndex + 1, box: page.box },
      );
    }
  }
  return { bytes, sha256: digest(bytes), document };
}
