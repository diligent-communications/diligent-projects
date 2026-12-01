/**
 * Customers: Name, Phone and Billing address on the grid, with the email on a phone's second line. A row's name opens
 * the customer in the helper pane to edit; New customer (the header's action) opens the same pane empty.
 */
import { useMemo, useState } from 'react';
import { BillingHeader } from './BillingChrome.tsx';
import { readBilling, type BillingWriter, type WriteOutcome } from './http-transport.ts';
import { limits, type Customer } from './model.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { useDocumentTitle } from '../ui/document-title.ts';
import { SheetGrid, type SheetColumn, type SheetRow } from '../grid/SheetGrid.tsx';
import { HelperPane } from '../shell/HelperPane.tsx';

export type CustomerFields = Pick<Customer, 'name' | 'billingAddress' | 'phone' | 'email'>;

const blank: CustomerFields = { name: '', billingAddress: '', phone: '', email: '' };

type FieldKey = keyof CustomerFields;
const fieldKeys: readonly FieldKey[] = ['name', 'phone', 'email', 'billingAddress'];

/** A refused write's problem: the field it names (from the refusal's `details.field`, such as `changes.phone`), or the form. */
export function customerProblem(outcome: Extract<WriteOutcome<unknown>, { ok: false }>): { field: FieldKey | 'form'; message: string; stale: boolean } {
  const named = typeof outcome.details.field === 'string' ? outcome.details.field.split('.').pop() : undefined;
  const field = fieldKeys.find((key) => key === named);
  if (outcome.kind === 'refused' && field) {
    const reason = typeof outcome.details.reason === 'string' ? outcome.details.reason : outcome.message;
    return { field, message: `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`, stale: false };
  }
  return { field: 'form', message: outcome.kind === 'stale' ? 'This customer was changed elsewhere. Nothing was saved.' : outcome.message, stale: outcome.kind === 'stale' };
}

/**
 * The customer fields as label-and-control rows, for the helper pane. `onSave` returns the write's outcome: a refusal
 * shows next to the field it names, anything else under the buttons, and a stale record offers a reload.
 */
export function CustomerForm({
  initial = blank,
  saveLabel,
  onSave,
  onCancel,
  onReload,
}: {
  initial?: CustomerFields;
  saveLabel: string;
  onSave: (fields: CustomerFields) => Promise<WriteOutcome<unknown>>;
  onCancel: () => void;
  onReload?: () => void;
}) {
  const [fields, setFields] = useState<CustomerFields>(() => ({ name: initial.name, billingAddress: initial.billingAddress, phone: initial.phone, email: initial.email }));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ field: FieldKey | 'form'; message: string; stale: boolean } | null>(null);
  const set = (key: FieldKey) => (event: { target: { value: string } }) => {
    setFields((current) => ({ ...current, [key]: event.target.value }));
    setProblem((current) => (current?.field === key ? null : current));
  };

  async function save() {
    if (!fields.name.trim()) {
      setProblem({ field: 'name', message: 'Enter a name.', stale: false });
      return;
    }
    setBusy(true);
    setProblem(null);
    const outcome = await onSave({ ...fields, name: fields.name.trim() });
    setBusy(false);
    if (!outcome.ok) setProblem(customerProblem(outcome));
  }

  const error = (key: FieldKey) => (problem?.field === key ? <p className="field-error" role="alert" data-field-error={key}>{problem.message}</p> : null);
  const invalid = (key: FieldKey) => (problem?.field === key ? true : undefined);

  return (
    <form
      className="customer-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label className="helper-field">
        Name
        <input value={fields.name} onChange={set('name')} maxLength={limits.customerName} autoFocus aria-invalid={invalid('name')} />
      </label>
      {error('name')}
      <label className="helper-field">
        Phone
        <input value={fields.phone} onChange={set('phone')} maxLength={limits.phone} inputMode="tel" aria-invalid={invalid('phone')} />
      </label>
      {error('phone')}
      <label className="helper-field">
        Email
        <input value={fields.email} onChange={set('email')} maxLength={limits.email} inputMode="email" aria-invalid={invalid('email')} />
      </label>
      {error('email')}
      <label className="helper-field">
        Billing address
        <textarea value={fields.billingAddress} onChange={set('billingAddress')} maxLength={limits.billingAddress} rows={3} aria-invalid={invalid('billingAddress')} />
      </label>
      {error('billingAddress')}
      <div className="helper-actions">
        <button type="submit" className="button" disabled={busy}>{saveLabel}</button>
        <button type="button" className="button button-plain" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
      {problem?.field === 'form' ? <p className="field-error" role="alert">{problem.message}</p> : null}
      {problem?.stale && onReload ? <button type="button" className="button" onClick={onReload}>Reload</button> : null}
    </form>
  );
}

/** Name, Phone, Billing address. Widths add up to 660 px, so all three fit beside the helper pane at a 1280 px window. */
export const customerColumns: SheetColumn[] = [
  { key: 'name', title: 'Name', type: 'text', width: 220 },
  { key: 'phone', title: 'Phone', type: 'text', width: 140 },
  { key: 'address', title: 'Billing address', type: 'text', width: 300, grow: true },
];

/** On a phone: the name with the email under it, and the phone on the right. */
export const customerNarrow = { main: 'name', side: 'phone', sideWidth: 120 };

/** The address on one line: its lines joined with commas. */
export function addressLine(address: string): string {
  return address.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(', ');
}

/** One grid row per customer. The name opens the customer in the helper pane. */
export function customerRows(customers: readonly Customer[], open: (customerId: string) => void): SheetRow[] {
  return customers.map((customer) => {
    const address = addressLine(customer.billingAddress);
    return {
      key: customer.customerId,
      className: 'customer-row',
      values: { name: customer.name, phone: customer.phone, address },
      cells: {
        name: (
          <div className="cell cell-main">
            <button type="button" className="row-title row-open" onClick={() => open(customer.customerId)}>{customer.name}</button>
            {customer.email ? <span className="row-narrow">{customer.email}</span> : null}
          </div>
        ),
        phone: <div className="cell cell-text cell-side"><span>{customer.phone}</span></div>,
        address: <div className="cell cell-text"><span title={customer.billingAddress || undefined}>{address}</span></div>,
      },
      fallback: (
        <>
          <button type="button" className="row-open" onClick={() => open(customer.customerId)}>{customer.name}</button>
          <span>{customer.phone}</span>
          <span>{address}</span>
        </>
      ),
    };
  });
}

export function CustomersScreen({ send }: { send: BillingWriter }) {
  useDocumentTitle('Customers', 1);
  const { state, reload } = useBillingRead(() => readBilling<{ customers: Customer[] }>('list_customers'), []);
  /** The customer open in the pane: its ID, 'new', or nothing. */
  const [editing, setEditing] = useState<string | null>(null);
  const customers = state.status === 'ready' ? state.value.customers : [];
  const open = editing && editing !== 'new' ? customers.find((one) => one.customerId === editing) ?? null : null;
  const rows = useMemo(() => customerRows(customers, setEditing), [customers]);

  async function create(fields: CustomerFields) {
    const outcome = await send<{ customer: Customer }>('create_customer', { ...fields });
    if (outcome.ok) {
      setEditing(null);
      reload();
    }
    return outcome;
  }

  async function update(customer: Customer, fields: CustomerFields) {
    const outcome = await send<{ customer: Customer }>('update_customer', { customerId: customer.customerId, baseRevision: customer.revision, changes: fields });
    if (outcome.ok) {
      setEditing(null);
      reload();
    }
    return outcome;
  }

  const reloadForm = () => {
    setEditing(null);
    reload();
  };

  return (
    <section className="billing-page" aria-label="Customers">
      <BillingHeader
        title="Customers"
        current="customers"
        actions={<button type="button" className="button button-main" onClick={() => setEditing('new')} disabled={editing === 'new'}>New customer</button>}
      />
      <ReadGate
        state={state}
        onRetry={reload}
        what="the customers"
        loading="Loading customers…"
        isEmpty={(value) => value.customers.length === 0}
        empty={<p>No customers yet.</p>}
      >
        {() => <SheetGrid table="customers" label="Customers" columns={customerColumns} narrow={customerNarrow} rows={rows} rowNoun="customers" empty="No customers yet." />}
      </ReadGate>
      <HelperPane open={editing === 'new' || open !== null} title={open ? open.name : 'New customer'} onClose={() => setEditing(null)}>
        {editing === 'new' ? <CustomerForm key="new" saveLabel="Add customer" onSave={create} onCancel={() => setEditing(null)} /> : null}
        {open ? <CustomerForm key={`${open.customerId}:${open.revision}`} initial={open} saveLabel="Save" onSave={(fields) => update(open, fields)} onCancel={() => setEditing(null)} onReload={reloadForm} /> : null}
      </HelperPane>
    </section>
  );
}
