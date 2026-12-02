import { useSyncExternalStore } from 'react';
import { SettingsGroup } from '../billing/SettingsScreen.tsx';
import type { SettingsSection } from '../settings/sections.ts';
import { SettingsRow } from '../shell/SettingsRow.tsx';
import { appAppearance, type AppearanceState } from './appearance.ts';
import { themePresets } from './presets.js';
import { themeModes, type ThemeForm, type ThemeSeeds } from './theme.js';

const labels = { system: 'System', light: 'Light', dark: 'Dark' };
const swatches: (keyof ThemeSeeds)[] = ['window', 'sidebar', 'raised', 'border', 'text', 'muted', 'accent', 'green', 'yellow', 'red'];
type Groups = Extract<SettingsSection, { id: 'appearance' }>['groups'];

function Swatches({ seeds, form }: { seeds: ThemeSeeds; form: ThemeForm }) {
  return (
    <span className="theme-swatches" data-form={form} aria-hidden="true">
      {swatches.map((name) => (
        <span key={name} className="theme-swatch" ref={(element) => {
          if (element) element.style.backgroundColor = seeds[name];
        }} />
      ))}
    </span>
  );
}

function Feedback({ state }: { state: AppearanceState['feedback'] }) {
  if (state === 'idle') return null;
  return <span className="settings-feedback" role="status">{state === 'saving' ? 'Saving…' : 'Saved'}</span>;
}

export function AppearanceRows({ groups: [modeGroup, themeGroup], state, appearance }: {
  groups: Groups;
  state: AppearanceState;
  appearance: Pick<ReturnType<typeof appAppearance>, 'choose' | 'revert'>;
}) {
  const refusal = state.error ? { message: state.error, revert: () => void appearance.revert() } : undefined;
  const modeFeedback = state.target?.row === 'mode';
  const themeTarget = state.target?.row === 'theme' ? state.target.id : undefined;

  return (
    <>
      <SettingsGroup group={modeGroup}>
        <SettingsRow id="theme-mode" title="Light or dark" description="System follows this device."
          refusal={themeTarget ? undefined : refusal}>
          <div className="segmented" role="group" aria-label="Light or dark" aria-describedby="setting-theme-mode-description">
            {themeModes.map((mode) => (
              <button key={mode} type="button" className="button" aria-pressed={state.choice.mode === mode}
                disabled={!state.canChoose} onClick={() => void appearance.choose(mode)}>{labels[mode]}</button>
            ))}
          </div>
          {modeFeedback ? <Feedback state={state.feedback} /> : null}
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup group={themeGroup}>
        <div role="radiogroup" aria-label="Theme">
          {themePresets.map((preset) => {
            const id = `theme-${preset.id}`;
            const checked = state.choice.theme === preset.id;
            const choose = () => {
              if (state.canChoose) void appearance.choose(state.choice.mode, preset.id);
            };
            return (
              <div key={preset.id} className="theme-option">
                <SettingsRow id={id} title={preset.name} description={preset.source}
                  refusal={themeTarget === preset.id ? refusal : undefined}>
                  <input type="radio" className="theme-radio" name="starter-theme" value={preset.id} checked={checked}
                    aria-label={preset.name} aria-describedby={`setting-${id}-description`}
                    aria-disabled={!state.canChoose} onChange={choose} onClick={checked ? choose : undefined} />
                  <span className="theme-swatches-pair">
                    <Swatches seeds={preset.light.seeds} form="light" />
                    <Swatches seeds={preset.dark.seeds} form="dark" />
                  </span>
                  {themeTarget === preset.id ? <Feedback state={state.feedback} /> : null}
                </SettingsRow>
              </div>
            );
          })}
        </div>
      </SettingsGroup>
    </>
  );
}

export function AppearanceSection({ groups }: { groups: Groups }) {
  const appearance = appAppearance();
  const state = useSyncExternalStore(appearance.subscribe, appearance.read);
  return <AppearanceRows groups={groups} state={state} appearance={appearance} />;
}
