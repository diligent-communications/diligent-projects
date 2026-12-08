import { createHash } from 'node:crypto';
import type { CustodyPolicy } from '../cloudflare/approved-source-custody.ts';
import { noticeToCustomerForm } from '../src/documents/notice-form.ts';
import { originalTemplatePinDigest, validateOriginalTemplatePin } from '../src/documents/original-contract-template.ts';
import { syntheticEdgeContentNoticeFormPdf, syntheticNoticeFormPdf } from './approved-form-fixture.ts';
import { syntheticOriginalContractTemplate } from './contract-template-fixture.ts';

export function hostedSourceFixture(replacementForm = false) {
  const fixture = syntheticOriginalContractTemplate();
  const templateId = fixture.pin.templateId!;
  const docxBase64 = fixture.docxBase64;
  const pin = validateOriginalTemplatePin(fixture.pin);
  const changedPin = { ...pin, note: 'Second invented review of the same fixture DOCX.' };
  const pdf = replacementForm ? syntheticEdgeContentNoticeFormPdf() : syntheticNoticeFormPdf();
  const form = {
    ...noticeToCustomerForm,
    revision: replacementForm ? 'fixture-2' : 'fixture-1',
    sourceUrl: 'https://example.invalid/synthetic-form-registry',
    sha256: createHash('sha256').update(pdf).digest('hex'),
  };
  const policy: CustodyPolicy = {
    form,
    formScope: 'synthetic_fixture',
    templates: [pin, changedPin].map((pair, index) => ({
      templateId, sha256: pair.templateSha256, pinDigest: originalTemplatePinDigest(pair), reference: `fixture-review-${index + 1}`,
    })),
  };
  return {
    policy, pdf,
    template: { templateId, docxBase64, pin },
    replacement: { templateId, docxBase64, pin: changedPin },
    form: { form: form.formNumber, bytesBase64: Buffer.from(pdf).toString('base64') },
  };
}
