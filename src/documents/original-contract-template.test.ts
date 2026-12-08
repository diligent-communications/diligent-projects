import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { deflateRawSync, inflateRawSync, inflateSync } from 'node:zlib';
import { syntheticContractBusiness } from '../../checks/contract-paper-fixture.ts';
import {
  syntheticExplicitInputs,
  syntheticOriginalContractTemplate,
  syntheticRenderedAgreementPdf,
  syntheticZeroAllowanceInputs,
} from '../../checks/contract-template-fixture.ts';
import { deriveDraft, readEstimateDraft, type EstimateTemplate } from '../estimate/model.ts';
import { buildPacket, estimatePacketDigest } from '../jobs/packet.ts';
import type { JobSnapshot } from '../jobs/revision.ts';
import {
  composeContractPacket,
  ContractCompositionError,
  type AcceptedContractSource,
} from './contract-packet.ts';
import {
  createDocxZip,
  DocxZipError,
  extractZipPart,
  readDocxZip,
  replaceDocxZipEntry,
} from './docx-zip.ts';
import {
  fillOriginalContractDocx,
  originalContractPinSchema,
  OriginalTemplateError,
  parseAndVerifyAllowanceMarkupBasis,
  reconcileOriginalTemplateMoney,
  resolveOriginalTemplatePlaces,
  templatePinClassCounts,
  validateOriginalTemplatePin,
  verifyOriginalTemplateDocx,
  type OriginalContractTemplatePin,
} from './original-contract-template.ts';
import { importPdfDocument, importPdfPage, PdfFile, PdfImportError } from './pdf-page-import.ts';
import {
  proposalAllowanceDisclosureDigest,
  proposalPaper,
  type ProposalAllowanceDisclosureInput,
} from './proposal-paper.ts';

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

test('pin verification checks invented 14/5/36 dimensions and refuses digest mismatch or split XML tokens', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  assert.equal(pin.bodyParagraphs, 14);
  assert.equal(pin.tables, 5);
  assert.equal(pin.places, 36);
  assert.deepEqual(templatePinClassCounts(pin), {
    app_value: 3,
    calculated: 14,
    explicit_input: 14,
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
  assert.ok(unconfirmed.missingExplicitInputs.includes('allowances.row3.item'));
  assert.ok(unconfirmed.missingExplicitInputs.includes('allowances.row3.scope'));
  assert.ok(unconfirmed.missingExplicitInputs.includes('allowances.row3.markup'));
  assert.ok(!unconfirmed.missingExplicitInputs.includes('signing.clientSig'));
  assert.ok(unconfirmed.prefills.find((p) => p.key === 'scope.summary')!.suggestion!.includes('Revision 4'));

  // Fill refuses before rendering while any required non-signing place is unresolved.
  assert.throws(
    () => fillOriginalContractDocx(docxBytes, pin, unconfirmed, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_fill_incomplete',
  );

  // With all operator-confirmed explicit inputs (3 distinct typed inputs per allowance row) + cancellationNoticeApplies: false, template fills cleanly.
  const explicitInputs = syntheticExplicitInputs({
    'allowances.row1.item': '900.1 Sample Allowance 1',
    'allowances.row1.scope': 'Materials and delivery only',
    'allowances.row1.markup': '20%',
    'allowances.row2.item': '900.2 Sample Allowance 2',
    'allowances.row2.scope': 'Fixtures supply by contractor',
    'allowances.row2.markup': '15%',
    'allowances.row3.item': '900.3 Sample Allowance 3',
    'allowances.row3.scope': 'Cloned overflow row finish package',
    'allowances.row3.markup': '20%',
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
  // Exact per-cell placement of every allowance row field (item, scope, source-verified directCost, markup, pretax).
  assert.match(outXml, /900\.1 Sample Allowance 1<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?Materials and delivery only<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?\$500\.00<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?20%<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?\$600\.00/);
  assert.match(outXml, /900\.2 Sample Allowance 2<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?Fixtures supply by contractor<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?\$1,000\.00<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?15%<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?\$1,150\.00/);
  assert.match(outXml, /900\.3 Sample Allowance 3<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?Cloned overflow row finish package<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?\$1,500\.00<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?20%<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc>.*?\$1,800\.00/);
  // Signing blanks became ruled blanks while leave_untouched addendum tokens stayed verbatim.
  assert.match(outXml, /Client Signature: ________________________/);
  assert.deepEqual([...outXml.matchAll(/\[\[K\d+\]\]/g)].map((m) => m[0]), ['[[K35]]', '[[K36]]']);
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

  // 3. Typed explicitInputs attempting to override revision, total, or allowance directCost/pretax (including cloned rows) fail closed.
  const multi = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 3 });
  const forbiddenOverrides: Record<string, string>[] = [
    { 'meta.revision': '99' },
    { 'cost.grandTotal': '1.00' },
    { 'cost.subtotal': '1.00' },
    { 'allowances.row1.directCost': '1.00' },
    { 'allowances.row1.amount': '1.00' },
    { 'allowances.row3.directCost': '1.00' },
    { 'allowances.row3.amount': '1.00' },
  ];
  for (const override of forbiddenOverrides) {
    assert.throws(
      () => resolveOriginalTemplatePlaces({
        pin,
        accepted: multi.accepted,
        acceptedSnapshot: multi.snapshot,
        proposal: multi.proposal,
        business: syntheticContractBusiness,
        acceptedDate: '2026-12-05',
        generationDate: '2026-12-05',
        explicitInputs: syntheticExplicitInputs(override),
        cancellationNoticeApplies: false,
      }),
      (error: unknown) => error instanceof OriginalTemplateError && error.code === 'reconciliation_mismatch',
    );
  }
  // 4. Pin attempting to declare allowance.row.directCost or allowance.row.pretax as explicit_input,
  //    or an app_value/calculated field without a source binding, is rejected.
  for (const source of ['allowance.row.directCost', 'allowance.row.pretax'] as const) {
    const badAllowancePin = {
      ...pin,
      fields: pin.fields.map((field) => (field.source === source ? { ...field, cls: 'explicit_input' as const } : field)),
    };
    assert.throws(
      () => validateOriginalTemplatePin(badAllowancePin),
      (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid',
    );
  }
  const missingSourcePin = {
    ...pin,
    fields: pin.fields.map((field) => (field.key === 'meta.revision' ? { ...field, source: undefined } : field)),
  };
  assert.throws(
    () => validateOriginalTemplatePin(missingSourcePin),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid',
  );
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
    explicitInputs: syntheticZeroAllowanceInputs({ 'contractor.legalName': 'Different Legal Entity LLC' }),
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
  const explicitInputs = syntheticZeroAllowanceInputs({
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
  assert.match(xml, /Client Signature: \[\[K31\]\]/, 'keep_token proof option preserves signing placeholder token');
  assert.match(xml, /Additional Client Line: \[\[K30\]\]/, 'BLANK keyword respects signingBlankMode=keep_token');
  assert.match(xml, />None</, 'zeroAllowanceMode=none_row preserves operator-confirmed None row');
  // Only explicit signing blanks / untouched tokens (K30..K33, K35..K36) remain; ZERO non-signing placeholders!
  assert.deepEqual(
    [...xml.matchAll(/\[\[K\d+\]\]/g)].map((m) => m[0]),
    ['[[K30]]', '[[K31]]', '[[K32]]', '[[K33]]', '[[K35]]', '[[K36]]'],
  );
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

test('generic DOCX has zero unresolved non-signing placeholders across zero, one, and multiple invented allowance rows, and refuses missing required places before rendering', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  const allowedUntouchedTokens = ['[[K35]]', '[[K36]]'];

  // 1. Zero allowances: both none_row (remove & keep_blank) and remove modes leave zero unresolved non-signing tokens.
  const zero = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 0 });
  for (const mode of ['none_row', 'remove'] as const) {
    for (const unusedRowMode of ['remove', 'keep_blank'] as const) {
      const inputs = mode === 'none_row' ? syntheticZeroAllowanceInputs() : syntheticExplicitInputs();
      const report = resolveOriginalTemplatePlaces({
        pin,
        accepted: zero.accepted,
        acceptedSnapshot: zero.snapshot,
        proposal: zero.proposal,
        business: syntheticContractBusiness,
        acceptedDate: '2026-12-05',
        generationDate: '2026-12-05',
        explicitInputs: inputs,
        cancellationNoticeApplies: false,
        proofOptions: { zeroAllowanceMode: mode, unusedRowMode },
      });
      assert.equal(report.customerReady, true, `${mode}/${unusedRowMode}: ${report.issues.join('; ')}`);
      const filled = fillOriginalContractDocx(docxBytes, pin, report, docxCodecs);
      const outXml = readDocumentXml(filled.docxBytes);
      assert.deepEqual(
        [...outXml.matchAll(/\[\[K\d+\]\]/g)].map((m) => m[0]),
        allowedUntouchedTokens,
        `Zero allowances (${mode}/${unusedRowMode}) must leave zero non-signing placeholders`,
      );
    }
  }

  // Missing one of the 3 zero-allowance explicit inputs in none_row mode fails closed before rendering.
  const missingZeroScope = resolveOriginalTemplatePlaces({
    pin,
    accepted: zero.accepted,
    acceptedSnapshot: zero.snapshot,
    proposal: zero.proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: syntheticExplicitInputs({ 'allowances.row1.item': 'None', 'allowances.row1.markup': 'N/A' }),
    cancellationNoticeApplies: false,
  });
  assert.equal(missingZeroScope.customerReady, false);
  assert.ok(missingZeroScope.missingExplicitInputs.includes('allowances.row1.scope'));
  assert.throws(
    () => fillOriginalContractDocx(docxBytes, pin, missingZeroScope, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_fill_incomplete',
  );

  // 2. Single allowance row: both unusedRowMode=remove and unusedRowMode=keep_blank leave zero unresolved non-signing tokens.
  const one = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 1 });
  for (const unusedRowMode of ['remove', 'keep_blank'] as const) {
    const report = resolveOriginalTemplatePlaces({
      pin,
      accepted: one.accepted,
      acceptedSnapshot: one.snapshot,
      proposal: one.proposal,
      business: syntheticContractBusiness,
      acceptedDate: '2026-12-05',
      generationDate: '2026-12-05',
      explicitInputs: syntheticExplicitInputs({
        'allowances.row1.item': '900.1 Sample Allowance 1',
        'allowances.row1.scope': 'Single allowance material package',
        'allowances.row1.markup': '20%',
      }),
      cancellationNoticeApplies: false,
      proofOptions: { unusedRowMode },
    });
    assert.equal(report.customerReady, true, report.issues.join('; '));
    const filled = fillOriginalContractDocx(docxBytes, pin, report, docxCodecs);
    const outXml = readDocumentXml(filled.docxBytes);
    assert.deepEqual(
      [...outXml.matchAll(/\[\[K\d+\]\]/g)].map((m) => m[0]),
      allowedUntouchedTokens,
      `One allowance (${unusedRowMode}) must leave zero non-signing placeholders`,
    );
    assert.match(outXml, /Single allowance material package/);
  }

  // 3. Multiple allowance rows (4 allowances overflowing 2 sample rows) leave zero unresolved non-signing tokens.
  const four = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 4 });
  const fourInputs = syntheticExplicitInputs({
    'allowances.row1.item': '900.1 Sample Allowance 1',
    'allowances.row1.scope': 'Scope alpha',
    'allowances.row1.markup': '20%',
    'allowances.row2.item': '900.2 Sample Allowance 2',
    'allowances.row2.scope': 'Scope bravo',
    'allowances.row2.markup': '15%',
    'allowances.row3.item': '900.3 Sample Allowance 3',
    'allowances.row3.scope': 'Scope charlie',
    'allowances.row3.markup': '20%',
    'allowances.row4.item': '900.4 Sample Allowance 4',
    'allowances.row4.scope': 'Scope delta',
    'allowances.row4.markup': '20%',
  });
  const fourReport = resolveOriginalTemplatePlaces({
    pin,
    accepted: four.accepted,
    acceptedSnapshot: four.snapshot,
    proposal: four.proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: fourInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(fourReport.customerReady, true, fourReport.issues.join('; '));
  const fourFilled = fillOriginalContractDocx(docxBytes, pin, fourReport, docxCodecs);
  assert.deepEqual(fourFilled.clonedRows, [{ table: 3, added: 2 }]);
  const fourXml = readDocumentXml(fourFilled.docxBytes);
  assert.deepEqual(
    [...fourXml.matchAll(/\[\[K\d+\]\]/g)].map((m) => m[0]),
    allowedUntouchedTokens,
    'Four allowances must leave zero non-signing placeholders',
  );
  assert.match(fourXml, /Scope delta/);

  // 4. Belt-and-suspenders: a forged report claiming customerReady=true with a missing non-signing value refuses before rendering.
  const forged = {
    ...fourReport,
    resolvedValues: { ...fourReport.resolvedValues },
  };
  delete forged.resolvedValues['allowances.row4.scope'];
  assert.throws(
    () => fillOriginalContractDocx(docxBytes, pin, forged, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_fill_incomplete',
  );

  // 5. Required app_value place with missing source data (e.g. plans bound as app_value when job has no plans) refuses fill.
  const plansAsAppPin: OriginalContractTemplatePin = {
    ...pin,
    fields: pin.fields.map((field) => (
      field.key === 'scope.summary'
        ? { ...field, cls: 'app_value', source: 'acceptance.plans' }
        : field
    )),
  };
  const { 'scope.summary': _omitScope, ...inputsWithoutScope } = syntheticExplicitInputs({
    'allowances.row1.item': '900.1 Sample Allowance 1',
    'allowances.row1.scope': 'Single allowance material package',
    'allowances.row1.markup': '20%',
  });
  const missingAppReport = resolveOriginalTemplatePlaces({
    pin: plansAsAppPin,
    accepted: one.accepted,
    acceptedSnapshot: one.snapshot,
    proposal: one.proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: inputsWithoutScope,
    cancellationNoticeApplies: false,
  });
  assert.equal(missingAppReport.customerReady, false);
  assert.ok(missingAppReport.issues.some((issue) => /Missing required source value/i.test(issue)));
  assert.throws(
    () => fillOriginalContractDocx(docxBytes, plansAsAppPin, missingAppReport, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_fill_incomplete',
  );
});

test('allowance markup reconciliation rejects blended inference, tax-inclusive markup, unapproved markup, assumed zero, and rounding mismatch', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  const base = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 0 });
  const draft = readEstimateDraft(base.snapshot.draft!);
  // Add 4 synthetic allowance items covering every edge case:
  // A1: exact microPercent single rate (12.5% -> 12_500_000)
  // A2: explicit 0% single rate (0 bps -> absence still refused, explicit 0% accepted)
  // A3: mixed line markups ($1,000 @ 10% + $1,000 @ 20% -> direct $2,000, pretax $2,300 -> never inferred!)
  // A4: mixed line markups with non-integer blended rate ($502 @ 17% = $587.34 + $300 @ 15% = $345.00 -> direct $802, pretax $932.34)
  draft.items.push(
    { itemId: 'alw-exact', categoryId: 'cat-1', code: '901', name: 'Exact Rate Allowance', allowance: true },
    { itemId: 'alw-zero', categoryId: 'cat-1', code: '902', name: 'Zero Markup Allowance', allowance: true },
    { itemId: 'alw-mixed-even', categoryId: 'cat-2', code: '903', name: 'Mixed Even Allowance', allowance: true },
    { itemId: 'alw-mixed-split', categoryId: 'cat-2', code: '904', name: 'Mixed Split Allowance', allowance: true },
  );
  draft.lines.push(
    { lineId: 'l-exact', categoryId: 'cat-1', itemId: 'alw-exact', name: 'Exact material', unit: 'ls', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: null, markupMicroPercent: 12_500_000, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l-zero', categoryId: 'cat-1', itemId: 'alw-zero', name: 'Zero markup material', unit: 'ls', quantityThousandths: 1000, unitCostCents: 80_000, markupBps: 0, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l-mix-a', categoryId: 'cat-2', itemId: 'alw-mixed-even', name: 'Mixed part A', unit: 'ls', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 1000, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l-mix-b', categoryId: 'cat-2', itemId: 'alw-mixed-even', name: 'Mixed part B', unit: 'ls', quantityThousandths: 1000, unitCostCents: 100_000, markupBps: 2000, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l-split-a', categoryId: 'cat-2', itemId: 'alw-mixed-split', name: 'Split material', unit: 'ea', quantityThousandths: 4000, unitCostCents: 12_550, markupBps: 1700, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l-split-b', categoryId: 'cat-2', itemId: 'alw-mixed-split', name: 'Split install', unit: 'ls', quantityThousandths: 1000, unitCostCents: 30_000, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
  );

  const snapshot: JobSnapshot = { ...base.snapshot, draft };
  const template: EstimateTemplate = {
    id: 'sample-remodel-est',
    name: 'Sample Remodel Estimate Template',
    defaultMarkupBps: 2000,
    categories: draft.categories.map((c) => ({ id: c.categoryId, code: c.code, name: c.name, items: [] })),
  };
  const basePacket = buildPacket(snapshot, 4, template, {
    business: syntheticContractBusiness,
    contract: { text: '', signerName: syntheticContractBusiness.signerName, signerTitle: syntheticContractBusiness.signerTitle },
  });
  const noDigest = {
    ...basePacket,
    contract: {
      wording: '',
      signerName: syntheticContractBusiness.signerName,
      signerTitle: syntheticContractBusiness.signerTitle,
      terms: { pricing: 'fixed_price' as const, costPlusLines: [], contingencyCents: null },
    },
  };
  const packet = { ...noDigest, digest: estimatePacketDigest(noDigest) };
  const accepted: AcceptedContractSource = { estimateRevision: 4, acceptedAt: '2026-12-05T16:00:00.000Z', packet };
  const proposal = proposalPaper({
    packet: { ...packet, contract: null },
    business: syntheticContractBusiness,
    projectName: packet.siteLabel,
    date: '2026-12-05',
    mode: 'accepted',
    requireAcceptedReady: true,
  });

  const rec = reconcileOriginalTemplateMoney(accepted, snapshot, proposal);
  const [alwExact, alwZero, alwMixedEven, alwMixedSplit] = rec.allowances;
  assert.equal(alwExact!.inferredMarkupMicroPercent, 12_500_000);
  assert.equal(alwExact!.markupReconciliationStatus, 'unambiguous');
  assert.equal(alwZero!.inferredMarkupMicroPercent, 0);
  assert.equal(alwZero!.markupReconciliationStatus, 'unambiguous');
  assert.equal(alwMixedEven!.inferredMarkupMicroPercent, null, 'Mixed line markups must never infer a blended 15% rate');
  assert.equal(alwMixedEven!.markupReconciliationStatus, 'mixed_line_markups');
  assert.equal(alwMixedSplit!.inferredMarkupMicroPercent, null);
  assert.equal(alwMixedSplit!.markupReconciliationStatus, 'mixed_line_markups');

  // Verify direct markup basis verifier on negative cases:
  assert.equal(parseAndVerifyAllowanceMarkupBasis('', alwZero!).ok, false, 'Absence is never assumed zero');
  assert.equal(parseAndVerifyAllowanceMarkupBasis('0%', alwExact!).ok, false, '0% rejected when pretax > directCost');
  assert.equal(parseAndVerifyAllowanceMarkupBasis('22.0625%', alwExact!).ok, false, 'Tax-inclusive markup rejected');
  assert.equal(parseAndVerifyAllowanceMarkupBasis('15%', alwExact!).ok, false, 'Unapproved rate differing from accepted 12.5% rejected');
  assert.equal(parseAndVerifyAllowanceMarkupBasis('16.25%', alwMixedSplit!).ok, false, '1-cent rounding mismatch ($932.33 vs $932.34) rejected');
  assert.equal(parseAndVerifyAllowanceMarkupBasis('10%', alwMixedEven!).ok, false, 'Non-reconciling component rate rejected');
  assert.equal(parseAndVerifyAllowanceMarkupBasis('Standard markup', alwMixedEven!).ok, false, 'Unverifiable prose rejected');
  assert.equal(parseAndVerifyAllowanceMarkupBasis('12.5%', alwExact!).ok, true);
  assert.equal(parseAndVerifyAllowanceMarkupBasis('0%', alwZero!).ok, true);
  assert.equal(parseAndVerifyAllowanceMarkupBasis('15%', alwMixedEven!).ok, true);
  assert.equal(parseAndVerifyAllowanceMarkupBasis('$130.34 fixed markup', alwMixedSplit!).ok, true);

  // Suggestions never prefill a blended rate for mixed allowances; valid explicit agreed markups reconcile and fill cleanly.
  const probe = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
  });
  assert.equal(probe.prefills.find((p) => p.key === 'allowances.row1.markup')!.suggestion, '12.5%');
  assert.equal(probe.prefills.find((p) => p.key === 'allowances.row2.markup')!.suggestion, '0%');
  assert.equal(probe.prefills.find((p) => p.key === 'allowances.row3.markup')!.suggestion, null);
  assert.equal(probe.prefills.find((p) => p.key === 'allowances.row4.markup')!.suggestion, null);

  // Bad markup on row 4 (16.25% -> $932.33 != $932.34) fails closed before DOCX render.
  const baseRowInputs = syntheticExplicitInputs({
    'allowances.row1.item': '901 Exact Rate Allowance',
    'allowances.row1.scope': 'Exact scope',
    'allowances.row1.markup': '12.5%',
    'allowances.row2.item': '902 Zero Markup Allowance',
    'allowances.row2.scope': 'Pass-through zero markup',
    'allowances.row2.markup': '0%',
    'allowances.row3.item': '903 Mixed Even Allowance',
    'allowances.row3.scope': 'Combined scope A + B',
    'allowances.row3.markup': '15%',
    'allowances.row4.item': '904 Mixed Split Allowance',
    'allowances.row4.scope': 'Material + install split',
    'allowances.row4.markup': '16.25%',
  });
  const mismatched = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
    explicitInputs: baseRowInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(mismatched.customerReady, false);
  assert.ok(mismatched.issues.some((issue) => /reconciles to \$932\.33, not included pretax allowance \(\$932\.34\)/.test(issue)));
  assert.throws(
    () => fillOriginalContractDocx(docxBytes, pin, mismatched, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_fill_incomplete',
  );

  // With exact reconciling fixed markup ($130.34), all 4 rows fill cleanly with zero unresolved non-signing placeholders.
  const reconciled = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
    explicitInputs: { ...baseRowInputs, 'allowances.row4.markup': '$130.34 fixed markup' },
    cancellationNoticeApplies: false,
  });
  assert.equal(reconciled.customerReady, true, reconciled.issues.join('; '));
  const filled = fillOriginalContractDocx(docxBytes, pin, reconciled, docxCodecs);
  const outXml = readDocumentXml(filled.docxBytes);
  assert.deepEqual([...outXml.matchAll(/\[\[K\d+\]\]/g)].map((m) => m[0]), ['[[K35]]', '[[K36]]']);
  assert.match(outXml, /\$130\.34 fixed markup/);
  assert.match(outXml, /\$802\.00/);
  assert.match(outXml, /\$932\.34/);

  // Single-rate per-line rounding edge ($0.03 + $0.03 at 15% => per-line $0.03 + $0.03 = $0.06, aggregate $0.06 * 1.15 = $0.07):
  // preserves true frozen 15% via Estimate line pricing/rounding and rejects substitute 0% or $0.00 fee.
  const roundBase = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 0 });
  const roundDraft = readEstimateDraft(roundBase.snapshot.draft!);
  roundDraft.items.push({ itemId: 'alw-round', categoryId: 'cat-1', code: '905', name: 'Rounding Edge Allowance', allowance: true });
  roundDraft.lines.push(
    { lineId: 'l-rnd-a', categoryId: 'cat-1', itemId: 'alw-round', name: 'Part 1', unit: 'ea', quantityThousandths: 1000, unitCostCents: 3, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l-rnd-b', categoryId: 'cat-1', itemId: 'alw-round', name: 'Part 2', unit: 'ea', quantityThousandths: 1000, unitCostCents: 3, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
  );
  const roundSnap: JobSnapshot = { ...roundBase.snapshot, draft: roundDraft };
  const roundBasePacket = buildPacket(roundSnap, 4, template, {
    business: syntheticContractBusiness,
    contract: { text: '', signerName: syntheticContractBusiness.signerName, signerTitle: syntheticContractBusiness.signerTitle },
  });
  const roundNoDigest = {
    ...roundBasePacket,
    contract: {
      wording: '',
      signerName: syntheticContractBusiness.signerName,
      signerTitle: syntheticContractBusiness.signerTitle,
      terms: { pricing: 'fixed_price' as const, costPlusLines: [], contingencyCents: null },
    },
  };
  const roundPacket = { ...roundNoDigest, digest: estimatePacketDigest(roundNoDigest) };
  const roundAccepted: AcceptedContractSource = { estimateRevision: 4, acceptedAt: '2026-12-05T16:00:00.000Z', packet: roundPacket };
  const roundProposal = proposalPaper({
    packet: { ...roundPacket, contract: null },
    business: syntheticContractBusiness,
    projectName: roundPacket.siteLabel,
    date: '2026-12-05',
    mode: 'accepted',
    requireAcceptedReady: true,
  });
  const roundRec = reconcileOriginalTemplateMoney(roundAccepted, roundSnap, roundProposal);
  assert.equal(roundRec.allowances[0]!.inferredMarkupMicroPercent, 15_000_000);
  assert.equal(roundRec.allowances[0]!.markupReconciliationStatus, 'unambiguous');
  assert.equal(roundRec.allowances[0]!.pricingBasis, 'per_line');
  assert.equal(parseAndVerifyAllowanceMarkupBasis('15%', roundRec.allowances[0]!).ok, true);
  const subZero = parseAndVerifyAllowanceMarkupBasis('0%', roundRec.allowances[0]!);
  assert.equal(subZero.ok, false);
  if (!subZero.ok) assert.equal(subZero.reason, 'unapproved_markup');
  const subFee = parseAndVerifyAllowanceMarkupBasis('$0.00', roundRec.allowances[0]!);
  assert.equal(subFee.ok, false);
  if (!subFee.ok) assert.equal(subFee.reason, 'unapproved_markup');
});

test('single-rate allowance reconciliation reuses Estimate line and grouped rounding, rejects substitute rates/fees, and fails closed on missing provenance or 1-cent tamper', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  const base = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 0 });
  const draft = readEstimateDraft(base.snapshot.draft!);

  // 1. Ungrouped single-rate allowance: two $100.10 lines at 15% => per-line $115.12 + $115.12 = $230.24 vs aggregate $230.23.
  // 2. Grouped single-rate allowance: two 1.5 x $100.01 lines at 15% => direct $300.04, grouped pretax $345.03 vs aggregate $345.05.
  draft.items.push(
    { itemId: 'alw-per-line', categoryId: 'cat-1', code: '910', name: 'Per-Line Rounded Allowance', allowance: true },
    { itemId: 'alw-grouped', categoryId: 'cat-2', code: '911', name: 'Grouped Fractional Allowance', allowance: true, grouped: true },
  );
  draft.lines.push(
    { lineId: 'l-pl-1', categoryId: 'cat-1', itemId: 'alw-per-line', name: 'Lot A', unit: 'lot', quantityThousandths: 1000, unitCostCents: 10_010, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l-pl-2', categoryId: 'cat-1', itemId: 'alw-per-line', name: 'Lot B', unit: 'lot', quantityThousandths: 1000, unitCostCents: 10_010, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l-gr-1', categoryId: 'cat-2', itemId: 'alw-grouped', name: 'Panel A', unit: 'ea', quantityThousandths: 1500, unitCostCents: 10_001, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
    { lineId: 'l-gr-2', categoryId: 'cat-2', itemId: 'alw-grouped', name: 'Panel B', unit: 'ea', quantityThousandths: 1500, unitCostCents: 10_001, markupBps: 1500, taxable: true, note: '', manualCostCents: null, link: 'calculated', allowance: true },
  );

  const snapshot: JobSnapshot = { ...base.snapshot, draft };
  const template: EstimateTemplate = {
    id: 'sample-remodel-est',
    name: 'Sample Remodel Estimate Template',
    defaultMarkupBps: 2000,
    categories: draft.categories.map((c) => ({ id: c.categoryId, code: c.code, name: c.name, items: [] })),
  };
  const basePacket = buildPacket(snapshot, 4, template, {
    business: syntheticContractBusiness,
    contract: { text: '', signerName: syntheticContractBusiness.signerName, signerTitle: syntheticContractBusiness.signerTitle },
  });
  const noDigest = {
    ...basePacket,
    contract: {
      wording: '',
      signerName: syntheticContractBusiness.signerName,
      signerTitle: syntheticContractBusiness.signerTitle,
      terms: { pricing: 'fixed_price' as const, costPlusLines: [], contingencyCents: null },
    },
  };
  const packet = { ...noDigest, digest: estimatePacketDigest(noDigest) };
  const accepted: AcceptedContractSource = { estimateRevision: 4, acceptedAt: '2026-12-05T16:00:00.000Z', packet };
  const proposal = proposalPaper({
    packet: { ...packet, contract: null },
    business: syntheticContractBusiness,
    projectName: packet.siteLabel,
    date: '2026-12-05',
    mode: 'accepted',
    requireAcceptedReady: true,
  });

  const rec = reconcileOriginalTemplateMoney(accepted, snapshot, proposal);
  assert.equal(rec.allowances.length, 2);
  const [perLineRow, groupedRow] = rec.allowances;

  // Verify exact preserved amounts and frozen single rate for both per-line and grouped rounding.
  assert.equal(perLineRow!.directCostCents, 20_020);
  assert.equal(perLineRow!.pretaxCents, 23_024);
  assert.equal(perLineRow!.inferredMarkupMicroPercent, 15_000_000);
  assert.equal(perLineRow!.markupReconciliationStatus, 'unambiguous');
  assert.equal(perLineRow!.pricingBasis, 'per_line');
  assert.deepEqual(perLineRow!.lines.map((l) => l.pretaxCents), [11_512, 11_512]);

  assert.equal(groupedRow!.directCostCents, 30_004);
  assert.equal(groupedRow!.pretaxCents, 34_503);
  assert.equal(groupedRow!.inferredMarkupMicroPercent, 15_000_000);
  assert.equal(groupedRow!.markupReconciliationStatus, 'unambiguous');
  assert.equal(groupedRow!.pricingBasis, 'grouped');

  // True frozen 15% passes; substitute rates (even ones yielding identical cents) and dollar fees fail closed.
  assert.equal(parseAndVerifyAllowanceMarkupBasis('15%', perLineRow!).ok, true);
  assert.equal(parseAndVerifyAllowanceMarkupBasis('15.0%', perLineRow!).ok, true);
  for (const bad of ['15.005%', '15.004%', '$30.04', '$30.04 fixed markup', '0%']) {
    const res = parseAndVerifyAllowanceMarkupBasis(bad, perLineRow!);
    assert.equal(res.ok, false, `Expected refusal for ${bad}`);
    if (!res.ok) assert.equal(res.reason, 'unapproved_markup');
  }
  assert.equal(parseAndVerifyAllowanceMarkupBasis('15%', groupedRow!).ok, true);
  for (const bad of ['14.994667%', '$44.99', '0%']) {
    const res = parseAndVerifyAllowanceMarkupBasis(bad, groupedRow!);
    assert.equal(res.ok, false, `Expected refusal for grouped ${bad}`);
    if (!res.ok) assert.equal(res.reason, 'unapproved_markup');
  }

  // Missing line provenance fails closed with missing_provenance for true rate and unapproved_markup for substitutes/fees.
  const noLinesRow = { ...perLineRow!, lines: [] };
  const missingProv = parseAndVerifyAllowanceMarkupBasis('15%', noLinesRow);
  assert.equal(missingProv.ok, false);
  if (!missingProv.ok) assert.equal(missingProv.reason, 'missing_provenance');
  const missingSub = parseAndVerifyAllowanceMarkupBasis('15.005%', noLinesRow);
  assert.equal(missingSub.ok, false);
  if (!missingSub.ok) assert.equal(missingSub.reason, 'unapproved_markup');
  const missingFee = parseAndVerifyAllowanceMarkupBasis('$30.04', noLinesRow);
  assert.equal(missingFee.ok, false);
  if (!missingFee.ok) assert.equal(missingFee.reason, 'unapproved_markup');

  // Tampering a single saved line or row total by 1 cent fails closed with reconciliation_mismatch (no cent loosening).
  const tamperedRow = { ...perLineRow!, pretaxCents: 23_025 };
  const tamperCheck = parseAndVerifyAllowanceMarkupBasis('15%', tamperedRow);
  assert.equal(tamperCheck.ok, false);
  if (!tamperCheck.ok) assert.equal(tamperCheck.reason, 'reconciliation_mismatch');
  const tamperedLine = {
    ...perLineRow!,
    lines: [
      { ...perLineRow!.lines[0]!, pretaxCents: 11_513 },
      perLineRow!.lines[1]!,
    ],
  };
  const tamperLineCheck = parseAndVerifyAllowanceMarkupBasis('15%', tamperedLine);
  assert.equal(tamperLineCheck.ok, false);
  if (!tamperLineCheck.ok) assert.equal(tamperLineCheck.reason, 'reconciliation_mismatch');

  // Reconciler fails closed when frozen packet.lines is missing a saved allowance row or acceptedSnapshot is missing.
  const missingPacketRowNoDigest = {
    ...noDigest,
    lines: noDigest.lines.filter((line) => line.id !== 'l-pl-2'),
  };
  const missingPacketRow = { ...missingPacketRowNoDigest, digest: estimatePacketDigest(missingPacketRowNoDigest) };
  assert.throws(
    () => reconcileOriginalTemplateMoney({ ...accepted, packet: missingPacketRow }, snapshot, proposal),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'allowance_reconciliation_mismatch',
  );
  assert.throws(
    () => reconcileOriginalTemplateMoney(accepted, null, proposal),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'accepted_revision_unavailable',
  );

  // Full DOCX fill with both allowances using explicit inputs and with calculated markup binding both succeed cleanly.
  const probe = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
  });
  assert.equal(probe.prefills.find((p) => p.key === 'allowances.row1.markup')?.suggestion, '15%');
  assert.match(probe.prefills.find((p) => p.key === 'allowances.row1.markup')?.note ?? '', /per-line estimate rounding/i);
  assert.equal(probe.prefills.find((p) => p.key === 'allowances.row2.markup')?.suggestion, '15%');
  assert.match(probe.prefills.find((p) => p.key === 'allowances.row2.markup')?.note ?? '', /grouped estimate rounding/i);

  const ready = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
    explicitInputs: syntheticExplicitInputs({
      'allowances.row1.item': '910 Per-Line Rounded Allowance',
      'allowances.row1.scope': 'Lots A and B',
      'allowances.row1.markup': '15%',
      'allowances.row2.item': '911 Grouped Fractional Allowance',
      'allowances.row2.scope': 'Panels A and B',
      'allowances.row2.markup': '15%',
    }),
    cancellationNoticeApplies: false,
  });
  assert.equal(ready.customerReady, true, ready.issues.join('; '));
  const filled = fillOriginalContractDocx(docxBytes, pin, ready, docxCodecs);
  const xml = readDocumentXml(filled.docxBytes);
  assert.deepEqual([...xml.matchAll(/\[\[K\d+\]\]/g)].map((m) => m[0]), ['[[K35]]', '[[K36]]']);
  assert.match(xml, /\$200\.20/);
  assert.match(xml, /\$230\.24/);
  assert.match(xml, /\$300\.04/);
  assert.match(xml, /\$345\.03/);

  // Calculated markup pin (no explicit markup input) also resolves true frozen 15% cleanly without blocking.
  const calculatedMarkupPin: OriginalContractTemplatePin = {
    ...pin,
    fields: pin.fields.map((field) => (
      field.source === 'allowance.row.markup'
        ? { ...field, cls: 'calculated' }
        : field
    )),
  };
  const calcReady = resolveOriginalTemplatePlaces({
    pin: calculatedMarkupPin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
    explicitInputs: syntheticExplicitInputs({
      'allowances.row1.item': '910 Per-Line Rounded Allowance',
      'allowances.row1.scope': 'Lots A and B',
      'allowances.row2.item': '911 Grouped Fractional Allowance',
      'allowances.row2.scope': 'Panels A and B',
    }),
    cancellationNoticeApplies: false,
  });
  assert.equal(calcReady.customerReady, true, calcReady.issues.join('; '));
  assert.equal(calcReady.resolvedValues['allowances.row1.markup'], '15%');
  assert.equal(calcReady.resolvedValues['allowances.row2.markup'], '15%');
});

test('repeating allowance rows support multiple typed inputs in the same cell and paragraph with exact per-field placement', () => {
  // Build a minimal synthetic DOCX with one allowance table where cell 0 has TWO tokens on paragraph 0 AND a third token on paragraph 1.
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
<w:p><w:r><w:t>Revision [[R1]]</w:t></w:r></w:p>
<w:tbl>
  <w:tr><w:tc><w:p><w:r><w:t>Details</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cost</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Pretax</w:t></w:r></w:p></w:tc></w:tr>
  <w:tr>
    <w:tc>
      <w:p><w:r><w:t>Item [[A1]] — Markup [[M1]]</w:t></w:r></w:p>
      <w:p><w:r><w:t>Responsibility: [[S1]]</w:t></w:r></w:p>
    </w:tc>
    <w:tc><w:p><w:r><w:t>$[[D1]]</w:t></w:r></w:p></w:tc>
    <w:tc><w:p><w:r><w:t>$[[P1]]</w:t></w:r></w:p></w:tc>
  </w:tr>
</w:tbl>
</w:body></w:document>`;
  const customDocx = createDocxZip([
    { name: '[Content_Types].xml', content: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: 'word/document.xml', content: docXml },
  ], docxCodecs);
  const customPin = validateOriginalTemplatePin({
    schema: originalContractPinSchema,
    templateId: 'same-cell-allowance-test',
    templateSha256: createHash('sha256').update(customDocx).digest('hex'),
    templateByteLength: customDocx.byteLength,
    bodyParagraphs: 1,
    tables: 1,
    places: 6,
    fields: [
      { loc: 'P0#0', paragraphInCell: 0, token: '[[R1]]', dollarPrefixed: false, key: 'meta.rev', cls: 'calculated', source: 'acceptance.revision' },
      { loc: 'T0.r1.c0#0', paragraphInCell: 0, token: '[[A1]]', dollarPrefixed: false, key: 'alw.1.title', cls: 'explicit_input', source: 'allowance.row.label', repeatGroup: 'allowance', repeatIndex: 1, repeatKeyTemplate: 'alw.{n}.title' },
      { loc: 'T0.r1.c0#1', paragraphInCell: 0, token: '[[M1]]', dollarPrefixed: false, key: 'alw.1.markup', cls: 'explicit_input', source: 'allowance.row.markup', repeatGroup: 'allowance', repeatIndex: 1, repeatKeyTemplate: 'alw.{n}.markup' },
      { loc: 'T0.r1.c0#2', paragraphInCell: 1, token: '[[S1]]', dollarPrefixed: false, key: 'alw.1.resp', cls: 'explicit_input', repeatGroup: 'allowance', repeatIndex: 1, repeatKeyTemplate: 'alw.{n}.resp' },
      { loc: 'T0.r1.c1#0', paragraphInCell: 0, token: '[[D1]]', dollarPrefixed: true, key: 'alw.1.direct', cls: 'calculated', source: 'allowance.row.directCost', repeatGroup: 'allowance', repeatIndex: 1, repeatKeyTemplate: 'alw.{n}.direct' },
      { loc: 'T0.r1.c2#0', paragraphInCell: 0, token: '[[P1]]', dollarPrefixed: true, key: 'alw.1.pretax', cls: 'calculated', source: 'allowance.row.pretax', repeatGroup: 'allowance', repeatIndex: 1, repeatKeyTemplate: 'alw.{n}.pretax' },
    ],
  });

  const two = buildSyntheticEstimate({ categoriesCount: 1, allowancesCount: 2 });
  const report = resolveOriginalTemplatePlaces({
    pin: customPin,
    accepted: two.accepted,
    acceptedSnapshot: two.snapshot,
    proposal: two.proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: {
      'alw.1.title': 'Tile Allowance',
      'alw.1.markup': '20%',
      'alw.1.resp': 'Contractor supplies tile',
      'alw.2.title': 'Lighting Allowance',
      'alw.2.markup': '15%',
      'alw.2.resp': 'Owner selects fixtures',
    },
    cancellationNoticeApplies: false,
  });
  assert.equal(report.customerReady, true, report.issues.join('; '));
  const filled = fillOriginalContractDocx(customDocx, customPin, report, docxCodecs);
  assert.deepEqual(filled.clonedRows, [{ table: 0, added: 1 }]);
  const xml = readDocumentXml(filled.docxBytes);
  assert.equal(xml.includes('[['), false, 'Zero unresolved placeholders remain in multi-token cell fixture');
  assert.match(xml, /Item Tile Allowance — Markup 20%<\/w:t><\/w:r><\/w:p>\s*<w:p><w:r><w:t>Responsibility: Contractor supplies tile/);
  assert.match(xml, /Item Lighting Allowance — Markup 15%<\/w:t><\/w:r><\/w:p>\s*<w:p><w:r><w:t>Responsibility: Owner selects fixtures/);
});

test('composeContractPacket validates v1 legacy and v2 versioned allowance disclosure provenance independently', () => {
  const { accepted, proposal: legacyV1Proposal } = buildSyntheticEstimate({ categoriesCount: 1, allowancesCount: 1 });
  const approvedV2: ProposalAllowanceDisclosureInput = {
    version: 2,
    paper: 'proposal.allowance_disclosure',
    body: 'Synthetic v2 approved disclosure text for unit test.',
    sha256: proposalAllowanceDisclosureDigest('Synthetic v2 approved disclosure text for unit test.'),
    wordingSha256: '1'.repeat(64),
    source: 'Synthetic Approved Pack',
    loadedAt: '2026-12-06T10:00:00.000Z',
  };
  const v2Proposal = proposalPaper({
    packet: { ...accepted.packet, contract: null },
    business: syntheticContractBusiness,
    projectName: accepted.packet.siteLabel,
    date: '2026-12-05',
    mode: 'accepted',
    requireAcceptedReady: true,
    allowanceDisclosure: approvedV2,
  });

  // Legacy v1 accepted proposal composes cleanly even when v2 approved disclosures exist.
  const composedV1 = composeContractPacket({
    accepted,
    proposal: legacyV1Proposal,
    business: syntheticContractBusiness,
    approvedAllowanceDisclosures: [approvedV2],
  });
  assert.equal(composedV1.proposal.model.allowances?.disclosure, undefined);

  // Versioned v2 accepted proposal composes cleanly when provenance matches approvedAllowanceDisclosures.
  const composedV2 = composeContractPacket({
    accepted,
    proposal: v2Proposal,
    business: syntheticContractBusiness,
    approvedAllowanceDisclosures: [approvedV2],
  });
  assert.equal(composedV2.proposal.model.allowances?.disclosure?.version, 2);
  assert.equal(composedV2.proposal.model.allowances?.disclosure?.source, 'Synthetic Approved Pack');

  // Self-consistent forged v2 proposal disclosure NOT in approvedAllowanceDisclosures fails closed with proposal_mismatch.
  const forgedBody = 'Forged self-consistent disclosure never approved in wording store.';
  const forgedV2 = proposalPaper({
    packet: { ...accepted.packet, contract: null },
    business: syntheticContractBusiness,
    projectName: accepted.packet.siteLabel,
    date: '2026-12-05',
    mode: 'accepted',
    requireAcceptedReady: true,
    allowanceDisclosure: {
      version: 2,
      paper: 'proposal.allowance_disclosure',
      body: forgedBody,
      sha256: proposalAllowanceDisclosureDigest(forgedBody),
      wordingSha256: '2'.repeat(64),
      source: 'Forged Pack',
      loadedAt: '2026-12-06T10:00:00.000Z',
    },
  });
  assert.throws(
    () => composeContractPacket({
      accepted,
      proposal: forgedV2,
      business: syntheticContractBusiness,
      approvedAllowanceDisclosures: [approvedV2],
    }),
    (error: unknown) => error instanceof ContractCompositionError && error.code === 'proposal_mismatch',
  );
});

/** Strict XML 1.0 well-formedness check for DOCX ZIP parts (catches unescaped &, <, bad nesting, duplicate attrs). */
function assertWellFormedXml(xml: string, partName: string): void {
  const entityPattern = /^&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/;
  let pos = 0;
  if (xml.startsWith('<?xml')) {
    const endDecl = xml.indexOf('?>');
    assert.ok(endDecl > 0, `${partName}: unterminated XML declaration`);
    pos = endDecl + 2;
  }
  const stack: string[] = [];
  let rootCount = 0;
  const checkText = (text: string, inAttr: boolean) => {
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        assert.ok(
          i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff,
          `${partName}: lone UTF-16 high surrogate U+${code.toString(16).toUpperCase().padStart(4, '0')}`,
        );
        i += 1;
        continue;
      }
      assert.ok(
        !(code >= 0xdc00 && code <= 0xdfff),
        `${partName}: lone UTF-16 low surrogate U+${code.toString(16).toUpperCase().padStart(4, '0')}`,
      );
      assert.ok(
        code === 0x09
          || code === 0x0a
          || code === 0x0d
          || (code >= 0x20 && code <= 0xd7ff)
          || (code >= 0xe000 && code <= 0xfffd),
        `${partName}: forbidden XML 1.0 character U+${code.toString(16).toUpperCase().padStart(4, '0')}`,
      );
      if (ch === '<') assert.fail(`${partName}: unescaped "<" in ${inAttr ? 'attribute' : 'text'}`);
      if (ch === '&') {
        assert.ok(entityPattern.test(text.slice(i)), `${partName}: unescaped "&" near ${JSON.stringify(text.slice(i, i + 24))}`);
      }
    }
  };
  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      const trailing = xml.slice(pos);
      if (stack.length === 0) assert.equal(trailing.trim(), '', `${partName}: unexpected trailing text outside root`);
      else checkText(trailing, false);
      break;
    }
    if (lt > pos) {
      const text = xml.slice(pos, lt);
      if (stack.length === 0) assert.equal(text.trim(), '', `${partName}: unexpected character data outside root`);
      else checkText(text, false);
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      assert.ok(end > 0, `${partName}: unterminated comment`);
      assert.equal(xml.slice(lt + 4, end).includes('--'), false, `${partName}: "--" forbidden inside comment`);
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      assert.ok(end > 0, `${partName}: unterminated processing instruction`);
      pos = end + 2;
      continue;
    }
    if (xml[lt + 1] === '/') {
      const gt = xml.indexOf('>', lt + 2);
      assert.ok(gt > 0, `${partName}: unterminated closing tag`);
      const name = xml.slice(lt + 2, gt).trim();
      const expected = stack.pop();
      assert.equal(name, expected, `${partName}: mismatched closing tag </${name}> (expected </${expected ?? 'none'}>)`);
      pos = gt + 1;
      continue;
    }
    const nameMatch = /^<([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(xml.slice(lt));
    assert.ok(nameMatch, `${partName}: invalid start tag near ${JSON.stringify(xml.slice(lt, lt + 24))}`);
    const tagName = nameMatch[1]!;
    if (stack.length === 0) rootCount += 1;
    let cur = lt + 1 + tagName.length;
    const seenAttrs = new Set<string>();
    let selfClosing = false;
    while (cur < xml.length) {
      while (cur < xml.length && /\s/.test(xml[cur]!)) cur += 1;
      if (xml[cur] === '>') {
        cur += 1;
        break;
      }
      if (xml[cur] === '/' && xml[cur + 1] === '>') {
        selfClosing = true;
        cur += 2;
        break;
      }
      const attrMatch = /^([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(["'])/.exec(xml.slice(cur));
      assert.ok(attrMatch, `${partName}: malformed attribute on <${tagName}> near ${JSON.stringify(xml.slice(cur, cur + 24))}`);
      const attrName = attrMatch[1]!;
      const quote = attrMatch[2]!;
      assert.equal(seenAttrs.has(attrName), false, `${partName}: duplicate attribute "${attrName}" on <${tagName}>`);
      seenAttrs.add(attrName);
      const valStart = cur + attrMatch[0]!.length;
      const valEnd = xml.indexOf(quote, valStart);
      assert.ok(valEnd >= valStart, `${partName}: unterminated attribute "${attrName}" on <${tagName}>`);
      checkText(xml.slice(valStart, valEnd), true);
      cur = valEnd + 1;
    }
    if (!selfClosing) stack.push(tagName);
    pos = cur;
  }
  assert.equal(stack.length, 0, `${partName}: unclosed elements ${stack.join(', ')}`);
  assert.equal(rootCount, 1, `${partName}: expected exactly 1 root element, got ${rootCount}`);
}

function assertDocxXmlWellFormed(docxBytes: Uint8Array): string[] {
  const parts = readDocxZip(docxBytes);
  const names: string[] = [];
  for (const part of parts) {
    const content = new TextDecoder('utf-8', { fatal: true }).decode(extractZipPart(part, docxCodecs));
    assertWellFormedXml(content, part.name);
    names.push(part.name);
  }
  return names;
}

test('repeating-row derived key collisions fail closed before any values are used across slots, sample rows, overflow rows, and non-repeating keys', () => {
  const buildMinimalDocx = (rows: readonly string[]) => {
    const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>Revision [[R1]]</w:t></w:r></w:p>
<w:tbl>
  <w:tr><w:tc><w:p><w:r><w:t>Col 1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Col 2</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Direct</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Markup</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Pretax</w:t></w:r></w:p></w:tc></w:tr>
  ${rows.join('\n  ')}
</w:tbl>
</w:body></w:document>`;
    return createDocxZip([
      { name: '[Content_Types].xml', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
      { name: 'word/document.xml', content: docXml },
    ], docxCodecs);
  };

  const singleRowDocx = buildMinimalDocx([
    '<w:tr><w:tc><w:p><w:r><w:t>[[T1]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>[[T2]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[T3]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>[[T4]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[T5]]</w:t></w:r></w:p></w:tc></w:tr>',
  ]);
  const singleSha = createHash('sha256').update(singleRowDocx).digest('hex');

  // 1. Reviewer Note 1 exact pattern: 1 sample row without repeatKeyTemplate with keys a1.c1 and a1.c2.
  //    Row 2 slot 0 would derive "a1.c2", colliding with row 1 slot 1 ("a1.c2").
  const collidingAllowancePinRaw: OriginalContractTemplatePin = {
    schema: originalContractPinSchema,
    templateId: 'colliding-explicit-pin',
    templateSha256: singleSha,
    templateByteLength: singleRowDocx.byteLength,
    bodyParagraphs: 1,
    tables: 1,
    places: 6,
    fields: [
      { loc: 'P0#0', paragraphInCell: 0, token: '[[R1]]', dollarPrefixed: false, key: 'meta.rev', cls: 'calculated', source: 'acceptance.revision' },
      { loc: 'T0.r1.c0#0', paragraphInCell: 0, token: '[[T1]]', dollarPrefixed: false, key: 'a1.c1', cls: 'explicit_input', source: 'allowance.row.label', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c1#0', paragraphInCell: 0, token: '[[T2]]', dollarPrefixed: false, key: 'a1.c2', cls: 'explicit_input', source: 'allowance.row.basis', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c2#0', paragraphInCell: 0, token: '[[T3]]', dollarPrefixed: true, key: 'a1.direct', cls: 'calculated', source: 'allowance.row.directCost', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c3#0', paragraphInCell: 0, token: '[[T4]]', dollarPrefixed: false, key: 'a1.markup', cls: 'explicit_input', source: 'allowance.row.markup', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c4#0', paragraphInCell: 0, token: '[[T5]]', dollarPrefixed: true, key: 'a1.pretax', cls: 'calculated', source: 'allowance.row.pretax', repeatGroup: 'allowance', repeatIndex: 1 },
    ],
  };
  assert.throws(
    () => validateOriginalTemplatePin(collidingAllowancePinRaw),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid' && /a1\.c2/.test(error.message),
  );

  // Even if validateOriginalTemplatePin is bypassed, resolveOriginalTemplatePlaces fails closed with
  // template_pin_invalid BEFORE checking lockedSourceKeys or resolving any values.
  const twoAllowances = buildSyntheticEstimate({ categoriesCount: 1, allowancesCount: 2 });
  assert.throws(
    () => resolveOriginalTemplatePlaces({
      pin: collidingAllowancePinRaw,
      accepted: twoAllowances.accepted,
      acceptedSnapshot: twoAllowances.snapshot,
      proposal: twoAllowances.proposal,
      business: syntheticContractBusiness,
      acceptedDate: '2026-12-05',
      generationDate: '2026-12-05',
      explicitInputs: { 'meta.rev': '999', 'a1.c1': 'R1S0', 'a1.c2': 'R1S1', 'a1.markup': '20%', 'a2.c2': 'R2S1', 'a2.markup': '15%' },
      cancellationNoticeApplies: false,
    }),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid',
  );

  // 2. Calculated SOV collision (s1.c1 / s1.c2, 1 sample row, no repeatKeyTemplate) fails closed at both layers.
  const sovDocXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>Revision [[R1]]</w:t></w:r></w:p>
<w:tbl>
  <w:tr><w:tc><w:p><w:r><w:t>Cat</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Amt</w:t></w:r></w:p></w:tc></w:tr>
  <w:tr><w:tc><w:p><w:r><w:t>[[S1]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[S2]]</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
</w:body></w:document>`;
  const sovDocx = createDocxZip([
    { name: '[Content_Types].xml', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: 'word/document.xml', content: sovDocXml },
  ], docxCodecs);
  const collidingSovPinRaw: OriginalContractTemplatePin = {
    schema: originalContractPinSchema,
    templateId: 'colliding-sov-pin',
    templateSha256: createHash('sha256').update(sovDocx).digest('hex'),
    templateByteLength: sovDocx.byteLength,
    bodyParagraphs: 1,
    tables: 1,
    places: 3,
    fields: [
      { loc: 'P0#0', paragraphInCell: 0, token: '[[R1]]', dollarPrefixed: false, key: 'meta.rev', cls: 'calculated', source: 'acceptance.revision' },
      { loc: 'T0.r1.c0#0', paragraphInCell: 0, token: '[[S1]]', dollarPrefixed: false, key: 's1.c1', cls: 'calculated', source: 'sov.row.label', repeatGroup: 'sov', repeatIndex: 1 },
      { loc: 'T0.r1.c1#0', paragraphInCell: 0, token: '[[S2]]', dollarPrefixed: true, key: 's1.c2', cls: 'calculated', source: 'sov.row.pretax', repeatGroup: 'sov', repeatIndex: 1 },
    ],
  };
  assert.throws(
    () => validateOriginalTemplatePin(collidingSovPinRaw),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid' && /s1\.c2/.test(error.message),
  );
  const twoCats = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 0 });
  assert.throws(
    () => resolveOriginalTemplatePlaces({
      pin: collidingSovPinRaw,
      accepted: twoCats.accepted,
      acceptedSnapshot: twoCats.snapshot,
      proposal: twoCats.proposal,
      business: syntheticContractBusiness,
      acceptedDate: '2026-12-05',
      generationDate: '2026-12-05',
      cancellationNoticeApplies: false,
    }),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid',
  );

  // 3. Cross-sample-row duplicate keys (sample row 1 and row 2 reusing a key), duplicate repeatKeyTemplate across slots,
  //    higher-row sample collision (a1.c1 / a1.c3), and repeating-vs-non-repeating key collision all fail closed.
  const twoRowDocx = buildMinimalDocx([
    '<w:tr><w:tc><w:p><w:r><w:t>[[T1]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>[[T2]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[T3]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>[[T4]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[T5]]</w:t></w:r></w:p></w:tc></w:tr>',
    '<w:tr><w:tc><w:p><w:r><w:t>[[U1]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>[[U2]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[U3]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>[[U4]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[U5]]</w:t></w:r></w:p></w:tc></w:tr>',
  ]);
  const twoRowSha = createHash('sha256').update(twoRowDocx).digest('hex');
  assert.throws(
    () => validateOriginalTemplatePin({
      schema: originalContractPinSchema,
      templateSha256: twoRowSha,
      bodyParagraphs: 1,
      tables: 1,
      places: 5,
      fields: [
        { loc: 'P0#0', paragraphInCell: 0, token: '[[R1]]', dollarPrefixed: false, key: 'meta.rev', cls: 'calculated', source: 'acceptance.revision' },
        { loc: 'T0.r1.c0#0', paragraphInCell: 0, token: '[[T1]]', dollarPrefixed: false, key: 'dup.item', cls: 'explicit_input', source: 'allowance.row.label', repeatGroup: 'allowance', repeatIndex: 1 },
        { loc: 'T0.r1.c4#0', paragraphInCell: 0, token: '[[T5]]', dollarPrefixed: true, key: 'alw.1.pretax', cls: 'calculated', source: 'allowance.row.pretax', repeatGroup: 'allowance', repeatIndex: 1 },
        { loc: 'T0.r2.c0#0', paragraphInCell: 0, token: '[[U1]]', dollarPrefixed: false, key: 'dup.item', cls: 'explicit_input', source: 'allowance.row.label', repeatGroup: 'allowance', repeatIndex: 2 },
        { loc: 'T0.r2.c4#0', paragraphInCell: 0, token: '[[U5]]', dollarPrefixed: true, key: 'alw.2.pretax', cls: 'calculated', source: 'allowance.row.pretax', repeatGroup: 'allowance', repeatIndex: 2 },
      ],
    }),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid' && /dup\.item/.test(error.message),
  );

  // Duplicate repeatKeyTemplate across two slots on the same row.
  assert.throws(
    () => validateOriginalTemplatePin({
      ...collidingAllowancePinRaw,
      fields: collidingAllowancePinRaw.fields.map((field) => (
        field.key === 'a1.c1' || field.key === 'a1.c2'
          ? { ...field, repeatKeyTemplate: 'alw.{n}.shared' }
          : field
      )),
    }),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid' && /alw\.2\.shared/.test(error.message),
  );

  // Higher-row collision against sample row (a1.c1 vs a1.c3 collides at row 3).
  assert.throws(
    () => validateOriginalTemplatePin({
      ...collidingAllowancePinRaw,
      fields: collidingAllowancePinRaw.fields.map((field) => (
        field.key === 'a1.c2' ? { ...field, key: 'a1.c3' } : field
      )),
    }),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid' && /a1\.c3/.test(error.message),
  );

  // Repeating overflow key colliding with a non-repeating field key.
  assert.throws(
    () => validateOriginalTemplatePin({
      ...collidingSovPinRaw,
      fields: [
        { loc: 'P0#0', paragraphInCell: 0, token: '[[R1]]', dollarPrefixed: false, key: 'sov.2.label', cls: 'calculated', source: 'acceptance.revision' },
        { loc: 'T0.r1.c0#0', paragraphInCell: 0, token: '[[S1]]', dollarPrefixed: false, key: 'sov.1.label', cls: 'calculated', source: 'sov.row.label', repeatGroup: 'sov', repeatIndex: 1 },
        { loc: 'T0.r1.c1#0', paragraphInCell: 0, token: '[[S2]]', dollarPrefixed: true, key: 'sov.1.pretax', cls: 'calculated', source: 'sov.row.pretax', repeatGroup: 'sov', repeatIndex: 1 },
      ],
    }),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid' && /sov\.2\.label/.test(error.message),
  );

  // High-row runtime-only collision between distinct templates (`a{n}1` at row 11 === `a1{n}` at row 11 => `a111`).
  const highRowPin = validateOriginalTemplatePin({
    ...collidingSovPinRaw,
    fields: [
      { loc: 'P0#0', paragraphInCell: 0, token: '[[R1]]', dollarPrefixed: false, key: 'meta.rev', cls: 'calculated', source: 'acceptance.revision' },
      { loc: 'T0.r1.c0#0', paragraphInCell: 0, token: '[[S1]]', dollarPrefixed: false, key: 'k0', cls: 'calculated', source: 'sov.row.label', repeatGroup: 'sov', repeatIndex: 1, repeatKeyTemplate: 'a{n}1' },
      { loc: 'T0.r1.c1#0', paragraphInCell: 0, token: '[[S2]]', dollarPrefixed: true, key: 'k1', cls: 'calculated', source: 'sov.row.pretax', repeatGroup: 'sov', repeatIndex: 1, repeatKeyTemplate: 'a1{n}' },
    ],
  });
  const elevenCats = buildSyntheticEstimate({ categoriesCount: 11, allowancesCount: 0 });
  assert.throws(
    () => resolveOriginalTemplatePlaces({
      pin: highRowPin,
      accepted: elevenCats.accepted,
      acceptedSnapshot: elevenCats.snapshot,
      proposal: elevenCats.proposal,
      business: syntheticContractBusiness,
      acceptedDate: '2026-12-05',
      generationDate: '2026-12-05',
      cancellationNoticeApplies: false,
    }),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_pin_invalid' && /a111/.test(error.message),
  );

  // 4. Positive controls: legitimate explicit repeatKeyTemplate, legacy allowanceBasisKeyTemplate, and non-colliding
  //    legacy/manual templates WITHOUT repeatKeyTemplate continue working cleanly across sample and overflow rows.
  const fixedWithTemplates = validateOriginalTemplatePin({
    ...collidingAllowancePinRaw,
    fields: collidingAllowancePinRaw.fields.map((field) => {
      if (field.key === 'a1.c1') return { ...field, repeatKeyTemplate: 'a{n}.c1' };
      if (field.key === 'a1.c2') return { ...field, repeatKeyTemplate: 'a{n}.c2' };
      return field;
    }),
  });
  const explicitOk = resolveOriginalTemplatePlaces({
    pin: fixedWithTemplates,
    accepted: twoAllowances.accepted,
    acceptedSnapshot: twoAllowances.snapshot,
    proposal: twoAllowances.proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: {
      'a1.c1': 'Row 1 Label',
      'a1.c2': 'Row 1 Basis',
      'a1.markup': '20%',
      'a2.c1': 'Row 2 Label',
      'a2.c2': 'Row 2 Basis',
      'a2.markup': '15%',
    },
    cancellationNoticeApplies: false,
  });
  assert.equal(explicitOk.customerReady, true, explicitOk.issues.join('; '));
  assert.equal(explicitOk.prefills.length, 6, 'All 6 typed entries across 2 rows x 3 explicit slots stay distinct');
  const explicitFilled = fillOriginalContractDocx(singleRowDocx, fixedWithTemplates, explicitOk, docxCodecs);
  assertDocxXmlWellFormed(explicitFilled.docxBytes);
  const explicitXml = readDocumentXml(explicitFilled.docxBytes);
  assert.match(explicitXml, /Row 1 Label<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc><w:p><w:r><w:t>Row 1 Basis/);
  assert.match(explicitXml, /Row 2 Label<\/w:t><\/w:r><\/w:p><\/w:tc><w:tc><w:p><w:r><w:t>Row 2 Basis/);

  // Legacy allowanceBasisKeyTemplate (single explicit_input per allowance row + calculated directCost/pretax without repeatKeyTemplate).
  const legacyBasisDocXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>Revision [[R1]]</w:t></w:r></w:p>
<w:tbl>
  <w:tr><w:tc><w:p><w:r><w:t>Basis</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Direct</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Pretax</w:t></w:r></w:p></w:tc></w:tr>
  <w:tr><w:tc><w:p><w:r><w:t>[[B1]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[D1]]</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>$[[P1]]</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
</w:body></w:document>`;
  const legacyBasisDocx = createDocxZip([
    { name: '[Content_Types].xml', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: 'word/document.xml', content: legacyBasisDocXml },
  ], docxCodecs);
  const legacyBasisPin = validateOriginalTemplatePin({
    schema: originalContractPinSchema,
    templateId: 'legacy-basis-pin',
    templateSha256: createHash('sha256').update(legacyBasisDocx).digest('hex'),
    templateByteLength: legacyBasisDocx.byteLength,
    bodyParagraphs: 1,
    tables: 1,
    places: 4,
    allowanceBasisKeyTemplate: 'allowances.{n}.description',
    fields: [
      { loc: 'P0#0', paragraphInCell: 0, token: '[[R1]]', dollarPrefixed: false, key: 'meta.rev', cls: 'calculated', source: 'acceptance.revision' },
      { loc: 'T0.r1.c0#0', paragraphInCell: 0, token: '[[B1]]', dollarPrefixed: false, key: 'allowances.1.description', cls: 'explicit_input', source: 'allowance.row.basis', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c1#0', paragraphInCell: 0, token: '[[D1]]', dollarPrefixed: true, key: 'allowances.direct', cls: 'calculated', source: 'allowance.row.directCost', repeatGroup: 'allowance', repeatIndex: 1 },
      { loc: 'T0.r1.c2#0', paragraphInCell: 0, token: '[[P1]]', dollarPrefixed: true, key: 'allowances.pretax', cls: 'calculated', source: 'allowance.row.pretax', repeatGroup: 'allowance', repeatIndex: 1 },
    ],
  });
  const legacyBasisReport = resolveOriginalTemplatePlaces({
    pin: legacyBasisPin,
    accepted: twoAllowances.accepted,
    acceptedSnapshot: twoAllowances.snapshot,
    proposal: twoAllowances.proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: {
      'allowances.1.description': 'Tile supply & delivery',
      'allowances.2.description': 'Lighting fixtures supply',
    },
    cancellationNoticeApplies: false,
  });
  assert.equal(legacyBasisReport.customerReady, true, legacyBasisReport.issues.join('; '));
  const legacyBasisFilled = fillOriginalContractDocx(legacyBasisDocx, legacyBasisPin, legacyBasisReport, docxCodecs);
  assertDocxXmlWellFormed(legacyBasisFilled.docxBytes);
  const legacyBasisXml = readDocumentXml(legacyBasisFilled.docxBytes);
  assert.match(legacyBasisXml, /Tile supply &amp; delivery/);
  assert.match(legacyBasisXml, /Lighting fixtures supply/);

  // Non-colliding manual 1-sample-row SOV pin without repeatKeyTemplate (`sov.label` / `sov.pretax` fallback `[n]`).
  const manualSovPin = validateOriginalTemplatePin({
    ...collidingSovPinRaw,
    fields: [
      { loc: 'P0#0', paragraphInCell: 0, token: '[[R1]]', dollarPrefixed: false, key: 'meta.rev', cls: 'calculated', source: 'acceptance.revision' },
      { loc: 'T0.r1.c0#0', paragraphInCell: 0, token: '[[S1]]', dollarPrefixed: false, key: 'sov.label', cls: 'calculated', source: 'sov.row.label', repeatGroup: 'sov', repeatIndex: 1 },
      { loc: 'T0.r1.c1#0', paragraphInCell: 0, token: '[[S2]]', dollarPrefixed: true, key: 'sov.pretax', cls: 'calculated', source: 'sov.row.pretax', repeatGroup: 'sov', repeatIndex: 1 },
    ],
  });
  const manualSovReport = resolveOriginalTemplatePlaces({
    pin: manualSovPin,
    accepted: twoCats.accepted,
    acceptedSnapshot: twoCats.snapshot,
    proposal: twoCats.proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    cancellationNoticeApplies: false,
  });
  assert.equal(manualSovReport.customerReady, true, manualSovReport.issues.join('; '));
  const manualSovFilled = fillOriginalContractDocx(sovDocx, manualSovPin, manualSovReport, docxCodecs);
  assertDocxXmlWellFormed(manualSovFilled.docxBytes);
});

test('in-repo synthetic fixture DOCX and filled DOCX outputs are well-formed XML across all ZIP parts', () => {
  // Confirm the strict XML parser itself catches the exact unescaped-& defect that broke the original fixture.
  assert.throws(
    () => assertWellFormedXml('<w:t>Scope & Responsibility</w:t>', 'unescaped-amp-check'),
    /unescaped "&"/,
  );

  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  const rawParts = assertDocxXmlWellFormed(docxBytes);
  assert.deepEqual(rawParts, [
    '[Content_Types].xml',
    '_rels/.rels',
    'word/_rels/document.xml.rels',
    'word/styles.xml',
    'word/footer1.xml',
    'word/document.xml',
  ]);

  const { snapshot, accepted, proposal } = buildSyntheticEstimate({ categoriesCount: 3, allowancesCount: 3 });
  const report = resolveOriginalTemplatePlaces({
    pin,
    accepted,
    acceptedSnapshot: snapshot,
    proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: syntheticExplicitInputs({
      'client.name': 'Alder & Creek <Sample>',
      'allowances.row1.item': '900.1 Tile & Stone',
      'allowances.row1.scope': 'Materials & delivery (<200 sqft)',
      'allowances.row1.markup': '20%',
      'allowances.row2.item': '900.2 Fixtures > Lighting',
      'allowances.row2.scope': 'Supply & install',
      'allowances.row2.markup': '15%',
      'allowances.row3.item': '900.3 Hardware & Trim',
      'allowances.row3.scope': 'Overflow row: pulls & hinges',
      'allowances.row3.markup': '20%',
    }),
    cancellationNoticeApplies: false,
  });
  assert.equal(report.customerReady, true, report.issues.join('; '));
  const filled = fillOriginalContractDocx(docxBytes, pin, report, docxCodecs);
  const filledParts = assertDocxXmlWellFormed(filled.docxBytes);
  assert.deepEqual(filledParts, rawParts);
});

test('F5: XML 1.0 validation refuses illegal control/noncharacter/surrogate code points before DOCX render and preserves legal Unicode and permitted whitespace verbatim', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  const { snapshot, accepted, proposal } = buildSyntheticEstimate({ categoriesCount: 1, allowancesCount: 0 });
  const baseInputs = syntheticZeroAllowanceInputs();

  const illegalCases: Array<{ label: string; sample: string; hex: string }> = [
    { label: 'vertical tab (Office Shift+Enter)', sample: 'Scope line 1\u000bScope line 2', hex: 'U+000B' },
    { label: 'form feed (Office page break)', sample: 'Scope line 1\u000cScope line 2', hex: 'U+000C' },
    { label: 'SOH control character', sample: 'Scope\u0001ref', hex: 'U+0001' },
    { label: 'NUL character', sample: 'Scope\u0000ref', hex: 'U+0000' },
    { label: 'unit separator control character', sample: 'Scope\u001fref', hex: 'U+001F' },
    { label: 'U+FFFE noncharacter', sample: 'Scope\uffferef', hex: 'U+FFFE' },
    { label: 'U+FFFF noncharacter', sample: 'Scope\uffffref', hex: 'U+FFFF' },
    { label: 'lone high surrogate', sample: 'Scope\ud800ref', hex: 'U+D800' },
    { label: 'lone low surrogate', sample: 'Scope\udc00ref', hex: 'U+DC00' },
  ];

  for (const item of illegalCases) {
    assert.throws(
      () => resolveOriginalTemplatePlaces({
        pin,
        accepted,
        acceptedSnapshot: snapshot,
        proposal,
        business: syntheticContractBusiness,
        acceptedDate: '2026-12-05',
        generationDate: '2026-12-05',
        explicitInputs: { ...baseInputs, 'scope.summary': item.sample },
        cancellationNoticeApplies: false,
      }),
      (error: unknown) => (
        error instanceof OriginalTemplateError
        && error.code === 'template_text_unsupported'
        && error.message.includes(item.hex)
      ),
      `resolveOriginalTemplatePlaces must refuse ${item.label} (${item.hex})`,
    );
  }

  // Also refuse illegal XML 1.0 characters in projectName and direct fillOriginalContractDocx calls.
  assert.throws(
    () => resolveOriginalTemplatePlaces({
      pin,
      accepted,
      acceptedSnapshot: snapshot,
      proposal,
      business: syntheticContractBusiness,
      acceptedDate: '2026-12-05',
      generationDate: '2026-12-05',
      projectName: 'Maple\u000bCourt',
      explicitInputs: baseInputs,
      cancellationNoticeApplies: false,
    }),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_text_unsupported' && error.message.includes('U+000B'),
  );

  const validReport = resolveOriginalTemplatePlaces({
    pin,
    accepted,
    acceptedSnapshot: snapshot,
    proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: baseInputs,
    cancellationNoticeApplies: false,
  });
  const tamperedReport = {
    ...validReport,
    resolvedValues: { ...validReport.resolvedValues, 'scope.summary': 'Bypassed\u000bCheck' },
  };
  assert.throws(
    () => fillOriginalContractDocx(docxBytes, pin, tamperedReport, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_text_unsupported' && error.message.includes('U+000B'),
    'fillOriginalContractDocx must refuse XML 1.0 illegal characters even if resolveOriginalTemplatePlaces is bypassed',
  );

  // Positive control: legal Unicode (accented Latin, curly quotes, em-dash, CJK, supplementary code points U+1F528 & U+20BB7),
  // permitted whitespace (TAB, LF, CRLF), and XML specials (& < > ") are preserved verbatim and pass strict XML 1.0 parse.
  const richScope = 'Café “North” — Phase\t1\nLine 2\r\nTools 🔨 & Tile 𠮷 <100%> "Quoted"';
  const richReport = resolveOriginalTemplatePlaces({
    pin,
    accepted,
    acceptedSnapshot: snapshot,
    proposal,
    business: syntheticContractBusiness,
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: { ...baseInputs, 'scope.summary': richScope },
    cancellationNoticeApplies: false,
  });
  assert.equal(richReport.customerReady, true, richReport.issues.join('; '));
  assert.equal(richReport.resolvedValues['scope.summary'], richScope, 'Accepted value must not be altered or stripped');
  const richFilled = fillOriginalContractDocx(docxBytes, pin, richReport, docxCodecs);
  assertDocxXmlWellFormed(richFilled.docxBytes);
  const richXml = readDocumentXml(richFilled.docxBytes);
  assert.ok(richXml.includes('Café “North” — Phase\t1'), 'Permitted TAB and Unicode preserved verbatim');
  assert.ok(richXml.includes('<w:br/>'), 'Permitted newlines converted to line breaks');
  assert.ok(richXml.includes('Tools 🔨 &amp; Tile 𠮷 &lt;100%&gt; "Quoted"'), 'Supplementary code points preserved and XML specials escaped');
});
