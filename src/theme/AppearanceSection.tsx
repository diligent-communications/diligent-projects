import { useId, useRef, useState, useSyncExternalStore } from 'react';
import { SettingsGroup } from '../billing/SettingsScreen.tsx';
import type { SettingsSection } from '../settings/sections.ts';
import { SettingsRow } from '../shell/SettingsRow.tsx';
import { themeEditorHref } from '../shell/routes.ts';
import { appAppearance, type AppearanceState } from './appearance.ts';
import { NewThemeDialog, ThemeConfirmation } from './NewThemeDialog.tsx';
import { themePresets } from './presets.js';
import { themeFilename, themeFileText } from './theme-file.ts';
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

type ThemeOption = { id: string; name: string };

function ThemeMenu({ theme, custom, canEdit, duplicate, remove, exportTheme }: {
  theme: ThemeOption; custom: boolean; canEdit: boolean; duplicate: () => void; remove: () => void; exportTheme: () => void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  return <>
    <button type="button" className="button theme-more" aria-label={`More ${theme.name}`} popoverTarget={id}>More</button>
    <div ref={menu} id={id} popover="auto" className="theme-menu" role="group" aria-label={theme.name}>
      {custom && canEdit && <a href={themeEditorHref(theme.id)} onClick={() => menu.current?.hidePopover()}>Edit</a>}
      <button type="button" disabled={!canEdit} onClick={() => { menu.current?.hidePopover(); duplicate(); }}>Duplicate</button>
      <button type="button" aria-label={`Export ${theme.name}`} onClick={() => { menu.current?.hidePopover(); exportTheme(); }}>Export</button>
      {custom && <button type="button" disabled={!canEdit} onClick={() => { menu.current?.hidePopover(); remove(); }}>Delete</button>}
    </div>
  </>;
}

export function AppearanceRows({ groups: [modeGroup, themeGroup, customGroup], state, appearance }: {
  groups: Groups;
  state: AppearanceState;
  appearance: Pick<ReturnType<typeof appAppearance>, 'choose' | 'revert' | 'importTheme' | 'getTheme' | 'saveTheme' | 'removeTheme'>;
}) {
  const importer = useRef<HTMLInputElement>(null);
  const [exportError, setExportError] = useState<{ id: string; message: string }>();
  const [dialog, setDialog] = useState<{ name: 'new'; source?: ThemeOption } | { name: 'delete'; theme: ThemeOption }>();
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();
  const refusal = state.error ? { message: state.error, revert: () => void appearance.revert() } : undefined;
  const modeFeedback = state.target?.row === 'mode';
  const themeTarget = state.target?.row === 'theme' ? state.target.id : undefined;
  const importStatus = state.importStatus;

  async function exportTheme(id: string) {
    setExportError(undefined);
    const answer = await appearance.getTheme(id);
    if (!answer.ok) {
      setExportError({ id, message: answer.error.message });
      return;
    }
    const { theme } = answer.result;
    const url = URL.createObjectURL(new Blob([themeFileText(theme)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = themeFilename(theme.name);
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  async function removeTheme(id: string) {
    setDeleting(true);
    setDeleteError(undefined);
    const answer = await appearance.removeTheme(id);
    setDeleting(false);
    if (answer.ok) setDialog(undefined);
    else setDeleteError(answer.error.message);
  }

  function option({ id: themeId, name, description, light, dark, custom = false }: {
    id: string; name: string; description: string; light: ThemeSeeds; dark: ThemeSeeds; custom?: boolean;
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
          <ThemeMenu theme={{ id: themeId, name }} custom={custom} canEdit={state.canChoose}
            exportTheme={() => void exportTheme(themeId)}
            duplicate={() => setDialog({ name: 'new', source: { id: themeId, name } })}
            remove={() => { setDeleteError(undefined); setDialog({ name: 'delete', theme: { id: themeId, name } }); }} />
          {themeTarget === themeId ? <Feedback state={state.feedback} /> : null}
        </SettingsRow>
        {exportError?.id === themeId && <div className="field-error settings-refusal" role="alert">{exportError.message}</div>}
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
        <section className="settings-group theme-custom-group" data-settings-group={customGroup.id} aria-label={customGroup.title}>
          <h3>{customGroup.title}</h3>
          <div className="theme-group-actions">
            <button type="button" className="button theme-import" disabled={!state.canChoose}
              onClick={() => importer.current?.click()}>Import</button>
            <button type="button" className="button button-main" disabled={!state.canChoose}
              onClick={() => setDialog({ name: 'new' })}>New theme</button>
          </div>
          <input ref={importer} hidden type="file" accept=".json" onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void appearance.importTheme(file);
          }} />
          <div className="settings-block">
            {importStatus && <SettingsRow id="theme-import" title="Import" description="">
              {importStatus.kind === 'refused' ? <span className="field-error" role="alert">{importStatus.message}</span> : (
                <div className="settings-feedback theme-import-feedback" role="status">
                  {importStatus.kind === 'saving' ? 'Saving…' : (
                    <>
                      {importStatus.warnings.length === 0 ? 'Saved' : `Saved with ${importStatus.warnings.length} ${importStatus.warnings.length === 1 ? 'warning' : 'warnings'}`}
                      {importStatus.warnings.slice(0, 3).map(({ form, message, pair }) => <div key={`${form}:${pair}:${message}`}>{message}</div>)}
                    </>
                  )}
                </div>
              )}
            </SettingsRow>}
            {!state.customThemes.length && <p className="theme-empty">No themes of your own yet.</p>}
            {state.customThemes.map(({ id, name, startedFrom, seeds }) => {
              const starter = themePresets.find((preset) => preset.id === startedFrom);
              return option({ id, name, description: starter ? `Started from ${starter.name}` : '', ...seeds, custom: true });
            })}
          </div>
          <p className="theme-recovery">Lost in a theme? Add <a href="?theme=default#/settings/appearance">?theme=default</a> to the address.</p>
        </section>
      </div>
      {dialog?.name === 'new' && <NewThemeDialog sources={[...themePresets, ...state.customThemes]} source={dialog.source}
        appearance={appearance} close={() => setDialog(undefined)} created={(theme) => {
          setDialog(undefined);
          window.location.hash = themeEditorHref(theme.id);
        }} />}
      {dialog?.name === 'delete' && <ThemeConfirmation title={`Delete ${dialog.theme.name}?`} accept={deleting ? 'Deleting…' : 'Delete'}
        description="It is removed from this install. If it is in use, the app goes back to GitHub."
        pending={deleting} error={deleteError} close={() => setDialog(undefined)} confirm={() => void removeTheme(dialog.theme.id)} />}
    </>
  );
}

export function AppearanceSection({ groups }: { groups: Groups }) {
  const appearance = appAppearance();
  const state = useSyncExternalStore(appearance.subscribe, appearance.read);
  return <AppearanceRows groups={groups} state={state} appearance={appearance} />;
}
