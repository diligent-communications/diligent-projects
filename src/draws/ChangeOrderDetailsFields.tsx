import type { ChangeOrderFormDetails } from './change-orders.ts';
import { maxChangeOrderScopeLength } from './model.ts';

export function ChangeOrderDetailsFields({ fields, errors, disabled, onChange }: {
  fields: ChangeOrderFormDetails;
  errors?: Partial<Record<keyof ChangeOrderFormDetails, string>>;
  disabled?: boolean;
  onChange: (field: keyof ChangeOrderFormDetails, value: string) => void;
}) {
  return <>
    <label className="helper-field">Schedule impact (days)
      <input value={fields.scheduleImpactDays ?? ''} inputMode="numeric" placeholder="None" disabled={disabled}
        aria-invalid={Boolean(errors?.scheduleImpactDays)}
        onChange={(event) => onChange('scheduleImpactDays', event.target.value)} />
    </label>
    {errors?.scheduleImpactDays ? <p className="field-error" role="alert">{errors.scheduleImpactDays}</p> : null}
    <label className="helper-field">Scope of the change
      <textarea value={fields.scope ?? ''} rows={3} maxLength={maxChangeOrderScopeLength} disabled={disabled}
        aria-invalid={Boolean(errors?.scope)} onChange={(event) => onChange('scope', event.target.value)} />
    </label>
    {errors?.scope ? <p className="field-error" role="alert">{errors.scope}</p> : null}
  </>;
}
