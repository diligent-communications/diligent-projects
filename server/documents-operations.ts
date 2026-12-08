import { exclusionsId, isPaperId, paperIds, readWordingPack, WordingPackError, type WordingId, type WordingRead } from '../src/documents/wording.ts';
import { billingStoreFor } from './billing-store.ts';
import { baseRevisionField, invalid, OperationFailure, requestHash, requestIdField, type FieldSchema, type OperationDefinition, type Workflow } from './catalog.ts';
import { listStatus, loadEntry, paperStatus, wordingStatus } from './documents-store.ts';
import { noticeToCustomerForm } from '../src/documents/notice-form.ts';
import { approvedFormState, formFacts, loadApprovedForm, maxApprovedFormBytes } from './approved-form-store.ts';
import {
  contractTemplateIdPattern,
  listContractTemplates,
  loadContractTemplate,
  maxContractTemplateBytes,
  removeContractTemplate,
} from './contract-template-store.ts';

const paper: FieldSchema = { type: 'string', enum: [...paperIds, exclusionsId], description: 'Paper or list ID.' };
const revision = baseRevisionField('Documents revision from documents.wording_status.');

function operation(
  suffix: string, access: 'read' | 'write', title: string, description: string, app: string,
  properties: Record<string, FieldSchema>, run: OperationDefinition['run'], destructive = false,
): OperationDefinition {
  const inputs = access === 'write' ? { baseRevision: revision, requestId: requestIdField, ...properties } : properties;
  return {
    name: `documents.${suffix}`, tool: `documents_${suffix}`, access, title, description,
    app: `Settings: ${app}`, appRoutes: [], subject: 'document wording status', revisioned: access === 'write', idempotent: true,
    destructive, input: { properties: inputs, required: Object.keys(inputs) }, run,
  };
}

type Change = Parameters<ReturnType<typeof billingStoreFor>['wording']['write']>[1];

function write(
  suffix: string, title: string, description: string, app: string, properties: Record<string, FieldSchema>,
  run: (input: Record<string, unknown>, actor: Parameters<OperationDefinition['run']>[0]['actor'], at: string) => Change,
  destructive = false,
) {
  return operation(suffix, 'write', title, description, app, properties, (context, input) => {
    const name = `documents.${suffix}`;
    const at = context.now();
    const request = {
      operation: name, at, actor: context.actor, requestId: input.requestId as string, baseRevision: input.baseRevision as number,
      hash: requestHash(name, input, context.actor),
    };
    return billingStoreFor(context.store).wording.write(request, run(input, context.actor, at));
  }, destructive);
}

function missing(id: WordingId): never {
  throw new OperationFailure('wording_not_loaded', `Wording for ${id} is not loaded.`, { paper: id });
}

const status = operation('wording_status', 'read', 'Read wording status', 'Read the revision, waiver switch and load facts without the text.', 'Documents status', {}, (context) => {
  return wordingStatus(billingStoreFor(context.store).wording.read(context.now()));
});

const read = operation('read_wording', 'read', 'Read a paper or list', 'Read wording and its source information.', 'Documents: View', { paper }, (context, input): WordingRead => {
  const database = billingStoreFor(context.store).wording.read(context.now());
  const id = input.paper as string;
  if (id === exclusionsId) {
    const entry = database.lists[id];
    if (!entry) missing(id);
    return { ...listStatus(entry), ...entry, paper: id };
  }
  if (!isPaperId(id)) invalid('paper', 'is not a paper or list ID');
  const entry = database.papers[id];
  if (!entry) missing(id);
  return { ...paperStatus(entry), ...entry, paper: id };
});

const load = write('load_wording', 'Load a wording pack', 'Load or replace the papers and lists named in a wording-pack/v1 pack. Non-sample conditional waiver wording enables waivers on every Draw.',
  'Documents: Load or Save', { pack: { type: 'object', description: 'Wording pack with schema, source, optional sample, and at least one paper or list.' } },
  (input, actor, at) => (database) => {
    let pack;
    try {
      pack = readWordingPack(input.pack);
    } catch (error) {
      if (error instanceof WordingPackError) throw new OperationFailure(error.code, error.message, error.details);
      throw error;
    }
    const sample = pack.sample ?? false;
    const previous: ReturnType<Change> = {};
    for (const id of paperIds) {
      const slots = pack.papers?.[id];
      if (!slots) continue;
      const earlier = database.papers[id];
      if (earlier) previous[id] = earlier;
      database.papers[id] = loadEntry({ slots }, pack.source, sample, at, actor);
      if ((id === 'waiver.conditional_progress' || id === 'waiver.conditional_final') && !sample) database.waiverOnEveryDraw = true;
    }
    const rows = pack.lists?.[exclusionsId];
    if (rows) {
      const earlier = database.lists[exclusionsId];
      if (earlier) previous[exclusionsId] = earlier;
      database.lists[exclusionsId] = loadEntry({ rows }, pack.source, sample, at, actor);
    }
    return previous;
  });

const remove = write('remove_wording', 'Remove wording', 'Remove a loaded paper or list. Earlier wording remains in history.', 'Documents: Remove', { paper }, (input) => (database) => {
  const id = input.paper as WordingId;
  if (id === exclusionsId) {
    const entry = database.lists[id];
    if (!entry) missing(id);
    delete database.lists[id];
    return { [id]: entry };
  }
  const entry = database.papers[id];
  if (!entry) missing(id);
  delete database.papers[id];
  return { [id]: entry };
}, true);

const settings = write('update_settings', 'Update document settings', 'Set whether every issued Draw requires its conditional waiver.', 'Lien waiver on every Draw', {
  waiverOnEveryDraw: { type: 'boolean', description: 'Require the progress or final waiver when issuing a Draw.' },
}, (input) => (database) => {
  database.waiverOnEveryDraw = input.waiverOnEveryDraw as boolean;
  return {};
});

const approvedForms = [noticeToCustomerForm];
const formField: FieldSchema = {
  type: 'string', enum: approvedForms.map((form) => form.formNumber),
  description: 'Approved form number. F625-030-000 is the Washington L&I Notice to Customer.',
};

const formStatus: OperationDefinition = {
  name: 'documents.form_status', tool: 'documents_form_status', access: 'read', title: 'Read approved form status',
  description: 'Read whether each approved agency original (the L&I Notice to Customer F625-030-000) is loaded in this install and matches the approved SHA-256. The original is never returned.',
  app: 'Settings: Documents status', appRoutes: [], subject: 'approved forms', revisioned: false, idempotent: true, destructive: false,
  input: { properties: {}, required: [] },
  run: (context) => ({ forms: approvedForms.map((form) => ({ ...formFacts(form), ...approvedFormState(context.store.directory, form) })) }),
};

const loadForm: OperationDefinition = {
  name: 'documents.load_form', tool: 'documents_load_form', access: 'write', title: 'Load an approved form original',
  description: 'Load the exact approved agency original PDF into this install (for example the L&I Notice to Customer F625-030-000 from lni.wa.gov). Only the file whose SHA-256 matches the approved original is accepted; anything else is refused and nothing is written. Loading the same original again changes nothing. The original stays in this install and is placed unchanged in kept contracts with only its designated fields filled.',
  app: 'Settings: Documents', appRoutes: [], subject: 'approved forms', revisioned: false, idempotent: true, destructive: false,
  input: {
    properties: {
      form: formField,
      bytesBase64: { type: 'string', maxLength: Math.ceil(maxApprovedFormBytes / 3) * 4, description: 'The original PDF file, base64 encoded.' },
    },
    required: ['form', 'bytesBase64'],
  },
  run: (context, input) => {
    const form = approvedForms.find((candidate) => candidate.formNumber === input.form);
    if (!form) invalid('form', 'is not an approved form');
    return loadApprovedForm(context.store.directory, form, input.bytesBase64 as string);
  },
};

const templateIdField: FieldSchema = {
  type: 'string',
  pattern: contractTemplateIdPattern.source,
  description: 'Private original contract template ID installed in this workspace.',
};

const templateStatus: OperationDefinition = {
  name: 'documents.template_status',
  tool: 'documents_template_status',
  access: 'read',
  title: 'Read original contract template status',
  description: 'List installed private original contract templates with pin-matched SHA-256, pinDigest, structural counts, and field class counts. Verification checks the installed DOCX against its caller-supplied pin JSON (not an embedded agency digest). Raw template bytes and wording are never returned.',
  app: 'Preview → Contract (template selector); no Settings screen yet',
  appRoutes: [],
  subject: 'contract templates',
  revisioned: false,
  idempotent: true,
  destructive: false,
  input: { properties: {}, required: [] },
  run: (context) => ({ templates: listContractTemplates(context.store.directory) }),
};

const loadTemplate: OperationDefinition = {
  name: 'documents.load_contract_template',
  tool: 'documents_load_contract_template',
  access: 'write',
  title: 'Load an original contract template',
  description: 'Load a private original DOCX contract template and its runtime-supplied field pin into this install. Checks exact SHA-256, byte length, paragraph/table counts, bounded ZIP expansion, and whole-node tokens against the supplied pin before saving; refuses mismatch without writing.',
  app: 'No screen yet (local HTTP API JSON body or MCP)',
  appRoutes: [],
  subject: 'contract templates',
  revisioned: false,
  idempotent: true,
  destructive: false,
  input: {
    properties: {
      templateId: templateIdField,
      pin: { type: 'object', description: 'Reviewed original-contract-pin/v1 field map naming templateSha256, structural counts, and pinned token addresses.' },
      docxBase64: { type: 'string', maxLength: Math.ceil(maxContractTemplateBytes / 3) * 4, description: 'Original DOCX template bytes, base64 encoded.' },
    },
    required: ['templateId', 'pin', 'docxBase64'],
  },
  run: (context, input) => loadContractTemplate(
    context.store.directory,
    input.templateId as string,
    input.pin,
    input.docxBase64 as string,
  ),
};

const removeTemplate: OperationDefinition = {
  name: 'documents.remove_contract_template',
  tool: 'documents_remove_contract_template',
  access: 'write',
  title: 'Remove an original contract template',
  description: 'Remove an installed private original contract template from this install. Already-kept contract PDFs remain immutable.',
  app: 'No screen yet (local HTTP API, CLI, or MCP)',
  appRoutes: [],
  subject: 'contract templates',
  revisioned: false,
  idempotent: true,
  destructive: true,
  input: {
    properties: { templateId: templateIdField },
    required: ['templateId'],
  },
  run: (context, input) => removeContractTemplate(context.store.directory, input.templateId as string),
};

export const documentsWorkflow: Workflow = {
  name: 'documents',
  operations: [status, read, load, remove, settings, formStatus, loadForm, templateStatus, loadTemplate, removeTemplate],
  refusals: {
    wording_not_loaded: 404, waiver_text_invalid: 422, contract_text_invalid: 422, wording_save_busy: 423,
    approved_form_unverified: 422, approved_form_save_busy: 423, notice_form_unavailable: 409,
    contract_template_unverified: 422, contract_template_save_busy: 423, contract_template_unavailable: 404,
  },
};
