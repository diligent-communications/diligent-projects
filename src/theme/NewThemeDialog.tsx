import { useId, useState } from 'react';
import { FormDialog } from '../shell/FormDialog.tsx';
import type { appAppearance } from './appearance.ts';
import { copyTheme, themeNameError } from './editor.ts';
import type { SavedTheme } from './theme.js';

export function NewThemeDialog({ sources, source, appearance, close, created }: {
  sources: readonly { id: string; name: string }[];
  source?: { id: string; name: string };
  appearance: Pick<ReturnType<typeof appAppearance>, 'getTheme' | 'saveTheme'>;
  close: () => void;
  created: (theme: SavedTheme) => void;
}) {
  const fieldId = useId();
  const [name, setName] = useState(source ? `${[...source.name].slice(0, 59).join('')} copy` : '');
  const [from, setFrom] = useState(source?.id ?? 'neutral');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const nameError = themeNameError(name);

  async function create() {
    if (nameError || pending) return;
    setPending(true);
    setError(undefined);
    const read = await appearance.getTheme(from);
    if (!read.ok) {
      setError(read.error.message);
      setPending(false);
      return;
    }
    const answer = await appearance.saveTheme(copyTheme(read.result.theme, name), read.result.revision);
    setPending(false);
    if (answer.ok) created(answer.result.theme);
    else setError(answer.error.message);
  }

  return <FormDialog title={source ? 'Duplicate theme' : 'New theme'} className="theme-form-dialog" pending={pending}
    onClose={close} onSubmit={() => void create()} actions={<>
      <button className="button" type="button" disabled={pending} onClick={close}>Cancel</button>
      <button className="button button-main" type="submit" disabled={pending || Boolean(nameError)}>{pending ? 'Creating…' : 'Create'}</button>
    </>}>
    <label className="theme-dialog-field" htmlFor={`${fieldId}-name`}>Name
      <input autoFocus id={`${fieldId}-name`} className="form-input" value={name} disabled={pending}
        aria-invalid={Boolean(name && nameError)} aria-describedby={name && nameError ? `${fieldId}-error` : undefined}
        onChange={(event) => setName(event.currentTarget.value)} />
    </label>
    {name && nameError && <p className="field-error" id={`${fieldId}-error`} role="alert">{nameError}</p>}
    <label className="theme-dialog-field" htmlFor={`${fieldId}-source`}>Start from
      <select id={`${fieldId}-source`} className="form-input" value={from} disabled={pending} onChange={(event) => setFrom(event.currentTarget.value)}>
        {sources.map(({ id, name: option }) => <option key={id} value={id}>{option}</option>)}
      </select>
    </label>
    {error && <p className="field-error" role="alert">{error}</p>}
  </FormDialog>;
}

export function ThemeConfirmation({ title, description, accept, cancel = 'Cancel', close, confirm, pending = false, error }: {
  title: string; description?: string; accept: string; cancel?: string; close: () => void; confirm: () => void; pending?: boolean; error?: string;
}) {
  return <FormDialog title={title} className="theme-form-dialog" pending={pending} onClose={close} onSubmit={confirm} actions={<>
    <button autoFocus type="button" className="button" disabled={pending} onClick={close}>{cancel}</button>
    <button type="submit" className="button" disabled={pending}>{accept}</button>
  </>}>
    {description && <p>{description}</p>}
    {error && <p className="field-error" role="alert">{error}</p>}
  </FormDialog>;
}
