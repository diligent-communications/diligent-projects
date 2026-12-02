import { useId, useState } from 'react';
import { FormDialog } from '../shell/FormDialog.tsx';

export function WordingDialog({ title, value, fields, maxLength, pending, error, onClose, onSave }: {
  title: string;
  value: string;
  fields: readonly string[];
  maxLength: number;
  pending: boolean;
  error: string | undefined;
  onClose: () => void;
  onSave: (text: string) => void;
}) {
  const [text, setText] = useState(value);
  const id = useId();
  return (
    <FormDialog title={title} onClose={() => { if (!pending) onClose(); }}
      onSubmit={() => { if (!pending) onSave(text); }}
      actions={<>
        <button type="button" className="button" disabled={pending} onClick={onClose}>Cancel</button>
        <button type="submit" className="button button-main" disabled={pending}>Save</button>
      </>}>
      <label className="helper-field">
        Wording
        <textarea className="form-input settings-wording-editor" rows={8} maxLength={maxLength}
          readOnly={pending} value={text} onChange={(event) => setText(event.target.value)}
          aria-invalid={error ? true : undefined} aria-describedby={id} />
      </label>
      <div className="settings-wording-fields" id={id}>
        <span>Available fields</span>
        <ul>{fields.map((field) => <li key={field}><code>{`{${field}}`}</code></li>)}</ul>
      </div>
      {error ? <p className="field-error" role="alert">{error}</p> : null}
    </FormDialog>
  );
}
