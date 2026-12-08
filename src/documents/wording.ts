import { contractFields, contractTextLimit } from '../billing/contract-wording.ts';
import { waiverFields, waiverTextLimit } from '../billing/waiver.ts';
import { unknownWordingField, wordingField } from '../billing/wording-fields.ts';
import type { Actor } from '../jobs/revision.ts';

const waiverSlots = { body: waiverTextLimit, title: 200, citation: 200, note: 2_000 };
const defectNoticeSlots = { body: waiverTextLimit, title: 200, citation: 200 };
export const papers = {
  'waiver.conditional_progress': { title: 'Progress lien waiver', limits: waiverSlots, fields: waiverFields },
  'waiver.conditional_final': { title: 'Final lien waiver', limits: waiverSlots, fields: waiverFields },
  'waiver.unconditional_progress': { title: 'Unconditional progress waiver', limits: waiverSlots, fields: waiverFields },
  'contract.terms': { title: 'Contract terms', limits: { body: contractTextLimit }, fields: contractFields },
  'contract.defect_notice': { title: 'Construction defect notice', limits: defectNoticeSlots, fields: [] },
  'contract.customer_notice': { title: 'Notice to Customer', limits: waiverSlots, fields: contractFields },
  'draw.authorization': { title: 'Draw authorization', limits: { body: 400 }, fields: [] },
  'change_order.authorization': { title: 'Change order authorization', limits: { body: 400 }, fields: [] },
  'proposal.allowance_disclosure': { title: 'Proposal allowance disclosure', limits: { body: 2_000 }, fields: [] },
} as const;

export type PaperId = keyof typeof papers;
export const paperIds = Object.keys(papers) as PaperId[];
export const exclusionsId = 'proposal.exclusions';
export type WordingId = PaperId | typeof exclusionsId;
export type Slot = keyof typeof waiverSlots;
export type Slots = { body: string } & Partial<Record<Exclude<Slot, 'body'>, string>>;
export { sampleWordingNotice } from '../billing/wording-fields.ts';
export const wordingFileLimit = 256 * 1024;

export type WordingPack = {
  schema: 'wording-pack/v1';
  source: string;
  sample?: boolean;
  papers?: Partial<Record<PaperId, Slots>>;
  lists?: { [exclusionsId]: string[] };
};

export type LoadFacts = { sample: boolean; source: string; loadedAt: string; loadedBy: Actor; sha256: string };
export type PaperEntry = LoadFacts & { slots: Slots };
export type ListEntry = LoadFacts & { rows: string[] };
type StatusFacts = { loaded: boolean } & { [Key in keyof LoadFacts]: LoadFacts[Key] | null };
export type PaperStatus = StatusFacts & { filledSlots: Slot[] };
export type ListStatus = StatusFacts & { rowCount: number };
export type WordingStatus = {
  revision: number;
  waiverOnEveryDraw: boolean;
  papers: Record<PaperId, PaperStatus>;
  lists: { [exclusionsId]: ListStatus };
};
export type WordingRead =
  | (PaperEntry & PaperStatus & { paper: PaperId })
  | (ListEntry & ListStatus & { paper: typeof exclusionsId });

export function isPaperId(id: string): id is PaperId {
  return Object.hasOwn(papers, id);
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class WordingPackError extends Error {
  readonly code: string;
  readonly details: Record<string, string | number>;

  constructor(code: string, message: string, details: Record<string, string | number>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function invalid(path: string, reason: string): never {
  throw new WordingPackError('invalid_input', `${path} ${reason}.`, { field: path });
}

export function readWordingPack(value: unknown): WordingPack {
  if (!record(value)) invalid('pack', 'must be an object');
  for (const key of Object.keys(value)) {
    if (!['schema', 'source', 'sample', 'papers', 'lists'].includes(key)) invalid(key, 'is not a wording pack key');
  }
  if (value.schema !== 'wording-pack/v1') invalid('schema', 'must be wording-pack/v1');
  if (typeof value.source !== 'string' || value.source.length > 200 || !value.source.trim()) invalid('source', 'must be 1 to 200 characters of text');
  if (value.sample !== undefined && typeof value.sample !== 'boolean') invalid('sample', 'must be true or false');
  if (value.papers !== undefined && !record(value.papers)) invalid('papers', 'must be an object');
  if (value.lists !== undefined && !record(value.lists)) invalid('lists', 'must be an object');

  const checkedPapers: NonNullable<WordingPack['papers']> = {};
  for (const [id, slots] of Object.entries(value.papers ?? {})) {
    if (!isPaperId(id)) invalid(id, 'is not a paper ID');
    if (!record(slots)) invalid(id, 'must contain named text slots');
    const limits: Partial<Record<Slot, number>> = papers[id].limits;
    if (typeof slots.body !== 'string' || !slots.body.trim()) invalid(`${id}.body`, 'must have text');
    for (const [key, text] of Object.entries(slots)) {
      const path = `${id}.${key}`;
      const limit = Object.hasOwn(limits, key) ? limits[key as Slot]! : undefined;
      if (limit === undefined) invalid(path, 'is not a slot for this paper');
      if (typeof text !== 'string' || text.length > limit) invalid(path, `must be text at most ${limit} characters long`);
      if ((id === 'draw.authorization' || id === 'change_order.authorization' || id === 'proposal.allowance_disclosure') && text.search(wordingField) !== -1) {
        invalid(path, 'cannot contain {field} marks');
      }
      const code = id.startsWith('contract.') ? 'contract_text_invalid' : 'waiver_text_invalid';
      const problem = unknownWordingField(text, papers[id].fields, code);
      if (problem) throw new WordingPackError(code, `${path} does not allow {${problem.field}}.`, { paper: id, slot: key, field: problem.field });
    }
    checkedPapers[id] = slots as Slots;
  }

  let checkedLists: WordingPack['lists'];
  for (const [id, rows] of Object.entries(value.lists ?? {})) {
    if (id !== exclusionsId) invalid(id, 'is not a list ID');
    if (!Array.isArray(rows) || rows.length > 50) invalid(id, 'must be a list of up to 50 rows');
    for (const [index, row] of rows.entries()) {
      const path = `${id} row ${index + 1}`;
      if (typeof row !== 'string' || !row.trim() || row.length > 500) invalid(path, 'must be 1 to 500 characters of text');
      if (row.search(wordingField) !== -1) invalid(path, 'cannot contain {field} marks');
    }
    checkedLists = { [exclusionsId]: rows };
  }
  if (Object.keys(checkedPapers).length === 0 && !checkedLists) invalid('pack', 'must name at least one paper or list');
  return { schema: 'wording-pack/v1', source: value.source, sample: value.sample ?? false, papers: checkedPapers, ...(checkedLists && { lists: checkedLists }) };
}
