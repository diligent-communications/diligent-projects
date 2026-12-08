import { billingStoreFor } from './billing-store.ts';
import { invalid, type FieldSchema, type OperationDefinition, type Workflow } from './catalog.ts';
import { createDocumentsWordingOperations, documentsWordingRefusals } from './documents-workflow.ts';
import { noticeToCustomerForm } from '../src/documents/notice-form.ts';
import { approvedFormState, formFacts, loadApprovedForm, maxApprovedFormBytes } from './approved-form-store.ts';
import {
  contractTemplateIdPattern,
  listContractTemplates,
  loadContractTemplate,
  maxContractTemplateBytes,
  removeContractTemplate,
} from './contract-template-store.ts';

const [status, read, load, remove, settings] = createDocumentsWordingOperations({
  wordingFor: (store) => billingStoreFor(store).wording,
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
    ...documentsWordingRefusals,
    approved_form_unverified: 422, approved_form_save_busy: 423, notice_form_unavailable: 409,
    contract_template_unverified: 422, contract_template_save_busy: 423, contract_template_unavailable: 404,
  },
};
