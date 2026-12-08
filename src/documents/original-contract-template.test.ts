import assert from 'node:assert/strict';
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
import { extractZipPart, readDocxZip, replaceDocxZipEntry } from './docx-zip.ts';
import {
  fillOriginalContractDocx,
  OriginalTemplateError,
  reconcileOriginalTemplateMoney,
  resolveOriginalTemplatePlaces,
  templatePinClassCounts,
  verifyOriginalTemplateDocx,
} from './original-contract-template.ts';
import { importPdfDocument, importPdfPage, PdfImportError } from './pdf-page-import.ts';
import { proposalPaper } from './proposal-paper.ts';

const docxCodecs = {
  inflateRaw: (bytes: Uint8Array) => new Uint8Array(inflateRawSync(bytes)),
  deflateRaw: (bytes: Uint8Array) => new Uint8Array(deflateRawSync(bytes)),
};
const inflatePdf = (bytes: Uint8Array) => new Uint8Array(inflateSync(bytes));

function buildSyntheticEstimate(options?: {
  categoriesCount?: number;
  allowancesCount?: number;
  pricing?: 'fixed_price' | 'cost_plus';
  contingencyCents?: number | null;
}) {
  const categoriesCount = options?.categoriesCount ?? 5;
  const allowancesCount = options?.allowancesCount ?? 4;
  const pricing = options?.pricing ?? 'fixed_price';
  const contingencyCents = options?.contingencyCents ?? null;

  const template: EstimateTemplate = {
    id: 'syn-orig-template',
    name: 'Synthetic Template',
    defaultMarkupBps: 2000,
    categories: Array.from({ length: categoriesCount }, (_, idx) => ({
      id: `cat-${idx + 1}`,
      code: `${(idx + 1) * 100}`,
      name: `Template Cat ${idx + 1}`,
      items: [],
    })),
  };

  const draft = readEstimateDraft(deriveDraft(template, 'SYN-ORIG-1'));
  draft.taxRateBps = 850;
  draft.defaultMarkupBps = 2000;
  // Rename categories on the draft so they differ from template names (SPEC.md: group by categoryId from accepted revision!).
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
      // Mixed taxability inside a grouped item to verify exact reconciliation.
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
      name: `Synthetic Allowance ${a + 1}`,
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
    jobId: 'SYN-ORIG-1',
    customerName: 'Synthetic Family',
    customerEmail: 'family@example.test',
    customerPhone: '555-0101',
    siteLabel: '742 Cedar Lane',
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

test('multi-page PDF import preserves Word transparency groups and deduplicates shared resources across 9 pages', () => {
  const bytes = syntheticRenderedAgreementPdf();
  // Single-page importer keeps refusing multi-page / transparency-group PDFs for L&I F625-030-000.
  assert.throws(() => importPdfPage(bytes, inflatePdf), PdfImportError);

  const imported = importPdfDocument(bytes, inflatePdf, { allowGroup: true });
  assert.equal(imported.pages.length, 9);
  assert.ok(imported.pages.every((page, idx) => page.pageIndex === idx && page.box.join(' ') === '0 0 612 792'));
  assert.ok(imported.pages.every((page) => page.group !== undefined), 'Word /Group preserved on every page');
  // Objects 3, 4 (fonts) and 5 (ExtGState) are collected ONCE across all 9 pages.
  assert.deepEqual(imported.objects.map((obj) => obj.num), [3, 4, 5]);
});

test('pin verification checks exact 60/10/95 dimensions and refuses digest mismatch or split XML tokens', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  assert.deepEqual(templatePinClassCounts(pin), {
    app_value: 3,
    calculated: 16,
    explicit_input: 42,
    blank_until_signing: 34,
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

  // A token split across two <w:t> nodes fails closed with template_token_not_found rather than guessing.
  const xml = readDocumentXml(docxBytes);
  const splitXml = xml.replace('[S001]', '[S0</w:t></w:r><w:r><w:t>01]');
  const splitDocx = replaceDocxZipEntry(docxBytes, 'word/document.xml', new TextEncoder().encode(splitXml), docxCodecs);
  const splitPin = { ...pin, templateSha256: verifyOriginalTemplateDocx(docxBytes, pin, docxCodecs).sha256 };
  assert.throws(
    () => verifyOriginalTemplateDocx(splitDocx, splitPin, docxCodecs),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'template_digest_mismatch',
  );
  // Even with a matching digest for the broken DOCX, whole-node check refuses the split token!
  const splitSha = import('node:crypto');
  return splitSha.then(({ createHash }) => {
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
});

test('fixed-price reconciliation ties Exhibit B pretax/tax/total, T6 SOV by categoryId, T7 pretax allowances, and fills DOCX losslessly with cloned rows', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  const { snapshot, accepted, proposal } = buildSyntheticEstimate({ categoriesCount: 5, allowancesCount: 4 });

  const reconciliation = reconcileOriginalTemplateMoney(accepted, snapshot, proposal);
  assert.equal(reconciliation.scheduleOfValues.length, 5);
  assert.equal(reconciliation.allowances.length, 4);
  // Category names come from the accepted revision's draft (Draft Category N), NOT template names!
  assert.deepEqual(reconciliation.scheduleOfValues.map((row) => row.name), [
    'Draft Category 1', 'Draft Category 2', 'Draft Category 3', 'Draft Category 4', 'Draft Category 5',
  ]);
  assert.equal(reconciliation.pretaxCents + reconciliation.taxCents, reconciliation.totalCents);
  assert.equal(reconciliation.scheduleOfValues.reduce((sum, r) => sum + r.pretaxCents, 0), reconciliation.pretaxCents);
  assert.equal(reconciliation.fixedScopeTotalCents + reconciliation.allowancesTotalCents, reconciliation.totalCents);
  for (const allowance of reconciliation.allowances) {
    assert.equal(allowance.pretaxCents + allowance.taxCents, allowance.budgetCents);
    assert.ok(allowance.pretaxCents < allowance.budgetCents, 'T7 allowance pretax is strictly less than tax-inclusive budget');
  }

  // Without explicit inputs, prefills are suggestions only and missingExplicitInputs stays separate from signingBlanks.
  const unconfirmed = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
  });
  assert.equal(unconfirmed.customerReady, false);
  assert.equal(unconfirmed.signingBlanks.length, 34);
  assert.ok(unconfirmed.missingExplicitInputs.includes('owner.legalNames'));
  assert.ok(unconfirmed.missingExplicitInputs.includes('allowance[4].basis'));
  assert.ok(!unconfirmed.missingExplicitInputs.includes('sign.owner1.signature'));
  assert.ok(unconfirmed.prefills.find((p) => p.key === 'docs.specifications')!.suggestion!.includes('Revision 4'));

  // With all operator-confirmed explicit inputs + cancellationNoticeApplies: false, template fills losslessly!
  const explicitInputs = syntheticExplicitInputs({
    'allowance[1].basis': '900.1 Synthetic Allowance 1 — materials + builder install',
    'allowance[2].basis': '900.2 Synthetic Allowance 2 — materials + 15% markup basis',
    'allowance[3].basis': '900.3 Synthetic Allowance 3 — fixtures supply & install',
    'allowance[4].basis': '900.4 Synthetic Allowance 4 — overflow row cloned cleanly',
  });
  const ready = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
    explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(ready.customerReady, true, ready.issues.join('; '));

  const filled = fillOriginalContractDocx(docxBytes, pin, ready, docxCodecs);
  assert.deepEqual(filled.clonedRows, [{ table: 6, added: 2 }, { table: 7, added: 1 }]);
  assert.equal(filled.signingBlanksPreserved, 34);

  const outXml = readDocumentXml(filled.docxBytes);
  // Preserved original formatting: hyperlink, header rows, page breaks, bold notice clauses, Exhibit C tokens!
  assert.match(outXml, /<w:hyperlink r:id="rIdLink1">/);
  assert.match(outXml, /<w:tblHeader\/>/);
  assert.match(outXml, /<w:pageBreakBefore\/>/);
  assert.match(outXml, /SYNTHETIC BOLD NOTICE CLAUSE P40/);
  assert.match(outXml, /SYNTHETIC BOLD NOTICE CLAUSE P41/);
  // No double dollar signs anywhere!
  assert.equal(outXml.includes('$$'), false);
  // Cloned rows 4 & 5 in T6 and cloned row 4 in T7 are present with exact values.
  assert.match(outXml, /500 Draft Category 5/);
  assert.match(outXml, /900\.4 Synthetic Allowance 4 — overflow row cloned cleanly/);
  // Signing blanks in T1 / P49 / P56 became ruled blanks; Exhibit C T8/T9 tokens stayed untouched!
  assert.match(outXml, /Owner 1: ________________________/);
  assert.match(outXml, /\[S071\]/);
  assert.match(outXml, /\[S095\]/);
  // Untouched ZIP parts (styles, footer, rels) stayed byte-for-byte identical!
  const origParts = new Map(readDocxZip(docxBytes).map((p) => [p.name, p.compressedBytes]));
  for (const part of readDocxZip(filled.docxBytes)) {
    if (part.name === 'word/document.xml') continue;
    assert.deepEqual(part.compressedBytes, origParts.get(part.name), `${part.name} preserved byte-for-byte`);
  }
});

test('unsupported branches fail closed: Cost-Plus cap gap, nonzero Contingency, expired registration, name mismatch, and cancellation notice', () => {
  const { pin } = syntheticOriginalContractTemplate();

  // 1. Cost-Plus fails closed with exact Draws pricing-cap gap explanation.
  const costPlus = buildSyntheticEstimate({ pricing: 'cost_plus', allowancesCount: 0 });
  assert.throws(
    () => reconcileOriginalTemplateMoney(costPlus.accepted, costPlus.snapshot, costPlus.proposal),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'cost_plus_cap_unsupported' && /Draws engine does not enforce a pricing cap/.test(error.message),
  );

  // 2. Nonzero Contingency fails closed rather than inventing a template line.
  const withContingency = buildSyntheticEstimate({ contingencyCents: 250_000 });
  assert.throws(
    () => reconcileOriginalTemplateMoney(withContingency.accepted, withContingency.snapshot, withContingency.proposal),
    (error: unknown) => error instanceof OriginalTemplateError && error.code === 'contingency_not_supported_in_template',
  );

  // 3. Expired registration, registered name mismatch, and cancellation notice applies all block readiness.
  const fixed = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 0 });
  const blocked = resolveOriginalTemplatePlaces({
    pin,
    accepted: fixed.accepted,
    acceptedSnapshot: fixed.snapshot,
    proposal: fixed.proposal,
    business: { ...syntheticContractBusiness, contractorRegistrationExpirationDate: '2026-12-05' },
    acceptedDate: '2026-12-05',
    generationDate: '2026-12-05',
    explicitInputs: syntheticExplicitInputs({ 'builder.registeredName': 'Different Legal Entity LLC', 'allowance[1].basis': 'None' }),
    cancellationNoticeApplies: true,
  });
  assert.equal(blocked.customerReady, false);
  assert.ok(blocked.issues.some((msg) => /expiration date.*on or before 2026-12-05/i.test(msg)));
  assert.ok(blocked.issues.some((msg) => /does not match Settings business name/i.test(msg)));
  assert.ok(blocked.issues.some((msg) => /cancellation notice applies.*no approved cancellation notice form is held/i.test(msg)));
});

test('proof-stage options stay configurable (unused rows, zero-allowance None row, signing blank token preservation)', () => {
  const { docxBytes, pin } = syntheticOriginalContractTemplate();
  const { snapshot, accepted, proposal } = buildSyntheticEstimate({ categoriesCount: 2, allowancesCount: 0 });
  const explicitInputs = syntheticExplicitInputs({ 'allowance[1].basis': 'None' });

  const keepTokenReport = resolveOriginalTemplatePlaces({
    pin, accepted, acceptedSnapshot: snapshot, proposal, business: syntheticContractBusiness,
    acceptedDate: '2026-12-05', generationDate: '2026-12-05',
    explicitInputs,
    cancellationNoticeApplies: false,
    proofOptions: { unusedRowMode: 'remove', zeroAllowanceMode: 'none_row', signingBlankMode: 'keep_token' },
  });
  assert.equal(keepTokenReport.customerReady, true, keepTokenReport.issues.join('; '));
  const filled = fillOriginalContractDocx(docxBytes, pin, keepTokenReport, docxCodecs);
  assert.deepEqual(filled.removedRows, [{ table: 6, removed: 1 }, { table: 7, removed: 2 }]);
  const xml = readDocumentXml(filled.docxBytes);
  assert.match(xml, /Owner 1: \[S011\]/, 'keep_token proof option preserves signing placeholder token');
  assert.match(xml, />None</, 'zeroAllowanceMode=none_row preserves operator-confirmed None row');
});
