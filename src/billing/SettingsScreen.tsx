/** Settings: the invoice number series and the business details printed on invoices. */
import { useState } from 'react';
import { BillingHeader } from './BillingChrome.tsx';
import { nextNumberPreview } from './display.ts';
import { readBilling, type BillingWriter, type SettingsView } from './http-transport.ts';
import { limits, prefixPattern, type Business } from './model.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { useDocumentTitle } from '../ui/document-title.ts';

export function SettingsScreen({ send }: { send: BillingWriter }) {
  useDocumentTitle('Billing settings', 1);
  const { state, reload, set } = useBillingRead(() => readBilling<SettingsView>('get_settings'), []);
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  return (
    <section className="billing-page" aria-label="Billing settings">
      <BillingHeader title="Billing settings" current="settings" />
      <ReadGate state={state} onRetry={reload} loading="Loading settings…">
        {(settings) => <SettingsForm
            key={settings.revision}
            settings={settings}
            send={send}
            justSaved={savedRevision === settings.revision}
            onSaved={(value) => {
              setSavedRevision(value.revision);
              set(value);
            }}
            onReload={reload}
          />}
      </ReadGate>
    </section>
  );
}

type Field = 'prefix' | 'nextNumber' | 'form';

function fieldFor(code: string): Field {
  if (code === 'prefix_invalid') return 'prefix';
  if (code === 'next_number_too_low') return 'nextNumber';
  return 'form';
}

function SettingsForm({ settings, send, justSaved, onSaved, onReload }: { settings: SettingsView; send: BillingWriter; justSaved: boolean; onSaved: (value: SettingsView) => void; onReload: () => void }) {
  const [prefix, setPrefix] = useState(settings.prefix);
  const [nextNumber, setNextNumber] = useState(String(settings.nextNumber));
  const [business, setBusiness] = useState<Business>(settings.business);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ field: Field; message: string; stale: boolean } | null>(null);
  const [saved, setSaved] = useState(justSaved);

  const nextValue = /^\d+$/.test(nextNumber.trim()) ? Number(nextNumber.trim()) : null;
  const prefixOk = prefixPattern.test(prefix);
  const nextText = prefixOk && nextValue !== null && nextValue >= 1 ? nextNumberPreview(prefix, nextValue) : '—';
  const changed = prefix !== settings.prefix || nextValue !== settings.nextNumber || (Object.keys(business) as (keyof Business)[]).some((key) => business[key] !== settings.business[key]);
  const edit = (key: keyof Business) => (event: { target: { value: string } }) => {
    setSaved(false);
    setBusiness((current) => ({ ...current, [key]: event.target.value }));
  };

  async function save() {
    if (!prefixOk) return setProblem({ field: 'prefix', message: 'Use up to 12 letters, digits or "-".', stale: false });
    if (nextValue === null || nextValue < 1) return setProblem({ field: 'nextNumber', message: 'Enter a whole number, 1 or more.', stale: false });
    setBusy(true);
    setProblem(null);
    const input: Record<string, unknown> = { baseRevision: settings.revision, business };
    if (prefix !== settings.prefix) input.prefix = prefix;
    if (nextValue !== settings.nextNumber) input.nextNumber = nextValue;
    const outcome = await send<SettingsView>('update_settings', input);
    setBusy(false);
    if (!outcome.ok) return setProblem({ field: outcome.kind === 'refused' ? fieldFor(outcome.code) : 'form', message: outcome.message, stale: outcome.kind === 'stale' });
    onSaved(outcome.data);
  }

  const error = (field: Field) => (problem?.field === field ? <p className="billing-error" role="alert">{problem.message}</p> : null);

  return (
    <form
      className="settings-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <fieldset className="billing-group">
        <legend>Invoice numbers</legend>
        <label className="billing-field">
          Invoice prefix
          <input value={prefix} maxLength={12} onChange={(event) => { setSaved(false); setPrefix(event.target.value); }} aria-invalid={problem?.field === 'prefix' || undefined} />
          {error('prefix')}
        </label>
        <label className="billing-field">
          Next number
          <input value={nextNumber} inputMode="numeric" onChange={(event) => { setSaved(false); setNextNumber(event.target.value); }} aria-invalid={problem?.field === 'nextNumber' || undefined} />
          {error('nextNumber')}
        </label>
        <p className="billing-field-note" data-next-invoice="">Next invoice <strong>{nextText}</strong></p>
      </fieldset>
      <fieldset className="billing-group">
        <legend>Printed on invoices</legend>
        <label className="billing-field">
          Business name
          <input value={business.name} maxLength={limits.businessName} onChange={edit('name')} />
        </label>
        <label className="billing-field is-wide">
          Address
          <textarea value={business.address} maxLength={limits.businessAddress} rows={3} onChange={edit('address')} />
        </label>
        <label className="billing-field">
          Phone
          <input value={business.phone} maxLength={50} inputMode="tel" onChange={edit('phone')} />
        </label>
        <label className="billing-field">
          Email
          <input value={business.email} maxLength={200} type="email" onChange={edit('email')} />
        </label>
      </fieldset>
      <div className="billing-form-actions">
        <button type="submit" className="billing-button is-primary" disabled={busy || !changed}>Save settings</button>
        {saved && !changed ? <span className="billing-muted" role="status">Saved</span> : null}
        {error('form')}
        {problem?.stale ? <button type="button" className="billing-button" onClick={onReload}>Reload</button> : null}
      </div>
    </form>
  );
}
