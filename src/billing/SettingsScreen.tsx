import { lazy, Suspense, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { nextNumberPreview } from './display.ts';
import { readBilling, type BillingWriter, type LogoRead, type SettingsView } from './http-transport.ts';
import { limits, maxLogoBytes, prefixPattern, type BusinessLogo } from './model.ts';
import { bytesToBase64 } from '../draws/client.ts';
import { DrawsError, formatMoney, parseMoney } from '../draws/model.ts';
import { isIsoDate } from '../schedule/model.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { DocumentsSettings } from './DocumentsSettings.tsx';
import type { SettingsRowId, SettingsSection } from '../settings/sections.ts';
import { removeStatusItem, setStatusItem } from '../shell/status.ts';
import { SettingsRow, type SettingsControlKind } from '../shell/SettingsRow.tsx';

const LetterheadPreview = lazy(() => import('../documents/LetterheadPreview.tsx'));

export function BillingSettings({ send, section }: { send: BillingWriter; section: BillingSection | null }) {
  const { state, reload } = useBillingRead(() => readBilling<SettingsView>('get_settings'), []);
  return (
    <div className="settings-form" hidden={section === null}>
      <ReadGate state={state} onRetry={reload} what="the settings" loading="Loading settings…">
        {(settings) => <SettingsForm settings={settings} send={send} section={section} />}
      </ReadGate>
    </div>
  );
}

type BillingSection = Extract<SettingsSection, { id: 'business' | 'invoices' | 'documents' }>;

export function SettingsGroup({ group, children }: { group: SettingsSection['groups'][number]; children: ReactNode }) {
  return (
    <section className="settings-group" data-settings-group={group.id} aria-label={group.title}>
      <h3>{group.title}</h3>
      <div className="settings-block">{children}</div>
    </section>
  );
}

function invoiceNumber(text: string): number | null {
  const value = /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** How the next invoice will print, or a dash while its prefix or number would not be taken. */
export function nextInvoiceText(prefix: string, nextNumber: string, refused: boolean): string {
  const value = invoiceNumber(nextNumber);
  return refused || !prefixPattern.test(prefix) || value === null ? '—' : nextNumberPreview(prefix, value);
}

type Field =
  | readonly ['prefix' | 'nextNumber']
  | readonly ['business', keyof SettingsView['business']];

type Row = {
  id: string;
  title: string;
  description: string;
  field: Field;
  maxLength?: number;
  kind: SettingsControlKind;
  inputMode?: 'numeric' | 'decimal' | 'tel' | 'email';
  explicitSave?: boolean;
};

const fieldRows: Partial<Record<BillingSection['groups'][number]['rows'][number], Row>> = Object.fromEntries(([
    { id: 'prefix', kind: 'short-text', title: 'Invoice prefix', description: 'Goes in front of every invoice number.', field: ['prefix'], maxLength: 12 },
    { id: 'nextNumber', kind: 'number', title: 'Next number', description: 'The next invoice takes this number. It only moves up.', field: ['nextNumber'], inputMode: 'numeric' },
    { id: 'business-name', kind: 'long-text', title: 'Business name', description: 'Printed at the top of invoices, proposals and contracts.', field: ['business', 'name'], maxLength: limits.businessName },
    { id: 'business-address', kind: 'long-text', title: 'Address', description: 'Printed under the business name.', field: ['business', 'address'], maxLength: limits.businessAddress },
    { id: 'business-phone', kind: 'short-text', title: 'Phone', description: 'Printed with the address.', field: ['business', 'phone'], maxLength: limits.phone, inputMode: 'tel' },
    { id: 'business-email', kind: 'long-text', title: 'Email', description: 'Printed with the address.', field: ['business', 'email'], maxLength: limits.email, inputMode: 'email' },
    { id: 'business-website', kind: 'long-text', title: 'Website', description: 'Printed with the address.', field: ['business', 'website'], maxLength: limits.businessWebsite },
    { id: 'signer-name', kind: 'short-text', title: 'Signer', description: 'The person who signs for the business on every document.', field: ['business', 'signerName'], maxLength: limits.businessSigner },
    { id: 'signer-title', kind: 'short-text', title: "Signer's title", description: "Printed under the signer's name.", field: ['business', 'signerTitle'], maxLength: limits.businessSigner },
    { id: 'contractor-registration-number', kind: 'short-text', title: 'Contractor registration number', description: 'Optional. Enter the number from your Washington registration.', field: ['business', 'contractorRegistrationNumber'], maxLength: limits.contractorRegistrationNumber, explicitSave: true },
    { id: 'contractor-registration-expiration', kind: 'short-text', title: 'Registration expiration date', description: 'Optional. Use YYYY-MM-DD.', field: ['business', 'contractorRegistrationExpirationDate'], explicitSave: true },
    { id: 'contractor-bond-or-deposit', kind: 'short-text', title: 'Bond or deposit amount', description: 'Optional. Enter dollars and cents.', field: ['business', 'contractorBondOrDepositCents'], inputMode: 'decimal', explicitSave: true },
] satisfies Row[]).map((row) => [row.id, row]));

function rowValue(settings: SettingsView, field: Field): string {
  switch (field[0]) {
    case 'prefix':
    case 'nextNumber': return String(settings[field[0]]);
    case 'business': {
      const value = settings.business[field[1]];
      return typeof value === 'number' ? formatMoney(value) : value ?? '';
    }
  }
}

export function rowPatch([group, key]: Field, text: string) {
  if (group === 'prefix') {
    return prefixPattern.test(text) ? { input: { prefix: text } } : { error: 'Use up to 12 letters, digits or "-".' };
  }
  if (group === 'nextNumber') {
    const number = invoiceNumber(text);
    return number === null ? { error: 'Enter a whole number, 1 or more.' } : { input: { nextNumber: number } };
  }
  const trimmed = text.trim();
  switch (key) {
    case 'contractorRegistrationNumber':
      return { input: { business: { [key]: trimmed || null } } };
    case 'contractorRegistrationExpirationDate':
      return trimmed && !isIsoDate(trimmed)
        ? { error: 'Enter a real date in YYYY-MM-DD format.' }
        : { input: { business: { [key]: trimmed || null } } };
    case 'contractorBondOrDepositCents': {
      if (!trimmed) return { input: { business: { [key]: null } } };
      // Validate the notice amount before the shared parser removes grouping commas.
      if (!/^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(trimmed)) {
        return { error: 'Enter dollars and cents, like 1250.00 or 1,250.00.' };
      }
      try {
        return { input: { business: { [key]: parseMoney(trimmed) } } };
      } catch (error) {
        if (!(error instanceof DrawsError)) throw error;
        return { error: error.message };
      }
    }
    default:
      return { input: { business: { [key!]: text } } };
  }
}

type Edit = {
  text?: string;
  originalValue?: string;
  state?: 'saving' | 'saved' | 'refused';
  error?: string;
  stale?: boolean;
};

const logoId = 'business-logo';

function LogoThumbnail({ sha256 }: { sha256: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    let objectUrl: string | undefined;
    void readBilling<LogoRead>('read_logo').then((result) => {
      if (!live) return;
      if (!result.ok || result.value.document.sha256 !== sha256) {
        setError(result.ok ? 'The logo changed. Reload Settings.' : result.message);
        return;
      }
      const bytes = Uint8Array.from(atob(result.value.bytesBase64), (byte) => byte.charCodeAt(0));
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: result.value.document.mediaType }));
      setUrl(objectUrl);
    });
    return () => {
      live = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [sha256, attempt]);
  if (error) return <div className="settings-refusal">
    <span className="field-error" role="alert">{error}</span>
    <button type="button" className="button" onClick={() => { setError(null); retry((count) => count + 1); }}>Retry</button>
  </div>;
  return url ? <img className="settings-logo-thumbnail" src={url} alt="Business logo" /> : null;
}

function LogoRow({ logo, edit, save, revert }: {
  logo: BusinessLogo | null; edit: Edit; save: (file: File | null) => void; revert: () => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [confirm, setConfirm] = useState(false);
  const disabled = edit.state === 'saving' || edit.stale;
  return (
    <SettingsRow id={logoId} title="Logo"
      description={logo ? 'Printed at the top of every document.' : 'No logo. The business name prints in its place.'}
      refusal={edit.error ? { message: edit.error, revert } : undefined}>
      <input ref={fileInput} type="file" hidden accept="image/png,image/jpeg" aria-label="Choose logo file"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) save(file);
        }} />
      <div className="settings-entry settings-logo">
        {logo && <LogoThumbnail key={logo.sha256} sha256={logo.sha256} />}
        {confirm ? <>
          <button type="button" className="button is-danger" onClick={() => { setConfirm(false); save(null); }}>Remove logo</button>
          <button type="button" className="button" onClick={() => setConfirm(false)}>Cancel</button>
        </> : <>
          <button type="button" className="button" disabled={disabled} onClick={() => fileInput.current?.click()}>{logo ? 'Replace…' : 'Add…'}</button>
          {logo && <button type="button" className="button" disabled={disabled} onClick={() => setConfirm(true)}>Remove…</button>}
        </>}
        {edit.state === 'saved' ? <span className="settings-feedback" role="status">Saved</span> : null}
        {edit.state === 'saving' ? <span className="settings-feedback" role="status">Saving…</span> : null}
      </div>
    </SettingsRow>
  );
}

export function SettingsForm({ settings, send, section }: { settings: SettingsView; send: BillingWriter; section: BillingSection | null }) {
  const latest = useRef(settings);
  const queue = useRef(Promise.resolve());
  const pending = useRef(new Set<string>());
  const [saved, setSaved] = useState(settings);
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [letterheadOpen, setLetterheadOpen] = useState(false);

  const statuses = Object.values(edits);
  const saving = statuses.some((edit) => edit.state === 'saving');
  const unsaved = statuses.some((edit) => edit.text !== undefined || edit.error);
  const didSave = statuses.some((edit) => edit.state === 'saved');
  useEffect(() => {
    if (!saving && !unsaved && !didSave) return removeStatusItem('billing-settings');
    setStatusItem({
      key: 'billing-settings',
      name: 'Settings',
      short: saving ? 'Saving' : unsaved ? 'Not saved' : 'Saved',
      detail: saving ? 'Saving a settings row.' : unsaved ? 'A settings row has an unsaved change.' : `Billing settings saved, revision ${saved.revision}.`,
      tone: saving ? 'busy' : unsaved ? 'attention' : 'ok',
      state: saving ? 'saving' : unsaved ? 'unsaved' : 'saved',
    });
  }, [saving, unsaved, didSave, saved.revision]);
  useEffect(() => () => removeStatusItem('billing-settings'), []);

  function change(id: string, edit: Edit) {
    setEdits((current) => ({ ...current, [id]: edit }));
  }

  function save(row: Row, text: string) {
    if (pending.current.has(row.id) || edits[row.id]?.stale) return;
    const draft = { text, originalValue: edits[row.id]?.originalValue };
    const current = rowValue(latest.current, row.field);
    const previous = draft.originalValue ?? current;
    const refuseConflict = () => change(row.id, {
      ...draft, state: 'refused', error: 'This setting changed elsewhere. Revert to use the saved value.', stale: true,
    });
    // Matching the old value is only a no-op if the saved field still matches it too.
    if (previous !== current) {
      refuseConflict();
      return;
    }
    if (text === previous || (row.field[0] === 'nextNumber' && invoiceNumber(text) === latest.current.nextNumber)) {
      if (edits[row.id]?.text !== undefined) change(row.id, {});
      return;
    }
    const patch = rowPatch(row.field, text);
    if (patch.error !== undefined) {
      change(row.id, { ...draft, state: 'refused', error: patch.error });
      return;
    }
    pending.current.add(row.id);
    change(row.id, { ...draft, state: 'saving' });
    // Local commits take turns. External changes fail the server's revision check.
    queue.current = queue.current.then(async () => {
      if (previous !== rowValue(latest.current, row.field)) {
        pending.current.delete(row.id);
        refuseConflict();
        return;
      }
      const result = await send<SettingsView>('update_settings', { baseRevision: latest.current.revision, ...patch.input });
      pending.current.delete(row.id);
      if (!result.ok) {
        change(row.id, { ...draft, state: 'refused', error: result.message, stale: result.kind === 'stale' });
        return;
      }
      latest.current = result.data;
      setSaved(result.data);
      change(row.id, { state: 'saved' });
    });
  }

  function saveLogo(file: File | null) {
    if (pending.current.has(logoId)) return;
    const previous = latest.current.logo?.sha256;
    pending.current.add(logoId);
    change(logoId, { state: 'saving' });
    queue.current = queue.current.then(async () => {
      try {
        if (latest.current.logo?.sha256 !== previous) {
          change(logoId, { state: 'refused', error: 'The logo changed elsewhere. Revert to use the saved logo.', stale: true });
          return;
        }
        let upload = {};
        if (file) {
          if (file.size < 1 || file.size > maxLogoBytes) {
            change(logoId, { state: 'refused', error: 'The logo must be from 1 byte to 1 MB.' });
            return;
          }
          upload = {
            document: { fileName: file.name, mediaType: file.type },
            documentBase64: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
          };
        }
        const result = await send<{ logo: BusinessLogo | null }>(file ? 'set_logo' : 'remove_logo', { baseRevision: latest.current.revision, ...upload });
        if (!result.ok) {
          change(logoId, { state: 'refused', error: result.message, stale: result.kind === 'stale' });
          return;
        }
        latest.current = { ...latest.current, logo: result.data.logo, revision: result.revision };
        setSaved(latest.current);
        change(logoId, { state: 'saved' });
      } catch {
        change(logoId, { state: 'refused', error: 'The logo file could not be read.' });
      } finally {
        pending.current.delete(logoId);
      }
    });
  }

  function revert(id: string) {
    if (pending.current.has(id)) return;
    if (!edits[id]?.stale) {
      change(id, {});
      return;
    }
    pending.current.add(id);
    change(id, { ...edits[id], error: undefined, state: 'saving' });
    queue.current = queue.current.then(async () => {
      const result = await readBilling<SettingsView>('get_settings');
      pending.current.delete(id);
      if (!result.ok) {
        change(id, { ...edits[id], state: 'refused', error: result.message });
        return;
      }
      latest.current = result.value;
      setSaved(result.value);
      change(id, {});
    });
  }

  function renderRow(row: Row) {
    const { id } = row;
    const value = rowValue(saved, row.field);
    const edit = edits[id] ?? {};
    const action = value && edit.text?.trim() === '' ? 'Clear' : 'Save';
    const inputId = `setting-${id}`;
    const errorId = `${inputId}-error`;
    const describedBy = `${inputId}-description${edit.error ? ` ${errorId}` : ''}`;
    const shortField = {
      id: inputId,
      className: 'form-input',
      value: edit.text ?? value,
      maxLength: row.maxLength,
      autoComplete: row.explicitSave ? 'off' : undefined,
      readOnly: edit.state === 'saving',
      'aria-invalid': Boolean(edit.error) || undefined,
      'aria-describedby': describedBy,
      onChange: (event: { target: { value: string } }) => {
        const text = event.target.value;
        change(id, row.explicitSave && text === value && !edit.stale ? {} : {
          text,
          // An explicit draft keeps the value the user saw when typing began, even if another row refreshes Settings.
          originalValue: row.explicitSave ? edit.originalValue ?? value : undefined,
          stale: edit.stale,
          error: edit.stale ? edit.error : undefined,
        });
      },
      onBlur: (event: { currentTarget: { value: string } }) => {
        if (!row.explicitSave && !edit.error) save(row, event.currentTarget.value);
      },
      onKeyDown: (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (row.explicitSave || event.key !== 'Enter' || event.nativeEvent.isComposing || (id === 'business-address' && event.shiftKey)) return;
        event.preventDefault();
        save(row, event.currentTarget.value);
      },
    };
    const entry = (
      <div className="settings-entry">
        {id === 'business-address' ? <textarea {...shortField} rows={1} /> : <input {...shortField} inputMode={row.inputMode} />}
        {edit.state === 'saved' ? <span className="settings-feedback" role="status">Saved</span> : null}
        {edit.state === 'saving' ? <span className="settings-feedback" role="status">Saving…</span> : null}
      </div>
    );
    return (
      <SettingsRow key={id} id={id} title={row.title} description={row.description} inputId={inputId} kind={row.kind}
        refusal={edit.error ? { message: edit.error, revert: () => revert(id) } : undefined}>
        {row.explicitSave ? (
          <form className="settings-notice-entry" onSubmit={(event) => {
            event.preventDefault();
            const input = event.currentTarget.querySelector('input');
            input?.focus();
            if (edit.text !== undefined) save(row, edit.text);
          }}>
            {entry}
            {edit.text !== undefined && !edit.stale ? (
              <div className="settings-entry">
                <button type="submit" className="button" aria-label={`${action} ${row.title.toLowerCase()}`} disabled={edit.state === 'saving'}>{action}</button>
                {!edit.error ? <button type="button" className="button" aria-label={`Cancel editing ${row.title.toLowerCase()}`} disabled={edit.state === 'saving'} onClick={(event) => {
                  event.currentTarget.form?.querySelector('input')?.focus();
                  revert(id);
                }}>Cancel</button> : null}
              </div>
            ) : null}
          </form>
        ) : entry}
      </SettingsRow>
    );
  }

  const groups = section?.groups;

  function renderGroups(documents: Partial<Record<SettingsRowId, ReactNode>> = {}) {
    return groups?.map((group) => (
      <SettingsGroup key={group.id} group={group}>
        {group.rows.map((id) => {
          const field = fieldRows[id];
          if (field) return renderRow(field);
          if (id === logoId) return <LogoRow key={id} logo={saved.logo} edit={edits[id] ?? {}} save={saveLogo} revert={() => revert(id)} />;
          if (id === 'letterhead') return (
            <SettingsRow key={id} id={id} title="Letterhead" description="How the top and foot of every document will print.">
              <button type="button" className="button" disabled={saving} onClick={() => setLetterheadOpen(true)}>Preview…</button>
              {letterheadOpen ? <Suspense fallback={null}><LetterheadPreview onClose={() => setLetterheadOpen(false)} /></Suspense> : null}
            </SettingsRow>
          );
          if (id !== 'next-invoice') return documents[id];
          return (
            <SettingsRow key={id} id={id} title="Next invoice" description="What the next invoice will be numbered.">
              <span className="settings-value" data-next-invoice="">
                {nextInvoiceText(edits.prefix?.text ?? saved.prefix, edits.nextNumber?.text ?? String(saved.nextNumber), Boolean(edits.prefix?.error || edits.nextNumber?.error))}
              </span>
            </SettingsRow>
          );
        })}
      </SettingsGroup>
    ));
  }

  return section?.id === 'documents' ? <DocumentsSettings render={renderGroups} /> : renderGroups();
}
