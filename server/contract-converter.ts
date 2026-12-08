/**
 * Portable, server-owned original-template DOCX->PDF converter client and response verifier.
 *
 * Zero `node:fs`, `node:http`, `node:child_process`, or `node:zlib` imports so the exact same boundary
 * runs in local Node and can later receive a Cloudflare Workers Service Binding (`Fetcher`) without rewrite.
 *
 * Security invariants:
 * - Calls ONLY the registered internal route `POST /v1/convert-and-extract` through an injected server transport.
 * - Never accepts caller-supplied converter URLs, paths, or extraction evidence.
 * - Never retries automatically on failure, timeout, or busy responses.
 * - Enforces bounded request size, response size, and wall-clock deadline.
 * - Validates response schema, pinned converter filter, registered PDFium adapter version, exact DOCX SHA-256,
 *   exact PDF SHA-256, and canonical evidence SHA-256 locally BEFORE sealing via the server-only extractor seal
 *   and running `verifyRenderedContractCompleteness` with `requireRasterVisibility: true`.
 */
import {
  originalContractBindingSchema,
  originalTemplateBindingDigest,
  originalTemplatePinDigest,
  type OriginalContractTemplatePin,
  type OriginalTemplateBindingIdentity,
  type TemplateReadinessReport,
} from '../src/documents/original-contract-template.ts';
import type { RawDeflateCodecs } from '../src/documents/docx-zip.ts';
import {
  importPdfDocument,
  maxPdfStreamUncompressedBytes,
  maxPdfTotalUncompressedBytes,
  PdfImportError,
  type ImportedPdfDocument,
  type Inflate,
} from '../src/documents/pdf-page-import.ts';
import {
  createTrustedPdfEvidenceAdapter,
  maxFilledDocxBytes,
  maxRenderedContractPages,
  maxRenderedContractPdfBytes,
  RenderedContractCompletenessError,
  renderedPdfTextEvidenceSchema,
  verifyRenderedContractCompleteness,
  type PdfEvidencePage,
  type RenderedContractCompletenessReceipt,
  type RenderedPdfTextEvidence,
} from '../src/documents/rendered-contract-completeness.ts';
import { sha256Hex, sha256HexBytes } from '../src/draws/packet.ts';
import { canonicalJson } from '../src/jobs/revision.ts';
import { OperationFailure } from './catalog.ts';

export const contractConverterPath = '/v1/convert-and-extract' as const;
export const contractConverterDocxMediaType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' as const;
export const contractConverterResponseSchema = 'contract-converter-response/v1' as const;
export const contractConverterErrorSchema = 'contract-converter-error/v1' as const;
export const pinnedLibreOfficeFilter = 'pdf:writer_pdf_Export:{"UseTaggedPDF":{"type":"boolean","value":"false"}}' as const;

export const registeredContractConverterExtractor = Object.freeze({
  name: 'pypdfium2' as const,
  exactVersion: '5.15.2/pdfium-159.0.8149.0@sourcebuild-toolchained' as const,
});

export const defaultContractConverterTimeoutMs = 45_000;
export const minContractConverterTimeoutMs = 100;
export const maxContractConverterTimeoutMs = 60_000;
export const defaultMaxConverterResponseBytes = 24 * 1024 * 1024;
export const hardMaxConverterResponseBytes = 32 * 1024 * 1024;

const hex64 = /^[0-9a-f]{64}$/;
const safeCodePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
const utf8Lenient = new TextDecoder('utf-8');
const utf8Encode = new TextEncoder();

const allowedEvidenceKeys = new Set(['schema', 'renderedPdfSha256', 'extractor', 'capabilities', 'pages']);

const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const base64Lookup = new Int16Array(128).fill(-1);
for (let i = 0; i < base64Alphabet.length; i += 1) {
  base64Lookup[base64Alphabet.charCodeAt(i)] = i;
}

export type ContractConverterTransportRequest = {
  readonly method: 'POST';
  readonly path: typeof contractConverterPath;
  readonly contentType: typeof contractConverterDocxMediaType;
  readonly body: Uint8Array;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
};

export type ContractConverterTransportResponse = {
  readonly status: number;
  readonly contentType?: string | null;
  readonly bodyBytes?: Uint8Array;
  readonly bodyText?: string;
};

export type ContractConverterTransport = (
  request: ContractConverterTransportRequest,
) => Promise<ContractConverterTransportResponse>;

export type FetchLike = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};

export type RenderAndVerifyContractInput = {
  filledDocxBytes: Uint8Array;
  pin: OriginalContractTemplatePin;
  report: TemplateReadinessReport;
  binding: OriginalTemplateBindingIdentity;
  bindingDigest: string;
};

export type VerifiedRenderedContract = {
  renderedPdfBytes: Uint8Array;
  renderedPdfSha256: string;
  importedPdf: ImportedPdfDocument;
  receipt: RenderedContractCompletenessReceipt;
  converter: {
    engine: 'libreoffice';
    version: string;
    filter: string;
  };
};

export type ContractConverterService = {
  readonly renderAndVerify: (input: RenderAndVerifyContractInput) => Promise<VerifiedRenderedContract>;
};

export type ServerContractConverterOptions = {
  transport: ContractConverterTransport;
  codecs: Pick<RawDeflateCodecs, 'inflateRaw'> & { inflatePdf: Inflate };
  timeoutMs?: number;
  maxResponseBytes?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(Math.trunc(value), max));
}

function sanitizeText(raw: unknown, maxLength: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

/**
 * Strict, canonical RFC 4648 base64 decoder with zero Node-only dependencies.
 * Rejects whitespace, non-base64 characters, non-canonical pad bits, empty strings, and oversize payloads.
 */
export function decodeStrictBase64Bounded(raw: unknown, maxBytes: number): Uint8Array | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const maxEncodedLen = Math.ceil(maxBytes / 3) * 4;
  if (raw.length > maxEncodedLen || raw.length % 4 !== 0) return null;

  let padding = 0;
  if (raw.charCodeAt(raw.length - 1) === 61 /* '=' */) {
    padding += 1;
    if (raw.charCodeAt(raw.length - 2) === 61 /* '=' */) padding += 1;
  }
  const outLength = (raw.length / 4) * 3 - padding;
  if (outLength <= 0 || outLength > maxBytes) return null;

  const out = new Uint8Array(outLength);
  let outPos = 0;
  const fullGroups = padding === 0 ? raw.length : raw.length - 4;

  for (let i = 0; i < fullGroups; i += 4) {
    const c0 = raw.charCodeAt(i);
    const c1 = raw.charCodeAt(i + 1);
    const c2 = raw.charCodeAt(i + 2);
    const c3 = raw.charCodeAt(i + 3);
    if ((c0 | c1 | c2 | c3) >= 128) return null;
    const v0 = base64Lookup[c0]!;
    const v1 = base64Lookup[c1]!;
    const v2 = base64Lookup[c2]!;
    const v3 = base64Lookup[c3]!;
    if ((v0 | v1 | v2 | v3) < 0) return null;
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outPos++] = (triple >>> 16) & 0xFF;
    out[outPos++] = (triple >>> 8) & 0xFF;
    out[outPos++] = triple & 0xFF;
  }

  if (padding > 0) {
    const i = fullGroups;
    const c0 = raw.charCodeAt(i);
    const c1 = raw.charCodeAt(i + 1);
    if ((c0 | c1) >= 128) return null;
    const v0 = base64Lookup[c0]!;
    const v1 = base64Lookup[c1]!;
    if ((v0 | v1) < 0) return null;
    if (padding === 2) {
      // Lower 4 bits of v1 must be zero for canonical encoding.
      if ((v1 & 0x0F) !== 0) return null;
      out[outPos++] = ((v0 << 2) | (v1 >>> 4)) & 0xFF;
    } else {
      const c2 = raw.charCodeAt(i + 2);
      if (c2 >= 128) return null;
      const v2 = base64Lookup[c2]!;
      if (v2 < 0) return null;
      // Lower 2 bits of v2 must be zero for canonical encoding.
      if ((v2 & 0x03) !== 0) return null;
      out[outPos++] = ((v0 << 2) | (v1 >>> 4)) & 0xFF;
      out[outPos++] = (((v1 & 0x0F) << 4) | (v2 >>> 2)) & 0xFF;
    }
  }

  return out;
}

function validateInternalOrigin(rawOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error('Contract converter internalOrigin must be a valid http(s) origin.');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Contract converter internalOrigin must be a bare http(s) origin without path, query, fragment, or credentials.');
  }
  return parsed.origin;
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const rawLength = response.headers.get('content-length');
  if (rawLength !== null) {
    const declared = Number(rawLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors on already-closed streams.
      }
      throw new OperationFailure(
        'contract_converter_failed',
        `Internal contract converter response (${declared} bytes) exceeded the ${maxBytes}-byte limit.`,
        { reason: 'response_too_large', declaredBytes: declared, maxResponseBytes: maxBytes },
      );
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new OperationFailure(
        'contract_converter_failed',
        `Internal contract converter response exceeded the ${maxBytes}-byte limit.`,
        { reason: 'response_too_large', maxResponseBytes: maxBytes },
      );
    }
    return buf;
  }

  const reader = response.body.getReader();
  // A fetcher whose response body ignores the signal must still be released at the deadline.
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new OperationFailure(
          'contract_converter_failed',
          `Internal contract converter response exceeded the ${maxBytes}-byte limit.`,
          { reason: 'response_too_large', maxResponseBytes: maxBytes },
        );
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  // Cancelling ends the read early, so never hand on what arrived as if it were the whole body.
  if (signal?.aborted) throw new Error('aborted');

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Adapt a Cloudflare Workers Service Binding (`Fetcher`) or any `FetchLike` internal client into a
 * `ContractConverterTransport`. Calls ONLY `POST <internalOrigin>/v1/convert-and-extract` with redirects
 * refused and response size strictly bounded.
 */
export function createFetchContractConverterTransport(
  fetcher: FetchLike,
  options?: { internalOrigin?: string; maxResponseBytes?: number },
): ContractConverterTransport {
  const origin = validateInternalOrigin(options?.internalOrigin ?? 'http://contract-converter.internal');
  const maxResponseBytes = clampInteger(
    options?.maxResponseBytes,
    defaultMaxConverterResponseBytes,
    1024,
    hardMaxConverterResponseBytes,
  );
  const endpointUrl = new URL(contractConverterPath, origin).toString();

  return async (request: ContractConverterTransportRequest): Promise<ContractConverterTransportResponse> => {
    const bodyCopy = new Uint8Array(request.body.byteLength);
    bodyCopy.set(request.body);
    const response = await fetcher.fetch(endpointUrl, {
      method: request.method,
      headers: {
        'content-type': request.contentType,
        'content-length': String(bodyCopy.byteLength),
        accept: 'application/json',
      },
      body: bodyCopy,
      signal: request.signal,
      redirect: 'error',
    });
    const bodyBytes = await readBoundedResponseBytes(response, maxResponseBytes, request.signal);
    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      bodyBytes,
    };
  };
}

/**
 * Module-private server-owned extractor adapter seal.
 * Never exported; minted exclusively inside `createServerContractConverter` after local schema,
 * registered adapter version, DOCX SHA-256, PDF SHA-256, and canonical evidence SHA-256 verification.
 */
const serverConverterEvidenceAdapter = createTrustedPdfEvidenceAdapter<{
  version: string;
  capabilities: RenderedPdfTextEvidence['capabilities'];
  pages: readonly PdfEvidencePage[];
  renderedPdfSha256: string;
}>({
  name: registeredContractConverterExtractor.name,
  extractRaw(_pdfBytes, verified) {
    if (!verified) {
      throw new Error('Server converter evidence payload is required.');
    }
    return {
      version: verified.version,
      capabilities: verified.capabilities,
      pages: verified.pages,
      renderedPdfSha256: verified.renderedPdfSha256,
    };
  },
});

function parseServiceErrorBody(rawBytes: Uint8Array): { serviceCode?: string; serviceMessage?: string } {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > 64 * 1024) return {};
  try {
    const parsed: unknown = JSON.parse(utf8Lenient.decode(rawBytes));
    if (!isRecord(parsed) || parsed.schema !== contractConverterErrorSchema || !isRecord(parsed.error)) {
      return {};
    }
    const rawCode = typeof parsed.error.code === 'string' ? parsed.error.code.trim() : '';
    const serviceCode = safeCodePattern.test(rawCode) ? rawCode : undefined;
    const serviceMessage = sanitizeText(parsed.error.message, 240) || undefined;
    return { ...(serviceCode ? { serviceCode } : {}), ...(serviceMessage ? { serviceMessage } : {}) };
  } catch {
    return {};
  }
}

function responseBytesFromTransport(response: ContractConverterTransportResponse, maxResponseBytes: number): Uint8Array {
  if (response.bodyBytes !== undefined) {
    if (response.bodyBytes.byteLength > maxResponseBytes) {
      throw new OperationFailure(
        'contract_converter_failed',
        `Internal contract converter response exceeded the ${maxResponseBytes}-byte limit.`,
        { reason: 'response_too_large', maxResponseBytes },
      );
    }
    return response.bodyBytes;
  }
  if (response.bodyText !== undefined) {
    // Reject obviously oversize strings before UTF-8 encoding.
    if (response.bodyText.length > maxResponseBytes) {
      throw new OperationFailure(
        'contract_converter_failed',
        `Internal contract converter response exceeded the ${maxResponseBytes}-byte limit.`,
        { reason: 'response_too_large', maxResponseBytes },
      );
    }
    const encoded = utf8Encode.encode(response.bodyText);
    if (encoded.byteLength > maxResponseBytes) {
      throw new OperationFailure(
        'contract_converter_failed',
        `Internal contract converter response exceeded the ${maxResponseBytes}-byte limit.`,
        { reason: 'response_too_large', maxResponseBytes },
      );
    }
    return encoded;
  }
  return new Uint8Array(0);
}

function hasPdfMagicHeader(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 5
    && bytes[0] === 0x25 /* % */
    && bytes[1] === 0x50 /* P */
    && bytes[2] === 0x44 /* D */
    && bytes[3] === 0x46 /* F */
    && bytes[4] === 0x2D; /* - */
}

/**
 * Create the server-owned original-template converter and completeness verifier boundary.
 * Calls the injected internal transport once (no retries), validates every cryptographic digest and
 * pinned protocol field locally, seals the evidence via the server-only extractor adapter, and runs
 * `verifyRenderedContractCompleteness`.
 */
export function createServerContractConverter(options: ServerContractConverterOptions): ContractConverterService {
  const timeoutMs = clampInteger(
    options.timeoutMs,
    defaultContractConverterTimeoutMs,
    minContractConverterTimeoutMs,
    maxContractConverterTimeoutMs,
  );
  const maxResponseBytes = clampInteger(
    options.maxResponseBytes,
    defaultMaxConverterResponseBytes,
    1024,
    hardMaxConverterResponseBytes,
  );

  return {
    async renderAndVerify(input: RenderAndVerifyContractInput): Promise<VerifiedRenderedContract> {
      const { filledDocxBytes, pin, report, binding, bindingDigest } = input;

      // 1. Validate authoritative server inputs BEFORE making any outbound transport call.
      if (!report.customerReady) {
        throw new OperationFailure(
          'template_fill_incomplete',
          `Cannot render original contract template while required places or checks remain unresolved: ${report.issues.join(' ')}`,
          { issues: report.issues, missingExplicitInputs: report.missingExplicitInputs },
        );
      }
      if (!filledDocxBytes || filledDocxBytes.byteLength === 0 || filledDocxBytes.byteLength > maxFilledDocxBytes) {
        throw new OperationFailure(
          'docx_digest_mismatch',
          `Filled DOCX size (${filledDocxBytes?.byteLength ?? 0} bytes) is outside allowed bounds.`,
          { reason: 'docx_size_out_of_bounds', byteLength: filledDocxBytes?.byteLength ?? 0 },
        );
      }
      const actualDocxSha256 = sha256HexBytes(filledDocxBytes);
      const actualPinDigest = originalTemplatePinDigest(pin);
      if (
        !binding
        || binding.schema !== originalContractBindingSchema
        || binding.filledDocxSha256 !== actualDocxSha256
        || binding.templateSha256 !== pin.templateSha256
        || binding.pinDigest !== actualPinDigest
        || !hex64.test(bindingDigest)
        || originalTemplateBindingDigest(binding) !== bindingDigest
      ) {
        throw new OperationFailure(
          'docx_digest_mismatch',
          'Server-owned contract binding identity does not match the authoritative filled DOCX or template pin.',
          { reason: 'binding_mismatch' },
        );
      }

      // 2. Single bounded internal transport call with strict caller-visible deadline and zero automatic retries.
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The caller's deadline does not depend on the transport honouring the signal. It rejects before aborting, so
      // nothing the transport answers at or after the deadline can win the race.
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('deadline'));
          controller.abort();
        }, timeoutMs);
      });

      let transportResponse: ContractConverterTransportResponse;
      try {
        transportResponse = await Promise.race([
          options.transport({
            method: 'POST',
            path: contractConverterPath,
            contentType: contractConverterDocxMediaType,
            body: filledDocxBytes,
            signal: controller.signal,
            timeoutMs,
          }),
          deadline,
        ]);
      } catch (error) {
        if (controller.signal.aborted) {
          throw new OperationFailure(
            'contract_converter_timeout',
            `The internal contract converter timed out after ${timeoutMs} ms. No automatic retry was attempted.`,
            { reason: 'timeout', timeoutMs },
          );
        }
        if (error instanceof OperationFailure) throw error;
        throw new OperationFailure(
          'contract_converter_unavailable',
          'The internal contract converter service is unavailable.',
          { reason: 'transport_error' },
        );
      } finally {
        clearTimeout(timer);
      }

      // 3. Validate response size, HTTP status, and media type before parsing.
      const rawBytes = responseBytesFromTransport(transportResponse, maxResponseBytes);
      if (transportResponse.status !== 200) {
        const parsedError = parseServiceErrorBody(rawBytes);
        if (transportResponse.status === 503 || parsedError.serviceCode === 'service_busy') {
          throw new OperationFailure(
            'contract_converter_busy',
            'The internal contract converter is currently busy. Try refreshing Preview shortly.',
            { status: transportResponse.status, reason: parsedError.serviceCode ?? 'service_busy' },
          );
        }
        if (
          transportResponse.status === 504
          || parsedError.serviceCode === 'conversion_timeout'
          || parsedError.serviceCode === 'extraction_timeout'
        ) {
          throw new OperationFailure(
            'contract_converter_timeout',
            'The internal contract converter timed out while rendering or inspecting the contract PDF.',
            { status: transportResponse.status, reason: parsedError.serviceCode ?? 'timeout' },
          );
        }
        throw new OperationFailure(
          'contract_converter_failed',
          parsedError.serviceMessage
            ? `The internal contract converter refused this template: ${parsedError.serviceMessage}`
            : `The internal contract converter failed with HTTP ${transportResponse.status}.`,
          {
            status: transportResponse.status,
            reason: parsedError.serviceCode ?? 'converter_http_error',
          },
        );
      }

      if (transportResponse.contentType !== undefined && transportResponse.contentType !== null) {
        const mediaType = transportResponse.contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
        if (mediaType !== 'application/json') {
          throw new OperationFailure(
            'contract_converter_failed',
            'The internal contract converter returned an unexpected content type.',
            { reason: 'invalid_content_type', contentType: sanitizeText(mediaType, 64) },
          );
        }
      }

      let rawJsonText: string;
      try {
        rawJsonText = utf8Fatal.decode(rawBytes);
      } catch {
        throw new OperationFailure(
          'contract_converter_failed',
          'The internal contract converter returned invalid UTF-8 bytes.',
          { reason: 'invalid_utf8' },
        );
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawJsonText);
      } catch {
        throw new OperationFailure(
          'contract_converter_failed',
          'The internal contract converter returned malformed JSON.',
          { reason: 'malformed_json' },
        );
      }

      // 4. Validate response schema, pinned converter identity, DOCX SHA, PDF bytes/SHA, and canonical evidence SHA.
      if (!isRecord(payload) || payload.schema !== contractConverterResponseSchema) {
        throw new OperationFailure(
          'contract_converter_failed',
          'The internal contract converter returned an unsupported response schema.',
          { reason: 'unsupported_response_schema' },
        );
      }

      const converter = payload.converter;
      if (
        !isRecord(converter)
        || converter.engine !== 'libreoffice'
        || typeof converter.version !== 'string'
        || !converter.version.trim()
        || converter.version.length > 128
        || converter.filter !== pinnedLibreOfficeFilter
      ) {
        throw new OperationFailure(
          'contract_converter_failed',
          'The internal contract converter reported an unregistered converter engine or PDF export filter.',
          { reason: 'untrusted_converter' },
        );
      }

      if (
        typeof payload.filledDocxSha256 !== 'string'
        || !hex64.test(payload.filledDocxSha256)
        || payload.filledDocxSha256 !== actualDocxSha256
        || payload.filledDocxBytes !== filledDocxBytes.byteLength
      ) {
        throw new OperationFailure(
          'docx_digest_mismatch',
          'The internal contract converter response does not match the authoritative filled DOCX digest.',
          {
            reason: 'converter_docx_digest_mismatch',
            expectedFilledDocxSha256: actualDocxSha256,
            reportedFilledDocxSha256: typeof payload.filledDocxSha256 === 'string' ? payload.filledDocxSha256 : null,
          },
        );
      }

      const renderedPdfBytes = decodeStrictBase64Bounded(payload.renderedPdfBase64, maxRenderedContractPdfBytes);
      if (!renderedPdfBytes || !hasPdfMagicHeader(renderedPdfBytes)) {
        throw new OperationFailure(
          'rendered_agreement_pdf_invalid',
          'The internal contract converter returned a malformed, empty, or oversize rendered PDF payload.',
          { reason: 'pdf_invalid' },
        );
      }
      const actualPdfSha256 = sha256HexBytes(renderedPdfBytes);
      if (
        typeof payload.renderedPdfSha256 !== 'string'
        || !hex64.test(payload.renderedPdfSha256)
        || payload.renderedPdfSha256 !== actualPdfSha256
        || payload.renderedPdfBytes !== renderedPdfBytes.byteLength
      ) {
        throw new OperationFailure(
          'pdf_digest_mismatch',
          'The internal contract converter renderedPdfSha256 or byteLength does not match the decoded PDF bytes.',
          {
            reason: 'pdf_digest_mismatch',
            expectedPdfSha256: actualPdfSha256,
            reportedPdfSha256: typeof payload.renderedPdfSha256 === 'string' ? payload.renderedPdfSha256 : null,
          },
        );
      }

      const rawEvidence = payload.evidence;
      if (!isRecord(rawEvidence)) {
        throw new OperationFailure(
          'unsupported_extraction_evidence',
          'The internal contract converter response is missing structured PDF extraction evidence.',
          { reason: 'malformed_evidence' },
        );
      }
      for (const key of Object.keys(rawEvidence)) {
        if (!allowedEvidenceKeys.has(key)) {
          throw new OperationFailure(
            'unsupported_extraction_evidence',
            `The internal contract converter evidence contains unexpected top-level field "${key}".`,
            { reason: 'unsupported_schema' },
          );
        }
      }
      if (rawEvidence.schema !== renderedPdfTextEvidenceSchema) {
        throw new OperationFailure(
          'unsupported_extraction_evidence',
          'The internal contract converter returned an unsupported PDF extraction evidence schema.',
          { reason: 'unsupported_schema' },
        );
      }
      if (typeof rawEvidence.renderedPdfSha256 !== 'string' || rawEvidence.renderedPdfSha256 !== actualPdfSha256) {
        throw new OperationFailure(
          'pdf_digest_mismatch',
          'The internal contract converter extraction evidence PDF digest does not match the decoded PDF bytes.',
          { reason: 'pdf_digest_mismatch' },
        );
      }
      const extractor = rawEvidence.extractor;
      if (
        !isRecord(extractor)
        || extractor.name !== registeredContractConverterExtractor.name
        || extractor.version !== registeredContractConverterExtractor.exactVersion
      ) {
        throw new OperationFailure(
          'unsupported_extraction_evidence',
          'The internal contract converter returned evidence from an unregistered PDF extractor adapter or version.',
          { reason: 'untrusted_extractor' },
        );
      }
      if (!isRecord(rawEvidence.capabilities) || !Array.isArray(rawEvidence.pages)) {
        throw new OperationFailure(
          'unsupported_extraction_evidence',
          'The internal contract converter extraction evidence is missing capabilities or pages.',
          { reason: 'malformed_evidence' },
        );
      }
      if (typeof payload.evidenceSha256 !== 'string' || !hex64.test(payload.evidenceSha256)) {
        throw new OperationFailure(
          'unsupported_extraction_evidence',
          'The internal contract converter response is missing a valid canonical evidenceSha256 digest.',
          { reason: 'evidence_digest_mismatch' },
        );
      }
      const actualEvidenceSha256 = sha256Hex(canonicalJson(rawEvidence));
      if (payload.evidenceSha256 !== actualEvidenceSha256) {
        throw new OperationFailure(
          'unsupported_extraction_evidence',
          'The internal contract converter evidenceSha256 does not match the locally computed canonical evidence digest.',
          {
            reason: 'evidence_digest_mismatch',
            expectedEvidenceSha256: actualEvidenceSha256,
            reportedEvidenceSha256: payload.evidenceSha256,
          },
        );
      }

      // 5. Seal verified evidence via the server-only extractor adapter and run the reviewed verifier core.
      const sealedEvidence = serverConverterEvidenceAdapter.extract(renderedPdfBytes, {
        version: registeredContractConverterExtractor.exactVersion,
        capabilities: rawEvidence.capabilities as RenderedPdfTextEvidence['capabilities'],
        pages: rawEvidence.pages as readonly PdfEvidencePage[],
        renderedPdfSha256: actualPdfSha256,
      });

      let receipt: RenderedContractCompletenessReceipt;
      try {
        receipt = verifyRenderedContractCompleteness({
          filledDocxBytes,
          pin,
          report,
          renderedPdfBytes,
          evidence: sealedEvidence,
          codecs: options.codecs,
          binding,
          bindingDigest,
          expectedFilledDocxSha256: actualDocxSha256,
          options: {
            requireRasterVisibility: true,
            allowedExtractors: [registeredContractConverterExtractor],
          },
        });
      } catch (error) {
        if (error instanceof RenderedContractCompletenessError) {
          throw new OperationFailure(error.code, error.message, error.details);
        }
        throw error;
      }

      if (
        receipt.filledDocxSha256 !== actualDocxSha256
        || receipt.renderedPdfSha256 !== actualPdfSha256
        || receipt.evidenceSha256 !== actualEvidenceSha256
        || receipt.bindingDigest !== bindingDigest
        || receipt.templateSha256 !== pin.templateSha256
      ) {
        throw new OperationFailure(
          'rendered_agreement_pdf_unverifiable',
          'Completeness verification receipt did not match authoritative server digests.',
          { reason: 'receipt_mismatch' },
        );
      }

      // 6. Import verified upright US Letter PDF pages for composition into the working preview packet.
      let importedPdf: ImportedPdfDocument;
      try {
        importedPdf = importPdfDocument(renderedPdfBytes, options.codecs.inflatePdf, {
          allowGroup: true,
          maxPages: maxRenderedContractPages,
          maxStreamUncompressedBytes: maxPdfStreamUncompressedBytes,
          maxTotalUncompressedBytes: maxPdfTotalUncompressedBytes,
        });
      } catch (error) {
        throw new OperationFailure(
          'rendered_agreement_pdf_invalid',
          error instanceof PdfImportError
            ? `Verified agreement PDF could not be imported for packet composition: ${error.message}`
            : 'Verified agreement PDF could not be imported for packet composition.',
          { reason: 'pdf_invalid' },
        );
      }

      if (importedPdf.pages.length !== receipt.pageCount) {
        throw new OperationFailure(
          'rendered_agreement_pdf_invalid',
          `Imported PDF page count (${importedPdf.pages.length}) does not match verified page count (${receipt.pageCount}).`,
          { reason: 'page_count_mismatch', importedPages: importedPdf.pages.length, verifiedPages: receipt.pageCount },
        );
      }

      return {
        renderedPdfBytes,
        renderedPdfSha256: actualPdfSha256,
        importedPdf,
        receipt,
        converter: {
          engine: 'libreoffice',
          version: converter.version.trim(),
          filter: converter.filter,
        },
      };
    },
  };
}
