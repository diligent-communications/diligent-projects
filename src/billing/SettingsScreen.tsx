/**
 * Settings: rows of label, value and control under section headings.
 * The next invoice number previews as it will print. A refused value shows on its own row. "Saved" goes to the footer.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { BillingHeader } from './BillingChrome.tsx';
import { nextNumberPreview } from './display.ts';
import { readBilling, type BillingWriter, type SettingsView } from './http-transport.ts';
import { contractSignerLimit, contractTextLimit, type ContractWording } from './contract-wording.ts';
import { limits, prefixPattern, type Business } from './model.ts';
import { waiverSignerLimit, waiverTextLimit, type WaiverSettings } from './waiver.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { useDocumentTitle } from '../ui/document-title.ts';
import { removeStatusItem, setStatusItem } from '../shell/status.ts';

export function SettingsScreen({ send, children }: { send: BillingWriter; children?: ReactNode }) {
  const title = children ? 'Settings' : 'Billing settings';
  useDocumentTitle(title, 1);
  const { state, reload, set } = useBillingRead(() => readBilling<SettingsView>('get_settings'), []);
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  useEffect(() => () => removeStatusItem('billing-settings'), []);
  return (
    <section className="billing-page" aria-label={title}>
      <BillingHeader title={title} current="settings" />
      {children}
      <ReadGate state={state} onRetry={reload} what="the settings" loading="Loading settings…">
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

/** How the next invoice will print, or a dash while the prefix or number would not be taken. */
export function nextInvoiceText(prefix: string, nextNumber: string, refused: boolean): string {
  const value = /^\d+$/.test(nextNumber.trim()) ? Number(nextNumber.trim()) : null;
  if (refused || !prefixPattern.test(prefix) || value === null || value < 1) return '—';
  return nextNumberPreview(prefix, value);
}

/** One settings row: its label, its control, and under them the row's own refusal. */
function Row({ id, label, children, error }: { id: string; label: string; children: ReactNode; error?: ReactNode }) {
  return (
    <div className="form-row" data-setting={id}>
      <label className="form-label" htmlFor={`setting-${id}`}>{label}</label>
      <div className="settings-control">{children}</div>
      {error}
    </div>
  );
}

export function SettingsForm({ settings, send, justSaved, onSaved, onReload }: { settings: SettingsView; send: BillingWriter; justSaved: boolean; onSaved: (value: SettingsView) => void; onReload: () => void }) {
  const [prefix, setPrefix] = useState(settings.prefix);
  const [nextNumber, setNextNumber] = useState(String(settings.nextNumber));
  const [business, setBusiness] = useState<Business>(settings.business);
  const [waivers, setWaivers] = useState<WaiverSettings>(settings.waivers);
  const [contract, setContract] = useState<ContractWording>(settings.contract);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ field: Field; message: string; stale: boolean } | null>(null);
  const [saved, setSaved] = useState(justSaved);

  const nextValue = /^\d+$/.test(nextNumber.trim()) ? Number(nextNumber.trim()) : null;
  const prefixOk = prefixPattern.test(prefix);
  const nextText = nextInvoiceText(prefix, nextNumber, problem?.field === 'prefix' || problem?.field === 'nextNumber');
  const waiversChanged = (Object.keys(waivers) as (keyof WaiverSettings)[]).some((key) => waivers[key] !== settings.waivers[key]);
  const contractChanged = (Object.keys(contract) as (keyof ContractWording)[]).some((key) => contract[key] !== settings.contract[key]);
  const changed = contractChanged || waiversChanged || prefix !== settings.prefix || nextValue !== settings.nextNumber || (Object.keys(business) as (keyof Business)[]).some((key) => business[key] !== settings.business[key]);
  const edited = () => {
    setSaved(false);
    setProblem((current) => (current?.stale ? current : null));
  };
  const edit = (key: keyof Business) => (event: { target: { value: string } }) => {
    edited();
    setBusiness((current) => ({ ...current, [key]: event.target.value }));
  };

  const editWaiver = (key: keyof WaiverSettings) => (event: { target: { value: string } }) => {
    edited();
    setWaivers((current) => ({ ...current, [key]: event.target.value }));
  };

  const editContract = (key: keyof ContractWording) => (event: { target: { value: string } }) => {
    edited();
    setContract((current) => ({ ...current, [key]: event.target.value }));
  };

  // The footer says whether these settings are saved; the page keeps only what needs a choice.
  useEffect(() => {
    const state = changed ? 'unsaved' : saved ? 'saved' : 'clean';
    if (state === 'clean') return removeStatusItem('billing-settings');
    setStatusItem({
      key: 'billing-settings',
      name: 'Settings',
      short: state === 'saved' ? 'Saved' : 'Not saved',
      detail: state === 'saved' ? `Billing settings saved, revision ${settings.revision}.` : 'Billing settings have changes that are not saved yet.',
      tone: state === 'saved' ? 'ok' : 'attention',
      state,
    });
  }, [changed, saved, settings.revision]);
  useEffect(() => () => removeStatusItem('billing-settings'), []);

  async function save() {
    if (!prefixOk) return setProblem({ field: 'prefix', message: 'Use up to 12 letters, digits or "-".', stale: false });
    if (nextValue === null || nextValue < 1) return setProblem({ field: 'nextNumber', message: 'Enter a whole number, 1 or more.', stale: false });
    setBusy(true);
    setProblem(null);
    const input: Record<string, unknown> = { baseRevision: settings.revision, business };
    if (waiversChanged) input.waivers = waivers;
    if (contractChanged) input.contract = contract;
    if (prefix !== settings.prefix) input.prefix = prefix;
    if (nextValue !== settings.nextNumber) input.nextNumber = nextValue;
    const outcome = await send<SettingsView>('update_settings', input);
    setBusy(false);
    if (!outcome.ok) return setProblem({ field: outcome.kind === 'refused' ? fieldFor(outcome.code) : 'form', message: outcome.kind === 'stale' ? 'These settings were changed elsewhere. Nothing was saved.' : outcome.message, stale: outcome.kind === 'stale' });
    onSaved(outcome.data);
  }

  const error = (field: Field) => (problem?.field === field ? <p className="field-error" role="alert">{problem.message}</p> : null);

  return (
    <form
      className="form-page settings-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <h2 className="section-head">Invoice numbers</h2>
      <Row id="prefix" label="Invoice prefix" error={error('prefix')}>
        <input id="setting-prefix" value={prefix} maxLength={12} onChange={(event) => { edited(); setPrefix(event.target.value); }} aria-invalid={problem?.field === 'prefix' || undefined} />
      </Row>
      <Row id="nextNumber" label="Next number" error={error('nextNumber')}>
        <input id="setting-nextNumber" value={nextNumber} inputMode="numeric" onChange={(event) => { edited(); setNextNumber(event.target.value); }} aria-invalid={problem?.field === 'nextNumber' || undefined} />
      </Row>
      <div className="form-row" data-setting="next-invoice">
        <span className="form-label">Next invoice</span>
        <span className="settings-value" data-next-invoice="">{nextText}</span>
      </div>

      <h2 className="section-head">Printed on invoices</h2>
      <Row id="business-name" label="Business name">
        <input id="setting-business-name" value={business.name} maxLength={limits.businessName} onChange={edit('name')} />
      </Row>
      <Row id="business-address" label="Address">
        <textarea id="setting-business-address" value={business.address} maxLength={limits.businessAddress} rows={3} onChange={edit('address')} />
      </Row>
      <Row id="business-phone" label="Phone">
        <input id="setting-business-phone" value={business.phone} maxLength={50} inputMode="tel" onChange={edit('phone')} />
      </Row>
      <Row id="business-email" label="Email">
        <input id="setting-business-email" value={business.email} maxLength={200} inputMode="email" onChange={edit('email')} />
      </Row>

      <h2 className="section-head">Lien waivers</h2>
      <Row id="progress-waiver" label="Progress waiver wording">
        <textarea id="setting-progress-waiver" value={waivers.progressText} maxLength={waiverTextLimit} rows={3} onChange={editWaiver('progressText')} />
      </Row>
      <Row id="final-waiver" label="Final waiver wording">
        <textarea id="setting-final-waiver" value={waivers.finalText} maxLength={waiverTextLimit} rows={3} onChange={editWaiver('finalText')} />
      </Row>
      <Row id="signer-name" label="Signer name">
        <input id="setting-signer-name" value={waivers.signerName} maxLength={waiverSignerLimit} onChange={editWaiver('signerName')} />
      </Row>
      <Row id="signer-title" label="Signer title">
        <input id="setting-signer-title" value={waivers.signerTitle} maxLength={waiverSignerLimit} onChange={editWaiver('signerTitle')} />
      </Row>

      <h2 className="section-head">Contract</h2>
      <Row id="contract-wording" label="Contract wording">
        <textarea id="setting-contract-wording" value={contract.text} maxLength={contractTextLimit} rows={3} onChange={editContract('text')} />
      </Row>
      <Row id="contract-signer-name" label="Signer name">
        <input id="setting-contract-signer-name" value={contract.signerName} maxLength={contractSignerLimit} onChange={editContract('signerName')} />
      </Row>
      <Row id="contract-signer-title" label="Signer title">
        <input id="setting-contract-signer-title" value={contract.signerTitle} maxLength={contractSignerLimit} onChange={editContract('signerTitle')} />
      </Row>

      <div className="form-actions">
        <button type="submit" className="button button-main" disabled={busy || !changed}>Save settings</button>
        {error('form')}
        {problem?.stale ? <button type="button" className="button" onClick={onReload}>Reload</button> : null}
      </div>
    </form>
  );
}
