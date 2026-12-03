import { exclusionsId, isPaperId, paperIds, readWordingPack, WordingPackError, type WordingId, type WordingRead } from '../src/documents/wording.ts';
import { billingStoreFor } from './billing-store.ts';
import { baseRevisionField, invalid, OperationFailure, requestHash, requestIdField, type FieldSchema, type OperationDefinition, type Workflow } from './catalog.ts';
import { listStatus, loadEntry, paperStatus, wordingStatus } from './documents-store.ts';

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

export const documentsWorkflow: Workflow = {
  name: 'documents', operations: [status, read, load, remove, settings],
  refusals: { wording_not_loaded: 404, waiver_text_invalid: 422, contract_text_invalid: 422, wording_save_busy: 423 },
};
