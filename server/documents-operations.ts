import { billingStoreFor } from './billing-store.ts';
import { type OperationDefinition, type Workflow } from './catalog.ts';
import { createDocumentsWordingOperations, documentsWordingRefusals } from './documents-workflow.ts';
import { createApprovedSourceOperations, approvedSourceRefusals, templateIdField } from './approved-source-workflow.ts';
import { noticeToCustomerForm } from '../src/documents/notice-form.ts';
import { approvedFormState, formFacts, loadApprovedForm } from './approved-form-store.ts';
import { listContractTemplates, loadContractTemplate, removeContractTemplate } from './contract-template-store.ts';

const wordingOperations = createDocumentsWordingOperations({
  wordingFor: (store) => billingStoreFor(store).wording,
});

const custodyOperations = createApprovedSourceOperations({
  'documents.template_status': ({ store }) => ({ templates: listContractTemplates(store.directory) }),
  'documents.load_contract_template': ({ store }, input) => loadContractTemplate(
    store.directory, input.templateId as string, input.pin, input.docxBase64 as string,
  ),
  'documents.form_status': ({ store }) => ({
    forms: [{ ...formFacts(noticeToCustomerForm), ...approvedFormState(store.directory, noticeToCustomerForm) }],
  }),
  'documents.load_form': ({ store }, input) => loadApprovedForm(store.directory, noticeToCustomerForm, input.bytesBase64 as string),
});

const removeTemplate: OperationDefinition = {
  name: 'documents.remove_contract_template',
  tool: 'documents_remove_contract_template',
  access: 'write',
  title: 'Remove an original contract template',
  description: 'Remove an installed private original contract template from this install. Already-kept contract PDFs remain immutable.',
  app: 'Local HTTP API, CLI or MCP',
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
  operations: [...wordingOperations, ...custodyOperations, removeTemplate],
  refusals: { ...documentsWordingRefusals, ...approvedSourceRefusals },
};
