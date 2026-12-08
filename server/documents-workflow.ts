/**
 * Shared Document Wording catalog operations decoupled from `node:fs` via `WordingStorePort`.
 * Used by both local Node (`server/documents-operations.ts`) and Cloudflare Workers (`cloudflare/hosted-operations.ts`)
 * so wording-pack/v1 validation, history, revision checks, idempotent replay, and waiver switch behavior stay identical.
 */
import {
  exclusionsId,
  paperIds,
  readWordingPack,
  WordingPackError,
  type ListEntry,
  type LoadFacts,
  type PaperEntry,
  type Slots,
  type WordingId,
} from '../src/documents/wording.ts';
import { canonicalJson, type Actor } from '../src/jobs/revision.ts';
import {
  baseRevisionField,
  OperationFailure,
  requestHash,
  requestIdField,
  type FieldSchema,
  type OperationDefinition,
} from './catalog.ts';
import { createDocumentsReadOperations } from './hosted-reads.ts';
import { hashBytes, type JobStore } from './job-store-types.ts';
import type { WordingContents, WordingStorePort } from './runtime-ports.ts';

export const documentsWordingRefusals: Record<string, number> = {
  wording_not_loaded: 404,
  waiver_text_invalid: 422,
  contract_text_invalid: 422,
  wording_save_busy: 423,
};

/** Build a verified wording-store/v1 entry with canonical SHA-256 provenance. */
export function loadWordingEntry<T extends { slots: Slots } | { rows: string[] }>(
  content: T,
  source: string,
  sample: boolean,
  loadedAt: string,
  loadedBy: Actor,
): T & LoadFacts {
  const payload = canonicalJson('slots' in content ? content.slots : content.rows);
  const sha256 = hashBytes(new TextEncoder().encode(payload));
  return { ...content, source, sample, loadedAt, loadedBy, sha256 };
}

function missingWording(id: WordingId): never {
  throw new OperationFailure('wording_not_loaded', `Wording for ${id} is not loaded.`, { paper: id });
}

export type DocumentsWordingWorkflowPorts = {
  wordingFor: (store: JobStore) => WordingStorePort;
};

/**
 * Build the 5 shared Document Wording operations (`documents.wording_status`, `documents.read_wording`,
 * `documents.load_wording`, `documents.remove_wording`, `documents.update_settings`) over a `WordingStorePort`.
 */
export function createDocumentsWordingOperations(ports: DocumentsWordingWorkflowPorts): readonly OperationDefinition[] {
  const paper: FieldSchema = { type: 'string', enum: [...paperIds, exclusionsId], description: 'Paper or list ID.' };
  const revision = baseRevisionField('Documents revision from documents.wording_status.');

  const [status, read] = createDocumentsReadOperations({
    readWording: (store, at) => ports.wordingFor(store).read(at),
  });

  type WordingChange = (contents: WordingContents) => Partial<Record<WordingId, PaperEntry | ListEntry>>;

  function writeOp(
    suffix: string,
    title: string,
    description: string,
    app: string,
    properties: Record<string, FieldSchema>,
    run: (input: Record<string, unknown>, actor: Actor, at: string) => WordingChange,
    destructive = false,
  ): OperationDefinition {
    const inputs = { baseRevision: revision, requestId: requestIdField, ...properties };
    return {
      name: `documents.${suffix}`,
      tool: `documents_${suffix}`,
      access: 'write',
      title,
      description,
      app: `Settings: ${app}`,
      appRoutes: [],
      subject: 'document wording status',
      revisioned: true,
      idempotent: true,
      destructive,
      input: { properties: inputs, required: Object.keys(inputs) },
      run(context, input) {
        const name = `documents.${suffix}`;
        const at = context.now();
        const request = {
          operation: name,
          at,
          actor: context.actor,
          requestId: input.requestId as string,
          baseRevision: input.baseRevision as number,
          hash: requestHash(name, input, context.actor),
        };
        return ports.wordingFor(context.store).write(request, run(input, context.actor, at));
      },
    };
  }

  const load = writeOp(
    'load_wording',
    'Load a wording pack',
    'Load or replace the papers and lists named in a wording-pack/v1 pack. Non-sample conditional waiver wording enables waivers on every Draw.',
    'Documents: Load or Save',
    { pack: { type: 'object', description: 'Wording pack with schema, source, optional sample, and at least one paper or list.' } },
    (input, actor, at) => (database) => {
      let pack;
      try {
        pack = readWordingPack(input.pack);
      } catch (error) {
        if (error instanceof WordingPackError) throw new OperationFailure(error.code, error.message, error.details);
        throw error;
      }
      const sample = pack.sample ?? false;
      const previous: Partial<Record<WordingId, PaperEntry | ListEntry>> = {};
      for (const id of paperIds) {
        const slots = pack.papers?.[id];
        if (!slots) continue;
        const earlier = database.papers[id];
        if (earlier) previous[id] = earlier;
        database.papers[id] = loadWordingEntry({ slots }, pack.source, sample, at, actor);
        if ((id === 'waiver.conditional_progress' || id === 'waiver.conditional_final') && !sample) database.waiverOnEveryDraw = true;
      }
      const rows = pack.lists?.[exclusionsId];
      if (rows) {
        const earlier = database.lists[exclusionsId];
        if (earlier) previous[exclusionsId] = earlier;
        database.lists[exclusionsId] = loadWordingEntry({ rows }, pack.source, sample, at, actor);
      }
      return previous;
    },
  );

  const remove = writeOp(
    'remove_wording',
    'Remove wording',
    'Remove a loaded paper or list. Earlier wording remains in history.',
    'Documents: Remove',
    { paper },
    (input) => (database) => {
      const id = input.paper as WordingId;
      if (id === exclusionsId) {
        const entry = database.lists[id];
        if (!entry) missingWording(id);
        delete database.lists[id];
        return { [id]: entry };
      }
      const entry = database.papers[id];
      if (!entry) missingWording(id);
      delete database.papers[id];
      return { [id]: entry };
    },
    true,
  );

  const settings = writeOp(
    'update_settings',
    'Update document settings',
    'Set whether every issued Draw requires its conditional waiver.',
    'Lien waiver on every Draw',
    { waiverOnEveryDraw: { type: 'boolean', description: 'Require the progress or final waiver when issuing a Draw.' } },
    (input) => (database) => {
      database.waiverOnEveryDraw = input.waiverOnEveryDraw as boolean;
      return {};
    },
  );

  return [status, read, load, remove, settings];
}
