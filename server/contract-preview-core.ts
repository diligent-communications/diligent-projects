import type { Business } from '../src/billing/model.ts';
import type { ContractPaperWording } from '../src/documents/contract-paper.ts';
import type { ApprovedForm, ApprovedFormState } from '../src/documents/notice-form.ts';
import {
  fillOriginalContractDocx,
  findInvalidXml10Char,
  maxTemplateInputLength,
  originalTemplateBindingDigest,
  originalContractBindingSchema,
  resolveOriginalTemplatePlaces,
  type OriginalTemplateBindingIdentity,
  type OriginalContractTemplatePin,
  type OriginalTemplateProofOptions,
  type TemplateReadinessReport,
} from '../src/documents/original-contract-template.ts';
import { proposalAllowanceDisclosureFromWording, type ProposalPaperDocument } from '../src/documents/proposal-paper.ts';
import type { PaperEntry, PaperId } from '../src/documents/wording.ts';
import type { AcceptedEstimatePacket } from '../src/draws/model.ts';
import type { JobSnapshot } from '../src/jobs/revision.ts';
import { nodeDocxCodecs } from './approved-source-codecs.ts';
import { OperationFailure } from './catalog.ts';

export type OriginalPreviewOptions = {
  projectName?: string;
  templateInputs?: Record<string, string>;
  cancellationNoticeApplies?: boolean | null;
  proofOptions?: OriginalTemplateProofOptions;
};

export type LoadedOriginalTemplate = {
  templateId: string;
  title: string;
  pin: OriginalContractTemplatePin;
  pinDigest: string;
  docxBytes: Uint8Array;
};

export function resolveContractPreviewFields(
  installed: LoadedOriginalTemplate,
  entry: AcceptedEstimatePacket,
  acceptedSnapshot: JobSnapshot | null,
  proposalPreview: ProposalPaperDocument,
  business: Business,
  generationDate: string,
  options: OriginalPreviewOptions,
  registrationCheckDate = generationDate,
): TemplateReadinessReport {
  // Derive the acceptedDate matching the frozen proposal before resolving places.
  const acceptedDateMatch = proposalPreview.model.date
    ? (() => {
        const parsed = Date.parse(entry.acceptedAt);
        if (!Number.isFinite(parsed)) return entry.acceptedAt.slice(0, 10);
        const center = Date.parse(`${new Date(parsed).toISOString().slice(0, 10)}T00:00:00.000Z`);
        const fmt = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
        for (const offset of [-86400000, 0, 86400000]) {
          const iso = new Date(center + offset).toISOString().slice(0, 10);
          if (fmt.format(new Date(`${iso}T00:00:00.000Z`)) === proposalPreview.model.date) return iso;
        }
        return entry.acceptedAt.slice(0, 10);
      })()
    : entry.acceptedAt.slice(0, 10);
  return resolveOriginalTemplatePlaces({
    pin: installed.pin,
    accepted: {
      estimateRevision: entry.estimateRevision,
      acceptedAt: entry.acceptedAt,
      packet: entry.packet,
    },
    acceptedSnapshot,
    proposal: proposalPreview,
    business,
    acceptedDate: acceptedDateMatch,
    generationDate,
    registrationCheckDate,
    ...(options.projectName !== undefined ? { projectName: options.projectName } : {}),
    ...(options.templateInputs !== undefined ? { explicitInputs: options.templateInputs } : {}),
    ...(options.cancellationNoticeApplies !== undefined ? { cancellationNoticeApplies: options.cancellationNoticeApplies } : {}),
    ...(options.proofOptions !== undefined ? { proofOptions: options.proofOptions } : {}),
  });
}

export function prepareOriginalContractRender(
  installed: LoadedOriginalTemplate,
  entry: AcceptedEstimatePacket & { proposalPaper: NonNullable<AcceptedEstimatePacket['proposalPaper']> },
  report: TemplateReadinessReport,
  options: OriginalPreviewOptions,
  form: ApprovedForm,
  noticeForm: ApprovedFormState,
) {
  const filled = fillOriginalContractDocx(installed.docxBytes, installed.pin, report, nodeDocxCodecs);
  const resolvedProjectName = options.projectName?.trim() || entry.packet.siteLabel.trim();
  const binding: OriginalTemplateBindingIdentity = {
    schema: originalContractBindingSchema,
    jobId: entry.packet.jobId,
    estimateRevision: entry.estimateRevision,
    packetDigest: entry.packet.digest,
    proposalPaper: {
      sha256: entry.proposalPaper.sha256,
      previewSha256: entry.proposalPaper.previewSha256,
    },
    templateId: installed.templateId,
    templateSha256: installed.pin.templateSha256,
    pinDigest: installed.pinDigest,
    filledDocxSha256: filled.sha256,
    projectName: resolvedProjectName,
    resolvedValues: { ...report.resolvedValues },
    cancellationNoticeApplies: options.cancellationNoticeApplies ?? null,
    proofOptions: { ...report.proofOptions },
    noticeForm: {
      formNumber: form.formNumber,
      revision: form.revision,
      state: noticeForm.state,
      sha256: noticeForm.state === 'verified' ? form.sha256 : null,
    },
  };
  const bindingDigest = originalTemplateBindingDigest(binding);
  return { filled, binding, bindingDigest };
}

export function contractWordingFromEntries(papers: Partial<Record<PaperId, PaperEntry>>): ContractPaperWording {
  const terms = papers['contract.terms'];
  const defect = papers['contract.defect_notice'];
  const customer = papers['contract.customer_notice'];
  return {
    terms: terms ? { body: terms.slots.body, sample: terms.sample } : null,
    // Keep the local notice projection's source order when optional slots are present.
    defectNotice: defect ? {
      body: defect.slots.body,
      ...(defect.slots.title !== undefined ? { title: defect.slots.title } : {}),
      ...(defect.slots.citation !== undefined ? { citation: defect.slots.citation } : {}),
      sample: defect.sample,
    } : null,
    customerNotice: customer ? {
      body: customer.slots.body,
      ...(customer.slots.title !== undefined ? { title: customer.slots.title } : {}),
      ...(customer.slots.citation !== undefined ? { citation: customer.slots.citation } : {}),
      ...(customer.slots.note !== undefined ? { note: customer.slots.note } : {}),
      sample: customer.sample,
    } : null,
  };
}

export function approvedAllowanceDisclosures(entries: readonly (PaperEntry | undefined)[]) {
  const seen = new Set<string>();
  return entries.flatMap((entry) => {
    if (!entry || entry.sample) return [];
    const built = proposalAllowanceDisclosureFromWording(entry);
    if (!built) return [];
    const key = [built.wordingSha256, built.sha256, built.loadedAt, built.source].join(':');
    if (seen.has(key)) return [];
    seen.add(key);
    return [built];
  });
}

export function parseTemplateInputs(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OperationFailure('invalid_input', 'templateInputs must be an object of string values.', { field: 'templateInputs' });
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new OperationFailure('invalid_input', `templateInputs key "${key}" is not allowed.`, { field: 'templateInputs' });
    }
    if (typeof entry !== 'string' || entry.length > maxTemplateInputLength) {
      throw new OperationFailure(
        'invalid_input',
        `templateInputs.${key} must be a string up to ${maxTemplateInputLength.toLocaleString('en-US')} characters.`,
        { field: `templateInputs.${key}`, maxLength: maxTemplateInputLength },
      );
    }
    const invalidXml = findInvalidXml10Char(entry);
    if (invalidXml) {
      throw new OperationFailure(
        'template_text_unsupported',
        `templateInputs.${key} contains an XML 1.0-incompatible ${invalidXml.label} (${invalidXml.unicode}). Remove or replace it and try again.`,
        {
          field: `templateInputs.${key}`,
          key,
          codePoint: invalidXml.codePoint,
          unicode: invalidXml.unicode,
          index: invalidXml.index,
        },
      );
    }
    out[key] = entry;
  }
  return out;
}

export function parseProofOptions(value: unknown): OriginalTemplateProofOptions | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new OperationFailure('invalid_input', 'proofOptions must be an object.', { field: 'proofOptions' });
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'unusedRowMode' && key !== 'zeroAllowanceMode' && key !== 'signingBlankMode') {
      throw new OperationFailure('invalid_input', `Unknown proofOptions key "${key}".`, { field: `proofOptions.${key}` });
    }
  }
  const out: OriginalTemplateProofOptions = {};
  if (record.unusedRowMode !== undefined) {
    if (record.unusedRowMode !== 'remove' && record.unusedRowMode !== 'keep_blank') {
      throw new OperationFailure('invalid_input', 'proofOptions.unusedRowMode must be "remove" or "keep_blank".', { field: 'proofOptions.unusedRowMode' });
    }
    out.unusedRowMode = record.unusedRowMode;
  }
  if (record.zeroAllowanceMode !== undefined) {
    if (record.zeroAllowanceMode !== 'none_row' && record.zeroAllowanceMode !== 'remove') {
      throw new OperationFailure('invalid_input', 'proofOptions.zeroAllowanceMode must be "none_row" or "remove".', { field: 'proofOptions.zeroAllowanceMode' });
    }
    out.zeroAllowanceMode = record.zeroAllowanceMode;
  }
  if (record.signingBlankMode !== undefined) {
    if (record.signingBlankMode !== 'ruled_blank' && record.signingBlankMode !== 'keep_token') {
      throw new OperationFailure('invalid_input', 'proofOptions.signingBlankMode must be "ruled_blank" or "keep_token".', { field: 'proofOptions.signingBlankMode' });
    }
    out.signingBlankMode = record.signingBlankMode;
  }
  return out;
}
