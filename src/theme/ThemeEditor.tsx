import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { SettingsRow } from '../shell/SettingsRow.tsx';
import { themeEditorHref, type ThemeNavigationGuard } from '../shell/routes.ts';
import { appAppearance } from './appearance.ts';
import { basicColours, changeColour, colourCanShowThrough, colourMatches, copyTheme, draftChanged, resetForm,
  themeNameError, valueGroups, warningsByRow, type ColourField } from './editor.ts';
import { ThemeConfirmation } from './NewThemeDialog.tsx';
import { customThemeId, resolvePalette, type SavedTheme, type ThemeForm, type ThemeNotice } from './theme.js';

export const appearanceHref = '#/settings/appearance';
const forms = { light: 'Light', dark: 'Dark' } as const;
type ThemeRead = { revision: number; theme: SavedTheme };
type Refusal = { message: string; recovery?: 'reload' | 'new' };
type Question = { title: string; accept: string; cancel?: string; confirm: () => void; stay?: () => void };
type Frame = (title: string, actions: ReactNode, content: ReactNode) => ReactNode;

function ColourRow({ id, label, description, colour, alpha, overridden, warnings, collapseWarnings = false, disabled, set }: {
  id: string; label: string; description: string; colour: string; alpha: boolean; overridden: boolean;
  warnings?: ThemeNotice[]; collapseWarnings?: boolean; disabled: boolean; set: (colour?: string) => string | undefined;
}) {
  const [partial, setPartial] = useState<string>();
  const [error, setError] = useState<string>();
  const inputId = `theme-${id}-hex`;
  const notesId = `${inputId}-notes`;
  const descriptions = `setting-${id}-description${warnings?.length || error ? ` ${notesId}` : ''}`;
  const remainingWarnings = collapseWarnings ? warnings?.slice(3) : undefined;
  const firstWarnings = remainingWarnings?.length ? warnings?.slice(0, 3) : warnings;
  const renderWarning = ({ pair, least, check, message }: ThemeNotice) => <p key={pair} className="theme-advice" role="status">
    {check === 'contrast' ? `${message.split('. A ratio')[0]}. ${least} or more is easy to read.` : message}
  </p>;
  function apply(hex?: string) {
    setPartial(undefined);
    setError(set(hex));
  }
  return <div className="theme-colour-entry">
    <SettingsRow id={id} title={label} inputId={inputId} description={description}>
      <span className="theme-colour-picker">
        <span aria-hidden="true" ref={(element) => { if (element) element.style.backgroundColor = colour; }} />
        <input type="color" disabled={disabled} aria-label={`${label} colour picker`} aria-describedby={descriptions}
          value={colour.slice(0, 7)} onInput={(event) => apply(event.currentTarget.value + colour.slice(7))} />
      </span>
      <input className="form-input theme-hex" id={inputId} disabled={disabled} aria-label={`${label} colour hex value`} autoComplete="off" spellCheck={false}
        aria-invalid={partial !== undefined} aria-describedby={descriptions}
        value={partial ?? colour} onChange={(event) => {
          const hex = event.currentTarget.value;
          if (colourMatches(hex, alpha)) apply(hex);
          else { setPartial(hex); setError(undefined); }
        }} onBlur={() => { if (partial !== undefined) apply(partial); }} />
      {overridden && <><span className="settings-feedback">Set</span>
        <button type="button" className="button" disabled={disabled} aria-label={`Reset ${label}`} onClick={() => apply()}>Reset</button></>}
    </SettingsRow>
    {(warnings?.length || error) && <div className="theme-colour-notes" id={notesId}>
      {error && <p className="field-error" role="alert">Previous {label} colour restored. {error}</p>}
      {firstWarnings?.map(renderWarning)}
      {remainingWarnings && remainingWarnings.length > 0 && <details className="theme-warning-more">
        <summary className="theme-advice">and {remainingWarnings.length} more</summary>
        {remainingWarnings.map(renderWarning)}
      </details>}
    </div>}
  </div>;
}

export function ThemeEditorRows({ draft, form, rowVersion, change, notices, disabled = false }: {
  draft: SavedTheme; form: ThemeForm; rowVersion: number; change: (field: ColourField, colour?: string) => string | undefined;
  notices?: ThemeNotice[];
  disabled?: boolean;
}) {
  const palette = draft[form];
  const values = resolvePalette(palette, form);
  const warnings = warningsByRow(draft, form, notices);
  const warningCount = [...warnings.values()].reduce((total, row) => total + row.length, 0);
  const firstWarning = warnings.keys().next().value;
  function showWarning() {
    const input = document.getElementById(`theme-${firstWarning}-hex`);
    const group = input?.closest('details');
    if (group) group.open = true;
    input?.focus();
  }
  return <>
    <div className="theme-warning-summary" aria-live="polite">
      {firstWarning && <button type="button" className="button" onClick={showWarning}>{warningCount}{' '}
        colour {warningCount === 1 ? 'warning' : 'warnings'}</button>}
    </div>
    <div className="theme-colour-groups" key={`${form}-${rowVersion}`}>
      <section className="settings-group" aria-labelledby="theme-basic-colours">
        <h3 id="theme-basic-colours">Basic colours</h3>
        <div className="settings-block">
          {basicColours.map(({ name, label, description }) => <ColourRow key={name} id={`seed-${name}`} label={label}
            description={description} colour={palette.seeds[name]} alpha={false} overridden={false} disabled={disabled} warnings={warnings.get(`seed-${name}`)} collapseWarnings
            set={(colour) => change({ seed: name }, colour)} />)}
        </div>
      </section>
      {[...valueGroups].map(([group, fields]) => {
        const count = fields.filter(({ name }) => palette.set?.[name] !== undefined).length;
        const warned = fields.some(({ name }) => warnings.has(`value-${name}`));
        return <details key={group} className="settings-block theme-value-group">
          <summary>{group} <span className="settings-feedback">· {count} set</span>
            {warned && <span className="theme-advice theme-group-warning">Warning</span>}</summary>
          {fields.map(({ name, label, description }) => <ColourRow key={name} id={`value-${name}`} label={label} description={description}
            colour={values[name]!} alpha={colourCanShowThrough(palette, form, name)} overridden={palette.set?.[name] !== undefined} disabled={disabled}
            warnings={warnings.get(`value-${name}`)} set={(colour) => change({ value: name }, colour)} />)}
        </details>;
      })}
    </div>
  </>;
}

export function ThemeEditor({ id, guard, frame }: { id: string; guard: RefObject<ThemeNavigationGuard | null>; frame: Frame }) {
  const appearance = appAppearance();
  const [read, setRead] = useState<ThemeRead>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!customThemeId.test(id)) { window.location.replace(appearanceHref); return; }
    let current = true;
    void appearance.getTheme(id).then((answer) => {
      if (!current) return;
      if (!answer.ok && answer.error.code !== 'unknown_theme') setError(answer.error.message);
      else if (!answer.ok || answer.result.kind !== 'custom') window.location.replace(appearanceHref);
      else setRead(answer.result);
    });
    return () => { current = false; };
  }, [appearance, id, attempt]);
  if (!read) return frame('Appearance', null, <div className="settings-page">{error ? <>
    <p className="field-error" role="alert">{error}</p>
    <button type="button" className="button" onClick={() => { setError(undefined); setAttempt(attempt + 1); }}>Reload</button>
  </> : <p role="status">Loading theme…</p>}</div>);
  return <LoadedEditor initial={read} guard={guard} frame={frame} appearance={appearance} />;
}

function LoadedEditor({ initial, guard, frame, appearance }: {
  initial: ThemeRead; guard: RefObject<ThemeNavigationGuard | null>; frame: Frame; appearance: ReturnType<typeof appAppearance>;
}) {
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial.theme);
  const [form, setForm] = useState(appearance.currentForm);
  const [question, setQuestion] = useState<Question>();
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<Refusal>();
  const [savedWarnings, setSavedWarnings] = useState<ThemeNotice[]>();
  const [rowVersion, setRowVersion] = useState(0);
  const allowLeave = useRef(false);
  const dirty = draftChanged(saved.theme, draft);
  const nameError = themeNameError(draft.name);

  useLayoutEffect(() => { appearance.paintPreview({ form, values: resolvePalette(draft[form], form) }); }, [appearance, draft, form]);
  useLayoutEffect(() => () => appearance.paintPreview(), [appearance]);
  useLayoutEffect(() => {
    guard.current = (leave, stay) => {
      if (allowLeave.current || !dirty && !pending) leave();
      else if (pending) stay();
      else setQuestion({ title: `Discard changes to ${saved.theme.name}?`, accept: 'Discard', cancel: 'Keep editing', confirm: leave, stay });
    };
    return () => { guard.current = null; };
  }, [guard, dirty, pending, saved.theme.name]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  function edit(next: SavedTheme) {
    setDraft(next);
    setSavedWarnings(undefined);
  }

  async function reload() {
    setPending(true);
    const answer = await appearance.getTheme(draft.id);
    setPending(false);
    if (answer.ok) {
      setSaved(answer.result);
      edit(answer.result.theme);
      setRowVersion(rowVersion + 1);
      setRefusal(undefined);
    } else setRefusal({ message: answer.error.message, recovery: answer.error.code === 'unknown_theme' ? 'new' : 'reload' });
  }

  async function save(asNew = false) {
    if (pending || nameError) return;
    setPending(true);
    setRefusal(undefined);
    if (asNew) await appearance.revert();
    const answer = await appearance.saveTheme(asNew ? copyTheme(draft, draft.name) : draft, asNew ? undefined : saved.revision);
    if (answer.ok) {
      if (asNew) {
        allowLeave.current = true;
        window.location.replace(themeEditorHref(answer.result.theme.id));
      }
      setSaved(answer.result);
      setDraft(answer.result.theme);
      setSavedWarnings(answer.result.warnings);
      setPending(false);
      return;
    }
    let recovery: Refusal['recovery'];
    if (answer.error.code === 'stale_base_revision') {
      const readBack = await appearance.getTheme(draft.id);
      recovery = !readBack.ok && readBack.error.code === 'unknown_theme' ? 'new' : 'reload';
    } else if (answer.error.code === 'unknown_theme') recovery = 'new';
    const message = recovery === 'new' ? 'This theme was deleted elsewhere.' :
      recovery === 'reload' ? 'Appearance changed elsewhere.' : answer.error.message;
    setRefusal({ message, recovery });
    setPending(false);
  }

  const actions = <div className="theme-editor-actions">
    <button type="button" className="button" disabled={pending} onClick={() => { window.location.hash = appearanceHref; }}>Cancel</button>
    <button type="button" className="button button-main" disabled={!dirty || Boolean(nameError) || pending}
      onClick={() => void save()}>{pending ? 'Saving…' : 'Save'}</button>
  </div>;

  return frame(draft.name.trim() || saved.theme.name, actions, <section className="settings-page theme-editor" aria-label="Theme editor">
    {refusal && <div className="theme-save-feedback">
      <p className="field-error" role="alert">{refusal.message}</p>
      {refusal.recovery === 'reload' && <button type="button" className="button" onClick={() => setQuestion({
        title: `Discard changes to ${saved.theme.name}?`, accept: 'Reload', cancel: 'Keep editing', confirm: () => void reload(),
      })}>Reload</button>}
      {refusal.recovery === 'new' && <button type="button" className="button" disabled={pending || Boolean(nameError)}
        onClick={() => void save(true)}>Save as a new theme</button>}
    </div>}
    {savedWarnings && <div className="theme-save-feedback" role="status">
      <strong>Saved</strong>
      {savedWarnings.length > 0 && <ul>{savedWarnings.map(({ form: warnedForm, pair, message }) =>
        <li key={`${warnedForm}-${pair}`}>{forms[warnedForm]} · {message}</li>)}</ul>}
    </div>}
    <div className="settings-block theme-editor-fields">
      <SettingsRow id="theme-editor-name" title="Name" description="The name in Your themes." inputId="theme-name" kind="short-text">
        <input className="form-input" id="theme-name" disabled={pending} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? 'theme-name-error' : undefined}
          value={draft.name} onChange={(event) => edit({ ...draft, name: event.currentTarget.value })} />
      </SettingsRow>
      {nameError && <p className="field-error" id="theme-name-error" role="alert">{nameError}</p>}
      <SettingsRow id="theme-editor-form" title="Editing" description="The form shown in this tab.">
        <div className="segmented" role="group" aria-label="Editing">
          {(['light', 'dark'] as const).map((option) => <button type="button" className="button" key={option}
            aria-pressed={form === option} disabled={pending} onClick={() => setForm(option)}>{forms[option]}</button>)}
        </div>
      </SettingsRow>
    </div>
    <ThemeEditorRows draft={draft} form={form} rowVersion={rowVersion} disabled={pending}
      change={(field, colour) => {
        const result = changeColour(draft, form, field, colour);
        if (!result.error) edit(result.theme);
        return result.error;
      }} />
    <button type="button" className="button theme-reset-form" disabled={pending} onClick={() => setQuestion({
      title: `Reset the ${form} form?`, accept: 'Reset', confirm: () => {
        edit(resetForm(draft, saved.theme, form));
        setRowVersion(rowVersion + 1);
      },
    })}>Reset this form</button>
    {question && <ThemeConfirmation title={question.title} accept={question.accept} cancel={question.cancel}
      close={() => { question.stay?.(); setQuestion(undefined); }} confirm={() => { setQuestion(undefined); question.confirm(); }} />}
  </section>);
}
