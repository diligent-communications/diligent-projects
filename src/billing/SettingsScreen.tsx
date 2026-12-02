import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { BillingHeader } from './BillingChrome.tsx';
import { nextNumberPreview } from './display.ts';
import { readBilling, type BillingWriter, type SettingsView } from './http-transport.ts';
import { contractFields, contractSignerLimit, contractTextLimit } from './contract-wording.ts';
import { limits, prefixPattern } from './model.ts';
import { waiverFields, waiverSignerLimit, waiverTextLimit } from './waiver.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { WordingDialog } from './WordingDialog.tsx';
import { useDocumentTitle } from '../ui/document-title.ts';
import { removeStatusItem, setStatusItem } from '../shell/status.ts';
import { SettingsRow } from '../shell/SettingsRow.tsx';

export function SettingsScreen({ send, children }: { send: BillingWriter; children?: ReactNode }) {
  const title = children ? 'Settings' : 'Billing settings';
  useDocumentTitle(title, 1);
  const { state, reload } = useBillingRead(() => readBilling<SettingsView>('get_settings'), []);
  return (
    <section className="billing-page" aria-label={title}>
      <BillingHeader title={title} current="settings" />
      {children}
      <ReadGate state={state} onRetry={reload} what="the settings" loading="Loading settings…">
        {(settings) => <SettingsForm settings={settings} send={send} />}
      </ReadGate>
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
  | readonly ['business', keyof SettingsView['business']]
  | readonly ['waivers', keyof SettingsView['waivers']]
  | readonly ['contract', keyof SettingsView['contract']];

type Row = {
  id: string;
  title: string;
  description: string;
  field: Field;
  maxLength?: number;
  inputMode?: 'numeric' | 'tel' | 'email';
  fields?: readonly string[];
};

const sections: { title: string; rows: Row[] }[] = [
  { title: 'Invoice numbers', rows: [
    { id: 'prefix', title: 'Invoice prefix', description: 'Goes in front of every invoice number.', field: ['prefix'], maxLength: 12 },
    { id: 'nextNumber', title: 'Next number', description: 'The next invoice takes this number. It only moves up.', field: ['nextNumber'], inputMode: 'numeric' },
  ] },
  { title: 'Printed on invoices', rows: [
    { id: 'business-name', title: 'Business name', description: 'Printed at the top of invoices, proposals and contracts.', field: ['business', 'name'], maxLength: limits.businessName },
    { id: 'business-address', title: 'Address', description: 'Printed under the business name.', field: ['business', 'address'], maxLength: limits.businessAddress },
    { id: 'business-phone', title: 'Phone', description: 'Printed with the address.', field: ['business', 'phone'], maxLength: limits.phone, inputMode: 'tel' },
    { id: 'business-email', title: 'Email', description: 'Printed with the address.', field: ['business', 'email'], maxLength: limits.email, inputMode: 'email' },
  ] },
  { title: 'Lien waivers', rows: [
    { id: 'progress-waiver', title: 'Progress waiver wording', description: 'Printed with every Draw invoice that is not the Final Draw.', field: ['waivers', 'progressText'], fields: waiverFields, maxLength: waiverTextLimit },
    { id: 'final-waiver', title: 'Final waiver wording', description: "Printed with the Final Draw's invoice. A Final Draw cannot be issued without it.", field: ['waivers', 'finalText'], fields: waiverFields, maxLength: waiverTextLimit },
    { id: 'signer-name', title: 'Waiver signer name', description: 'Printed on the signature line of every waiver.', field: ['waivers', 'signerName'], maxLength: waiverSignerLimit },
    { id: 'signer-title', title: 'Waiver signer title', description: "Printed under the waiver signer's name.", field: ['waivers', 'signerTitle'], maxLength: waiverSignerLimit },
  ] },
  { title: 'Contract', rows: [
    { id: 'contract-wording', title: 'Contract wording', description: 'Printed as the terms of every contract.', field: ['contract', 'text'], fields: contractFields, maxLength: contractTextLimit },
    { id: 'contract-signer-name', title: 'Contract signer name', description: "Printed on the contractor's signature line.", field: ['contract', 'signerName'], maxLength: contractSignerLimit },
    { id: 'contract-signer-title', title: 'Contract signer title', description: "Printed under the contract signer's name.", field: ['contract', 'signerTitle'], maxLength: contractSignerLimit },
  ] },
];

function rowValue(settings: SettingsView, field: Field): string {
  switch (field[0]) {
    case 'prefix':
    case 'nextNumber': return String(settings[field[0]]);
    case 'business': return settings.business[field[1]];
    case 'waivers': return settings.waivers[field[1]];
    case 'contract': return settings.contract[field[1]];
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
  return { input: { [group]: { [key!]: text } } };
}

type Edit = { text?: string; state?: 'saving' | 'saved' | 'refused'; error?: string; stale?: boolean };

export function SettingsForm({ settings, send }: { settings: SettingsView; send: BillingWriter }) {
  const latest = useRef(settings);
  const queue = useRef(Promise.resolve());
  const pending = useRef(new Set<string>());
  const [saved, setSaved] = useState(settings);
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [dialog, setDialog] = useState<Row | null>(null);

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
    const previous = rowValue(latest.current, row.field);
    if (text === previous || (row.field[0] === 'nextNumber' && invoiceNumber(text) === latest.current.nextNumber)) {
      if (row.fields) setDialog(null);
      else if (edits[row.id]?.text !== undefined) change(row.id, {});
      return;
    }
    const patch = rowPatch(row.field, text);
    if (patch.error !== undefined) {
      change(row.id, { text, state: 'refused', error: patch.error });
      return;
    }
    pending.current.add(row.id);
    change(row.id, { text, state: 'saving' });
    // Local commits take turns. External changes fail the server's revision check.
    queue.current = queue.current.then(async () => {
      if (previous !== rowValue(latest.current, row.field)) {
        pending.current.delete(row.id);
        change(row.id, { text, state: 'refused', error: 'This setting changed elsewhere. Revert to use the saved value.', stale: true });
        return;
      }
      const result = await send<SettingsView>('update_settings', { baseRevision: latest.current.revision, ...patch.input });
      pending.current.delete(row.id);
      if (!result.ok) {
        change(row.id, { text, state: 'refused', error: result.message, stale: result.kind === 'stale' });
        return;
      }
      latest.current = result.data;
      setSaved(result.data);
      change(row.id, { state: 'saved' });
      if (row.fields) setDialog(null);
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
    const { id, fields } = row;
    const value = rowValue(saved, row.field);
    const edit = edits[id] ?? {};
    const inputId = `setting-${id}`;
    const errorId = `${inputId}-error`;
    const describedBy = `${inputId}-description${edit.error ? ` ${errorId}` : ''}`;
    const shortField = {
      id: inputId,
      className: 'form-input',
      value: edit.text ?? value,
      maxLength: row.maxLength,
      readOnly: edit.state === 'saving',
      'aria-invalid': Boolean(edit.error) || undefined,
      'aria-describedby': describedBy,
      onChange: (event: { target: { value: string } }) => change(id, { text: event.target.value, stale: edit.stale, error: edit.stale ? edit.error : undefined }),
      onBlur: (event: { currentTarget: { value: string } }) => {
        if (!edit.error) save(row, event.currentTarget.value);
      },
      onKeyDown: (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || (id === 'business-address' && event.shiftKey)) return;
        event.preventDefault();
        save(row, event.currentTarget.value);
      },
    };
    return (
      <SettingsRow key={id} id={id} title={row.title} description={row.description} inputId={fields ? undefined : inputId}
        refusal={edit.error && (!fields || dialog?.id !== id) ? { message: edit.error, revert: () => revert(id) } : undefined}>
        <div className="settings-entry">
          {fields ? <>
            <span className="settings-wording-summary">
              <span>{value ? 'Set' : 'Not set'}</span>
              {value ? <span className="settings-wording-line">{value.split(/\r?\n/, 1)[0]}</span> : null}
            </span>
            <button className="button" type="button" aria-label={`Edit ${row.title}`}
              aria-describedby={describedBy} onClick={() => setDialog(row)}>Edit</button>
          </> : id === 'business-address' ? <textarea {...shortField} rows={1} /> : <input {...shortField} inputMode={row.inputMode} />}
          {edit.state === 'saved' ? <span className="settings-feedback" role="status">Saved</span> : null}
          {edit.state === 'saving' ? <span className="settings-feedback" role="status">Saving…</span> : null}
        </div>
      </SettingsRow>
    );
  }

  const refusedNumber = Boolean(edits.prefix?.error || edits.nextNumber?.error);
  return (
    <div className="form-page settings-form">
      {sections.map(({ title, rows }, index) => (
        <section key={title} aria-label={title}>
          <h2 className="section-head">{title}</h2>
          {rows.map(renderRow)}
          {index === 0 ? (
            <SettingsRow id="next-invoice" title="Next invoice" description="What the next invoice will be numbered.">
              <span className="settings-value" data-next-invoice="">
                {nextInvoiceText(edits.prefix?.text ?? saved.prefix, edits.nextNumber?.text ?? String(saved.nextNumber), refusedNumber)}
              </span>
            </SettingsRow>
          ) : null}
        </section>
      ))}
      {dialog?.fields && dialog.maxLength !== undefined ? (
        <WordingDialog title={dialog.title} value={rowValue(saved, dialog.field)} fields={dialog.fields} maxLength={dialog.maxLength}
          pending={edits[dialog.id]?.state === 'saving'} error={edits[dialog.id]?.error}
          onClose={() => {
            if (!edits[dialog.id]?.stale) change(dialog.id, {});
            setDialog(null);
          }}
          onSave={(text) => save(dialog, text)} />
      ) : null}
    </div>
  );
}
