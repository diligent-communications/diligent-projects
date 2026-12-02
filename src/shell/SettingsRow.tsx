import type { ReactNode } from 'react';

export type SettingsControlKind = 'number' | 'short-text' | 'long-text' | 'select' | 'switch';

export function SettingsRow({ id, title, description, inputId, kind, refusal, children }: {
  id: string;
  title: string;
  description: string;
  inputId?: string;
  kind?: SettingsControlKind;
  refusal?: { message: string; revert: () => void };
  children: ReactNode;
}) {
  return (
    <div className="form-row settings-row" data-setting={id}>
      <div className="settings-label">
        {inputId ? <label htmlFor={inputId}>{title}</label> : <span>{title}</span>}
        <span className="settings-description" id={`setting-${id}-description`}>{description}</span>
      </div>
      <div className="settings-control" data-control-kind={kind}>
        {children}
      </div>
      {refusal ? (
        <div className="settings-refusal">
          <span className="field-error" id={`setting-${id}-error`} role="alert">{refusal.message}</span>
          <button type="button" className="button" onClick={refusal.revert}>Revert</button>
        </div>
      ) : null}
    </div>
  );
}
