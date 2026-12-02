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

export function AppearanceRows({ groups: [modeGroup, themeGroup, customGroup], state, appearance }: {
  groups: Groups;
  state: AppearanceState;
  appearance: Pick<ReturnType<typeof appAppearance>, 'choose' | 'revert'>;
}) {
  const refusal = state.error ? { message: state.error, revert: () => void appearance.revert() } : undefined;
  const modeFeedback = state.target?.row === 'mode';
  const themeTarget = state.target?.row === 'theme' ? state.target.id : undefined;

  function option({ id: themeId, name, description, light, dark }: {
    id: string; name: string; description: string; light: ThemeSeeds; dark: ThemeSeeds;
  }) {
    const id = `theme-${themeId}`;
    const checked = state.choice.theme === themeId;
    const choose = () => {
      if (state.canChoose) void appearance.choose(state.choice.mode, themeId);
    };
    return (
      <div key={themeId} className="theme-option">
        <SettingsRow id={id} title={name} description={description} refusal={themeTarget === themeId ? refusal : undefined}>
          <input type="radio" className="theme-radio" name="appearance-theme" value={themeId} checked={checked}
            aria-label={name} aria-describedby={description ? `setting-${id}-description` : undefined}
            aria-disabled={!state.canChoose} onChange={choose} onClick={checked ? choose : undefined} />
          <span className="theme-swatches-pair">
            <Swatches seeds={light} form="light" />
            <Swatches seeds={dark} form="dark" />
          </span>
          {themeTarget === themeId ? <Feedback state={state.feedback} /> : null}
        </SettingsRow>
      </div>
    );
  }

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
      <div className="theme-groups" role="radiogroup" aria-label="Theme">
        <SettingsGroup group={themeGroup}>
          {themePresets.map(({ id, name, source, light, dark }) =>
            option({ id, name, description: source, light: light.seeds, dark: dark.seeds }))}
        </SettingsGroup>
        {state.customThemes.length > 0 && (
          <SettingsGroup group={customGroup}>
            {state.customThemes.map(({ id, name, startedFrom, seeds }) => {
              const starter = themePresets.find((preset) => preset.id === startedFrom);
              return option({ id, name, description: starter ? `Started from ${starter.name}` : '', ...seeds });
            })}
          </SettingsGroup>
        )}
      </div>
    </>
  );
}

export function AppearanceSection({ groups }: { groups: Groups }) {
  const appearance = appAppearance();
  const state = useSyncExternalStore(appearance.subscribe, appearance.read);
  return <AppearanceRows groups={groups} state={state} appearance={appearance} />;
}
