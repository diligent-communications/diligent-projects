import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WriteMeta } from '../src/jobs/revision.ts';
import { themePresets } from '../src/theme/presets.js';
import { defaultChoice, inspectTheme, themeModes, validateTheme,
  type SavedTheme, type ThemeInspection, type ThemeList, type ThemeMode } from '../src/theme/theme.js';
import { themeValues } from '../src/theme/values.js';
import { OperationFailure } from './catalog.ts';
import { stageThemeDatabase } from './jobs-stage.ts';
import { isSharingError, renameStoreFile } from './rename-store-file.ts';

type Choice = { mode: ThemeMode; theme: string };
export const themeBackupFiles = { record: 'theme.json' };
type SavedChoice = { revision: number; choice: Choice };
type WriteResult = SavedChoice & { chosenTheme?: SavedTheme } & Partial<{ theme: SavedTheme } & ThemeInspection>;
type JournalEntry = WriteResult & { hash: string };
type HistoryEntry = WriteMeta & { requestId: string; revision: number };
type ThemeDatabase = SavedChoice & {
  schema: 'theme-store/v1';
  customThemes: SavedTheme[];
  requests: Record<string, JournalEntry>;
  history: HistoryEntry[];
};
type Write = { baseRevision: number; requestId: string; hash: string };
const starters = themePresets.map(({ id, name, source }) => ({ id, name, source, kind: 'starter' as const }));
const customLimit = 50;

function load(path: string): ThemeDatabase {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { schema: 'theme-store/v1', revision: 1, choice: defaultChoice, customThemes: [], requests: {}, history: [] };
    }
    throw new Error('store_damaged');
  }
  try {
    const data = JSON.parse(text) as ThemeDatabase;
    if (data.schema === 'theme-store/v1' && Number.isSafeInteger(data.revision) && data.revision > 0 &&
      themeModes.includes(data.choice?.mode) && typeof data.choice.theme === 'string' &&
      data.requests && typeof data.requests === 'object' && !Array.isArray(data.requests) && Array.isArray(data.history) &&
      (!Object.hasOwn(data, 'customThemes') || Array.isArray(data.customThemes))) {
      return { ...data, customThemes: data.customThemes ?? [] };
    }
  } catch {
    // Preserve the existing file if it cannot be read.
  }
  throw new Error('store_damaged');
}

function customIndex(data: ThemeDatabase, id: string) {
  return data.customThemes.findIndex((theme) => theme.id === id);
}

function unknownTheme(): never {
  throw new OperationFailure('unknown_theme', 'That theme is unavailable. Read theme.list for the available themes.');
}

function editableIndex(data: ThemeDatabase, id: string) {
  if (starters.some((theme) => theme.id === id)) {
    throw new OperationFailure('starter_read_only', 'Starter themes are read-only.');
  }
  const index = customIndex(data, id);
  if (index < 0) unknownTheme();
  return index;
}

export function createThemeStore(directory: string) {
  const path = join(directory, themeBackupFiles.record);
  function write({ baseRevision, requestId, hash }: Write, meta: WriteMeta, change: (data: ThemeDatabase) => Omit<WriteResult, 'revision'>) {
    const data = load(path);
    const earlier = Object.hasOwn(data.requests, requestId) ? data.requests[requestId] : undefined;
    if (earlier) {
      const { hash: priorHash, ...result } = earlier;
      if (priorHash !== hash) throw new OperationFailure('request_id_reused', 'This request ID was used for a different change.');
      return { ...result, requestId, replayed: true };
    }
    if (baseRevision !== data.revision) {
      throw new OperationFailure('stale_base_revision', 'Appearance changed elsewhere. Revert to use the saved choice.', { serverRevision: data.revision });
    }
    const result = { ...change(data), revision: baseRevision + 1 };
    data.revision = result.revision;
    data.choice = result.choice;
    Object.defineProperty(data.requests, requestId, { value: { ...result, hash }, enumerable: true });
    data.history.push({ ...meta, requestId, revision: result.revision });
    mkdirSync(directory, { recursive: true });
    // This save's own stage, owned by a record (see jobs-stage): never an earlier or unrecognized temp file.
    const stage = stageThemeDatabase(directory, `${JSON.stringify(data)}\n`);
    try {
      renameStoreFile(stage.path, path);
    } catch (error) {
      // Remove this save's stage while Windows allows it; a stage it still holds stays with its record for the
      // listener's startup and idle passes.
      stage.release();
      // The shared retry rethrows a sharing-class error only after its last attempt: Windows still holds theme.json.
      // Nothing was committed and no receipt was recorded, and the next save stages under its own name even while this
      // stage is held, so the same request can be sent again. The rename error stays on the server as the cause; the
      // answer names no path.
      if (isSharingError(error)) {
        throw Object.assign(new OperationFailure('theme_save_busy',
          'The appearance change was not saved because Windows is still using the appearance file. Nothing changed. Try the same change again shortly.'),
        { cause: error });
      }
      throw error;
    }
    stage.published();
    return { ...result, requestId, replayed: false };
  }
  return {
    list(): ThemeList {
      const { revision, choice, customThemes } = load(path);
      const chosenTheme = customThemes.find(({ id }) => id === choice.theme);
      return { revision, choice, themes: [
        ...starters,
        ...customThemes.map(({ id, name, startedFrom, light, dark }) => ({
          id, name, kind: 'custom' as const, ...(startedFrom === undefined ? {} : { startedFrom }),
          seeds: { light: light.seeds, dark: dark.seeds },
        })),
      ], ...(chosenTheme ? { chosenTheme } : {}) };
    },
    get(id: string) {
      const { revision, customThemes } = load(path);
      const starter = themePresets.find((theme) => theme.id === id);
      if (starter) {
        const { name, light, dark } = starter;
        const theme = { kind: 'diligent.theme', schema: 1, id, name, startedFrom: id, light, dark } as const;
        return { revision, kind: 'starter', theme, ...inspectTheme(theme, themeValues) };
      }
      const theme = customThemes.find((entry) => entry.id === id);
      if (!theme) unknownTheme();
      return { revision, kind: 'custom', theme, ...inspectTheme(theme, themeValues) };
    },
    choose(change: Write & { mode: ThemeMode; theme?: string }, meta: WriteMeta) {
      return write(change, meta, (data) => {
        const id = change.theme ?? data.choice.theme;
        const chosenTheme = data.customThemes.find((entry) => entry.id === id);
        if (change.theme !== undefined && !chosenTheme && !starters.some((starter) => starter.id === id)) unknownTheme();
        return { choice: { mode: change.mode, theme: id }, ...(chosenTheme ? { chosenTheme } : {}) };
      });
    },
    save(change: Write & { theme: Record<string, unknown> }, meta: WriteMeta) {
      return write(change, meta, (data) => {
        const suppliedId = change.theme.id;
        const index = typeof suppliedId === 'string' ? editableIndex(data, suppliedId) : undefined;
        const validated = validateTheme(change.theme, { values: themeValues, presets: themePresets });
        if (!validated.ok) throw new OperationFailure(validated.code, validated.message, validated.details);
        const { theme, colours, warnings } = validated;
        let id = theme.id;
        if (id === undefined) {
          if (data.customThemes.length >= customLimit) {
            throw new OperationFailure('theme_limit', 'An install can keep up to 50 custom themes.');
          }
          do { id = 'theme_' + randomBytes(6).toString('hex'); } while (customIndex(data, id) >= 0);
          data.customThemes.push({ ...theme, id });
        } else {
          data.customThemes[index!] = { ...theme, id };
        }
        return { choice: data.choice, theme: { ...theme, id }, colours, warnings };
      });
    },
    remove(change: Write & { id: string }, meta: WriteMeta) {
      return write(change, meta, (data) => {
        data.customThemes.splice(editableIndex(data, change.id), 1);
        const choice = data.choice.theme === change.id ? { ...data.choice, theme: defaultChoice.theme } : data.choice;
        return { choice };
      });
    },
  };
}
