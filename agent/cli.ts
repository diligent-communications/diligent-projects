/**
 * `projects`: every catalog operation (Estimate, Schedule, Draws and Billing) as one command.
 *
 *   npm run --silent projects -- help
 *   npm run --silent projects -- <operation> --<input> <value> ... [--api URL] [--actor-label TEXT]
 *
 * It prints the operation's JSON answer on standard output and nothing else, and exits 0 when the operation
 * succeeded, 1 when it was refused, and 2 when the command itself could not be read.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { logoMediaType } from '../server/billing-logo.ts';
import { catalogView, findOperation, OperationFailure, validateInput, type FieldSchema, type OperationAnswer, type OperationDefinition } from '../server/operations.ts';
import { maxDocumentBytes, oversizeDocumentMessage, refusedJsonNumber, refusedJsonNumberMessage } from '../src/jobs/limits.ts';
import { wordingFileLimit } from '../src/documents/wording.ts';
import {
  maxApprovedFormBytes, maxContractPinBytes, maxContractTemplateBytes,
} from '../src/documents/approved-source-limits.ts';
import { themeFileLimit, type SavedTheme } from '../src/theme/theme.js';
import { themeFileText } from '../src/theme/theme-file.ts';
import { maxLogoBytes } from '../src/billing/model.ts';
import { agentActor, apiAddress, callOperation } from './client.ts';
import { pairBrowser } from './pair.ts';

export type CliResult = { code: number; stdout: string; stderr: string };

const globalFlags = ['api', 'actor-label', 'input', 'file', 'pin-file', 'out', 'overwrite'];
/** Operations that take file bytes, which --file reads from disk. */
const fileOperationsWithMetadata = new Set([
  'draws.attach_bill_document', 'draws.attach_change_order_document', 'contract.record_signed', 'contract.attach_signed_copy',
  'billing.set_logo',
]);
const fileOperations = new Set(['document.attach', 'draws.register_bill', 'draws.preflight_bill', ...fileOperationsWithMetadata]);
const wordingFileOperation = 'documents.load_wording';
const themeFileOperation = 'theme.save';
const formFileOperation = 'documents.load_form';
const templateFileOperation = 'documents.load_contract_template';

function usage(): string {
  const lines = [
    'Projects agent CLI: every shipped Projects operation, through the local API (npm run api).',
    '',
    'Usage:',
    '  projects help                      list operations',
    '  projects help <operation>          show one operation and its inputs',
    '  projects catalog                   print the whole catalog as JSON',
    '  projects pair [--open false]       pair a browser profile on this computer for agent access',
    '  projects <operation> --<input> <value> ...',
    '',
    'Options for every operation:',
    '  --api <url>            Local API address (default http://127.0.0.1:5199, or PROJECTS_API).',
    '  --actor-label <text>   Name recorded in job history (or PROJECTS_ACTOR_LABEL). Changes are always recorded as an agent.',
    '  --input <json>         Give inputs as one JSON object; flags override its fields.',
    '  --out <path>           Save a verified file returned by a read. For backup.export, download the ZIP.',
    '  --overwrite true      Replace an existing --out file after verification. The default is false.',
    `  --file <path>          Read file bytes for ${[...fileOperations].join(', ')}`,
    '                         (bytesBase64 or documentBase64, and a default name) from a file.',
    `  --file <path>          Read a wording pack JSON file (up to 256 KB) for ${wordingFileOperation}.`,
    `  --file <path>          Read a theme JSON file (up to 64 KB) for ${themeFileOperation}.`,
    `  --file <path>          Read an approved form original PDF (up to 4 MB) for ${formFileOperation}.`,
    `  --file <docx> --pin-file <json>   Read the original and reviewed pin for ${templateFileOperation}.`,
    '',
    'A write needs --baseRevision (from job.read, schedule.read, draws.get_book, contract.read, or for Billing the record\'s own',
    'billing.get_settings, billing.get_customer, billing.get_invoice, or documents.wording_status) and takes --requestId; one is made up',
    'when left out and is shown in the answer, including when the API does not answer. Send the same command with the same',
    '--requestId to retry it safely.',
    '',
    'Operations:',
  ];
  for (const operation of catalogView()) {
    lines.push(`  ${operation.name.padEnd(28)} ${operation.access === 'read' ? 'read ' : 'write'}  ${operation.title}`);
  }
  return `${lines.join('\n')}\n`;
}

function operationHelp(definition: OperationDefinition): string {
  const lines = [`projects ${definition.name}`, '', definition.description, '', `Access: ${definition.access}. In the app: ${definition.app}. MCP tool: ${definition.tool}.`, '', 'Inputs:'];
  for (const [name, field] of Object.entries(definition.input.properties)) {
    const required = definition.input.required.includes(name) ? 'required' : 'optional';
    const type = field.type === 'object' || field.type === 'array' ? `JSON ${field.type}`
      : field.type === 'boolean' ? 'true or false' : field.nullable ? `${field.type} or null` : field.type;
    lines.push(`  --${name} <${type}> (${required})  ${field.description}`);
  }
  return `${lines.join('\n')}\n`;
}

function usageError(message: string, operation = ''): CliResult {
  const answer = { ok: false, operation, error: { code: 'invalid_input', message } };
  return { code: 2, stdout: `${JSON.stringify(answer, null, 2)}\n`, stderr: `${message}\n` };
}

function parseValue(name: string, field: FieldSchema, raw: string): unknown {
  // A nullable text input takes the word null for null, as a nullable number does.
  if (field.type === 'string') return field.nullable && raw === 'null' ? null : raw;
  if (field.type === 'object' || field.type === 'array') {
    const number = refusedJsonNumber(raw);
    if (number !== null) throw new Error(`--${name}: ${refusedJsonNumberMessage(number)}`);
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`--${name} must be JSON`);
    }
  }
  if (field.type === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new Error(`--${name} must be true or false`);
  }
  if (field.nullable && raw === 'null') return null;
  // Whole numbers only: "1.5", "1e3", "" and "abc" are refused rather than rounded or read as 0.
  if (!/^-?\d+$/.test(raw)) throw new Error(`--${name} must be a whole number${field.nullable ? ' or null' : ''}`);
  // Digits past the safe-integer range would be rounded, or read as Infinity and sent as null: refuse them instead.
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`--${name} must be a whole number from ${Number.MIN_SAFE_INTEGER} to ${Number.MAX_SAFE_INTEGER}`);
  }
  return value;
}

function readFlags(argv: string[]): { flags: Map<string, string>; error: string | null } {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith('--')) return { flags, error: `Unexpected argument ${JSON.stringify(token)}. Inputs are given as --name value.` };
    const eq = token.indexOf('=');
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    let value: string | undefined = eq === -1 ? undefined : token.slice(eq + 1);
    if (value === undefined) {
      value = argv[index + 1];
      if (value === undefined) return { flags, error: `--${name} needs a value.` };
      index += 1;
    }
    if (flags.has(name)) return { flags, error: `--${name} is given twice.` };
    flags.set(name, value);
  }
  return { flags, error: null };
}

export async function runCli(argv: string[], env: Record<string, string | undefined> = process.env): Promise<CliResult> {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    const topic = rest[0];
    if (!topic) return { code: 0, stdout: usage(), stderr: '' };
    const definition = findOperation(topic);
    if (!definition) return usageError(`There is no operation named ${topic}. Run "projects help" to list them.`);
    return { code: 0, stdout: operationHelp(definition), stderr: '' };
  }
  if (command === 'catalog') return { code: 0, stdout: `${JSON.stringify({ operations: catalogView() }, null, 2)}\n`, stderr: '' };
  if (command === 'pair') return await pairBrowser(rest, env);
  const definition = findOperation(command);
  if (!definition) return usageError(`There is no operation named ${command}. Run "projects help" to list them.`, command);
  if (rest.includes('--help')) return { code: 0, stdout: operationHelp(definition), stderr: '' };

  const { flags, error } = readFlags(rest);
  if (error) return usageError(error, definition.name);
  const out = flags.get('out');
  const overwrite = flags.get('overwrite');
  if (out !== undefined && (!out.trim() || definition.access !== 'read')) return usageError('--out needs a path and a read operation.', definition.name);
  if (overwrite !== undefined && (out === undefined || !['true', 'false'].includes(overwrite))) {
    return usageError('--overwrite takes true or false and requires --out.', definition.name);
  }
  const api = apiAddress(flags.get('api') ?? env.PROJECTS_API);
  if (!api) return usageError('--api must be this PC\'s local API address, such as http://127.0.0.1:5199.', definition.name);
  // Always an agent: there is no option to record a write as a person.
  const actor = agentActor(flags.get('actor-label') ?? env.PROJECTS_ACTOR_LABEL);
  if (!actor) return usageError('--actor-label must be at most 120 characters.', definition.name);

  let input: Record<string, unknown> = {};
  const inputJson = flags.get('input');
  if (inputJson !== undefined) {
    // Checked as text before parsing, as every JSON route does: JSON.parse would read 1e-400 as 0 and 2.0000000000000001 as 2.
    const number = refusedJsonNumber(inputJson);
    if (number !== null) {
      const message = refusedJsonNumberMessage(number);
      const answer = { ok: false, operation: definition.name, error: { code: 'invalid_input', message } };
      return { code: 1, stdout: `${JSON.stringify(answer, null, 2)}\n`, stderr: `invalid_input: ${message}\n` };
    }
    try {
      const parsed = JSON.parse(inputJson) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not_object');
      input = parsed as Record<string, unknown>;
    } catch {
      return usageError('--input must be a JSON object.', definition.name);
    }
  }
  for (const [name, raw] of flags) {
    if (globalFlags.includes(name)) continue;
    // Own properties only, so a flag such as --__proto__ or --toString is refused as unknown, never read from Object.prototype.
    const field = Object.hasOwn(definition.input.properties, name) ? definition.input.properties[name] : undefined;
    if (!field) return usageError(`--${name} is not an input of ${definition.name}. Run "projects help ${definition.name}".`, definition.name);
    try {
      input[name] = parseValue(name, field, raw);
    } catch (parseError) {
      return usageError((parseError as Error).message, definition.name);
    }
  }
  const file = flags.get('file');
  const pinFile = flags.get('pin-file');
  if (pinFile !== undefined) {
    if (definition.name !== templateFileOperation) return usageError(`--pin-file is only for ${templateFileOperation}.`, definition.name);
    try {
      if (statSync(pinFile).size > maxContractPinBytes) return usageError('--pin-file must be at most 512 KB.', definition.name);
      const bytes = readFileSync(pinFile);
      if (bytes.length > maxContractPinBytes) return usageError('--pin-file must be at most 512 KB.', definition.name);
      const raw = bytes.toString('utf8').replace(/^\uFEFF/, '');
      const number = refusedJsonNumber(raw);
      if (number !== null) return usageError(refusedJsonNumberMessage(number), definition.name);
      input.pin = JSON.parse(raw);
    } catch {
      return usageError('--pin-file must be a readable JSON pin.', definition.name);
    }
  }
  if (file !== undefined && definition.name === themeFileOperation) {
    try {
      if (statSync(file).size > themeFileLimit) return usageError('--file must be at most 64 KB.', definition.name);
      const bytes = readFileSync(file);
      if (bytes.length > themeFileLimit) return usageError('--file must be at most 64 KB.', definition.name);
      const raw = bytes.toString('utf8').replace(/^\uFEFF/, '');
      const number = refusedJsonNumber(raw);
      if (number !== null) return usageError(refusedJsonNumberMessage(number), definition.name);
      input.theme = JSON.parse(raw);
    } catch {
      return usageError('--file must be a readable JSON theme.', definition.name);
    }
  } else if (file !== undefined && definition.name === formFileOperation) {
    try {
      if (statSync(file).size > maxApprovedFormBytes) return usageError('--file must be at most 4 MB.', definition.name);
      const bytes = readFileSync(file);
      if (bytes.length > maxApprovedFormBytes) return usageError('--file must be at most 4 MB.', definition.name);
      input.bytesBase64 = bytes.toString('base64');
    } catch {
      return usageError('--file could not be read.', definition.name);
    }
  } else if (file !== undefined && definition.name === templateFileOperation) {
    try {
      if (statSync(file).size > maxContractTemplateBytes) return usageError('--file must be at most 8 MB.', definition.name);
      const bytes = readFileSync(file);
      if (bytes.length > maxContractTemplateBytes) return usageError('--file must be at most 8 MB.', definition.name);
      input.docxBase64 = bytes.toString('base64');
    } catch {
      return usageError('--file could not be read.', definition.name);
    }
  } else if (file !== undefined && definition.name === wordingFileOperation) {
    try {
      if (statSync(file).size > wordingFileLimit) return usageError('--file must be at most 256 KB.', definition.name);
      const bytes = readFileSync(file);
      if (bytes.length > wordingFileLimit) return usageError('--file must be at most 256 KB.', definition.name);
      input.pack = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    } catch {
      return usageError('--file must be a readable JSON wording pack.', definition.name);
    }
  } else if (file !== undefined) {
    if (!fileOperations.has(definition.name)) return usageError(`--file is only for ${[...fileOperations, wordingFileOperation, themeFileOperation, formFileOperation, templateFileOperation].join(', ')}.`, definition.name);
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return usageError('--file could not be read.', definition.name);
    }
    // Refused here, before the file is read or sent: a large body would otherwise be cut off by the API and look like
    // an unreachable API rather than the size refusal it is.
    const isLogo = definition.name === 'billing.set_logo';
    if (isLogo && (size < 1 || size > maxLogoBytes)) {
      const message = 'The logo must be from 1 byte to 1 MB.';
      const answer = { ok: false, operation: definition.name, error: { code: 'logo_invalid', message, details: { reason: message } } };
      return { code: 1, stdout: `${JSON.stringify(answer, null, 2)}\n`, stderr: `logo_invalid: ${message}\n` };
    }
    if (size > maxDocumentBytes) {
      const answer = { ok: false, operation: definition.name, error: { code: 'document_too_large', message: oversizeDocumentMessage } };
      return { code: 1, stdout: `${JSON.stringify(answer, null, 2)}
`, stderr: `document_too_large: ${oversizeDocumentMessage}
` };
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      return usageError('--file could not be read.', definition.name);
    }
    if (definition.name === 'document.attach') {
      input.bytesBase64 = bytes.toString('base64');
      if (input.name === undefined) input.name = basename(file);
    } else {
      input.documentBase64 = bytes.toString('base64');
      if (fileOperationsWithMetadata.has(definition.name) && input.document === undefined) {
        input.document = { fileName: basename(file), mediaType: (isLogo && logoMediaType(bytes)) || 'application/octet-stream' };
      }
    }
  }
  if (Object.hasOwn(definition.input.properties, 'requestId') && input.requestId === undefined) input.requestId = `req-${randomUUID()}`;

  let answer: OperationAnswer;
  if (out === undefined) {
    answer = await callOperation(api, definition.name, input, actor);
  } else {
    try {
      validateInput(definition, input);
      const { saveFileOutput } = await import('./file-output.ts');
      const receipt = await saveFileOutput(out, overwrite === 'true', async () => {
        const fileAnswer = await callOperation(api, definition.name, input, actor);
        if (!fileAnswer.ok) throw new OperationFailure(fileAnswer.error.code, fileAnswer.error.message, fileAnswer.error.details);
        if (definition.name === 'theme.get') {
          const bytes = Buffer.from(themeFileText((fileAnswer.result as { theme: SavedTheme }).theme));
          return { bytesBase64: bytes.toString('base64'), byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
        }
        if (definition.name === 'document.read') {
          const result = fileAnswer.result as {
            jobId?: unknown;
            document?: { id?: unknown; byteLength?: unknown; sha256?: unknown };
            sha256Verified?: unknown;
            byteLength?: unknown;
            sha256?: unknown;
          } | null | undefined;
          if (fileAnswer.operation !== definition.name || result?.sha256Verified !== true
            || result.jobId !== input.jobId || result.document?.id !== input.documentId) {
            throw new OperationFailure('file_unverified', 'The local API did not return a verified record for the requested job and document.');
          }
          const { byteLength, sha256 } = result.document ?? {};
          if ((result.byteLength !== undefined && result.byteLength !== byteLength)
            || (result.sha256 !== undefined && result.sha256 !== sha256)) {
            throw new OperationFailure('file_unverified', 'The returned file proof does not match the document record.');
          }
          return { ...result, byteLength, sha256 };
        }
        return fileAnswer.result;
      }, definition.name === 'backup.export' ? async () => {
        try {
          return await fetch(api + '/api/backup', { cache: 'no-store', redirect: 'error' });
        } catch {
          throw new OperationFailure('api_unreachable', 'The Projects local API did not answer at ' + api + '.');
        }
      } : undefined);
      answer = { ok: true, operation: definition.name, result: receipt };
    } catch (error) {
      if (!(error instanceof OperationFailure)) throw error;
      answer = { ok: false, operation: definition.name, error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } };
    }
  }
  const stdout = `${JSON.stringify(answer, null, 2)}\n`;
  if (answer.ok) return { code: 0, stdout, stderr: '' };
  return { code: 1, stdout, stderr: `${answer.error.code}: ${answer.error.message}\n` };
}
