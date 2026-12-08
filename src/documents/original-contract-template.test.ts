import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { deflateRawSync, inflateRawSync, inflateSync } from 'node:zlib';
import { syntheticContractBusiness } from '../../checks/contract-paper-fixture.ts';
import {
  syntheticExplicitInputs,
  syntheticOriginalContractTemplate,
  syntheticRenderedAgreementPdf,
} from '../../checks/contract-template-fixture.ts';
import { deriveDraft, readEstimateDraft, type EstimateTemplate } from '../estimate/model.ts';
import { buildPacket, estimatePacketDigest } from '../jobs/packet.ts';
import type { JobSnapshot } from '../jobs/revision.ts';
import type { AcceptedContractSource } from './contract-packet.ts';
import {
  createDocxZip,
  DocxZipError,
  extractZipPart,
  readDocxZip,
  replaceDocxZipEntry,
} from './docx-zip.ts';
import {
  fillOriginalContractDocx,
  OriginalTemplateError,
  reconcileOriginalTemplateMoney,
  resolveOriginalTemplatePlaces,
  templatePinClassCounts,
  validateOriginalTemplatePin,
  verifyOriginalTemplateDocx,
} from './original-contract-template.ts';
import { importPdfDocument, importPdfPage, PdfFile, PdfImportError } from './pdf-page-import.ts';
import { proposalPaper } from './proposal-paper.ts';

const docxCodecs = {
  inflateRaw: (bytes: Uint8Array, maxOutputLength?: number) =>
    new Uint8Array(inflateRawSync(bytes, maxOutputLength !== undefined ? { maxOutputLength } : undefined)),
  deflateRaw: (bytes: Uint8Array) => new Uint8Array(deflateRawSync(bytes)),
};
const inflatePdf = (bytes: Uint8Array, maxOutputLength?: number) =>
  new Uint8Array(inflateSync(bytes, maxOutputLength !== undefined ? { maxOutputLength } : undefined));

function buildSyntheticEstimate(options?: {
  categoriesCount?: number;
  allowancesCount?: number;
  pricing?: 'fixed_price' | 'cost_plus';
  contingencyCents?: number | null;
}) {
  const categoriesCount = options?.categoriesCount ?? 4;
  const allowancesCount = options?.allowancesCount ?? 3;
  const pricing = options?.pricing ?? 'fixed_price';
  const contingencyCents = options?.contingencyCents ?? null;

  const template: EstimateTemplate = {
    id: 'sample-remodel-est',
    name: 'Sample Remodel Estimate Template',
    defaultMarkupBps: 2000,
    categories: Array.from({ length: categoriesCount }, (_, idx) => ({
      id: `cat-${idx + 1}`,
      code: `${(idx + 1) * 100}`,
      name: `Template Cat ${idx + 1}`,
      items: [],
    })),
  };

  const draft = readEstimateDraft(deriveDraft(template, 'SAMPLE-EST-1'));
  draft.taxRateBps = 850;
  draft.defaultMarkupBps = 2000;
  // Rename categories on the draft so they differ from estimate template names.
  draft.categories = Array.from({ length: categoriesCount }, (_, idx) => ({
    categoryId: `cat-${idx + 1}`,
    code: `${(idx + 1) * 100}`,
    name: `Draft Category ${idx + 1}`,
  }));
  draft.items = [];
  draft.lines = [];

  for (let idx = 0; idx < categoriesCount; idx += 1) {
    const categoryId = `cat-${idx + 1}`;
    const baseItemId = `item-base-${idx + 1}`;
    draft.items.push({
      itemId: baseItemId,
      categoryId,
      code: `${(idx + 1) * 100}.1`,
      name: `Base Scope ${idx + 1}`,
      grouped: idx === 0,
    });
    draft.lines.push({
      lineId: `line-base-${idx + 1}-a`,
      categoryId,
      itemId: baseItemId,
      name: `Base Labor ${idx + 1}`,
      unit: 'ls',
      quantityThousandths: 1000,
      unitCostCents: 100_000 * (idx + 1),
      markupBps: null,
      taxable: true,
      note: '',
      manualCostCents: null,
      link: 'calculated',
    });
    if (idx === 0) {
      draft.lines.push({
        lineId: `line-base-${idx + 1}-b`,
        categoryId,
        itemId: baseItemId,
        name: `Permit Pass-Through ${idx + 1}`,
        unit: 'ls',
        quantityThousandths: 1000,
        unitCostCents: 25_000,
        markupBps: 0,
        taxable: false,
        note: '',
        manualCostCents: null,
        link: 'calculated',
      });
    }
  }

  for (let a = 0; a < allowancesCount; a += 1) {
    const categoryId = `cat-${(a % categoriesCount) + 1}`;
    const itemId = `item-allow-${a + 1}`;
    const lineId = `line-allow-${a + 1}`;
    draft.items.push({
      itemId,
      categoryId,
      code: `900.${a + 1}`,
      name: `Sample Allowance ${a + 1}`,
      allowance: true,
      specification: `Allowance spec ${a + 1}`,
      allowanceBudget: { lineId },
    });
    draft.lines.push({
      lineId,
      categoryId,
      itemId,
      name: `Allowance Material ${a + 1}`,
      unit: 'ea',
      quantityThousandths: 1000,
      unitCostCents: 50_000 * (a + 1),
      markupBps: a === 1 ? 1500 : null,
      taxable: true,
      note: '',
      manualCostCents: null,
      link: 'calculated',
      allowance: true,
    });
  }

  const snapshot: JobSnapshot = {
    jobId: 'SAMPLE-EST-1',
    customerName: 'Alder Creek Sample Household',
    customerEmail: 'client@example.invalid',
    customerPhone: '555-0101',
    siteLabel: '118 Maple Court, Sampleburg, WA',
    templateId: template.id,
    draft,
    documents: [],
  };

  const basePacket = buildPacket(snapshot, 4, template, {
    business: syntheticContractBusiness,
    contract: { text: '', signerName: syntheticContractBusiness.signerName, signerTitle: syntheticContractBusiness.signerTitle },
  });
  const costPlusLines = pricing === 'cost_plus'
    ? basePacket.lines.map((line) => ({ lineId: line.id, label: line.name, markupBps: 2000 }))
    : [];
  const acceptedPacketNoDigest = {
    ...basePacket,
    contract: {
      wording: '',
      signerName: syntheticContractBusiness.signerName,
      signerTitle: syntheticContractBusiness.signerTitle,
      terms: { pricing, costPlusLines, contingencyCents },
    },
  };
  const packet = { ...acceptedPacketNoDigest, digest: estimatePacketDigest(acceptedPacketNoDigest) };
  const accepted: AcceptedContractSource = {
    estimateRevision: 4,
    acceptedAt: '2026-12-05T16:00:00.000Z',
    packet,
  };
  const proposal = proposalPaper({
    packet: { ...packet, contract: null },
    business: syntheticContractBusiness,
    projectName: packet.siteLabel,
    date: '2026-12-05',
    mode: 'accepted',
    requireAcceptedReady: true,
  });
  return { snapshot, accepted, proposal };
}

function readDocumentXml(docxBytes: Uint8Array): string {
  const parts = readDocxZip(docxBytes);
  const doc = parts.find((part) => part.name === 'word/document.xml')!;
  return new TextDecoder('utf-8').decode(extractZipPart(doc, docxCodecs));
}

test('multi-page PDF import preserves transparency groups and deduplicates shared resources across the 4-page fixture', () => {
  const bytes = syntheticRenderedAgreementPdf();
  // Single-page importer keeps refusing multi-page / transparency-group PDFs for L&I F625-030-000.
  assert.throws(() => importPdfPage(bytes, inflatePdf), PdfImportError);

  const imported = importPdfDocument(bytes, inflatePdf, { allowGroup: true });
  assert.equal(imported.pages.length, 4);
  assert.ok(imported.pages.every((page, idx) => page.pageIndex === idx && page.box.join(' ') === '0 0 612 792'));
  assert.ok(imported.pages.every((page) => page.group !== undefined), 'Transparency /Group preserved on every page');
  assert.deepEqual(imported.objects.map((obj) => obj.num), [3, 4, 5]);
});

test('pin verification checks invented 14/5/30 dimensions and refuses digest mismatch or split XML tokens', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  assert.equal(pin.bodyParagraphs, 14);
  assert.equal(pin.tables, 5);
  assert.equal(pin.places, 30);
  assert.deepEqual(templatePinClassCounts(pin), {
    app_value: 3,
    calculated: 12,
    explicit_input: 10,
    blank_until_signing: 5,
  });
  const verified = verifyOriginalTemplateDocx(docxBytes, pin, docxCodecs);
  assert.equal(verified.sha256, pin.templateSha256);

  // 1-bit change in the DOCX fails closed with template_digest_mismatch.
  const tampered = docxBytes.slice();
  tampered[tampered.length - 25] ^= 1;
  assert.throws(
    () => verifyOriginalTemplateDocx(tampered, pin, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_digest_mismatch',
  );

  // A token split across two <w:t> nodes fails closed with template_token_not_found even when digest matches.
  const xml = readDocumentXml(docxBytes);
  const splitXml = xml.replace('[[K02]]', '[[K0</w:t></w:r><w:r><w:t>2]]');
  const splitDocx = replaceDocxZipEntry(docxBytes, 'word/document.xml', new TextEncoder().encode(splitXml), docxCodecs);
  assert.throws(
    () => verifyOriginalTemplateDocx(splitDocx, pin, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_digest_mismatch',
  );
  const matchingPin = {
    ...pin,
    templateSha256: createHash('sha256').update(splitDocx).digest('hex'),
    templateByteLength: splitDocx.byteLength,
  };
  assert.throws(
    () => verifyOriginalTemplateDocx(splitDocx, matchingPin, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_token_not_found',
  );
});

test('fixed-price reconciliation ties pricing totals, repeating SOV/allowances, and fills DOCX preserving formatting and untouched sections', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  const { snapshot, accepted, proposal } = buildSyntheticEstimate({ categoriesCount: 4, allowancesCount: 3 });

  const reconciliation = reconcileOriginalTemplateMoney(accepted, snapshot, proposal);
  assert.equal(reconciliation.scheduleOfValues.length, 4);
  assert.equal(reconciliation.allowances.length, 3);
  assert.deepEqual(reconciliation.scheduleOfValues.map((row) => row.name), [
    'Draft Category 1', 'Draft Category 2', 'Draft Category 3', 'Draft Category 4',
  ]);
  assert.equal(reconciliation.pretaxCents + reconciliation.taxCents, reconciliation.totalCents);
  assert.equal(reconciliation.scheduleOfValues.reduce((sum, r) => sum + r.pretaxCents, 0), reconciliation.pretaxCents);
  assert.equal(reconciliation.fixedScopeTotalCents + reconciliation.allowancesTotalCents, reconciliation.totalCents);
  for (const allowance of reconciliation.allowances) {
    assert.equal(allowance.pretaxCents + allowance.taxCents, allowance.budgetCents);
    assert.ok(allowance.pretaxCents < allowance.budgetCents);
  }

  // Without explicit inputs, prefills are suggestions only and missingExplicitInputs stays separate from signingBlanks.
  const unconfirmed = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
  });
  assert.equal(unconfirmed.customerReady, false);
  assert.equal(unconfirmed.signingBlanks.length, 5);
  assert.ok(unconfirmed.missingExplicitInputs.includes('client.name'));
  assert.ok(unconfirmed.missingExplicitInputs.includes('allowances.row3.details'));
  assert.ok(!unconfirmed.missingExplicitInputs.includes('signing.clientSig'));
  assert.ok(unconfirmed.prefills.find((p) => p.key === 'scope.summary')!.suggestion!.includes('Revision 4'));

  // With all operator-confirmed explicit inputs + cancellationNoticeApplies: false, template fills cleanly.
  const explicitInputs = syntheticExplicitInputs({
    'allowances.row1.details': '900.1 Sample Allowance 1 — materials + install',
    'allowances.row2.details': '900.2 Sample Allowance 2 — fixtures',
    'allowances.row3.details': '900.3 Sample Allowance 3 — cloned overflow row',
  });
  const ready = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
    explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(ready.customerReady, true, ready.issues.join('; '));

  const filled = fillOriginalContractDocx(docxBytes, pin, ready, docxCodecs);
  assert.deepEqual(filled.clonedRows, [{ table: 2, added: 2 }, { table: 3, added: 1 }]);
  assert.equal(filled.signingBlanksPreserved, 5);

  const outXml = readDocumentXml(filled.docxBytes);
  assert.match(outXml, /<w:hyperlink r:id="rIdLink1">/);
  assert.match(outXml, /<w:tblHeader\/>/);
  assert.match(outXml, /<w:pageBreakBefore\/>/);
  assert.match(outXml, /SAMPLE BOLD CLAUSE P4/);
  assert.equal(outXml.includes('$$'), false);
  assert.match(outXml, /400 Draft Category 4/);
  assert.match(outXml, /900\.3 Sample Allowance 3 — cloned overflow row/);
  // Signing blanks became ruled blanks while leave_untouched addendum tokens stayed verbatim.
  assert.match(outXml, /Client Signature: ________________________/);
  assert.match(outXml, /\[\[K29\]\]/);
  assert.match(outXml, /\[\[K30\]\]/);
  // Untouched ZIP parts stay byte-for-byte identical.
  const origParts = new Map(readDocxZip(docxBytes).map((p) => [p.name, p.compressedBytes]));
  for (const part of readDocxZip(filled.docxBytes)) {
    if (part.name === 'word/document.xml') continue;
    assert.deepEqual(part.compressedBytes, origParts.get(part.name), `${part.name} preserved byte-for-byte`);
  }
});

test('source-bound accepted revision and prices cannot be overridden by pin config or typed inputs', () => {
  const { pin } = syntheticOriginalContractTemplate();
  const { snapshot, accepted, proposal } = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 0 });

  // 1. A pin attempting to mark pricing.total or acceptance.revision as explicit_input is rejected.
  const badPin = {
    ...pin,
    fields: pin.fields.map((field) => (
      field.source === 'pricing.total' ? { ...field, cls: 'explicit_input' as const } : field
    )),
  };
  assert.throws(
    () => validateOriginalTemplatePin(badPin),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid',
  );

  // 2. A pin reusing one key across calculated and explicit_input classes is rejected.
  const collisionPin = {
    ...pin,
    fields: pin.fields.map((field) => (
      field.key === 'client.name' ? { ...field, key: 'cost.grandTotal' } : field
    )),
  };
  assert.throws(
    () => validateOriginalTemplatePin(collisionPin),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid',
  );

  // 3. Typed explicitInputs attempting to override revision or total fail closed.
  const forbiddenOverrides: Record<string, string>[] = [
    { 'meta.revision': '99' },
    { 'cost.grandTotal': '1.00' },
    { 'cost.subtotal': '1.00' },
  ];
  for (const override of forbiddenOverrides) {
    assert.throws(
      () => resolveOriginalTemplatePlaces({
        pin,
        accepted,
        acceptedSnapshot: snapshot,
        proposal,
        business: syntheticContractBusiness,
        acceptedDate: '2026-12-05',
        generationDate: '2026-12-05',
        explicitInputs: syntheticExplicitInputs({ 'allowances.row1.details': 'None', ...override }),
        cancellationNoticeApplies: false,
      }),
      (error: unknown) => error instanceof OriginalTemplateError && error.code === 'reconciliation_mismatch',
    );
  }
});

test('unsupported branches fail closed: Cost-Plus cap gap, nonzero Contingency, expired registration, name mismatch, and cancellation notice', () => {
  const { pin } = syntheticOriginalContractTemplate();

  const costPlus = buildSyntheticEstimate({ pricing: 'cost_plus', allowancesCount: 0 });
  assert.throws(
    () => reconcileOriginalTemplateMoney(costPlus.accepted, costPlus.snapshot, costPlus.proposal),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'cost_plus_cap_unsupported' && /Draws engine does not enforce a pricing cap/.test(error.message),
  );

  const withContingency = buildSyntheticEstimate({ contingencyCents: 250_000 });
  assert.throws(
    () => reconcileOriginalTemplateMoney(withContingency.accepted, withContingency.snapshot, withContingency.proposal),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'contingency_not_supported_in_template',
  );

  const fixed = buildSyntheticEstimate({ categoriesCount: 1, allowancesCount: 0 });
  const blocked = resolveOriginalTemplatePlaces({
    pin,
    accepted: fixed.accepted,
    acceptedSnapshot: fixed.snapshot,
    proposal: fixed.proposal,
    business: { ...syntheticContractBusiness, contractorRegistrationExpirationDate: '2026-12-05' },
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: syntheticExplicitInputs({ 'contractor.legalName': 'Different Legal Entity LLC', 'allowances.row1.details': 'None' }),
    cancellationNoticeApplies: true,
  });
  assert.equal(blocked.customerReady, false);
  assert.ok(blocked.issues.some((msg) => /expiration date.*on or before 2026-12-05/i.test(msg)));
  assert.ok(blocked.issues.some((msg) => /does not match Settings business name/i.test(msg)));
  assert.ok(blocked.issues.some((msg) => /cancellation notice applies.*no approved cancellation notice form is held/i.test(msg)));
});

test('proof-stage options stay configurable (unused rows, zero-allowance None row, signing blank token preservation, BLANK keyword)', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  const { snapshot, accepted, proposal } = buildSyntheticEstimate({ categoriesCount: 1, allowancesCount: 0 });
  const explicitInputs = syntheticExplicitInputs({
    'allowances.row1.details': 'None',
    'signing.coClientLine': 'BLANK',
  });

  const keepTokenReport = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
    explicitInputs,
    cancellationNoticeApplies: false,
    proofOptions: { unusedRowMode: 'remove', zeroAllowanceMode: 'none_row', signingBlankMode: 'keep_token' },
  });
  assert.equal(keepTokenReport.customerReady, true, keepTokenReport.issues.join('; '));
  const filled = fillOriginalContractDocx(docxBytes, pin, keepTokenReport, docxCodecs);
  assert.deepEqual(filled.removedRows, [{ table: 2, removed: 1 }, { table: 3, removed: 1 }]);
  const xml = readDocumentXml(filled.docxBytes);
  assert.match(xml, /Client Signature: \[\[K25\]\]/, 'keep_token proof option preserves signing placeholder token');
  assert.match(xml, /Additional Client Line: \[\[K24\]\]/, 'BLANK keyword respects signingBlankMode=keep_token');
  assert.match(xml, />None</, 'zeroAllowanceMode=none_row preserves operator-confirmed None row');
});

test('defensive DOCX and PDF expansion limits reject inputs past configured byte and entry boundaries', () => {
  // Small ordinary synthetic DOCX entry (~600 bytes) checked against tight explicit bounds.
  const payload = 'sample-docx-boundary-text '.repeat(24); // 624 bytes
  const smallZip = createDocxZip([
    { name: 'a.xml', content: payload },
    { name: 'b.xml', content: payload },
  ], docxCodecs);

  // Within bounds passes cleanly.
  const parts = readDocxZip(smallZip, {
    maxArchiveBytes: smallZip.byteLength,
    maxPartCount: 2,
    maxPartUncompressedBytes: payload.length,
    maxTotalUncompressedBytes: payload.length * 2,
  });
  assert.equal(parts.length, 2);
  let observedCap: number | undefined;
  const extracted = extractZipPart(parts[0]!, {
    inflateRaw: (bytes, maxOutputLength) => {
      observedCap = maxOutputLength;
      return docxCodecs.inflateRaw(bytes, maxOutputLength);
    },
  }, { maxPartUncompressedBytes: payload.length });
  assert.equal(observedCap, payload.length, 'extractZipPart passes declared maxOutputLength cap to inflateRaw');
  assert.equal(extracted.byteLength, payload.length);

  // Exceeding archive bytes, entry count, per-part uncompressed bytes, or total uncompressed bytes fails closed.
  assert.throws(() => readDocxZip(smallZip, { maxArchiveBytes: smallZip.byteLength - 1 }), DocxZipError);
  assert.throws(() => readDocxZip(smallZip, { maxPartCount: 1 }), DocxZipError);
  assert.throws(() => readDocxZip(smallZip, { maxPartUncompressedBytes: payload.length - 1 }), DocxZipError);
  assert.throws(() => readDocxZip(smallZip, { maxTotalUncompressedBytes: payload.length * 2 - 1 }), DocxZipError);
  assert.throws(() => extractZipPart(parts[0]!, docxCodecs, { maxPartUncompressedBytes: payload.length - 1 }), DocxZipError);

  // Small ordinary 4-page synthetic PDF checked against tight stream and total decoded bounds.
  const pdfBytes = syntheticRenderedAgreementPdf();
  const pdfCheck = new PdfFile(pdfBytes, inflatePdf);
  const firstStream = pdfCheck.object(7);
  const decodedOnePage = pdfCheck.decode(firstStream.value, firstStream.stream!);
  assert.ok(decodedOnePage.byteLength > 100);

  let observedPdfCap: number | undefined;
  const trackedInflate = (bytes: Uint8Array, maxOutputLength?: number) => {
    observedPdfCap = maxOutputLength;
    return inflatePdf(bytes, maxOutputLength);
  };
  const okImport = importPdfDocument(pdfBytes, trackedInflate, {
    allowGroup: true,
    maxStreamUncompressedBytes: decodedOnePage.byteLength + 128,
    maxTotalUncompressedBytes: decodedOnePage.byteLength * 5,
  });
  assert.equal(okImport.pages.length, 4);
  assert.ok(observedPdfCap !== undefined && observedPdfCap <= decodedOnePage.byteLength + 128);

  // Below single-stream bound and below total-decoded bound both fail closed with PdfImportError.
  assert.throws(
    () => importPdfDocument(pdfBytes, inflatePdf, { allowGroup: true, maxStreamUncompressedBytes: decodedOnePage.byteLength - 1 }),
    PdfImportError,
  );
  assert.throws(
    () => importPdfDocument(pdfBytes, inflatePdf, { allowGroup: true, maxStreamUncompressedBytes: decodedOnePage.byteLength + 128, maxTotalUncompressedBytes: decodedOnePage.byteLength * 2 }),
    PdfImportError,
  );
});
