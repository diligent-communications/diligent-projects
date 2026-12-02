import { themePresets } from './presets.js';
import { applyMode, applyValues, defaultChoice, deviceScheme, readTheme, resolvePalette, themeForm, themeKey, watchDevice, writeTheme,
  type ThemeChoice, type ThemeMode } from './theme.js';

type InstalledChoice = { revision: number; choice: ThemeChoice };
type ThemeAnswer = { ok: true; result: InstalledChoice } | { ok: false; error: { message: string } };
type SaveTarget = { row: 'mode' } | { row: 'theme'; id: string };
export type AppearanceState = {
  choice: ThemeChoice;
  canChoose: boolean;
  feedback: 'idle' | 'saving' | 'saved';
  target?: SaveTarget;
  error?: string;
};

const palettes = new Map(themePresets.map((preset) => [preset.id, preset]));

function supportedCopy(choice: ThemeChoice | null): ThemeChoice {
  if (!choice) return defaultChoice;
  if (!palettes.has(choice.theme) || choice.theme === defaultChoice.theme) {
    return { mode: choice.mode, theme: defaultChoice.theme };
  }
  return choice;
}

function resolveChoice(choice: ThemeChoice): ThemeChoice {
  const normalized = supportedCopy(choice);
  const { mode, theme } = normalized;
  const preset = palettes.get(theme);
  if (!preset || theme === defaultChoice.theme) return normalized;
  return { mode, theme, light: resolvePalette(preset.light, 'light'), dark: resolvePalette(preset.dark, 'dark') };
}

export function createAppearance(browser: Window, storage: Storage | null) {
  const device = browser.matchMedia(deviceScheme);
  let recovering = new URLSearchParams(browser.location.search).get('theme') === 'default';
  const cached = recovering ? null : readTheme(storage);
  let confirmed = supportedCopy(cached);
  let installed: InstalledChoice | undefined;
  let readNumber = 0;
  let state: AppearanceState = { choice: confirmed, canChoose: false, feedback: 'idle' };
  const listeners = new Set<() => void>();

  function paint(choice: ThemeChoice) {
    applyMode(browser.document, choice.mode);
    applyValues(browser.document, choice[themeForm(choice.mode, device)]);
  }

  function show(next: AppearanceState) {
    state = next;
    paint(next.choice);
    for (const listener of listeners) listener();
  }

  async function call(name: 'list' | 'choose', input: Record<string, unknown>): Promise<ThemeAnswer> {
    try {
      const response = await browser.fetch(`/api/operations/theme.${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input, actor: { kind: 'person' } }),
        signal: AbortSignal.timeout(10_000),
      });
      const answer = await response.json() as ThemeAnswer;
      if (answer?.ok === true || answer?.ok === false) return answer;
    } catch {
      // Offline or the API did not confirm this request.
    }
    return { ok: false, error: { message: 'The local API did not answer. No change was confirmed.' } };
  }

  async function refresh(clearError = false) {
    if (state.feedback === 'saving') return;
    const read = ++readNumber;
    const answer = await call('list', {});
    if (read !== readNumber) return;
    if (!answer.ok) {
      if (!installed || clearError) show({ ...state, error: answer.error.message });
      return;
    }
    installed = answer.result;
    if (!recovering) {
      confirmed = resolveChoice(installed.choice);
      writeTheme(storage, confirmed);
    }
    show({ ...state, choice: confirmed, canChoose: true, error: clearError ? undefined : state.error });
  }

  async function choose(mode: ThemeMode, theme?: string) {
    const themeId = theme ?? confirmed.theme;
    if (!installed || state.feedback === 'saving' ||
      (!recovering && confirmed.mode === mode && confirmed.theme === themeId)) return;
    const target: SaveTarget = theme === undefined ? { row: 'mode' } : { row: 'theme', id: theme };
    readNumber++;
    show({ choice: resolveChoice({ theme: themeId, mode }), canChoose: false, feedback: 'saving', target });
    const answer = await call('choose', { mode, theme, baseRevision: installed.revision, requestId: browser.crypto.randomUUID() });
    if (!answer.ok) {
      show({ choice: confirmed, canChoose: true, feedback: 'idle', target, error: answer.error.message });
      return;
    }
    installed = answer.result;
    confirmed = resolveChoice(installed.choice);
    recovering = false;
    writeTheme(storage, confirmed);
    show({ choice: confirmed, canChoose: true, feedback: 'saved', target });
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
    if (recovering || event.key !== themeKey || !event.newValue || state.feedback === 'saving') return;
    const copy = readTheme(storage);
    if (!copy) return;
    confirmed = supportedCopy(copy);
    show({ choice: confirmed, canChoose: state.canChoose, feedback: 'idle' });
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
