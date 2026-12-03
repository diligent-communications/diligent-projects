import type { EstimateDraft } from './model.ts';

export type ProposalRow = { id: string; text: string };
export type ProposalCostRow = ProposalRow & { costCents: number | null };

export type EstimateProposal = {
  overview?: string;
  specifications: ProposalRow[];
  ownerPaid: ProposalCostRow[];
  exclusions: ProposalCostRow[];
  /**
   * What the customer supplies, outside the contractor charge. Text only: charged installation stays a priced estimate
   * line. Absent on proposals saved before the list existed, so an older client's whole-draft save that leaves it out
   * keeps the saved rows; an empty list is a deliberate clear.
   */
  customerFurnished?: ProposalRow[];
  ownerObligations: ProposalRow[];
  scheduleTemplateId: string | null;
  planDocumentIds: string[];
};

export const proposalListFields = {
  specifications: 'specifications',
  owner_paid: 'ownerPaid',
  exclusions: 'exclusions',
  customer_furnished: 'customerFurnished',
  owner_obligations: 'ownerObligations',
} as const;
export type ProposalList = keyof typeof proposalListFields;

export const proposalRowIdPattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$';
const rowIdExpression = new RegExp(proposalRowIdPattern);
export const maxProposalTextLength = 500;
export const maxProposalDetailLength = 2000;
const maxProposalRows = 50;

export class ProposalInputError extends Error {
  readonly code: 'invalid_input' | 'proposal_row_limit' | 'unknown_row' | 'unknown_document';

  constructor(code: ProposalInputError['code'], message: string) {
    super(message);
    this.name = 'ProposalInputError';
    this.code = code;
  }
}

/** A new proposal starts with every list known, so its Customer to furnish list is a known empty list. */
export function proposalContent(draft: EstimateDraft): EstimateProposal {
  return draft.proposal ?? {
    specifications: [],
    ownerPaid: [],
    exclusions: [],
    customerFurnished: [],
    ownerObligations: [],
    scheduleTemplateId: null,
    planDocumentIds: [],
  };
}

/**
 * Fill an absent Customer to furnish list with the rows saved at the same revision. A list the draft already has is
 * kept as it is, so an edit or a deliberate clear is never replaced by the saved rows.
 */
export function withSavedCustomerFurnished(draft: EstimateDraft, rows: readonly ProposalRow[]): EstimateDraft {
  if (!draft.proposal || Object.hasOwn(draft.proposal, 'customerFurnished')) return draft;
  return { ...draft, proposal: { ...draft.proposal, customerFurnished: rows.map(({ id, text }) => ({ id, text })) } };
}

/** The saved rows of one list; a list missing from an older proposal reads as empty. */
export function proposalRows(proposal: EstimateProposal, list: ProposalList): Array<ProposalRow | ProposalCostRow> {
  return proposal[proposalListFields[list]] ?? [];
}

export function proposalDetailProblem(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maxProposalDetailLength
    ? null : `Enter text of 1 to ${maxProposalDetailLength} characters, or clear the field.`;
}

export function setProposalOverview(draft: EstimateDraft, value: string | null): EstimateDraft {
  const overview = value?.trim();
  if (overview) {
    const problem = proposalDetailProblem(overview);
    if (problem) throw new ProposalInputError('invalid_input', problem);
    return { ...draft, proposal: { ...proposalContent(draft), overview } };
  }
  if (!draft.proposal?.overview) return draft;
  const { overview: _overview, ...proposal } = draft.proposal;
  return { ...draft, proposal };
}

function hasCost(list: ProposalList) {
  return list === 'owner_paid' || list === 'exclusions';
}

function rowTextProblem(id: unknown, text: unknown) {
  if (typeof id !== 'string' || !rowIdExpression.test(id)) return 'Each proposal row needs a valid ID.';
  if (typeof text !== 'string' || text.trim() === '' || text.length > maxProposalTextLength) {
    return `Enter proposal text of 1 to ${maxProposalTextLength} characters.`;
  }
  return null;
}

function validCost(costCents: unknown) {
  return costCents === null || (typeof costCents === 'number' && Number.isSafeInteger(costCents) && costCents >= 0);
}

const costProblem = 'Proposal cost must be whole cents of 0 or more, or null when unknown.';

export function putProposalRow(draft: EstimateDraft, list: ProposalList, id: string, text: string, costCents?: number | null): EstimateDraft {
  const problem = rowTextProblem(id, text);
  if (problem) throw new ProposalInputError('invalid_input', problem);
  if (costCents !== undefined) {
    if (!hasCost(list)) throw new ProposalInputError('invalid_input', 'Only owner-paid costs and exclusions take an amount.');
    if (!validCost(costCents)) throw new ProposalInputError('invalid_input', costProblem);
  }
  const proposal = proposalContent(draft);
  const field = proposalListFields[list];
  const rows = [...proposalRows(proposal, list)];
  const index = rows.findIndex((row) => row.id === id);
  const row = hasCost(list) ? { id, text, costCents: costCents ?? null } : { id, text };
  if (index >= 0) rows[index] = row;
  else {
    if (rows.length >= maxProposalRows) throw new ProposalInputError('proposal_row_limit', `Each proposal list holds at most ${maxProposalRows} rows.`);
    rows.push(row);
  }
  return { ...draft, proposal: { ...proposal, [field]: rows } };
}

export function removeProposalRow(draft: EstimateDraft, list: ProposalList, id: string): EstimateDraft {
  const proposal = proposalContent(draft);
  const field = proposalListFields[list];
  const saved = proposalRows(proposal, list);
  const rows = saved.filter((row) => row.id !== id);
  if (rows.length === saved.length) throw new ProposalInputError('unknown_row', `No row ${id} is in this proposal list.`);
  return { ...draft, proposal: { ...proposal, [field]: rows } };
}

export function setProposalScheduleTemplate(draft: EstimateDraft, scheduleTemplateId: string | null): EstimateDraft {
  return { ...draft, proposal: { ...proposalContent(draft), scheduleTemplateId } };
}

export function setProposalPlans(draft: EstimateDraft, documentIds: string[], availableIds: ReadonlySet<string>): EstimateDraft {
  const problem = planIdsProblem(documentIds);
  if (problem) throw new ProposalInputError('invalid_input', problem);
  const unknown = documentIds.find((id) => !availableIds.has(id));
  if (unknown !== undefined) throw new ProposalInputError('unknown_document', `Document ${unknown} is not on this job.`);
  return { ...draft, proposal: { ...proposalContent(draft), planDocumentIds: [...documentIds] } };
}

export function removeProposalPlan(draft: EstimateDraft | null, documentId: string): EstimateDraft | null {
  const proposal = draft?.proposal;
  if (!draft || !proposal?.planDocumentIds.includes(documentId)) return draft;
  return { ...draft, proposal: { ...proposal, planDocumentIds: proposal.planDocumentIds.filter((id) => id !== documentId) } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function planIdsProblem(value: unknown): string | null {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || id === '')) return 'Plan document IDs must be a list of IDs.';
  if (new Set(value).size !== value.length) return 'Each plan document may be listed once.';
  return null;
}

/** Validate the stored shape, independently of the available templates and documents. */
export function proposalShapeProblem(value: unknown): string | null {
  const lists = Object.keys(proposalListFields) as ProposalList[];
  const fields = [...Object.values(proposalListFields), 'scheduleTemplateId', 'planDocumentIds', 'overview'];
  if (!isRecord(value) || Object.keys(value).some((field) => !fields.includes(field))) return 'Proposal must contain only proposal fields.';
  if (Object.hasOwn(value, 'overview')) {
    const problem = proposalDetailProblem(value.overview);
    if (problem) return `Overview: ${problem}`;
  }
  for (const list of lists) {
    const field = proposalListFields[list];
    if (field === 'customerFurnished' && !Object.hasOwn(value, field)) continue;
    const rows = value[field];
    if (!Array.isArray(rows) || rows.length > maxProposalRows) return `${field} must be a list of at most ${maxProposalRows} rows.`;
    const allowed = hasCost(list) ? ['id', 'text', 'costCents'] : ['id', 'text'];
    const ids = new Set<unknown>();
    for (const row of rows) {
      if (!isRecord(row) || Object.keys(row).some((key) => !allowed.includes(key))) return `${field} has a row with invalid fields.`;
      const problem = rowTextProblem(row.id, row.text);
      if (problem) return problem;
      if (ids.has(row.id)) return `${field} lists row ${String(row.id)} twice.`;
      ids.add(row.id);
      if (hasCost(list) && !validCost(row.costCents)) return costProblem;
    }
  }
  if (value.scheduleTemplateId !== null && typeof value.scheduleTemplateId !== 'string') return 'Schedule template ID must be a string or null.';
  return planIdsProblem(value.planDocumentIds);
}
