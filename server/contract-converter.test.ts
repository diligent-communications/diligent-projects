import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inflateSync } from 'node:zlib';
import { pinSyntheticNoticeForm } from '../checks/approved-form-fixture.ts';
import { syntheticContractBusiness, syntheticContractWording } from '../checks/contract-paper-fixture.ts';
import {
  syntheticOriginalContractTemplate,
  syntheticRenderedAgreementPdf,
  syntheticZeroAllowanceInputs,
} from '../checks/contract-template-fixture.ts';
import {
  verifiedWorkingPreviewKeepBlockedIssue,
  type ContractPacketDocument,
} from '../src/documents/contract-packet.ts';
import type { OriginalContractTemplatePin, TemplateReadinessReport } from '../src/documents/original-contract-template.ts';
import type { PaperFile } from '../src/documents/paper.ts';
import { PdfFile, type PdfValue } from '../src/documents/pdf-page-import.ts';
import {
  extractDocxVerificationPlan,
  renderedContractCompletenessSchema,
  renderedPdfTextEvidenceSchema,
  type DocxVerificationPlan,
  type PdfEvidencePage,
  type PdfEvidenceSpan,
  type RenderedContractCompletenessReceipt,
} from '../src/documents/rendered-contract-completeness.ts';
import { canonicalJson } from '../src/jobs/revision.ts';
import {
  contractConverterDocxMediaType,
  contractConverterErrorSchema,
  contractConverterPath,
  contractConverterResponseSchema,
  createFetchContractConverterTransport,
  createServerContractConverter,
  decodeStrictBase64Bounded,
  pinnedLibreOfficeFilter,
  registeredContractConverterExtractor,
  type ContractConverterTransport,
  type ContractConverterTransportRequest,
  type ContractConverterTransportResponse,
} from './contract-converter.ts';
import { nodeContractConverterCodecs } from './contract-template-store.ts';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';
import { httpStatus, runOperation, runOperationAsync, type OperationAnswer } from './operations.ts';

const actor = { kind: 'agent', label: 'Converter integration test' } as const;
const inflate = (bytes: Uint8Array, maxOutputLength = 16 * 1024 * 1024) =>
  new Uint8Array(inflateSync(bytes, { maxOutputLength }));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const shaText = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) {
    assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message} ${JSON.stringify(answer.error.details ?? {})}`);
  }
  return answer.result as T;
}

function refused(answer: OperationAnswer, code: string, status: number) {
  assert.equal(answer.ok, false, `${answer.operation} should refuse with ${code}`);
  if (answer.ok) return assert.fail();
  assert.equal(answer.error.code, code, answer.error.message);
  assert.equal(httpStatus(answer), status);
  return answer.error;
}

function snapshotDataDir(directory: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(directory)) return out;
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      Object.assign(out, snapshotDataDir(full, rel));
    } else {
      out[rel] = sha(readFileSync(full));
    }
  }
  return out;
}

function readPdfPages(bytes: Uint8Array) {
  const file = new PdfFile(bytes, inflate);
  const root = file.dict(file.trailer.entries.get('Root'), 'Catalog');
  const pagesDict = file.dict(root.entries.get('Pages'), 'Pages');
  const kids = file.resolve(pagesDict.entries.get('Kids')) as { items: PdfValue[] };
  return kids.items.map((kid) => {
    const page = file.dict(kid, 'Page');
    const box = (file.resolve(page.entries.get('MediaBox')) as { items: { value: number }[] }).items.map((i) => i.value);
    const contents = page.entries.get('Contents') as { num: number };
    const stream = file.object(contents.num);
    return {
      box,
      content: latin1(file.decode(stream.value, stream.stream!)),
    };
  });
}

function span(text: string, x0: number, y0: number, x1: number, y1: number, overrides: Partial<PdfEvidenceSpan> = {}): PdfEvidenceSpan {
  return {
    text,
    bbox: { x0, y0, x1, y1 },
    fontSizePt: 10.5,
    renderMode: 0,
    opacity: 1,
    colorLuminance: 0,
    clipped: false,
    rasterVisible: true,
    ...overrides,
  };
}

/** Synthesize a valid multi-page US Letter PDF and matching canonical PDFium evidence for a filled DOCX plan. */
function synthesizeConverterPayload(
  filledDocxBytes: Uint8Array,
  pin: OriginalContractTemplatePin,
  report: TemplateReadinessReport,
  options?: {
    mutateEvidence?: (evidence: {
      schema: typeof renderedPdfTextEvidenceSchema;
      renderedPdfSha256: string;
      extractor: { name: string; version: string };
      capabilities: {
        clipAware: boolean;
        visibilityAware: boolean;
        rasterVisibilityVerified: boolean;
        clipGeometryVerified: boolean;
      };
      pages: PdfEvidencePage[];
    }) => void;
    mutateEnvelope?: (envelope: Record<string, unknown>) => void;
  },
) {
  const plan: DocxVerificationPlan = extractDocxVerificationPlan(filledDocxBytes, pin, report, nodeContractConverterCodecs);
  const lineH = 13.5;
  const topY = 72;
  const maxBodyY = 700;
  const pagesSpans: PdfEvidenceSpan[][] = [[]];
  let pageIdx = 0;
  let curY = topY;

  const ensureSpace = (needed: number) => {
    if (curY + needed > maxBodyY) {
      pageIdx += 1;
      pagesSpans.push([]);
      curY = topY;
    }
  };

  for (const block of plan.blocks) {
    if (block.kind === 'paragraph') {
      ensureSpace(block.lines.length * lineH + 6);
      for (const ln of block.lines) {
        if (ln.normalized) {
          pagesSpans[pageIdx]!.push(span(ln.normalized, 72, curY, 540, curY + 11));
        }
        curY += lineH;
      }
      curY += 6;
      continue;
    }

    const colCount = Math.max(1, block.gridColumnCount);
    const colW = (540 - 72) / colCount;
    for (const row of block.rows) {
      const maxLines = Math.max(1, ...row.cells.map((cell) => Math.max(1, cell.lines.length)));
      ensureSpace(maxLines * lineH + 8);
      for (const cell of row.cells) {
        const x0 = 72 + cell.gridColStart * colW + 2;
        const x1 = 72 + cell.gridColEnd * colW - 2;
        cell.lines.forEach((ln, idx) => {
          if (!ln.normalized) return;
          const y0 = curY + idx * lineH;
          pagesSpans[pageIdx]!.push(span(ln.normalized, x0, y0, x1, y0 + 11));
        });
      }
      curY += maxLines * lineH + 6;
    }
    curY += 8;
  }

  const pageCount = pagesSpans.length;
  const pdfBytes = syntheticRenderedAgreementPdf(
    Array.from({ length: pageCount }, (_, idx) => ({
      heading: `CHECKED AGREEMENT PAGE ${idx + 1} OF ${pageCount}`,
      lines: [`Synthetic verified agreement body page ${idx + 1}`],
    })),
  );
  const renderedPdfSha256 = sha(pdfBytes);

  const pages: PdfEvidencePage[] = pagesSpans.map((spans, idx) => ({
    pageIndex: idx,
    width: 612,
    height: 792,
    spans,
    unmappedGlyphCount: 0,
  }));

  const evidence = {
    schema: renderedPdfTextEvidenceSchema,
    renderedPdfSha256,
    extractor: {
      name: registeredContractConverterExtractor.name,
      version: registeredContractConverterExtractor.exactVersion,
    },
    capabilities: {
      clipAware: true,
      visibilityAware: true,
      rasterVisibilityVerified: true,
      clipGeometryVerified: true,
    },
    pages,
  };
  options?.mutateEvidence?.(evidence);

  const evidenceSha256 = shaText(canonicalJson(evidence));
  const envelope: Record<string, unknown> = {
    schema: contractConverterResponseSchema,
    requestId: 'syn-req-0001',
    filledDocxSha256: sha(filledDocxBytes),
    filledDocxBytes: filledDocxBytes.byteLength,
    renderedPdfSha256,
    renderedPdfBytes: pdfBytes.byteLength,
    renderedPdfBase64: Buffer.from(pdfBytes).toString('base64'),
    converter: {
      engine: 'libreoffice',
      version: 'LibreOffice 26.8.1.1 680(Build:1)',
      filter: pinnedLibreOfficeFilter,
    },
    evidence,
    evidenceSha256,
  };
  options?.mutateEnvelope?.(envelope);

  return {
    pdfBytes,
    renderedPdfSha256,
    pageCount,
    evidenceSha256,
    envelope,
  };
}

function setupAcceptedJob(
  t: TestContext,
  options?: { loadTerms?: boolean; loadDefectNotice?: boolean; sampleDefectNotice?: boolean; loadNoticeForm?: boolean },
) {
  const directory = mkdtempSync(join(tmpdir(), 'projects-converter-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = createJobStore(directory);
  const clockNow = () => '2026-12-08T12:00:00.000Z';
  const clockToday = () => '2026-12-08';
  const call = (name: string, input: Record<string, unknown> = {}) =>
    runOperation(store, name, input, actor, clockNow, clockToday);

  const formPin = pinSyntheticNoticeForm(t);
  const settings = ok<{ revision: number }>(call('billing.get_settings'));
  ok(call('billing.update_settings', { baseRevision: settings.revision, requestId: 'biz', business: syntheticContractBusiness }));

  const papers: Record<string, Record<string, string>> = {};
  if (options?.loadTerms !== false) {
    papers['contract.terms'] = { body: syntheticContractWording.terms.body };
  }
  if (options?.loadDefectNotice !== false) {
    papers['contract.defect_notice'] = {
      ...(syntheticContractWording.defectNotice.title !== undefined ? { title: syntheticContractWording.defectNotice.title } : {}),
      ...(syntheticContractWording.defectNotice.citation !== undefined ? { citation: syntheticContractWording.defectNotice.citation } : {}),
      body: syntheticContractWording.defectNotice.body,
    };
  }
  if (Object.keys(papers).length > 0) {
    ok(call('documents.load_wording', {
      baseRevision: 1,
      requestId: 'wording',
      pack: {
        schema: 'wording-pack/v1',
        source: 'Synthetic notices pack',
        sample: options?.sampleDefectNotice === true,
        papers,
      },
    }));
  }

  if (options?.loadNoticeForm !== false) {
    ok(call('documents.load_form', { form: 'F625-030-000', bytesBase64: formPin.base64 }));
  }

  const { docxBase64, pin } = syntheticOriginalContractTemplate();
  const loadedTemplate = ok<{ template: { templateId: string; pinDigest: string } }>(
    call('documents.load_contract_template', { templateId: 'sample-remodel-contract-v1', pin, docxBase64 }),
  );

  const jobId = 'SYN-CONV-JOB';
  ok(call('job.create', { jobId, customerName: 'Alder Creek Sample Household', siteLabel: '118 Maple Court, Sampleburg, WA' }));
  let rev = ok<{ revision: number }>(call('estimate.start', { jobId, baseRevision: 1, requestId: 'start' })).revision;
  rev = ok<{ revision: number }>(call('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: 'tax', taxRateBps: 850 })).revision;
  const estimate = ok<{ rows: Array<{ kind: string; lineId?: string }> }>(call('estimate.read', { jobId }));
  for (const [idx, row] of estimate.rows.filter((r) => r.kind === 'line').entries()) {
    rev = ok<{ revision: number }>(call('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q${idx}`, lineId: row.lineId, quantity: 1 })).revision;
  }
  const accepted = ok<{ revision: number }>(call('estimate.accept', { jobId, estimateRevision: rev, requestId: 'accept' }));
  const lock = ok<{ packet: { digest: string }; proposalPaper: { sha256: string } }>(call('estimate.lock_status', { jobId }));
  const keptProposal = ok<PaperFile>(call('paper.estimate', { jobId, revision: rev }));

  return {
    directory,
    get store() { return store; },
    restart: () => { store = createJobStore(directory); },
    jobId,
    pin: { ...pin, templateId: 'sample-remodel-contract-v1' },
    pinDigest: loadedTemplate.template.pinDigest,
    drawRevision: accepted.revision,
    estimateRevision: rev,
    packetDigest: lock.packet.digest,
    keptProposalSha256: keptProposal.sha256,
    keptProposalBytesBase64: keptProposal.bytesBase64,
    explicitInputs: syntheticZeroAllowanceInputs(),
    clockNow,
    clockToday,
    call,
  };
}

test('decodeStrictBase64Bounded validates canonical RFC 4648 base64 and bounds without Node Buffer', () => {
  const sample = new Uint8Array([0, 1, 2, 253, 254, 255, 42]);
  const encoded = Buffer.from(sample).toString('base64');
  assert.deepEqual(decodeStrictBase64Bounded(encoded, 64), sample);
  assert.equal(decodeStrictBase64Bounded('', 64), null);
  assert.equal(decodeStrictBase64Bounded('not-base64!', 64), null);
  assert.equal(decodeStrictBase64Bounded(`${encoded} `, 64), null);
  // Non-canonical trailing pad bit ("AB==" has 0x01 in low 4 bits of 'B' instead of "AA==").
  assert.equal(decodeStrictBase64Bounded('AB==', 64), null);
  assert.deepEqual(decodeStrictBase64Bounded('AA==', 64), new Uint8Array([0]));
  assert.equal(decodeStrictBase64Bounded(encoded, sample.byteLength - 1), null);
});

test('createFetchContractConverterTransport calls only fixed internal route, rejects bad origins, and bounds streaming responses', async () => {
  assert.throws(() => createFetchContractConverterTransport({ fetch }, { internalOrigin: 'http://127.0.0.1:3000/custom' }));
  assert.throws(() => createFetchContractConverterTransport({ fetch }, { internalOrigin: 'http://user:pass@127.0.0.1:3000' }));
  assert.throws(() => createFetchContractConverterTransport({ fetch }, { internalOrigin: 'ftp://127.0.0.1:3000' }));

  const seen: { url: string; method?: string; contentType?: string | null; redirect?: RequestRedirect }[] = [];
  const transport = createFetchContractConverterTransport(
    {
      async fetch(input, init) {
        const headers = new Headers(init?.headers);
        seen.push({
          url: String(input),
          method: init?.method,
          contentType: headers.get('content-type'),
          redirect: init?.redirect,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      },
    },
    { maxResponseBytes: 2048 },
  );

  const res = await transport({
    method: 'POST',
    path: contractConverterPath,
    contentType: contractConverterDocxMediaType,
    body: new Uint8Array([1, 2, 3, 4]),
    signal: new AbortController().signal,
    timeoutMs: 5000,
  });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, 'http://contract-converter.internal/v1/convert-and-extract');
  assert.equal(seen[0]!.method, 'POST');
  assert.equal(seen[0]!.contentType, contractConverterDocxMediaType);
  assert.equal(seen[0]!.redirect, 'error');

  // Streaming oversize response is canceled and refused immediately without reading unbounded chunks.
  let canceled = false;
  const oversizeTransport = createFetchContractConverterTransport(
    {
      async fetch() {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(1024));
          },
          cancel() {
            canceled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    },
    { maxResponseBytes: 1500 },
  );
  await assert.rejects(
    () => oversizeTransport({
      method: 'POST',
      path: contractConverterPath,
      contentType: contractConverterDocxMediaType,
      body: new Uint8Array([1, 2, 3]),
      signal: new AbortController().signal,
      timeoutMs: 5000,
    }),
    (err: unknown) => (err as { code?: string; details?: { reason?: string } })?.code === 'contract_converter_failed'
      && (err as { details?: { reason?: string } })?.details?.reason === 'response_too_large',
  );
  assert.equal(canceled, true, 'oversize stream must be canceled immediately');
});

test('server converter client validates digests, registered adapter, schema, deadlines, and fails closed with zero retries', async (t) => {
  const ctx = setupAcceptedJob(t);
  const basePreview = ok<{
    originalTemplate: {
      bindingDigest: string;
      binding: NonNullable<ContractPacketDocument['originalTemplate']> & Record<string, unknown>;
      filledDocx: { bytesBase64: string; sha256: string };
      report: TemplateReadinessReport;
    };
  }>(ctx.call('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  }));
  const filledDocxBytes = new Uint8Array(Buffer.from(basePreview.originalTemplate.filledDocx.bytesBase64, 'base64'));
  const renderInput = {
    filledDocxBytes,
    pin: ctx.pin,
    report: basePreview.originalTemplate.report,
    binding: basePreview.originalTemplate.binding as unknown as Parameters<ReturnType<typeof createServerContractConverter>['renderAndVerify']>[0]['binding'],
    bindingDigest: basePreview.originalTemplate.bindingDigest,
  };

  // Helper to assert single-attempt refusal with exact code/reason.
  async function expectRefusal(
    transport: ContractConverterTransport,
    expectedCode: string,
    expectedReason?: string,
    opts?: { timeoutMs?: number; maxResponseBytes?: number },
  ) {
    let calls = 0;
    const converter = createServerContractConverter({
      transport: async (req) => {
        calls += 1;
        return transport(req);
      },
      codecs: nodeContractConverterCodecs,
      ...opts,
    });
    await assert.rejects(
      () => converter.renderAndVerify(renderInput),
      (error: unknown) => {
        const failure = error as { code?: string; details?: { reason?: string } };
        assert.equal(failure.code, expectedCode, `expected ${expectedCode}, got ${String(failure.code)}: ${String(error)}`);
        if (expectedReason !== undefined) {
          assert.equal(failure.details?.reason, expectedReason);
        }
        return true;
      },
    );
    assert.equal(calls, 1, 'converter must never auto-retry on failure');
  }

  // 1. Pre-call tampered bindingDigest refuses BEFORE touching transport (0 calls).
  {
    let calls = 0;
    const converter = createServerContractConverter({
      transport: async () => { calls += 1; return { status: 200, bodyText: '{}' }; },
      codecs: nodeContractConverterCodecs,
    });
    await assert.rejects(
      () => converter.renderAndVerify({ ...renderInput, bindingDigest: '0'.repeat(64) }),
      (err: unknown) => (err as { code?: string })?.code === 'docx_digest_mismatch',
    );
    assert.equal(calls, 0);
  }

  // 2. Timeout aborts signal and fails with contract_converter_timeout (no retry).
  await expectRefusal(
    (req) => new Promise((_resolve, reject) => {
      req.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
    'contract_converter_timeout',
    'timeout',
    { timeoutMs: 100 },
  );

  // 3. Transport failure -> contract_converter_unavailable.
  await expectRefusal(
    async () => { throw new Error('ECONNREFUSED'); },
    'contract_converter_unavailable',
    'transport_error',
  );

  // 4. Service 503 busy -> contract_converter_busy.
  await expectRefusal(
    async () => ({
      status: 503,
      contentType: 'application/json',
      bodyText: JSON.stringify({
        schema: contractConverterErrorSchema,
        requestId: 'r1',
        error: { code: 'service_busy', message: 'Concurrency cap reached.' },
      }),
    }),
    'contract_converter_busy',
    'service_busy',
  );

  // 5. Service 504 timeout -> contract_converter_timeout.
  await expectRefusal(
    async () => ({
      status: 504,
      contentType: 'application/json',
      bodyText: JSON.stringify({
        schema: contractConverterErrorSchema,
        requestId: 'r2',
        error: { code: 'conversion_timeout', message: 'Timed out.' },
      }),
    }),
    'contract_converter_timeout',
    'conversion_timeout',
  );

  // 6. Service 422 page_limit_exceeded -> contract_converter_failed; unknown/older error schema is ignored.
  assert.equal(contractConverterResponseSchema, 'contract-converter-response/v1');
  assert.equal(contractConverterErrorSchema, 'contract-converter-error/v1');
  await expectRefusal(
    async () => ({
      status: 422,
      contentType: 'application/json',
      bodyText: JSON.stringify({
        schema: contractConverterErrorSchema,
        requestId: 'r3',
        error: { code: 'page_limit_exceeded', message: 'Too many pages.' },
      }),
    }),
    'contract_converter_failed',
    'page_limit_exceeded',
  );
  await expectRefusal(
    async () => ({
      status: 422,
      contentType: 'application/json',
      bodyText: JSON.stringify({
        schema: 'contract-converter-error/v0',
        requestId: 'r3b',
        error: { code: 'page_limit_exceeded', message: 'Legacy protocol error should not be parsed.' },
      }),
    }),
    'contract_converter_failed',
    'converter_http_error',
  );

  // 7. Malformed JSON, wrong content type, oversize response, wrong schema, untrusted LO filter.
  await expectRefusal(async () => ({ status: 200, contentType: 'text/plain', bodyText: '{}' }), 'contract_converter_failed', 'invalid_content_type');
  await expectRefusal(async () => ({ status: 200, contentType: 'application/json', bodyText: '{bad' }), 'contract_converter_failed', 'malformed_json');
  await expectRefusal(
    async () => ({ status: 200, contentType: 'application/json', bodyText: 'x'.repeat(2048) }),
    'contract_converter_failed',
    'response_too_large',
    { maxResponseBytes: 1024 },
  );
  for (const badSchema of ['wrong/v1', 'contract-converter-response/v0', 'legacy-convert-and-extract/v1']) {
    await expectRefusal(
      async () => ({
        status: 200,
        contentType: 'application/json',
        bodyText: JSON.stringify({ ...synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report).envelope, schema: badSchema }),
      }),
      'contract_converter_failed',
      'unsupported_response_schema',
    );
  }
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => {
          env.converter = { engine: 'libreoffice', version: '26.8', filter: 'pdf:writer_pdf_Export:{"UseTaggedPDF":{"type":"boolean","value":"true"}}' };
        },
      }).envelope),
    }),
    'contract_converter_failed',
    'untrusted_converter',
  );

  // 8. Tampered DOCX SHA, PDF SHA, PDF bytes, extractor version, extra evidence key, canonical evidence SHA.
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { env.filledDocxSha256 = 'f'.repeat(64); },
      }).envelope),
    }),
    'docx_digest_mismatch',
    'converter_docx_digest_mismatch',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { env.renderedPdfSha256 = 'e'.repeat(64); },
      }).envelope),
    }),
    'pdf_digest_mismatch',
    'pdf_digest_mismatch',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { env.renderedPdfBase64 = Buffer.from('NOT-A-PDF').toString('base64'); },
      }).envelope),
    }),
    'rendered_agreement_pdf_invalid',
    'pdf_invalid',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEvidence: (ev) => { ev.extractor = { name: 'pypdfium2', version: '0.0.0-untrusted' }; },
      }).envelope),
    }),
    'unsupported_extraction_evidence',
    'untrusted_extractor',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { (env.evidence as Record<string, unknown>).extraField = true; },
      }).envelope),
    }),
    'unsupported_extraction_evidence',
    'unsupported_schema',
  );
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEnvelope: (env) => { env.evidenceSha256 = 'c'.repeat(64); },
      }).envelope),
    }),
    'unsupported_extraction_evidence',
    'evidence_digest_mismatch',
  );

  // 9. Completeness verifier catches omitted/hidden content even when all transport digests match.
  await expectRefusal(
    async () => ({
      status: 200,
      contentType: 'application/json',
      bodyText: JSON.stringify(synthesizeConverterPayload(filledDocxBytes, ctx.pin, renderInput.report, {
        mutateEvidence: (ev) => {
          const firstPage = ev.pages[0]!;
          ev.pages[0] = {
            ...firstPage,
            spans: firstPage.spans.map((s, idx) => (idx === 2 ? { ...s, rasterVisible: false } : s)),
          };
        },
      }).envelope),
    }),
    'rendered_agreement_pdf_incomplete',
    'hidden_in_raster',
  );
});

test('local HTTP API paper.contract runs end-to-end verified working preview, preserves complete page sequence across reopen, and enforces all security & Standard controls', async (t) => {
  const ctx = setupAcceptedJob(t, { loadTerms: true, loadDefectNotice: true, loadNoticeForm: true });

  let converterCalls = 0;
  let lastRequest: ContractConverterTransportRequest | null = null;
  let transportOverride: ((req: ContractConverterTransportRequest) => Promise<ContractConverterTransportResponse>) | null = null;

  const contractConverter = createServerContractConverter({
    codecs: nodeContractConverterCodecs,
    transport: async (req) => {
      converterCalls += 1;
      lastRequest = req;
      if (transportOverride) return transportOverride(req);
      // Extract the current readiness report from the server store to synthesize valid matching converter output.
      const base = ok<{ originalTemplate: { report: TemplateReadinessReport } }>(ctx.call('paper.contract', {
        jobId: ctx.jobId,
        preview: true,
        templateId: 'sample-remodel-contract-v1',
        templateInputs: ctx.explicitInputs,
        cancellationNoticeApplies: false,
      }));
      const synth = synthesizeConverterPayload(req.body, ctx.pin, base.originalTemplate.report);
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        bodyText: JSON.stringify(synth.envelope),
      };
    },
  });

  const server = createServer((req, res) => {
    void handleApi(ctx.store, req, res, { contractConverter });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  async function postOp(operation: string, input: Record<string, unknown>) {
    const res = await fetch(`${origin}/api/operations/${operation}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ actor, input }),
    });
    return { status: res.status, answer: (await res.json()) as OperationAnswer };
  }

  // Snapshot disk BEFORE verified working preview & refusal controls.
  const diskBefore = snapshotDataDir(ctx.directory);

  // 1. End-to-end verified working preview via real HTTP POST /api/operations/paper.contract.
  const first = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(first.status, 200);
  assert.equal(converterCalls, 1);
  assert.equal(lastRequest!.path, contractConverterPath);
  assert.equal(lastRequest!.contentType, contractConverterDocxMediaType);

  type ContractHttpResult = PaperFile & {
    source: { status: string };
    kept: boolean;
    preview: ContractPacketDocument;
    readiness: { customerReady: boolean; issues: string[] };
    originalTemplate: {
      bindingDigest: string;
      pdfVerification: string;
      verificationReceipt?: RenderedContractCompletenessReceipt;
      keepEligible: boolean;
      filledDocx: { sha256: string; bytesBase64: string };
      renderedPdfSha256: string;
      renderedPageCount: number;
    };
  };
  const verified = ok<ContractHttpResult>(first.answer);
  assert.equal(verified.kept, false);
  assert.equal(verified.source.status, 'working');
  assert.equal(verified.readiness.customerReady, false);
  assert.deepEqual(verified.readiness.issues, [verifiedWorkingPreviewKeepBlockedIssue]);
  assert.equal(verified.originalTemplate.pdfVerification, 'verified_working_preview');
  assert.equal(verified.originalTemplate.keepEligible, false);
  assert.ok(verified.originalTemplate.verificationReceipt);
  assert.equal(verified.originalTemplate.verificationReceipt.schema, renderedContractCompletenessSchema);
  assert.equal(verified.originalTemplate.verificationReceipt.filledDocxSha256, verified.originalTemplate.filledDocx.sha256);
  assert.equal(verified.originalTemplate.verificationReceipt.renderedPdfSha256, verified.originalTemplate.renderedPdfSha256);
  assert.equal(verified.originalTemplate.verificationReceipt.bindingDigest, verified.originalTemplate.bindingDigest);

  // Verify complete composed working preview PDF page sequence:
  // [checked agreement pages 1..N] -> [construction defect notice] -> [original L&I page with authorized fields] -> [frozen Proposal]
  const verifiedPdfBytes = Buffer.from(verified.bytesBase64, 'base64');
  const pages = readPdfPages(verifiedPdfBytes);
  const agreementPages = verified.originalTemplate.renderedPageCount;
  assert.ok(agreementPages >= 1);
  for (let i = 0; i < agreementPages; i += 1) {
    assert.match(pages[i]!.content, /\/OF\d+ Do/, `page ${i + 1} imports actual verified agreement page XObject`);
    assert.doesNotMatch(pages[i]!.content, /WORKING PREVIEW - NOT FOR KEEP OR SIGNING/);
  }
  const defectPage = pages[agreementPages]!;
  assert.match(defectPage.content, /Construction defect notice/);
  assert.match(defectPage.content, /DRAFT/);
  assert.match(defectPage.content, new RegExp(`Construction defect notice / ${agreementPages + 1} of ${pages.length}`));
  const lniPage = pages[agreementPages + 1]!;
  assert.match(lniPage.content, /\/OF\d+ Do/, 'original L&I agency form page is imported verbatim');
  assert.ok(lniPage.content.includes(syntheticContractBusiness.name), 'authorized business name filled on L&I page');
  assert.ok(lniPage.content.includes(syntheticContractBusiness.contractorRegistrationNumber!), 'authorized contractor registration filled on L&I page');
  assert.ok(lniPage.content.includes('30,000.00'), 'authorized bare bond amount filled on L&I page');
  assert.ok(lniPage.content.includes('December 31, 2027'), 'authorized expiration date filled on L&I page');
  assert.doesNotMatch(lniPage.content, /DRAFT PLACEHOLDER - NOT THE AGENCY FORM/);
  const proposalStart = agreementPages + 2;
  assert.ok(pages.length > proposalStart, 'frozen proposal pages follow the L&I form');
  assert.match(pages[proposalStart]!.content, new RegExp(`Accepted proposal / ${proposalStart + 1} of ${pages.length}`));
  assert.match(pages[pages.length - 1]!.content, new RegExp(`Accepted proposal / ${pages.length} of ${pages.length}`));
  assert.deepEqual(snapshotDataDir(ctx.directory), diskBefore, 'verified working preview writes zero files');

  // 2. Reopen after store restart produces identical verified working preview with zero disk writes.
  ctx.restart();
  const reopened = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(reopened.status, 200);
  const reopenedResult = ok<ContractHttpResult>(reopened.answer);
  assert.equal(reopenedResult.sha256, verified.sha256);
  assert.equal(reopenedResult.originalTemplate.bindingDigest, verified.originalTemplate.bindingDigest);
  assert.equal(reopenedResult.originalTemplate.verificationReceipt?.receiptDigest, verified.originalTemplate.verificationReceipt.receiptDigest);
  assert.deepEqual(snapshotDataDir(ctx.directory), diskBefore, 'reopen writes zero files');

  // 3. Caller-supplied evidence or converter URLs are refused (400 invalid_input) with zero converter calls & zero writes.
  const callsBeforeBadInputs = converterCalls;
  for (const forbidden of [
    { evidence: { schema: renderedPdfTextEvidenceSchema } },
    { converterUrl: 'http://127.0.0.1:9999/evil' },
    { rendererUrl: 'https://example.invalid' },
  ]) {
    const res = await postOp('paper.contract', {
      jobId: ctx.jobId,
      preview: true,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: ctx.explicitInputs,
      cancellationNoticeApplies: false,
      ...forbidden,
    });
    assert.equal(res.status, 400);
    refused(res.answer, 'invalid_input', 400);
  }
  assert.equal(converterCalls, callsBeforeBadInputs);

  // 4. Stale binding digest passed without manual PDF fails closed (409 rendered_agreement_pdf_stale) before calling converter.
  const staleRes = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
    renderedAgreementBindingDigest: 'a'.repeat(64),
  });
  assert.equal(staleRes.status, 409);
  refused(staleRes.answer, 'rendered_agreement_pdf_stale', 409);
  assert.equal(converterCalls, callsBeforeBadInputs);

  // 5. Manual attached PDF stays unverified_working_preview without promotion and NEVER calls converter.
  const manualPdfBase64 = Buffer.from(syntheticRenderedAgreementPdf()).toString('base64');
  const manualRes = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
    renderedAgreementPdfBase64: manualPdfBase64,
    renderedAgreementBindingDigest: verified.originalTemplate.bindingDigest,
  });
  assert.equal(manualRes.status, 200);
  assert.equal(converterCalls, callsBeforeBadInputs, 'manual PDF attachment must never invoke converter');
  const manualResult = ok<ContractHttpResult>(manualRes.answer);
  assert.equal(manualResult.originalTemplate.pdfVerification, 'unverified_working_preview');
  assert.equal(manualResult.originalTemplate.verificationReceipt, undefined);
  assert.equal(manualResult.originalTemplate.keepEligible, false);
  const manualPages = readPdfPages(Buffer.from(manualResult.bytesBase64, 'base64'));
  assert.match(manualPages[0]!.content, /WORKING PREVIEW - NOT FOR KEEP OR SIGNING/);
  assert.match(manualPages[0]!.content, /Unverified working preview PDF/);

  // 6. Keep remains blocked for original templates even with server converter configured (both without and with manual PDF).
  const keepNoPdf = await postOp('contract.keep_paper', {
    jobId: ctx.jobId,
    baseRevision: ctx.drawRevision,
    requestId: 'keep-orig-no-pdf',
    estimateRevision: ctx.estimateRevision,
    packetDigest: ctx.packetDigest,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(keepNoPdf.status, 422);
  refused(keepNoPdf.answer, 'rendered_agreement_pdf_required', 422);

  const keepManualPdf = await postOp('contract.keep_paper', {
    jobId: ctx.jobId,
    baseRevision: ctx.drawRevision,
    requestId: 'keep-orig-manual-pdf',
    estimateRevision: ctx.estimateRevision,
    packetDigest: ctx.packetDigest,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
    renderedAgreementPdfBase64: manualPdfBase64,
    renderedAgreementBindingDigest: verified.originalTemplate.bindingDigest,
  });
  assert.equal(keepManualPdf.status, 422);
  refused(keepManualPdf.answer, 'rendered_agreement_pdf_unverified', 422);
  assert.equal(converterCalls, callsBeforeBadInputs);
  assert.deepEqual(snapshotDataDir(ctx.directory), diskBefore, 'refused Keep writes zero files');

  // 7. Failed converter render & mismatch controls write nothing and never auto-retry.
  const callsBeforeFailure = converterCalls;
  transportOverride = async () => ({
    status: 503,
    contentType: 'application/json',
    bodyText: JSON.stringify({
      schema: contractConverterErrorSchema,
      requestId: 'busy-1',
      error: { code: 'service_busy', message: 'Busy' },
    }),
  });
  const busyRes = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(busyRes.status, 503);
  refused(busyRes.answer, 'contract_converter_busy', 503);
  assert.equal(converterCalls, callsBeforeFailure + 1);
  assert.deepEqual(snapshotDataDir(ctx.directory), diskBefore);

  // 8. Mid-flight state mutation (concurrent business settings change changing binding) fails closed in Phase 3.
  transportOverride = async (req) => {
    const base = ok<{ originalTemplate: { report: TemplateReadinessReport } }>(ctx.call('paper.contract', {
      jobId: ctx.jobId,
      preview: true,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: ctx.explicitInputs,
      cancellationNoticeApplies: false,
    }));
    const synth = synthesizeConverterPayload(req.body, ctx.pin, base.originalTemplate.report);
    // Simulate a concurrent business settings mutation while the converter was running!
    const currentSettings = ok<{ revision: number; business: Record<string, unknown> }>(ctx.call('billing.get_settings'));
    ok(ctx.call('billing.update_settings', {
      baseRevision: currentSettings.revision,
      requestId: 'midflight-reg-change',
      business: { ...currentSettings.business, contractorRegistrationNumber: 'CONSTR*999ZZ' },
    }));
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      bodyText: JSON.stringify(synth.envelope),
    };
  };
  const midflightRes = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(midflightRes.status, 409);
  refused(midflightRes.answer, 'rendered_agreement_pdf_stale', 409);
  transportOverride = null;

  // Restore original business settings for Standard contract & kept-byte controls.
  {
    const cur = ok<{ revision: number }>(ctx.call('billing.get_settings'));
    ok(ctx.call('billing.update_settings', { baseRevision: cur.revision, requestId: 'restore-biz', business: syntheticContractBusiness }));
  }

  // 9. Standard composed contract preview, Keep, and kept-byte reopen remain intact with zero converter calls.
  const callsBeforeStandard = converterCalls;
  const standardPreview = await postOp('paper.contract', { jobId: ctx.jobId, preview: true });
  assert.equal(standardPreview.status, 200);
  const standardPreviewResult = ok<PaperFile & { kept: boolean; readiness: { customerReady: boolean } }>(standardPreview.answer);
  assert.equal(standardPreviewResult.kept, false);
  assert.equal(standardPreviewResult.readiness.customerReady, true);

  const keptStandard = await postOp('contract.keep_paper', {
    jobId: ctx.jobId,
    baseRevision: ctx.drawRevision,
    requestId: 'keep-standard-ok',
    estimateRevision: ctx.estimateRevision,
    packetDigest: ctx.packetDigest,
  });
  assert.equal(keptStandard.status, 200);
  const keptMeta = ok<{ data: { paper: { sha256: string } } }>(keptStandard.answer);

  const readKept = await postOp('paper.contract', { jobId: ctx.jobId });
  assert.equal(readKept.status, 200);
  const readKeptFile = ok<PaperFile>(readKept.answer);
  assert.equal(readKeptFile.sha256, keptMeta.data.paper.sha256);

  // Even requesting templateId after Keep returns the immutable kept Standard contract bytes without calling converter.
  const readAfterKeepWithTemplate = await postOp('paper.contract', {
    jobId: ctx.jobId,
    preview: true,
    templateId: 'sample-remodel-contract-v1',
    templateInputs: ctx.explicitInputs,
    cancellationNoticeApplies: false,
  });
  assert.equal(readAfterKeepWithTemplate.status, 200);
  assert.equal(ok<PaperFile>(readAfterKeepWithTemplate.answer).sha256, keptMeta.data.paper.sha256);
  assert.equal(converterCalls, callsBeforeStandard, 'Standard preview, Keep, and kept reads never invoke converter');

  // Standalone kept accepted proposal PDF bytes remain byte-for-byte unchanged.
  const proposalAfter = ok<PaperFile>(ctx.call('paper.estimate', { jobId: ctx.jobId, revision: ctx.estimateRevision }));
  assert.equal(proposalAfter.sha256, ctx.keptProposalSha256);
  assert.equal(proposalAfter.bytesBase64, ctx.keptProposalBytesBase64);
});

test('verified working preview keeps L&I notice page as a safe placeholder when non-Keep setup (defect notice) is missing or sample', async (t) => {
  const ctx = setupAcceptedJob(t, { loadTerms: false, loadDefectNotice: true, sampleDefectNotice: true, loadNoticeForm: true });

  const contractConverter = createServerContractConverter({
    codecs: nodeContractConverterCodecs,
    transport: async (req) => {
      const base = ok<{ originalTemplate: { report: TemplateReadinessReport } }>(ctx.call('paper.contract', {
        jobId: ctx.jobId,
        preview: true,
        templateId: 'sample-remodel-contract-v1',
        templateInputs: ctx.explicitInputs,
        cancellationNoticeApplies: false,
      }));
      const synth = synthesizeConverterPayload(req.body, ctx.pin, base.originalTemplate.report);
      return { status: 200, contentType: 'application/json', bodyText: JSON.stringify(synth.envelope) };
    },
  });

  const answer = await runOperationAsync(
    ctx.store,
    'paper.contract',
    {
      jobId: ctx.jobId,
      preview: true,
      templateId: 'sample-remodel-contract-v1',
      templateInputs: ctx.explicitInputs,
      cancellationNoticeApplies: false,
    },
    actor,
    { now: ctx.clockNow, today: ctx.clockToday, contractConverter },
  );
  const result = ok<PaperFile & {
    readiness: { customerReady: boolean; sample: boolean; issues: string[] };
    originalTemplate: { pdfVerification: string; renderedPageCount: number; keepEligible: boolean };
  }>(answer);
  assert.equal(result.originalTemplate.pdfVerification, 'verified_working_preview');
  assert.equal(result.originalTemplate.keepEligible, false);
  assert.equal(result.readiness.customerReady, false);
  assert.equal(result.readiness.sample, true);

  const pages = readPdfPages(Buffer.from(result.bytesBase64, 'base64'));
  const n = result.originalTemplate.renderedPageCount;
  // Checked agreement pages still import cleanly...
  assert.match(pages[0]!.content, /\/OF\d+ Do/);
  // ...while the L&I page stays a safe placeholder because sample defect notice wording is loaded!
  const lniPage = pages[n + 1]!;
  assert.match(lniPage.content, /SAMPLE PLACEHOLDER - NOT THE AGENCY FORM/);
  assert.doesNotMatch(lniPage.content, /\/OF\d+ Do/);
});
