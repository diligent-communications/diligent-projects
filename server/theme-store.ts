import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WriteMeta } from '../src/jobs/revision.ts';
import { defaultChoice, themeModes, type ThemeMode } from '../src/theme/theme.js';
import { OperationFailure } from './catalog.ts';

type Choice = { mode: ThemeMode; theme: string };
export const themeBackupFiles = { record: 'theme.json' };
type SavedChoice = { revision: number; choice: Choice };
type JournalEntry = SavedChoice & { hash: string };
type HistoryEntry = WriteMeta & { requestId: string; revision: number };
type ThemeDatabase = SavedChoice & {
  schema: 'theme-store/v1';
  requests: Record<string, JournalEntry>;
  history: HistoryEntry[];
};

function load(path: string): ThemeDatabase {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { schema: 'theme-store/v1', revision: 1, choice: defaultChoice, requests: {}, history: [] };
    }
    throw new Error('store_damaged');
  }
  try {
    const data = JSON.parse(text) as ThemeDatabase;
    if (data.schema === 'theme-store/v1' && Number.isSafeInteger(data.revision) && data.revision > 0 &&
      themeModes.includes(data.choice?.mode) && typeof data.choice.theme === 'string' &&
      data.requests && typeof data.requests === 'object' && !Array.isArray(data.requests) && Array.isArray(data.history)) {
      return data;
    }
  } catch {
    // Preserve the existing file if it cannot be read.
  }
  throw new Error('store_damaged');
}

export function createThemeStore(directory: string) {
  const path = join(directory, themeBackupFiles.record);
  return {
    read(): SavedChoice {
      const { revision, choice } = load(path);
      return { revision, choice };
    },
    choose(change: { baseRevision: number; requestId: string; hash: string; mode: ThemeMode; theme?: string }, meta: WriteMeta) {
      const { baseRevision, requestId, hash, mode, theme } = change;
      const data = load(path);
      const earlier = Object.hasOwn(data.requests, requestId) ? data.requests[requestId] : undefined;
      if (earlier) {
        if (earlier.hash !== hash) throw new OperationFailure('request_id_reused', 'This request ID was used for a different change.');
        return { revision: earlier.revision, choice: earlier.choice, requestId, replayed: true };
      }
      if (baseRevision !== data.revision) {
        throw new OperationFailure('stale_base_revision', 'Appearance changed elsewhere. Revert to use the saved choice.', { serverRevision: data.revision });
      }
      const revision = baseRevision + 1;
      const choice = { mode, theme: theme ?? data.choice.theme };
      data.revision = revision;
      data.choice = choice;
      data.requests[requestId] = { revision, choice, hash };
      data.history.push({ ...meta, requestId, revision });
      mkdirSync(directory, { recursive: true });
      const temp = `${path}.tmp`;
      writeFileSync(temp, `${JSON.stringify(data)}\n`);
      renameSync(temp, path);
      return { revision, choice, requestId, replayed: false };
    },
  };
}
