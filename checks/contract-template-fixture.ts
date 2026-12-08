import { createHash } from 'node:crypto';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { createDocxZip } from '../src/documents/docx-zip.ts';
import {
  originalContractPinSchema,
  type OriginalContractTemplatePin,
  type TemplatePinField,
} from '../src/documents/original-contract-template.ts';

/**
 * Independently invented synthetic DOCX and PDF fixtures for automated tests.
 * Dimensions: 14 body paragraphs (P0..P13), 5 tables (T0..T4), 36 token places ([[K01]]..[[K36]]).
 * Class distribution: app_value 3, calculated 14, explicit_input 14, blank_until_signing 5.
 * Table T3 uses 5 distinct per-field allowance bindings per repeating row (3 typed inputs + 2 source-verified amounts).
 * Contains only generic invented labels and sample data.
 */

const docxCodecs = {
  deflateRaw: (bytes: Uint8Array) => new Uint8Array(deflateRawSync(bytes)),
};

const syntheticPinFields: readonly TemplatePinField[] = [
  {
    loc: 'P1#0',
    paragraphInCell: 0,
    token: '[[K01]]',
    dollarPrefixed: false,
    key: 'meta.revision',
    cls: 'calculated',
    source: 'acceptance.revision',
  },
  {
    loc: 'T0.r1.c1#0',
    paragraphInCell: 0,
    token: '[[K02]]',
    dollarPrefixed: false,
    key: 'client.name',
    cls: 'explicit_input',
    source: 'customer.name',
    label: 'Client name',
    note: 'Confirm client name for the contract header.',
  },
  {
    loc: 'T0.r2.c1#0',
    paragraphInCell: 0,
    token: '[[K03]]',
    dollarPrefixed: false,
    key: 'client.contact',
    cls: 'explicit_input',
    source: 'customer.contact',
    label: 'Client contact',
    note: 'Enter client mailing or notice contact.',
  },
  {
    loc: 'T0.r3.c1#0',
    paragraphInCell: 0,
    token: '[[K04]]',
    dollarPrefixed: false,
    key: 'contractor.legalName',
    cls: 'explicit_input',
    source: 'business.name',
    label: 'Contractor legal name',
    note: 'Confirm contractor name matching Settings.',
    mustMatchBusinessName: true,
  },
  {
    loc: 'T0.r4.c1#0',
    paragraphInCell: 0,
    token: '[[K05]]',
    dollarPrefixed: false,
    key: 'contractor.regNumber',
    cls: 'app_value',
    source: 'business.registrationNumber',
  },
  {
    loc: 'T0.r4.c1#1',
    paragraphInCell: 0,
    token: '[[K06]]',
    dollarPrefixed: false,
    key: 'contractor.regExpires',
    cls: 'app_value',
    source: 'business.registrationExpiration',
  },
  {
    loc: 'T0.r5.c1#0',
    paragraphInCell: 0,
    token: '[[K07]]',
    dollarPrefixed: false,
    key: 'site.location',
    cls: 'explicit_input',
    source: 'project.siteLabel',
    label: 'Job site',
    note: 'Confirm job site address or location label.',
  },
  {
    loc: 'P7#0',
    paragraphInCell: 0,
    token: '[[K08]]',
    dollarPrefixed: false,
    key: 'scope.summary',
    cls: 'explicit_input',
    source: 'acceptance.proposalReference',
    label: 'Scope reference',
    note: 'Confirm scope document reference.',
  },
  {
    loc: 'T1.r1.c1#0',
    paragraphInCell: 0,
    token: '[[K09]]',
    dollarPrefixed: false,
    key: 'cost.basisLabel',
    cls: 'calculated',
    source: 'pricing.method',
  },
  {
    loc: 'T1.r2.c1#0',
    paragraphInCell: 0,
    token: '[[K10]]',
    dollarPrefixed: true,
    key: 'cost.subtotal',
    cls: 'calculated',
    source: 'pricing.pretax',
  },
  {
    loc: 'T1.r2.c1#1',
    paragraphInCell: 0,
    token: '[[K11]]',
    dollarPrefixed: true,
    key: 'cost.salesTax',
    cls: 'calculated',
    source: 'pricing.tax',
  },
  {
    loc: 'T1.r2.c1#2',
    paragraphInCell: 0,
    token: '[[K12]]',
    dollarPrefixed: true,
    key: 'cost.grandTotal',
    cls: 'calculated',
    source: 'pricing.total',
  },
  {
    loc: 'T1.r3.c1#0',
    paragraphInCell: 0,
    token: '[[K13]]',
    dollarPrefixed: true,
    key: 'payment.deposit',
    cls: 'explicit_input',
    label: 'Initial deposit',
    note: 'Enter deposit amount explicitly (0.00 when none).',
    suggestedLiteral: '0.00',
  },
  {
    loc: 'T1.r4.c1#0',
    paragraphInCell: 0,
    token: '[[K14]]',
    dollarPrefixed: false,
    key: 'payment.cadence',
    cls: 'explicit_input',
    label: 'Draw schedule',
    note: 'Enter progress billing interval.',
  },
  {
    loc: 'T2.r1.c0#0',
    paragraphInCell: 0,
    token: '[[K15]]',
    dollarPrefixed: false,
    key: 'breakdown.row1.title',
    cls: 'calculated',
    source: 'sov.row.label',
    repeatGroup: 'sov',
    repeatIndex: 1,
  },
  {
    loc: 'T2.r1.c1#0',
    paragraphInCell: 0,
    token: '[[K16]]',
    dollarPrefixed: true,
    key: 'breakdown.row1.amount',
    cls: 'calculated',
    source: 'sov.row.pretax',
    repeatGroup: 'sov',
    repeatIndex: 1,
  },
  {
    loc: 'T2.r2.c0#0',
    paragraphInCell: 0,
    token: '[[K17]]',
    dollarPrefixed: false,
    key: 'breakdown.row2.title',
    cls: 'calculated',
    source: 'sov.row.label',
    repeatGroup: 'sov',
    repeatIndex: 2,
  },
  {
    loc: 'T2.r2.c1#0',
    paragraphInCell: 0,
    token: '[[K18]]',
    dollarPrefixed: true,
    key: 'breakdown.row2.amount',
    cls: 'calculated',
    source: 'sov.row.pretax',
    repeatGroup: 'sov',
    repeatIndex: 2,
  },
  {
    loc: 'T2.r3.c1#0',
    paragraphInCell: 0,
    token: '[[K19]]',
    dollarPrefixed: true,
    key: 'breakdown.total',
    cls: 'calculated',
    source: 'sov.total',
  },
  {
    loc: 'T3.r1.c0#0',
    paragraphInCell: 0,
    token: '[[K20]]',
    dollarPrefixed: false,
    key: 'allowances.row1.item',
    cls: 'explicit_input',
    source: 'allowance.row.label',
    label: 'Allowance item',
    note: 'Confirm allowance item code and title.',
    repeatGroup: 'allowance',
    repeatIndex: 1,
    repeatKeyTemplate: 'allowances.row{n}.item',
  },
  {
    loc: 'T3.r1.c1#0',
    paragraphInCell: 0,
    token: '[[K21]]',
    dollarPrefixed: false,
    key: 'allowances.row1.scope',
    cls: 'explicit_input',
    source: 'allowance.row.basis',
    label: 'Allowance scope & components',
    note: 'Describe included materials, labor, and responsibility.',
    repeatGroup: 'allowance',
    repeatIndex: 1,
    repeatKeyTemplate: 'allowances.row{n}.scope',
  },
  {
    loc: 'T3.r1.c2#0',
    paragraphInCell: 0,
    token: '[[K22]]',
    dollarPrefixed: true,
    key: 'allowances.row1.directCost',
    cls: 'calculated',
    source: 'allowance.row.directCost',
    repeatGroup: 'allowance',
    repeatIndex: 1,
    repeatKeyTemplate: 'allowances.row{n}.directCost',
  },
  {
    loc: 'T3.r1.c3#0',
    paragraphInCell: 0,
    token: '[[K23]]',
    dollarPrefixed: false,
    key: 'allowances.row1.markup',
    cls: 'explicit_input',
    source: 'allowance.row.markup',
    label: 'Allowance agreed markup',
    note: 'Confirm agreed markup basis reconciling direct cost to included pretax.',
    repeatGroup: 'allowance',
    repeatIndex: 1,
    repeatKeyTemplate: 'allowances.row{n}.markup',
  },
  {
    loc: 'T3.r1.c4#0',
    paragraphInCell: 0,
    token: '[[K24]]',
    dollarPrefixed: true,
    key: 'allowances.row1.amount',
    cls: 'calculated',
    source: 'allowance.row.pretax',
    repeatGroup: 'allowance',
    repeatIndex: 1,
    repeatKeyTemplate: 'allowances.row{n}.amount',
  },
  {
    loc: 'T3.r2.c0#0',
    paragraphInCell: 0,
    token: '[[K25]]',
    dollarPrefixed: false,
    key: 'allowances.row2.item',
    cls: 'explicit_input',
    source: 'allowance.row.label',
    label: 'Allowance item',
    note: 'Confirm allowance item code and title.',
    repeatGroup: 'allowance',
    repeatIndex: 2,
    repeatKeyTemplate: 'allowances.row{n}.item',
  },
  {
    loc: 'T3.r2.c1#0',
    paragraphInCell: 0,
    token: '[[K26]]',
    dollarPrefixed: false,
    key: 'allowances.row2.scope',
    cls: 'explicit_input',
    source: 'allowance.row.basis',
    label: 'Allowance scope & components',
    note: 'Describe included materials, labor, and responsibility.',
    repeatGroup: 'allowance',
    repeatIndex: 2,
    repeatKeyTemplate: 'allowances.row{n}.scope',
  },
  {
    loc: 'T3.r2.c2#0',
    paragraphInCell: 0,
    token: '[[K27]]',
    dollarPrefixed: true,
    key: 'allowances.row2.directCost',
    cls: 'calculated',
    source: 'allowance.row.directCost',
    repeatGroup: 'allowance',
    repeatIndex: 2,
    repeatKeyTemplate: 'allowances.row{n}.directCost',
  },
  {
    loc: 'T3.r2.c3#0',
    paragraphInCell: 0,
    token: '[[K28]]',
    dollarPrefixed: false,
    key: 'allowances.row2.markup',
    cls: 'explicit_input',
    source: 'allowance.row.markup',
    label: 'Allowance agreed markup',
    note: 'Confirm agreed markup basis reconciling direct cost to included pretax.',
    repeatGroup: 'allowance',
    repeatIndex: 2,
    repeatKeyTemplate: 'allowances.row{n}.markup',
  },
  {
    loc: 'T3.r2.c4#0',
    paragraphInCell: 0,
    token: '[[K29]]',
    dollarPrefixed: true,
    key: 'allowances.row2.amount',
    cls: 'calculated',
    source: 'allowance.row.pretax',
    repeatGroup: 'allowance',
    repeatIndex: 2,
    repeatKeyTemplate: 'allowances.row{n}.amount',
  },
  {
    loc: 'P12#0',
    paragraphInCell: 0,
    token: '[[K30]]',
    dollarPrefixed: false,
    key: 'signing.coClientLine',
    cls: 'explicit_input',
    label: 'Additional client line',
    note: 'Enter N/A if single client, or BLANK to leave a signature line.',
    allowBlankKeyword: true,
  },
  {
    loc: 'T4.r1.c0#0',
    paragraphInCell: 0,
    token: '[[K31]]',
    dollarPrefixed: false,
    key: 'signing.clientSig',
    cls: 'blank_until_signing',
    blankBehavior: 'signing_blank',
  },
  {
    loc: 'T4.r1.c1#0',
    paragraphInCell: 0,
    token: '[[K32]]',
    dollarPrefixed: false,
    key: 'signing.clientDate',
    cls: 'blank_until_signing',
    blankBehavior: 'signing_blank',
  },
  {
    loc: 'T4.r2.c0#0',
    paragraphInCell: 0,
    token: '[[K33]]',
    dollarPrefixed: false,
    key: 'signing.contractorSig',
    cls: 'blank_until_signing',
    blankBehavior: 'signing_blank',
  },
  {
    loc: 'T4.r2.c1#0',
    paragraphInCell: 0,
    token: '[[K34]]',
    dollarPrefixed: false,
    key: 'contractor.authorizedSigner',
    cls: 'app_value',
    source: 'business.signerNameTitle',
  },
  {
    loc: 'T4.r3.c1#0',
    paragraphInCell: 0,
    token: '[[K35]]',
    dollarPrefixed: false,
    key: 'addendum.refNumber',
    cls: 'blank_until_signing',
    blankBehavior: 'leave_untouched',
  },
  {
    loc: 'T4.r4.c1#0',
    paragraphInCell: 0,
    token: '[[K36]]',
    dollarPrefixed: true,
    key: 'addendum.netAmount',
    cls: 'blank_until_signing',
    blankBehavior: 'leave_untouched',
  },
];

const escapeFixtureXml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const para = (text: string, opts?: { bold?: boolean; pageBreakBefore?: boolean; hyperlink?: string }) => {
  const pPr = opts?.pageBreakBefore ? '<w:pPr><w:pageBreakBefore/></w:pPr>' : '';
  const rPr = opts?.bold ? '<w:rPr><w:b/></w:rPr>' : '';
  const body = `<w:r>${rPr}<w:t xml:space="preserve">${escapeFixtureXml(text)}</w:t></w:r>`;
  const link = opts?.hyperlink
    ? `<w:hyperlink r:id="rIdLink1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>${escapeFixtureXml(opts.hyperlink)}</w:t></w:r></w:hyperlink>`
    : '';
  return `<w:p>${pPr}${body}${link}</w:p>`;
};

const table = (rows: readonly (readonly string[])[], opts?: { headerRow?: boolean }) => {
  const trs = rows.map((cells, rowIdx) => {
    const trPr = opts?.headerRow && rowIdx === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : '';
    const tcs = cells
      .map((cellText) => `<w:tc><w:tcPr><w:shd w:val="clear" w:fill="${rowIdx === 0 ? 'EDEDED' : 'FFFFFF'}"/></w:tcPr><w:p><w:r><w:t xml:space="preserve">${escapeFixtureXml(cellText)}</w:t></w:r></w:p></w:tc>`)
      .join('');
    return `<w:tr>${trPr}${tcs}</w:tr>`;
  });
  return `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>${trs.join('')}</w:tbl>`;
};

function buildSyntheticDocumentXml(): string {
  // Exactly 14 direct <w:p> body paragraphs (P0..P13) and 5 direct <w:tbl> tables (T0..T4).
  const elements: string[] = [];

  // P0..P2
  elements.push(para('SAMPLE REMODEL WORK CONTRACT', { bold: true }));
  elements.push(para('Estimate Revision [[K01]] · Reference link: ', { hyperlink: 'https://example.invalid/sample-terms' }));
  elements.push(para('Part 1 - Parties and Job Site'));

  // T0: Parties & Site (6 rows: r0 header + r1..r5)
  elements.push(table([
    ['Item', 'Entry'],
    ['Client', '[[K02]]'],
    ['Client Contact', '[[K03]]'],
    ['Contractor', '[[K04]]'],
    ['Registration', 'ID [[K05]] / Exp [[K06]]'],
    ['Job Site', '[[K07]]'],
  ], { headerRow: true }));

  // P3..P7
  elements.push(para('General sample clause P3 for synthetic fixture testing.'));
  elements.push(para('SAMPLE BOLD CLAUSE P4: Preserved bold run formatting check.', { bold: true }));
  elements.push(para('General sample clause P5 for synthetic fixture testing.'));
  elements.push(para('Part 2 - Scope Summary', { bold: true, pageBreakBefore: true }));
  elements.push(para('Attached Scope: [[K08]]'));

  // P8
  elements.push(para('Part 3 - Contract Pricing', { bold: true }));

  // T1: Financial Summary (5 rows: r0 header + r1..r4)
  elements.push(table([
    ['Pricing Field', 'Details'],
    ['Pricing Basis', '[[K09]]'],
    ['Contract Totals', 'Subtotal $[[K10]] | Tax $[[K11]] | Total $[[K12]]'],
    ['Initial Deposit', '$[[K13]]'],
    ['Draw Schedule', '[[K14]]'],
  ], { headerRow: true }));

  // P9
  elements.push(para('Cost Breakdown by Category'));

  // T2: Cost Breakdown / SOV (4 rows: r0 header, r1..r2 repeating samples, r3 total)
  elements.push(table([
    ['Category', 'Pretax Amount'],
    ['[[K15]]', '$[[K16]]'],
    ['[[K17]]', '$[[K18]]'],
    ['Total Breakdown', '$[[K19]]'],
  ], { headerRow: true }));

  // P10
  elements.push(para('Included Material Allowances'));

  // T3: Allowances (3 rows: r0 header, r1..r2 repeating samples with 5 distinct bindings per row)
  elements.push(table([
    ['Allowance Item', 'Scope & Responsibility', 'Direct-Cost Budget', 'Agreed Markup', 'Included Pretax'],
    ['[[K20]]', '[[K21]]', '$[[K22]]', '[[K23]]', '$[[K24]]'],
    ['[[K25]]', '[[K26]]', '$[[K27]]', '[[K28]]', '$[[K29]]'],
  ], { headerRow: true }));

  // P11..P12
  elements.push(para('Part 4 - Signatures and Blank Addendum', { bold: true, pageBreakBefore: true }));
  elements.push(para('Additional Client Line: [[K30]]'));

  // T4: Execution & Untouched Addendum Block (5 rows: r0 header + r1..r4)
  elements.push(table([
    ['Line', 'Details'],
    ['Client Signature: [[K31]]', 'Date: [[K32]]'],
    ['Contractor Signature: [[K33]]', 'Signer: [[K34]]'],
    ['Blank Addendum #', '[[K35]]'],
    ['Blank Addendum Net', '$[[K36]]'],
  ], { headerRow: true }));

  // P13
  elements.push(para('End of sample contract fixture.'));

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>${elements.join('')}<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter1"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body>
</w:document>`;
}

let cachedSyntheticTemplate: {
  docxBytes: Uint8Array;
  docxBase64: string;
  pin: OriginalContractTemplatePin;
} | undefined;

export function syntheticOriginalContractTemplate() {
  if (cachedSyntheticTemplate) return cachedSyntheticTemplate;
  const documentXml = buildSyntheticDocumentXml();
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdFooter1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
  <Relationship Id="rIdLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.invalid/sample-terms" TargetMode="External"/>
</Relationships>`;
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/></w:style></w:styles>`;
  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:fldSimple w:instr=" PAGE "/></w:r></w:p></w:ftr>`;

  const docxBytes = createDocxZip([
    { name: '[Content_Types].xml', content: contentTypes },
    { name: '_rels/.rels', content: rootRels },
    { name: 'word/_rels/document.xml.rels', content: docRels },
    { name: 'word/styles.xml', content: stylesXml },
    { name: 'word/footer1.xml', content: footerXml },
    { name: 'word/document.xml', content: documentXml },
  ], docxCodecs);
  const sha256 = createHash('sha256').update(docxBytes).digest('hex');
  const pin: OriginalContractTemplatePin = {
    schema: originalContractPinSchema,
    templateId: 'sample-remodel-contract-v1',
    title: 'Sample Remodel Work Contract',
    note: 'Synthetic fixture with invented structure, keys, and sample notes.',
    templateSha256: sha256,
    templateByteLength: docxBytes.byteLength,
    bodyParagraphs: 14,
    tables: 5,
    places: 36,
    pricingMethodLabels: {
      fixedPrice: 'Fixed Contract Price (Sample)',
      cappedActualCost: 'Capped Actual Cost (Sample)',
    },
    explicitAmbiguities: [
      'Sample presentation choices remain configurable during synthetic proof testing.',
    ],
    fields: syntheticPinFields,
  };
  cachedSyntheticTemplate = {
    docxBytes,
    docxBase64: Buffer.from(docxBytes).toString('base64'),
    pin,
  };
  return cachedSyntheticTemplate;
}

/** Complete synthetic explicit_input entries matching every non-allowance explicit key in the invented fixture. */
export function syntheticExplicitInputs(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    'client.name': 'Alder Creek Sample Household',
    'client.contact': 'PO Box 104, Sampleburg, WA 98000; client@example.invalid',
    'contractor.legalName': 'Sample Builder Co.',
    'site.location': '118 Maple Court, Sampleburg, WA',
    'scope.summary': 'Attached accepted proposal (Revision 4, dated December 5, 2026)',
    'payment.deposit': '0.00',
    'payment.cadence': 'Monthly progress draws',
    'signing.coClientLine': 'N/A',
    ...overrides,
  };
}

/** Complete synthetic explicit_input entries for a zero-allowance estimate using the default none_row mode. */
export function syntheticZeroAllowanceInputs(overrides: Record<string, string> = {}): Record<string, string> {
  return syntheticExplicitInputs({
    'allowances.row1.item': 'None',
    'allowances.row1.scope': 'N/A',
    'allowances.row1.markup': 'N/A',
    ...overrides,
  });
}

function pdfEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildSyntheticPdf(
  pages: readonly { heading: string; lines: readonly string[]; extraOps?: readonly string[] }[],
  footerLabel: string,
): Uint8Array {
  const encoder = new TextEncoder();
  const objects: { num: number; body: Uint8Array }[] = [];
  const pageRefs = pages.map((_, i) => `${6 + i * 2} 0 R`).join(' ');
  objects.push({ num: 1, body: encoder.encode('<</Type /Catalog /Pages 2 0 R>>') });
  objects.push({ num: 2, body: encoder.encode(`<</Type /Pages /Kids [${pageRefs}] /Count ${pages.length}>>`) });
  objects.push({ num: 3, body: encoder.encode('<</Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding>>') });
  objects.push({ num: 4, body: encoder.encode('<</Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding>>') });
  objects.push({ num: 5, body: encoder.encode('<</Type /ExtGState /CA 1 /ca 1>>') });

  pages.forEach((page, index) => {
    const pageNum = 6 + index * 2;
    const contentNum = 7 + index * 2;
    const boxTop = 732;
    const boxBottom = 692 - Math.max(0, page.lines.length - 1) * 18 - 14;
    const drawLines: string[] = [
      ...(page.extraOps ?? []),
      'q /GS0 gs 0.5 w 0 G',
      `54 ${boxBottom} 504 ${boxTop - boxBottom} re S`,
      '54 708 m 558 708 l S',
      'Q',
      `BT /F2 11 Tf 64 716 Td (${pdfEscape(page.heading)}) Tj ET`,
      ...page.lines.map((line, lineIdx) => `BT /F1 9.5 Tf 64 ${692 - lineIdx * 18} Td (${pdfEscape(line)}) Tj ET`),
      `BT /F1 8.5 Tf 54 38 Td (${pdfEscape(`${footerLabel} | Page ${index + 1} of ${pages.length}`)}) Tj ET`,
    ];
    const compressed = deflateSync(encoder.encode(drawLines.join('\n')));
    objects.push({
      num: pageNum,
      body: encoder.encode(
        `<</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /CropBox [0 0 612 792] /Rotate 0 `
        + `/Group <</Type /Group /S /Transparency /CS /DeviceRGB>> `
        + `/Resources <</Font <</F1 3 0 R /F2 4 0 R>> /ExtGState <</GS0 5 0 R>>>> `
        + `/Contents ${contentNum} 0 R>>`,
      ),
    });
    const head = encoder.encode(`<</Filter /FlateDecode /Length ${compressed.length}>>\nstream\n`);
    const tail = encoder.encode('\nendstream');
    const combined = new Uint8Array(head.length + compressed.length + tail.length);
    combined.set(head, 0);
    combined.set(compressed, head.length);
    combined.set(tail, head.length + compressed.length);
    objects.push({ num: contentNum, body: combined });
  });

  const chunks: Uint8Array[] = [encoder.encode('%PDF-1.6\n')];
  let offset = chunks[0]!.length;
  const offsets = new Map<number, number>();
  for (const obj of objects) {
    offsets.set(obj.num, offset);
    const prefix = encoder.encode(`${obj.num} 0 obj\n`);
    const suffix = encoder.encode('\nendobj\n');
    chunks.push(prefix, obj.body, suffix);
    offset += prefix.length + obj.body.length + suffix.length;
  }
  const xrefOffset = offset;
  const maxNum = objects.reduce((max, obj) => Math.max(max, obj.num), 0);
  let xref = `xref\n0 ${maxNum + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= maxNum; n += 1) {
    const pos = offsets.get(n);
    xref += pos !== undefined ? `${String(pos).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n';
  }
  xref += `trailer\n<</Size ${maxNum + 1} /Root 1 0 R>>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(encoder.encode(xref));

  const total = chunks.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of chunks) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

/**
 * Build a 4-page synthetic US Letter PDF with Word-like `/Group` transparency dictionaries
 * and shared Font + ExtGState objects across all pages.
 */
export function syntheticRenderedAgreementPdf(
  pageSummaries?: readonly { heading: string; lines: readonly string[]; extraOps?: readonly string[] }[],
): Uint8Array {
  const defaultPages: { heading: string; lines: string[] }[] = [
    { heading: 'SAMPLE REMODEL CONTRACT - PAGE 1 OF 4 (PARTIES & SITE)', lines: ['Client: Alder Creek Sample Household', 'Site: 118 Maple Court, Sampleburg, WA'] },
    { heading: 'SAMPLE REMODEL CONTRACT - PAGE 2 OF 4 (SCOPE & PRICING)', lines: ['General clauses and fixed contract totals summary.'] },
    { heading: 'SAMPLE REMODEL CONTRACT - PAGE 3 OF 4 (BREAKDOWN & ALLOWANCES)', lines: ['Category cost breakdown and material allowances list.'] },
    { heading: 'SAMPLE REMODEL CONTRACT - PAGE 4 OF 4 (SIGNATURES & ADDENDUM)', lines: ['Client Signature: ________________________  Date: ____________', 'Blank addendum rows untouched.'] },
  ];
  return buildSyntheticPdf(pageSummaries ?? defaultPages, 'Sample Synthetic Working Export');
}

/** Build an unrelated valid US Letter PDF for negative/refusal regression tests. */
export function syntheticUnrelatedPdf(): Uint8Array {
  return buildSyntheticPdf([
    { heading: 'UNRELATED SAMPLE DOCUMENT - PAGE 1 OF 2', lines: ['This valid US Letter PDF belongs to an unrelated sample memo, not the contract.'] },
    { heading: 'UNRELATED SAMPLE DOCUMENT - PAGE 2 OF 2', lines: ['Used to verify fail-closed refusal of unrelated PDF uploads.'] },
  ], 'Unrelated Sample Memo');
}
