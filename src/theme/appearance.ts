import { applyMode, applyValues, defaultChoice, deviceScheme, readTheme, themeForm, themeKey, watchDevice, writeTheme,
  type ThemeChoice, type ThemeMode } from './theme.js';

type InstalledChoice = { revision: number; choice: ThemeChoice };
type ThemeAnswer = { ok: true; result: InstalledChoice } | { ok: false; error: { message: string } };
type AppearanceState = {
  choice: ThemeChoice;
  canChoose: boolean;
  feedback: 'idle' | 'saving' | 'saved';
  error?: string;
};

export function createAppearance(browser: Window, storage: Storage | null) {
  const device = browser.matchMedia(deviceScheme);
  let recovering = new URLSearchParams(browser.location.search).get('theme') === 'default';
  let confirmed: ThemeChoice = (recovering ? null : readTheme(storage)) ?? defaultChoice;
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
      confirmed = installed.choice;
      writeTheme(storage, confirmed);
    }
    show({ ...state, choice: confirmed, canChoose: true, error: clearError ? undefined : state.error });
  }

  async function choose(mode: ThemeMode) {
    if (!installed || state.feedback === 'saving' || (state.choice.mode === mode && !recovering)) return;
    readNumber++;
    show({ choice: { ...confirmed, mode }, canChoose: false, feedback: 'saving' });
    const answer = await call('choose', { mode, baseRevision: installed.revision, requestId: browser.crypto.randomUUID() });
    if (!answer.ok) {
      show({ choice: confirmed, canChoose: true, feedback: 'idle', error: answer.error.message });
      return;
    }
    installed = answer.result;
    confirmed = installed.choice;
    recovering = false;
    writeTheme(storage, confirmed);
    show({ choice: confirmed, canChoose: true, feedback: 'saved' });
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
    confirmed = copy;
    show({ ...state, choice: copy, feedback: 'idle' });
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
