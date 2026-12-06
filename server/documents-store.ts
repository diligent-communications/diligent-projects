import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BillingSettings } from '../src/billing/model.ts';
import { exclusionsId, paperIds, type ListEntry, type LoadFacts, type PaperEntry, type PaperId, type Slot, type Slots, type WordingId, type WordingStatus } from '../src/documents/wording.ts';
import { canonicalJson, type Actor } from '../src/jobs/revision.ts';
import { OperationFailure } from './catalog.ts';
import { stageWordingDatabase } from './jobs-stage.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

type Contents = {
  papers: Partial<Record<PaperId, PaperEntry>>;
  lists: { [exclusionsId]?: ListEntry };
  waiverOnEveryDraw: boolean;
};
type WriteEntry = { requestId: string; operation: string; actor: Actor; at: string; revision: number };
type WriteResult = { history: WriteEntry; data: WordingStatus & { waiverEnabled: boolean } };
type WordingHistory = WriteEntry & { previous: Partial<Record<WordingId, PaperEntry | ListEntry>> };
type Database = Contents & {
  schema: 'wording-store/v1';
  revision: number;
  requests: Record<string, { hash: string; result: WriteResult }>;
  history: WordingHistory[];
};

type Request = Omit<WriteEntry, 'revision'> & { hash: string; baseRevision: number };
export const wordingBackupFiles = { record: 'wording.json' };
export type WordingStore = ReturnType<typeof createWordingStore>;

export function loadEntry<T extends { slots: Slots } | { rows: string[] }>(
  content: T, source: string, sample: boolean, loadedAt: string, loadedBy: Actor,
): T & LoadFacts {
  const sha256 = createHash('sha256').update(canonicalJson('slots' in content ? content.slots : content.rows)).digest('hex');
  return { ...content, source, sample, loadedAt, loadedBy, sha256 };
}

function statusFacts(entry?: LoadFacts) {
  return {
    loaded: entry !== undefined, sample: entry?.sample ?? null, source: entry?.source ?? null,
    loadedAt: entry?.loadedAt ?? null, loadedBy: entry?.loadedBy ?? null, sha256: entry?.sha256 ?? null,
  };
}

export function paperStatus(entry?: PaperEntry) {
  const filledSlots = entry ? (Object.keys(entry.slots) as Slot[]).filter((slot) => entry.slots[slot]?.trim()) : [];
  return { ...statusFacts(entry), filledSlots };
}

export function listStatus(entry?: ListEntry) {
  return { ...statusFacts(entry), rowCount: entry?.rows.length ?? 0 };
}

export function wordingStatus(database: Database): WordingStatus {
  return {
    revision: database.revision,
    waiverOnEveryDraw: database.waiverOnEveryDraw,
    papers: Object.fromEntries(paperIds.map((id) => [id, paperStatus(database.papers[id])])) as WordingStatus['papers'],
    lists: { [exclusionsId]: listStatus(database.lists[exclusionsId]) },
  };
}

export function createWordingStore(directory: string, legacySettings: () => Pick<BillingSettings, 'waivers' | 'contract'>) {
  const path = join(directory, wordingBackupFiles.record);
  /**
   * Write this save's own stage, owned by a record (see jobs-stage), then replace wording.json through the shared bounded
   * retry. A stage-write error, and any rename error that `held` does not map, propagates unchanged. `held` sees only a
   * sharing-class error from the final rename, which the shared retry rethrows after its last attempt. A refused stage
   * is removed at once when Windows allows it; otherwise it stays with its record for the listener's passes.
   */
  function save(database: Database, held?: (error: unknown) => unknown) {
    const stage = stageWordingDatabase(directory, `${JSON.stringify(database)}\n`);
    try {
      renameStoreFile(stage.path, path);
    } catch (error) {
      stage.release();
      throw held && isSharingError(error) ? held(error) : error;
    }
    stage.published();
  }

  /** The stored database, or the one wording.json would be set up as from legacy Settings. Writes nothing. */
  function load(at: string): { database: Database; stored: boolean } {
    if (existsSync(path)) {
      let database: Database;
      try {
        database = JSON.parse(readFileSync(path, 'utf8')) as Database;
      } catch {
        throw new Error('store_damaged');
      }
      if (database?.schema !== 'wording-store/v1' || !Number.isSafeInteger(database.revision) ||
          !database.papers || !database.lists || !database.requests || !Array.isArray(database.history) ||
          typeof database.waiverOnEveryDraw !== 'boolean') throw new Error('store_damaged');
      return { database, stored: true };
    }

    const { waivers, contract } = legacySettings();
    const papers: Contents['papers'] = {};
    const actor = { kind: 'person', label: 'Legacy Settings' } as const;
    const legacy: [PaperId, string][] = [
      ['waiver.conditional_progress', waivers.progressText],
      ['waiver.conditional_final', waivers.finalText],
      ['contract.terms', contract.text],
    ];
    for (const [id, body] of legacy) {
      if (body.trim()) papers[id] = loadEntry({ slots: { body } }, 'Typed in Settings', false, at, actor);
    }
    const history: WordingHistory[] = Object.keys(papers).length ? [
      { requestId: 'legacy-settings', revision: 1, operation: 'documents.import_legacy', actor, at, previous: {} },
    ] : [];
    const database: Database = {
      schema: 'wording-store/v1', revision: 1, papers, lists: {}, requests: {}, history,
      waiverOnEveryDraw: Boolean(papers['waiver.conditional_progress'] || papers['waiver.conditional_final']),
    };
    return { database, stored: false };
  }

  function read(at: string): Database {
    const { database, stored } = load(at);
    if (stored) return database;
    // Setting up the missing wording.json: only its final rename, held by Windows past the shared retry's last attempt,
    // becomes the named refusal. wording.json was not created and this stage stays with its record for the listener's
    // passes, so the next read sets it up under a new stage. The rename error stays as the cause; the answer names no path.
    save(database, (error) => Object.assign(new OperationFailure('wording_save_busy',
      'The document wording file could not be set up because Windows is still using it. Try again shortly.'),
    { cause: error }));
    return database;
  }

  return {
    read,
    /** The same wording as `read`, without ever setting up wording.json: a reader that must write nothing uses this. */
    peek: (at: string): Database => load(at).database,
    write(request: Request, change: (contents: Contents) => Partial<Record<WordingId, PaperEntry | ListEntry>>) {
      const database = read(request.at);
      const earlier = Object.hasOwn(database.requests, request.requestId) ? database.requests[request.requestId] : undefined;
      if (earlier) {
        if (earlier.hash !== request.hash) throw new OperationFailure('request_id_reused', 'This requestId was already used for a different request. Nothing was saved.');
        return { status: 'accepted' as const, replayed: true, requestId: request.requestId, revision: earlier.result.history.revision, ...earlier.result };
      }
      if (request.baseRevision !== database.revision) {
        throw new OperationFailure('stale_base_revision', 'Document wording changed. Reload it before saving.', { serverRevision: database.revision });
      }
      const enabled = database.waiverOnEveryDraw;
      const previous = change(database);
      database.revision += 1;
      const history = { requestId: request.requestId, operation: request.operation, actor: request.actor, at: request.at, revision: database.revision };
      const result = { history, data: { ...wordingStatus(database), waiverEnabled: !enabled && database.waiverOnEveryDraw && request.operation === 'documents.load_wording' } };
      database.history.push({ ...history, previous });
      database.requests[request.requestId] = { hash: request.hash, result };
      // Only the final rename, held by Windows past the shared retry's last attempt, becomes the refusal. Nothing was
      // committed and no receipt was recorded, and the next save stages under its own name even while this stage is held,
      // so the same request can be sent again. The rename error stays on the server as the cause; the answer names no path.
      save(database, (error) => Object.assign(new OperationFailure('wording_save_busy',
        'The document wording change was not saved because Windows is still using the wording file. Nothing changed. Send the same change again shortly.'),
      { cause: error }));
      return { status: 'accepted' as const, replayed: false, requestId: request.requestId, revision: database.revision, ...result };
    },
  };
}
