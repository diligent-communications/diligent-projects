import { createHash } from 'node:crypto';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { createDocxZip } from '../src/documents/docx-zip.ts';
import {
  originalContractPinSchema,
  type OriginalContractTemplatePin,
  type TemplatePinField,
} from '../src/documents/original-contract-template.ts';

/**
 * Wholly invented synthetic fixture matching the structural dimensions of `SPEC.md`:
 * - 60 body paragraphs (P0..P59, excluding table paragraphs)
 * - 10 tables (T0..T9)
 * - 95 pinned token places ([S001]..[S095]) across all 4 classes
 *   (app_value: 3, calculated: 16, explicit_input: 42, blank_until_signing: 34)
 * - Word-like multi-page US Letter rendered PDF with `/Group` transparency groups and shared fonts.
 *
 * Contains NO personal wording, NO real business/customer data, and NO private paths.
 */

const docxCodecs = {
  deflateRaw: (bytes: Uint8Array) => new Uint8Array(deflateRawSync(bytes)),
};

const syntheticPinFields: readonly TemplatePinField[] = [
  { loc: 'T0.r1.c1#0', paragraphInCell: 0, token: '[S001]', dollarPrefixed: false, key: 'owner.legalNames', cls: 'explicit_input' },
  { loc: 'T0.r2.c1#0', paragraphInCell: 0, token: '[S002]', dollarPrefixed: false, key: 'owner.notice', cls: 'explicit_input' },
  { loc: 'T0.r3.c1#0', paragraphInCell: 0, token: '[S003]', dollarPrefixed: false, key: 'builder.registeredName', cls: 'explicit_input' },
  { loc: 'T0.r4.c1#0', paragraphInCell: 0, token: '[S004]', dollarPrefixed: false, key: 'builder.notice', cls: 'explicit_input' },
  { loc: 'T0.r5.c1#0', paragraphInCell: 0, token: '[S005]', dollarPrefixed: false, key: 'builder.registrationNumber', cls: 'app_value' },
  { loc: 'T0.r5.c1#1', paragraphInCell: 0, token: '[S006]', dollarPrefixed: false, key: 'builder.registrationExpiration', cls: 'app_value' },
  { loc: 'T0.r6.c1#0', paragraphInCell: 0, token: '[S007]', dollarPrefixed: false, key: 'project.addressAndParcel', cls: 'explicit_input' },
  { loc: 'T0.r7.c1#0', paragraphInCell: 0, token: '[S008]', dollarPrefixed: false, key: 'project.description', cls: 'explicit_input' },
  { loc: 'T0.r8.c1#0', paragraphInCell: 0, token: '[S009]', dollarPrefixed: false, key: 'owner.representative', cls: 'explicit_input' },
  { loc: 'T0.r9.c1#0', paragraphInCell: 0, token: '[S010]', dollarPrefixed: false, key: 'builder.warrantyEmergency', cls: 'explicit_input' },
  { loc: 'T1.r1.c0#0', paragraphInCell: 0, token: '[S011]', dollarPrefixed: false, key: 'sign.owner1.signature', cls: 'blank_until_signing' },
  { loc: 'T1.r1.c1#0', paragraphInCell: 0, token: '[S012]', dollarPrefixed: false, key: 'sign.owner1.name', cls: 'explicit_input' },
  { loc: 'T1.r1.c1#1', paragraphInCell: 0, token: '[S013]', dollarPrefixed: false, key: 'sign.owner1.date', cls: 'blank_until_signing' },
  { loc: 'T1.r2.c0#0', paragraphInCell: 0, token: '[S014]', dollarPrefixed: false, key: 'sign.owner2.signature', cls: 'explicit_input' },
  { loc: 'T1.r2.c1#0', paragraphInCell: 0, token: '[S015]', dollarPrefixed: false, key: 'sign.owner2.name', cls: 'explicit_input' },
  { loc: 'T1.r2.c1#1', paragraphInCell: 0, token: '[S016]', dollarPrefixed: false, key: 'sign.owner2.date', cls: 'blank_until_signing' },
  { loc: 'T1.r3.c0#0', paragraphInCell: 0, token: '[S017]', dollarPrefixed: false, key: 'sign.builder.signature', cls: 'blank_until_signing' },
  { loc: 'T1.r3.c1#0', paragraphInCell: 0, token: '[S018]', dollarPrefixed: false, key: 'sign.builder.nameTitle', cls: 'app_value' },
  { loc: 'T1.r3.c1#1', paragraphInCell: 0, token: '[S019]', dollarPrefixed: false, key: 'sign.builder.date', cls: 'blank_until_signing' },
  { loc: 'P46#0', paragraphInCell: 0, token: '[S020]', dollarPrefixed: false, key: 'exhibit.project', cls: 'explicit_input' },
  { loc: 'P46#1', paragraphInCell: 0, token: '[S021]', dollarPrefixed: false, key: 'exhibit.date', cls: 'explicit_input' },
  { loc: 'P46#2', paragraphInCell: 0, token: '[S022]', dollarPrefixed: false, key: 'exhibit.revision', cls: 'calculated' },
  { loc: 'T2.r1.c1#0', paragraphInCell: 0, token: '[S023]', dollarPrefixed: false, key: 'docs.planSet', cls: 'explicit_input' },
  { loc: 'T2.r2.c1#0', paragraphInCell: 0, token: '[S024]', dollarPrefixed: false, key: 'docs.specifications', cls: 'explicit_input' },
  { loc: 'T2.r3.c1#0', paragraphInCell: 0, token: '[S025]', dollarPrefixed: false, key: 'docs.engineering', cls: 'explicit_input' },
  { loc: 'T2.r4.c1#0', paragraphInCell: 0, token: '[S026]', dollarPrefixed: false, key: 'docs.scopeAndExclusions', cls: 'explicit_input' },
  { loc: 'T2.r5.c1#0', paragraphInCell: 0, token: '[S027]', dollarPrefixed: false, key: 'docs.selectionDeadlines', cls: 'explicit_input' },
  { loc: 'T3.r1.c1#0', paragraphInCell: 0, token: '[S028]', dollarPrefixed: false, key: 'responsibility.permits', cls: 'explicit_input' },
  { loc: 'T3.r2.c1#0', paragraphInCell: 0, token: '[S029]', dollarPrefixed: false, key: 'responsibility.engineeringAccess', cls: 'explicit_input' },
  { loc: 'T3.r3.c1#0', paragraphInCell: 0, token: '[S030]', dollarPrefixed: false, key: 'responsibility.utilities', cls: 'explicit_input' },
  { loc: 'T3.r4.c1#0', paragraphInCell: 0, token: '[S031]', dollarPrefixed: false, key: 'responsibility.siteConditions', cls: 'explicit_input' },
  { loc: 'T3.r5.c1#0', paragraphInCell: 0, token: '[S032]', dollarPrefixed: false, key: 'responsibility.wellSepticDrainage', cls: 'explicit_input' },
  { loc: 'T3.r6.c1#0', paragraphInCell: 0, token: '[S033]', dollarPrefixed: false, key: 'responsibility.ownerFurnished', cls: 'explicit_input' },
  { loc: 'T3.r7.c1#0', paragraphInCell: 0, token: '[S034]', dollarPrefixed: false, key: 'responsibility.constructionCoverage', cls: 'explicit_input' },
  { loc: 'T3.r8.c1#0', paragraphInCell: 0, token: '[S035]', dollarPrefixed: false, key: 'responsibility.closeout', cls: 'explicit_input' },
  { loc: 'T4.r1.c1#0', paragraphInCell: 0, token: '[S036]', dollarPrefixed: false, key: 'schedule.funding', cls: 'explicit_input' },
  { loc: 'T4.r2.c1#0', paragraphInCell: 0, token: '[S037]', dollarPrefixed: false, key: 'schedule.targetStart', cls: 'explicit_input' },
  { loc: 'T4.r3.c1#0', paragraphInCell: 0, token: '[S038]', dollarPrefixed: false, key: 'schedule.targetCompletion', cls: 'explicit_input' },
  { loc: 'T4.r4.c1#0', paragraphInCell: 0, token: '[S039]', dollarPrefixed: false, key: 'schedule.milestones', cls: 'explicit_input' },
  { loc: 'P49#0', paragraphInCell: 0, token: '[S040]', dollarPrefixed: false, key: 'initials.exhibitA.owner', cls: 'blank_until_signing' },
  { loc: 'P49#1', paragraphInCell: 0, token: '[S041]', dollarPrefixed: false, key: 'initials.exhibitA.builder', cls: 'blank_until_signing' },
  { loc: 'P51#0', paragraphInCell: 0, token: '[S042]', dollarPrefixed: false, key: 'exhibit.project', cls: 'explicit_input' },
  { loc: 'P51#1', paragraphInCell: 0, token: '[S043]', dollarPrefixed: false, key: 'exhibit.date', cls: 'explicit_input' },
  { loc: 'P51#2', paragraphInCell: 0, token: '[S044]', dollarPrefixed: false, key: 'exhibit.revision', cls: 'calculated' },
  { loc: 'T5.r1.c1#0', paragraphInCell: 0, token: '[S045]', dollarPrefixed: false, key: 'price.method', cls: 'calculated' },
  { loc: 'T5.r2.c1#0', paragraphInCell: 0, token: '[S046]', dollarPrefixed: true, key: 'price.pretaxOrCap', cls: 'calculated' },
  { loc: 'T5.r3.c1#0', paragraphInCell: 0, token: '[S047]', dollarPrefixed: false, key: 'price.actualCostTerms', cls: 'explicit_input' },
  { loc: 'T5.r4.c1#0', paragraphInCell: 0, token: '[S048]', dollarPrefixed: false, key: 'tax.locationAndRate', cls: 'explicit_input' },
  { loc: 'T5.r4.c1#1', paragraphInCell: 0, token: '[S049]', dollarPrefixed: true, key: 'tax.estimated', cls: 'calculated' },
  { loc: 'T5.r4.c1#2', paragraphInCell: 0, token: '[S050]', dollarPrefixed: true, key: 'price.estimatedTotal', cls: 'calculated' },
  { loc: 'T5.r5.c1#0', paragraphInCell: 0, token: '[S051]', dollarPrefixed: true, key: 'billing.initialPayment', cls: 'explicit_input' },
  { loc: 'T5.r5.c1#1', paragraphInCell: 0, token: '[S052]', dollarPrefixed: false, key: 'billing.initialPaymentTerms', cls: 'explicit_input' },
  { loc: 'T5.r6.c1#0', paragraphInCell: 0, token: '[S053]', dollarPrefixed: false, key: 'billing.interval', cls: 'explicit_input' },
  { loc: 'T5.r6.c1#1', paragraphInCell: 0, token: '[S054]', dollarPrefixed: false, key: 'billing.retainage', cls: 'explicit_input' },
  { loc: 'T5.r7.c1#0', paragraphInCell: 0, token: '[S055]', dollarPrefixed: false, key: 'billing.specialOrders', cls: 'explicit_input' },
  { loc: 'T6.r1.c0#0', paragraphInCell: 0, token: '[S056]', dollarPrefixed: false, key: 'sov[1].label', cls: 'calculated' },
  { loc: 'T6.r1.c1#0', paragraphInCell: 0, token: '[S057]', dollarPrefixed: true, key: 'sov[1].pretax', cls: 'calculated' },
  { loc: 'T6.r2.c0#0', paragraphInCell: 0, token: '[S058]', dollarPrefixed: false, key: 'sov[2].label', cls: 'calculated' },
  { loc: 'T6.r2.c1#0', paragraphInCell: 0, token: '[S059]', dollarPrefixed: true, key: 'sov[2].pretax', cls: 'calculated' },
  { loc: 'T6.r3.c0#0', paragraphInCell: 0, token: '[S060]', dollarPrefixed: false, key: 'sov[3].label', cls: 'calculated' },
  { loc: 'T6.r3.c1#0', paragraphInCell: 0, token: '[S061]', dollarPrefixed: true, key: 'sov[3].pretax', cls: 'calculated' },
  { loc: 'T6.r4.c1#0', paragraphInCell: 0, token: '[S062]', dollarPrefixed: true, key: 'sov.total', cls: 'calculated' },
  { loc: 'T7.r1.c0#0', paragraphInCell: 0, token: '[S063]', dollarPrefixed: false, key: 'allowance[1].basis', cls: 'explicit_input' },
  { loc: 'T7.r1.c1#0', paragraphInCell: 0, token: '[S064]', dollarPrefixed: true, key: 'allowance[1].pretax', cls: 'calculated' },
  { loc: 'T7.r2.c0#0', paragraphInCell: 0, token: '[S065]', dollarPrefixed: false, key: 'allowance[2].basis', cls: 'explicit_input' },
  { loc: 'T7.r2.c1#0', paragraphInCell: 0, token: '[S066]', dollarPrefixed: true, key: 'allowance[2].pretax', cls: 'calculated' },
  { loc: 'T7.r3.c0#0', paragraphInCell: 0, token: '[S067]', dollarPrefixed: false, key: 'allowance[3].basis', cls: 'explicit_input' },
  { loc: 'T7.r3.c1#0', paragraphInCell: 0, token: '[S068]', dollarPrefixed: true, key: 'allowance[3].pretax', cls: 'calculated' },
  { loc: 'P56#0', paragraphInCell: 0, token: '[S069]', dollarPrefixed: false, key: 'initials.exhibitB.owner', cls: 'blank_until_signing' },
  { loc: 'P56#1', paragraphInCell: 0, token: '[S070]', dollarPrefixed: false, key: 'initials.exhibitB.builder', cls: 'blank_until_signing' },
  { loc: 'T8.r1.c1#0', paragraphInCell: 0, token: '[S071]', dollarPrefixed: false, key: 'changeForm.project', cls: 'blank_until_signing' },
  { loc: 'T8.r1.c1#1', paragraphInCell: 0, token: '[S072]', dollarPrefixed: false, key: 'changeForm.number', cls: 'blank_until_signing' },
  { loc: 'T8.r2.c1#0', paragraphInCell: 0, token: '[S073]', dollarPrefixed: false, key: 'changeForm.date', cls: 'blank_until_signing' },
  { loc: 'T8.r2.c1#1', paragraphInCell: 0, token: '[S074]', dollarPrefixed: false, key: 'changeForm.requestedBy', cls: 'blank_until_signing' },
  { loc: 'T8.r3.c1#0', paragraphInCell: 0, token: '[S075]', dollarPrefixed: false, key: 'changeForm.references', cls: 'blank_until_signing' },
  { loc: 'T8.r4.c1#0', paragraphInCell: 0, token: '[S076]', dollarPrefixed: false, key: 'changeForm.scope', cls: 'blank_until_signing' },
  { loc: 'T8.r5.c1#0', paragraphInCell: 0, token: '[S077]', dollarPrefixed: false, key: 'changeForm.priceBasis', cls: 'blank_until_signing' },
  { loc: 'T8.r6.c1#0', paragraphInCell: 0, token: '[S078]', dollarPrefixed: true, key: 'changeForm.credit', cls: 'blank_until_signing' },
  { loc: 'T8.r6.c1#1', paragraphInCell: 0, token: '[S079]', dollarPrefixed: true, key: 'changeForm.addition', cls: 'blank_until_signing' },
  { loc: 'T8.r7.c1#0', paragraphInCell: 0, token: '[S080]', dollarPrefixed: true, key: 'changeForm.netPretax', cls: 'blank_until_signing' },
  { loc: 'T8.r8.c1#0', paragraphInCell: 0, token: '[S081]', dollarPrefixed: true, key: 'changeForm.taxChange', cls: 'blank_until_signing' },
  { loc: 'T8.r8.c1#1', paragraphInCell: 0, token: '[S082]', dollarPrefixed: true, key: 'changeForm.netTotal', cls: 'blank_until_signing' },
  { loc: 'T8.r9.c1#0', paragraphInCell: 0, token: '[S083]', dollarPrefixed: true, key: 'changeForm.previousPretax', cls: 'blank_until_signing' },
  { loc: 'T8.r9.c1#1', paragraphInCell: 0, token: '[S084]', dollarPrefixed: true, key: 'changeForm.newPretax', cls: 'blank_until_signing' },
  { loc: 'T8.r10.c1#0', paragraphInCell: 0, token: '[S085]', dollarPrefixed: false, key: 'changeForm.scheduleEffect', cls: 'blank_until_signing' },
  { loc: 'T8.r11.c1#0', paragraphInCell: 0, token: '[S086]', dollarPrefixed: false, key: 'changeForm.billing', cls: 'blank_until_signing' },
  { loc: 'T9.r1.c0#0', paragraphInCell: 0, token: '[S087]', dollarPrefixed: false, key: 'changeForm.sign.owner.signature', cls: 'blank_until_signing' },
  { loc: 'T9.r1.c1#0', paragraphInCell: 0, token: '[S088]', dollarPrefixed: false, key: 'changeForm.sign.owner.name', cls: 'blank_until_signing' },
  { loc: 'T9.r1.c1#1', paragraphInCell: 0, token: '[S089]', dollarPrefixed: false, key: 'changeForm.sign.owner.date', cls: 'blank_until_signing' },
  { loc: 'T9.r2.c0#0', paragraphInCell: 0, token: '[S090]', dollarPrefixed: false, key: 'changeForm.sign.additionalOwner.signature', cls: 'blank_until_signing' },
  { loc: 'T9.r2.c1#0', paragraphInCell: 0, token: '[S091]', dollarPrefixed: false, key: 'changeForm.sign.additionalOwner.name', cls: 'blank_until_signing' },
  { loc: 'T9.r2.c1#1', paragraphInCell: 0, token: '[S092]', dollarPrefixed: false, key: 'changeForm.sign.additionalOwner.date', cls: 'blank_until_signing' },
  { loc: 'T9.r3.c0#0', paragraphInCell: 0, token: '[S093]', dollarPrefixed: false, key: 'changeForm.sign.builder.signature', cls: 'blank_until_signing' },
  { loc: 'T9.r3.c1#0', paragraphInCell: 0, token: '[S094]', dollarPrefixed: false, key: 'changeForm.sign.builder.nameTitle', cls: 'blank_until_signing' },
  { loc: 'T9.r3.c1#1', paragraphInCell: 0, token: '[S095]', dollarPrefixed: false, key: 'changeForm.sign.builder.date', cls: 'blank_until_signing' },
];

const para = (text: string, opts?: { bold?: boolean; pageBreakBefore?: boolean; hyperlink?: string }) => {
  const pPr = opts?.pageBreakBefore ? '<w:pPr><w:pageBreakBefore/></w:pPr>' : '';
  const rPr = opts?.bold ? '<w:rPr><w:b/></w:rPr>' : '';
  const body = `<w:r>${rPr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
  const link = opts?.hyperlink
    ? `<w:hyperlink r:id="rIdLink1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>${opts.hyperlink}</w:t></w:r></w:hyperlink>`
    : '';
  return `<w:p>${pPr}${body}${link}</w:p>`;
};

const table = (rows: readonly (readonly string[])[], opts?: { headerRow?: boolean }) => {
  const trs = rows.map((cells, rowIdx) => {
    const trPr = opts?.headerRow && rowIdx === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : '';
    const tcs = cells
      .map((cellText) => `<w:tc><w:tcPr><w:shd w:val="clear" w:fill="${rowIdx === 0 ? 'EDEDED' : 'FFFFFF'}"/></w:tcPr><w:p><w:r><w:t xml:space="preserve">${cellText}</w:t></w:r></w:p></w:tc>`)
      .join('');
    return `<w:tr>${trPr}${tcs}</w:tr>`;
  });
  return `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>${trs.join('')}</w:tbl>`;
};

function buildSyntheticDocumentXml(): string {
  // Exactly 60 direct <w:p> body paragraphs (P0..P59) and 10 direct <w:tbl> tables (T0..T9).
  const elements: string[] = [];
  // P0..P2: Title and cover intro.
  elements.push(para('SYNTHETIC ORIGINAL CONSTRUCTION AGREEMENT TEMPLATE', { bold: true }));
  elements.push(para('Synthetic clause header with preserved style and reference link: ', { hyperlink: 'https://example.test/synthetic-registry' }));
  elements.push(para('Synthetic parties and project summary table follows.'));

  // T0: Parties & Project Summary (10 rows: r0 header + r1..r9).
  elements.push(table([
    ['Synthetic Field', 'Synthetic Value'],
    ['Owner Legal Names', '[S001]'],
    ['Owner Notice Contact', '[S002]'],
    ['Builder Registered Name', '[S003]'],
    ['Builder Registered Notice Contact', '[S004]'],
    ['Contractor Registration', 'Reg #[S005] · Expires [S006]'],
    ['Project Address and Parcel', '[S007]'],
    ['Project Description', '[S008]'],
    ['Owner Representative', '[S009]'],
    ['Warranty and Emergency Contact', '[S010]'],
  ], { headerRow: true }));

  // P3..P44: Synthetic body clauses (including bold notice at P40-P41).
  for (let p = 3; p <= 44; p += 1) {
    if (p === 40 || p === 41) {
      elements.push(para(`SYNTHETIC BOLD NOTICE CLAUSE P${p}: Preserved bold formatting for test proof.`, { bold: true }));
    } else {
      elements.push(para(`Synthetic body paragraph P${p}: placeholder agreement structure only.`));
    }
  }

  // T1: Execution Signatures (4 rows: r0 header + r1..r3).
  elements.push(table([
    ['Signature', 'Printed Name and Date'],
    ['Owner 1: [S011]', 'Name: [S012]  Date: [S013]'],
    ['Owner 2: [S014]', 'Name: [S015]  Date: [S016]'],
    ['Builder: [S017]', 'Name/Title: [S018]  Date: [S019]'],
  ], { headerRow: true }));

  // P45..P46: Exhibit A heading + identity line.
  elements.push(para('EXHIBIT A — SYNTHETIC SCOPE AND SCHEDULE', { bold: true, pageBreakBefore: true }));
  elements.push(para('Project: [S020] | Date: [S021] | Revision: [S022]'));

  // T2: Contract Documents (r0..r5).
  elements.push(table([
    ['Document', 'Identification'],
    ['Plan Set', '[S023]'],
    ['Specifications', '[S024]'],
    ['Engineering Reports', '[S025]'],
    ['Scope and Exclusions', '[S026]'],
    ['Selection Deadlines', '[S027]'],
  ], { headerRow: true }));

  // P47: Responsibilities intro.
  elements.push(para('Synthetic Exhibit A responsibilities summary.'));

  // T3: Responsibilities (r0..r8).
  elements.push(table([
    ['Topic', 'Responsibility'],
    ['Permits', '[S028]'],
    ['Engineering Access', '[S029]'],
    ['Utilities', '[S030]'],
    ['Site Conditions', '[S031]'],
    ['Well / Septic / Drainage', '[S032]'],
    ['Owner Furnished', '[S033]'],
    ['Construction Coverage', '[S034]'],
    ['Closeout', '[S035]'],
  ], { headerRow: true }));

  // P48: Schedule intro.
  elements.push(para('Synthetic Exhibit A schedule and funding table.'));

  // T4: Schedule & Funding (r0..r4).
  elements.push(table([
    ['Schedule Item', 'Terms'],
    ['Funding', '[S036]'],
    ['Target Start', '[S037]'],
    ['Target Completion', '[S038]'],
    ['Milestones', '[S039]'],
  ], { headerRow: true }));

  // P49: Exhibit A initials.
  elements.push(para('Exhibit A Initials — Owner: [S040]   Builder: [S041]'));

  // P50..P51: Exhibit B heading + identity line.
  elements.push(para('EXHIBIT B — SYNTHETIC PRICING, SCHEDULE OF VALUES AND ALLOWANCES', { bold: true, pageBreakBefore: true }));
  elements.push(para('Project: [S042] | Date: [S043] | Revision: [S044]'));

  // T5: Pricing Block (r0..r7).
  elements.push(table([
    ['Pricing Item', 'Terms / Amount'],
    ['Method', '[S045]'],
    ['Pretax Contract Price or Cap', '$[S046]'],
    ['Actual-Cost Terms', '[S047]'],
    ['Sales Tax and Estimated Total', 'Rate/Code: [S048] | Est. Tax: $[S049] | Total: $[S050]'],
    ['Initial Payment', '$[S051] — [S052]'],
    ['Billing Interval and Retainage', 'Interval: [S053] | Retainage: [S054]'],
    ['Special Orders', '[S055]'],
  ], { headerRow: true }));

  // P52: SOV intro.
  elements.push(para('Synthetic Schedule of Values (pretax by category).'));

  // T6: Schedule of Values (r0 header, r1..r3 repeating sample rows, r4 total).
  elements.push(table([
    ['Category', 'Pretax Amount'],
    ['[S056]', '$[S057]'],
    ['[S058]', '$[S059]'],
    ['[S060]', '$[S061]'],
    ['Total Pretax Schedule of Values', '$[S062]'],
  ], { headerRow: true }));

  // P53..P55: Allowances intro.
  elements.push(para('Synthetic Allowances Schedule (pretax included amounts).'));
  elements.push(para('Synthetic allowance note P54.'));
  elements.push(para('Synthetic allowance note P55.'));

  // T7: Allowances (r0 header, r1..r3 repeating sample rows).
  elements.push(table([
    ['Allowance Description and Basis', 'Included Pretax'],
    ['[S063]', '$[S064]'],
    ['[S065]', '$[S066]'],
    ['[S067]', '$[S068]'],
  ], { headerRow: true }));

  // P56: Exhibit B initials.
  elements.push(para('Exhibit B Initials — Owner: [S069]   Builder: [S070]'));

  // P57..P58: Exhibit C heading + note.
  elements.push(para('EXHIBIT C — SYNTHETIC BLANK CHANGE ORDER FORM', { bold: true, pageBreakBefore: true }));
  elements.push(para('Synthetic blank Exhibit C form preserved untouched in the contract packet.'));

  // T8: Change Order Form (r0..r11).
  elements.push(table([
    ['Change Item', 'Entry'],
    ['Project / Number', 'Project: [S071] | CO #: [S072]'],
    ['Date / Requested By', 'Date: [S073] | By: [S074]'],
    ['References', '[S075]'],
    ['Scope', '[S076]'],
    ['Price Basis', '[S077]'],
    ['Credit / Addition', 'Credit: $[S078] | Addition: $[S079]'],
    ['Net Pretax', '$[S080]'],
    ['Tax / Net Total', 'Tax: $[S081] | Total: $[S082]'],
    ['Previous / New Pretax', 'Prev: $[S083] | New: $[S084]'],
    ['Schedule Effect', '[S085]'],
    ['Billing', '[S086]'],
  ], { headerRow: true }));

  // P59: Final body paragraph (index 59 => 60 total body paragraphs).
  elements.push(para('Synthetic Exhibit C signatures table follows.'));

  // T9: Change Order Signatures (r0..r3).
  elements.push(table([
    ['Signature', 'Printed Name and Date'],
    ['Owner: [S087]', 'Name: [S088]  Date: [S089]'],
    ['Additional Owner: [S090]', 'Name: [S091]  Date: [S092]'],
    ['Builder: [S093]', 'Name/Title: [S094]  Date: [S095]'],
  ], { headerRow: true }));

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
  <Relationship Id="rIdLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/synthetic-registry" TargetMode="External"/>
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
    templateId: 'synthetic-agreement-v1',
    title: 'Synthetic Original Construction Agreement',
    note: 'Wholly invented synthetic template fixture matching SPEC.md dimensions.',
    templateSha256: sha256,
    templateByteLength: docxBytes.byteLength,
    bodyParagraphs: 60,
    tables: 10,
    places: 95,
    pricingMethodLabels: {
      fixedPrice: 'Fixed Price (Synthetic Label)',
      cappedActualCost: 'Actual Cost with Cap (Synthetic Label)',
    },
    fields: syntheticPinFields,
  };
  cachedSyntheticTemplate = {
    docxBytes,
    docxBase64: Buffer.from(docxBytes).toString('base64'),
    pin,
  };
  return cachedSyntheticTemplate;
}

/** Complete synthetic explicit_input entries matching every `explicit_input` key in SPEC.md. */
export function syntheticExplicitInputs(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    'owner.legalNames': 'Synthetic Family Trust',
    'owner.notice': 'PO Box 9001, Sample City, WA 98001; family@example.test; 555-0101',
    'builder.registeredName': 'Sample Builder Co.',
    'builder.notice': 'PO Box 4002 (Registered Mailing Address), Builder Town, WA 98002; office@example.test; 555-0199',
    'project.addressAndParcel': '742 Cedar Lane, Sample City, WA · Sample County · Parcel 000-111-222',
    'project.description': 'Synthetic residential remodel scope per attached accepted proposal.',
    'owner.representative': 'None',
    'builder.warrantyEmergency': 'office@example.test · 555-0199 (24h synthetic dispatch)',
    'sign.owner1.name': 'Synthetic Family Trust',
    'sign.owner2.signature': 'N/A',
    'sign.owner2.name': 'N/A',
    'exhibit.project': '742 Cedar Lane',
    'exhibit.date': 'December 5, 2026',
    'docs.planSet': 'Synthetic Plan Set A1.0-A3.0, dated Nov 15, 2026',
    'docs.specifications': 'Attached accepted proposal (Revision 4, dated December 5, 2026)',
    'docs.engineering': 'None',
    'docs.scopeAndExclusions': 'Attached accepted proposal (Revision 4, dated December 5, 2026)',
    'docs.selectionDeadlines': '14 calendar days prior to rough-in',
    'responsibility.permits': 'Builder pulls building permit; Owner pays permit fees directly.',
    'responsibility.engineeringAccess': 'Owner provides site access.',
    'responsibility.utilities': 'Owner maintains water and power during work.',
    'responsibility.siteConditions': 'Standard synthetic allowance for concealed conditions.',
    'responsibility.wellSepticDrainage': 'Not applicable (municipal service).',
    'responsibility.ownerFurnished': 'None',
    'responsibility.constructionCoverage': 'Builder carries general liability; Owner carries property coverage.',
    'responsibility.closeout': 'Final walkthrough and municipal sign-off.',
    'schedule.funding': 'Private cash funds; Contingency: None.',
    'schedule.targetStart': 'January 12, 2027',
    'schedule.targetCompletion': 'April 30, 2027',
    'schedule.milestones': 'Foundation, framing, rough-in, final inspection.',
    'price.actualCostTerms': 'N/A',
    'tax.locationAndRate': 'WA Location Code 1700 · 8.5%',
    'billing.initialPayment': '0.00',
    'billing.initialPaymentTerms': 'Progress draws per schedule of values.',
    'billing.interval': 'Monthly progress draws (contract defaults).',
    'billing.retainage': '0% (no retainage).',
    'billing.specialOrders': 'Billed upon vendor order confirmation.',
    ...overrides,
  };
}

function pdfEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Build a multi-page US Letter PDF mimicking a Word-exported filled agreement (default 9 pages,
 * including Exhibit B spilling to page 9, Word `/Group` transparency dictionaries on every page,
 * and shared Font + ExtGState objects across all pages).
 */
export function syntheticRenderedAgreementPdf(pageSummaries?: readonly { heading: string; lines: readonly string[] }[]): Uint8Array {
  const defaultPages: { heading: string; lines: string[] }[] = [
    { heading: 'SYNTHETIC ORIGINAL AGREEMENT - PAGE 1 OF 9 (PARTIES & SUMMARY)', lines: ['Owner: Synthetic Family Trust', 'Builder Registered Address: PO Box 4002, Builder Town, WA 98002', 'Site: 742 Cedar Lane | Parcel 000-111-222'] },
    { heading: 'SYNTHETIC ORIGINAL AGREEMENT - PAGE 2 OF 9 (TERMS & CONDITIONS)', lines: ['Synthetic clauses P3-P18 preserved verbatim.'] },
    { heading: 'SYNTHETIC ORIGINAL AGREEMENT - PAGE 3 OF 9 (TERMS & CONDITIONS)', lines: ['Synthetic clauses P19-P34 preserved verbatim.'] },
    { heading: 'SYNTHETIC ORIGINAL AGREEMENT - PAGE 4 OF 9 (NOTICE & SIGNATURES)', lines: ['Bold statutory text P40-P41 preserved.', 'Owner 1 Signature: ________________________  Date: ____________', 'Builder Signature: ________________________  Date: ____________'] },
    { heading: 'EXHIBIT A - SCOPE, DOCUMENTS & SCHEDULE (PAGE 5 OF 9)', lines: ['Plans, specifications, responsibilities, and schedule tables preserved.', 'Exhibit A Initials - Owner: ____________  Builder: ____________'] },
    { heading: 'EXHIBIT B - PRICING & SCHEDULE OF VALUES (PAGE 6 OF 9)', lines: ['Pricing block (Pretax / Tax / Total) and Schedule of Values table preserved.'] },
    { heading: 'EXHIBIT B - ALLOWANCES (PAGE 7 OF 9)', lines: ['Allowance rows 1-3 on cost + markup + tax reconciled basis.'] },
    { heading: 'EXHIBIT B - ALLOWANCES CONTINUED (PAGE 8 OF 9 - SPILL PAGE)', lines: ['Overflow allowance rows continued with cloned table header.', 'Exhibit B Initials - Owner: ____________  Builder: ____________'] },
    { heading: 'EXHIBIT C - BLANK CHANGE ORDER FORM (PAGE 9 OF 9)', lines: ['Blank Exhibit C form and signature table left untouched for later changes.'] },
  ];
  const pages = pageSummaries ?? defaultPages;
  const encoder = new TextEncoder();

  // Object layout:
  // 1: Catalog, 2: Pages, 3: shared Helvetica Font, 4: shared Helvetica-Bold Font, 5: shared ExtGState
  // For each page i (0..N-1): pageObj = 6 + i*2, contentObj = 7 + i*2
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
      'q /GS0 gs 0.5 w 0 G',
      // Outer synthetic table frame & header rule so rendered PNG visually shows preserved tables.
      `54 ${boxBottom} 504 ${boxTop - boxBottom} re S`,
      '54 708 m 558 708 l S',
      'Q',
      `BT /F2 11 Tf 64 716 Td (${pdfEscape(page.heading)}) Tj ET`,
      ...page.lines.map((line, lineIdx) => `BT /F1 9.5 Tf 64 ${692 - lineIdx * 18} Td (${pdfEscape(line)}) Tj ET`),
      `BT /F1 8.5 Tf 54 38 Td (Original Template Synthetic Export | Page ${index + 1} of ${pages.length}) Tj ET`,
    ];
    const compressed = deflateSync(encoder.encode(drawLines.join('\n')));
    // Emit Word-style /Group transparency dictionary on every page to prove lossless Word-PDF import!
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
