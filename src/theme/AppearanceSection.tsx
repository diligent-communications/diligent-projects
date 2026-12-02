import { useSyncExternalStore } from 'react';
import { SettingsRow } from '../shell/SettingsRow.tsx';
import { appAppearance } from './appearance.ts';
import { themeModes } from './theme.js';

const labels = { system: 'System', light: 'Light', dark: 'Dark' };

export function AppearanceSection() {
  const appearance = appAppearance();
  const state = useSyncExternalStore(appearance.subscribe, appearance.read);
  return (
    <SettingsRow id="theme-mode" title="Light or dark" description="System follows this device."
      refusal={state.error ? { message: state.error, revert: () => void appearance.revert() } : undefined}>
      <div className="segmented" role="group" aria-label="Light or dark" aria-describedby="setting-theme-mode-description">
        {themeModes.map((mode) => (
          <button key={mode} type="button" className="button" aria-pressed={state.choice.mode === mode}
            disabled={!state.canChoose} onClick={() => void appearance.choose(mode)}>{labels[mode]}</button>
        ))}
      </div>
      {state.feedback === 'idle' ? null : (
        <span className="settings-feedback" role="status">{state.feedback === 'saving' ? 'Saving…' : 'Saved'}</span>
      )}
    </SettingsRow>
  );
}
