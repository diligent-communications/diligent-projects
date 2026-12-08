import { contractTemplateIdPattern, maxApprovedFormBytes, maxContractTemplateBytes } from '../src/documents/approved-source-limits.ts';
import { noticeToCustomerForm } from '../src/documents/notice-form.ts';
import { baseRevisionField, requestIdField, type FieldSchema, type OperationDefinition } from './catalog.ts';

export const approvedSourceOperations = [
  'documents.template_status', 'documents.load_contract_template', 'documents.form_status', 'documents.load_form',
] as const;
export type ApprovedSourceOperation = typeof approvedSourceOperations[number];

export function isApprovedSourceOperation(name: string): name is ApprovedSourceOperation {
  return approvedSourceOperations.some((operation) => operation === name);
}

export const templateIdField: FieldSchema = {
  type: 'string', pattern: contractTemplateIdPattern.source,
  description: 'Logical original contract template ID. Reuse it when replacing a template.',
};

const formField: FieldSchema = {
  type: 'string', enum: [noticeToCustomerForm.formNumber],
  description: 'Approved form number. F625-030-000 is the Washington L&I Notice to Customer.',
};

const hostedWriteFields = {
  baseRevision: {
    ...baseRevisionField('Hosted custody revision from documents.template_status or documents.form_status. Required in hosted mode.'),
    minimum: 0,
  },
  requestId: { ...requestIdField, description: 'Required in hosted mode. Keep this ID and the same input to recover a lost response.' },
};

type ApprovedSourceHandlers = Record<ApprovedSourceOperation, OperationDefinition['run']>;

export function createApprovedSourceOperations(run: ApprovedSourceHandlers): OperationDefinition[] {
  return [
    {
      name: 'documents.template_status', tool: 'documents_template_status', access: 'read',
      title: 'Read original contract template status',
      description: 'Read original DOCX inventory and pin verification metadata. A pin match establishes correspondence to the field map. Hosted status includes the custody revision, source provenance and whether template intake is available. Original bytes and field maps stay private.',
      app: 'Settings → Documents (hosted) or Preview → Contract (local selector)', appRoutes: [],
      subject: 'contract templates', revisioned: false, idempotent: true, destructive: false,
      input: { properties: {}, required: [] },
      run: run['documents.template_status'],
    },
    {
      name: 'documents.load_contract_template', tool: 'documents_load_contract_template', access: 'write',
      title: 'Load an original contract template',
      description: 'Verify and load an original DOCX and its reviewed pin together. Checks SHA-256, byte length, ZIP structure and pinned whole-node tokens. Hosted mode requires baseRevision, requestId and independent source authorization.',
      app: 'Settings → Documents (hosted)', appRoutes: [], subject: 'contract templates',
      revisioned: false, idempotent: true, destructive: false,
      input: {
        properties: {
          templateId: templateIdField,
          pin: { type: 'object', description: 'Reviewed original-contract-pin/v1 field map naming templateSha256, structural counts, and pinned token addresses.' },
          docxBase64: { type: 'string', maxLength: Math.ceil(maxContractTemplateBytes / 3) * 4, description: 'Original DOCX bytes, base64 encoded.' },
          ...hostedWriteFields,
        },
        required: ['templateId', 'pin', 'docxBase64'],
      },
      run: run['documents.load_contract_template'],
    },
    {
      name: 'documents.form_status', tool: 'documents_form_status', access: 'read',
      title: 'Read approved form status',
      description: 'Read custody and verification metadata for the Washington L&I Notice to Customer (F625-030-000). Hosted status includes the custody revision. The original stays private.',
      app: 'Settings → Documents (hosted)', appRoutes: [], subject: 'approved forms',
      revisioned: false, idempotent: true, destructive: false,
      input: { properties: {}, required: [] },
      run: run['documents.form_status'],
    },
    {
      name: 'documents.load_form', tool: 'documents_load_form', access: 'write',
      title: 'Load an approved form original',
      description: 'Verify and load the exact agency PDF against the server registry digest and field definitions. Hosted mode requires baseRevision and requestId. Loading the same current original again changes nothing.',
      app: 'Settings → Documents (hosted)', appRoutes: [], subject: 'approved forms',
      revisioned: false, idempotent: true, destructive: false,
      input: {
        properties: {
          form: formField,
          bytesBase64: { type: 'string', maxLength: Math.ceil(maxApprovedFormBytes / 3) * 4, description: 'Original PDF bytes, base64 encoded.' },
          ...hostedWriteFields,
        },
        required: ['form', 'bytesBase64'],
      },
      run: run['documents.load_form'],
    },
  ];
}

export const approvedSourceRefusals: Record<string, number> = {
  approved_form_unverified: 422, approved_form_save_busy: 423, notice_form_unavailable: 409,
  contract_template_unverified: 422, contract_template_save_busy: 423, contract_template_unavailable: 404,
  approved_source_authorization_required: 403,
  approved_source_unavailable: 503,
  approved_source_damaged: 503,
  approved_source_inventory_full: 409,
};
