import { themePresets } from './presets.js';
import { readThemeFile, themeFileError } from './theme-file.ts';
import { applyMode, applyValues, customThemeId, defaultChoice, deviceScheme, readTheme, resolvePalette, themeForm, themeKey, watchDevice, writeTheme,
  type SavedTheme, type ThemeChoice, type ThemeFile, type ThemeInspection, type ThemeList, type ThemeMode, type ThemeNotice, type ThemeForm, type ThemeValues } from './theme.js';

type InstalledChoice = Pick<ThemeList, 'revision' | 'choice' | 'chosenTheme'>;
type ThemeResults = {
  list: ThemeList;
  choose: InstalledChoice;
  get: { revision: number; kind: 'starter' | 'custom'; theme: SavedTheme } & ThemeInspection;
  save: { revision: number; theme: SavedTheme } & ThemeInspection;
  remove: Pick<InstalledChoice, 'revision' | 'choice'>;
};
type ThemeAnswer<T> = { ok: true; result: T } | { ok: false; error: Parameters<typeof themeFileError>[1] };
type SaveTarget = { row: 'mode' } | { row: 'theme'; id: string };
type CustomThemeOption = Extract<ThemeList['themes'][number], { kind: 'custom' }>;
export type AppearanceState = {
  choice: ThemeChoice;
  customThemes: CustomThemeOption[];
  canChoose: boolean;
  feedback: 'idle' | 'saving' | 'saved';
  target?: SaveTarget;
  error?: string;
  importStatus?: { kind: 'saving' } | { kind: 'saved'; warnings: ThemeNotice[] } | { kind: 'refused'; message: string };
};

const palettes = new Map(themePresets.map((preset) => [preset.id, preset]));

function supportedCopy(choice: ThemeChoice | null): ThemeChoice {
  if (!choice) return defaultChoice;
  if (choice.theme !== defaultChoice.theme &&
      (palettes.has(choice.theme) || (customThemeId.test(choice.theme) && choice.light && choice.dark))) return choice;
  return { mode: choice.mode, theme: defaultChoice.theme };
}

function resolveChoice({ mode, theme }: InstalledChoice['choice'], chosenTheme?: SavedTheme): ThemeChoice {
  const palette = chosenTheme?.id === theme ? chosenTheme : palettes.get(theme);
  if (!palette || theme === defaultChoice.theme) return { mode, theme: defaultChoice.theme };
  return { mode, theme, light: resolvePalette(palette.light, 'light'), dark: resolvePalette(palette.dark, 'dark') };
}

export function createAppearance(browser: Window, storage: Pick<Storage, 'getItem' | 'setItem'> | null) {
  const device = browser.matchMedia(deviceScheme);
  let recovering = new URLSearchParams(browser.location.search).get('theme') === 'default';
  const cached = recovering ? null : readTheme(storage);
  let confirmed = supportedCopy(cached);
  let installed: InstalledChoice | undefined;
  let readNumber = 0;
  let preview: { form: ThemeForm; values: ThemeValues } | undefined;
  let state: AppearanceState = { choice: confirmed, customThemes: [], canChoose: false, feedback: 'idle' };
  const listeners = new Set<() => void>();

  function paint(choice: ThemeChoice) {
    applyMode(browser.document, preview?.form ?? choice.mode);
    applyValues(browser.document, preview?.values ?? choice[themeForm(choice.mode, device)]);
  }

  function paintPreview(next?: typeof preview) {
    preview = next;
    paint(state.choice);
  }

  function show(next: AppearanceState) {
    state = next;
    paint(next.choice);
    for (const listener of listeners) listener();
  }

  async function call<Name extends keyof ThemeResults>(name: Name, input: Record<string, unknown>): Promise<ThemeAnswer<ThemeResults[Name]>> {
    try {
      const response = await browser.fetch(`/api/operations/theme.${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input, actor: { kind: 'person' } }),
        signal: AbortSignal.timeout(10_000),
      });
      const answer = await response.json() as ThemeAnswer<ThemeResults[Name]>;
      if (answer?.ok === true || answer?.ok === false) return answer;
    } catch {
      // Offline or the API did not confirm this request.
    }
    return { ok: false, error: { message: 'The local API did not answer. No change was confirmed.' } };
  }

  async function refresh(clearError = false) {
    if (installed && !state.canChoose) return;
    const read = ++readNumber;
    const answer = await call('list', {});
    if (read !== readNumber) return;
    if (!answer.ok) {
      if (!installed || clearError) show({ ...state, error: answer.error.message });
      return;
    }
    installed = answer.result;
    if (!recovering) {
      const choice = resolveChoice(installed.choice, installed.chosenTheme);
      if (JSON.stringify(choice) !== JSON.stringify(confirmed) || !cached && read === 1) writeTheme(storage, choice);
      confirmed = choice;
    }
    const customThemes = answer.result.themes?.filter((theme) => theme.kind === 'custom') ?? [];
    show({ ...state, choice: confirmed, customThemes, canChoose: true, error: clearError ? undefined : state.error });
  }

  async function choose(mode: ThemeMode, theme?: string) {
    const themeId = theme ?? confirmed.theme;
    if (!installed || !state.canChoose ||
      (!recovering && confirmed.mode === mode && confirmed.theme === themeId)) return;
    const target: SaveTarget = theme === undefined ? { row: 'mode' } : { row: 'theme', id: theme };
    readNumber++;
    const choice = customThemeId.test(themeId)
      ? { ...confirmed, theme: themeId, mode }
      : resolveChoice({ theme: themeId, mode });
    show({ ...state, choice, canChoose: false, feedback: 'saving', target, error: undefined });
    const answer = await call('choose', { mode, theme, baseRevision: installed.revision, requestId: browser.crypto.randomUUID() });
    if (!answer.ok) {
      show({ ...state, choice: confirmed, canChoose: true, feedback: 'idle', target, error: answer.error.message });
      return;
    }
    installed = answer.result;
    confirmed = resolveChoice(installed.choice, installed.chosenTheme);
    recovering = false;
    writeTheme(storage, confirmed);
    show({ ...state, choice: confirmed, canChoose: true, feedback: 'saved', target });
  }

  async function importTheme(file: File) {
    if (!installed || !state.canChoose) return;
    readNumber++;
    show({ ...state, canChoose: false, importStatus: { kind: 'saving' } });
    const names = [...themePresets, ...state.customThemes].map(({ name }) => name);
    const parsed = await readThemeFile(file, names);
    if (!parsed.ok) {
      show({ ...state, canChoose: true, importStatus: { kind: 'refused', message: parsed.message } });
      return;
    }
    const answer = await call('save', { theme: parsed.theme, baseRevision: installed.revision, requestId: browser.crypto.randomUUID() });
    if (!answer.ok) {
      show({ ...state, canChoose: true, importStatus: { kind: 'refused', message: themeFileError(file.name, answer.error) } });
      await refresh();
      return;
    }
    const { revision, theme: { id, name, startedFrom, light, dark }, warnings } = answer.result;
    installed = { ...installed, revision };
    const option: CustomThemeOption = { id, name, kind: 'custom', startedFrom, seeds: { light: light.seeds, dark: dark.seeds } };
    show({ ...state, customThemes: [...state.customThemes, option], canChoose: true, importStatus: { kind: 'saved', warnings } });
  }

  async function editTheme<Name extends 'save' | 'remove'>(name: Name, input: Record<string, unknown>, baseRevision?: number):
    Promise<ThemeAnswer<ThemeResults[Name]>> {
    if (!installed || !state.canChoose) {
      return { ok: false, error: { message: 'Appearance is busy or unavailable. Try again.' } } as const;
    }
    readNumber++;
    show({ ...state, canChoose: false });
    const answer = await call(name, { ...input, baseRevision: baseRevision ?? installed.revision, requestId: browser.crypto.randomUUID() });
    if (answer.ok) {
      const result = answer.result;
      let customThemes = state.customThemes;
      if ('theme' in result) {
        const { id, name, startedFrom, light, dark } = result.theme;
        const option: CustomThemeOption = { id, name, kind: 'custom', startedFrom, seeds: { light: light.seeds, dark: dark.seeds } };
        customThemes = customThemes.some((theme) => theme.id === id)
          ? customThemes.map((theme) => theme.id === id ? option : theme)
          : [...customThemes, option];
        installed = { ...installed, revision: result.revision,
          chosenTheme: installed.choice.theme === id ? result.theme : installed.chosenTheme };
      } else {
        customThemes = customThemes.filter((theme) => theme.id !== input.id);
        installed = { ...result, chosenTheme: installed.choice.theme === result.choice.theme ? installed.chosenTheme : undefined };
      }
      if (!recovering) {
        const choice = resolveChoice(installed.choice, installed.chosenTheme);
        if (JSON.stringify(choice) !== JSON.stringify(confirmed)) writeTheme(storage, choice);
        confirmed = choice;
      }
      show({ ...state, choice: confirmed, customThemes, canChoose: true });
    } else {
      show({ ...state, canChoose: true });
      void refresh();
    }
    return answer;
  }

  if (cached && cached.theme !== confirmed.theme) {
    paint(confirmed);
    writeTheme(storage, confirmed);
  }
  watchDevice(device, () => paint(state.choice));
  browser.addEventListener('focus', () => void refresh());
  browser.document.addEventListener('visibilitychange', () => {
    if (browser.document.visibilityState === 'visible') void refresh();
  });
  browser.addEventListener('storage', (event) => {
    if (recovering || event.key !== themeKey || !event.newValue || (installed && !state.canChoose)) return;
    const copy = readTheme(storage);
    if (!copy) return;
    confirmed = supportedCopy(copy);
    show({ ...state, choice: confirmed, feedback: 'idle', target: undefined, error: undefined });
    void refresh();
  });
  void refresh();

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    choose,
    importTheme,
    paintPreview,
    currentForm: () => themeForm(state.choice.mode, device),
    getTheme: (id: string) => call('get', { id }),
    saveTheme: (theme: ThemeFile, baseRevision?: number) => editTheme('save', { theme }, baseRevision),
    removeTheme: (id: string) => editTheme('remove', { id }),
    revert: () => refresh(true),
  };
}

let appearance: ReturnType<typeof createAppearance>;

export function startAppearance(browser: Window, storage: Storage | null) {
  appearance = createAppearance(browser, storage);
}

export function appAppearance() {
  return appearance;
}
