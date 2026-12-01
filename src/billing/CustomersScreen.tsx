/** Customers: Name, Phone and Billing address in one table. New customer, and edit in place. */
import { useState } from 'react';
import { BillingHeader } from './BillingChrome.tsx';
import { readBilling, type BillingWriter, type WriteOutcome } from './http-transport.ts';
import { limits, type Customer } from './model.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { useDocumentTitle } from '../ui/document-title.ts';

type CustomerFields = Pick<Customer, 'name' | 'billingAddress' | 'phone' | 'email'>;

const blank: CustomerFields = { name: '', billingAddress: '', phone: '', email: '' };

/**
 * The customer fields as one compact form. `onSave` returns the write's outcome: a refusal is shown next to the
 * Save button, and a stale record offers a reload.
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
  const [problem, setProblem] = useState<{ message: string; stale: boolean } | null>(null);
  const set = (key: keyof CustomerFields) => (event: { target: { value: string } }) => setFields((current) => ({ ...current, [key]: event.target.value }));

  async function save() {
    if (!fields.name.trim()) {
      setProblem({ message: 'Enter a name.', stale: false });
      return;
    }
    setBusy(true);
    setProblem(null);
    const outcome = await onSave({ ...fields, name: fields.name.trim() });
    setBusy(false);
    if (!outcome.ok) setProblem({ message: outcome.message, stale: outcome.kind === 'stale' });
  }

  return (
    <form
      className="customer-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <label className="billing-field">
        Name
        <input value={fields.name} onChange={set('name')} maxLength={limits.customerName} autoFocus aria-invalid={problem && !fields.name.trim() ? true : undefined} />
      </label>
      <label className="billing-field">
        Phone
        <input value={fields.phone} onChange={set('phone')} maxLength={limits.phone} inputMode="tel" />
      </label>
      <label className="billing-field">
        Email
        <input value={fields.email} onChange={set('email')} maxLength={limits.email} type="email" />
      </label>
      <label className="billing-field is-wide">
        Billing address
        <textarea value={fields.billingAddress} onChange={set('billingAddress')} maxLength={limits.billingAddress} rows={2} />
      </label>
      <div className="billing-form-actions">
        <button type="submit" className="billing-button is-primary" disabled={busy}>{saveLabel}</button>
        <button type="button" className="billing-button is-quiet" onClick={onCancel} disabled={busy}>Cancel</button>
        {problem ? <p className="billing-error" role="alert">{problem.message}</p> : null}
        {problem?.stale && onReload ? <button type="button" className="billing-button" onClick={onReload}>Reload</button> : null}
      </div>
    </form>
  );
}

export function CustomersScreen({ send }: { send: BillingWriter }) {
  useDocumentTitle('Customers', 1);
  const { state, reload } = useBillingRead(() => readBilling<{ customers: Customer[] }>('list_customers'), []);
  const [editing, setEditing] = useState<string | null>(null);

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
        actions={<button type="button" className="billing-button is-primary" onClick={() => setEditing('new')} disabled={editing === 'new'}>New customer</button>}
      />
      {editing === 'new' ? (
        <div className="billing-panel">
          <CustomerForm saveLabel="Add customer" onSave={create} onCancel={() => setEditing(null)} />
        </div>
      ) : null}
      <ReadGate
        state={state}
        onRetry={reload}
        loading="Loading customers…"
        isEmpty={(value) => value.customers.length === 0}
        empty={<p>No customers yet.</p>}
      >
        {(value) => (
          <div className="billing-table-wrap">
            <table className="billing-table customer-table">
              <caption>Customers</caption>
              <thead>
                <tr>
                  <th scope="col" className="col-name">Name</th>
                  <th scope="col" className="col-phone">Phone</th>
                  <th scope="col" className="col-address">Billing address</th>
                  <th scope="col" className="col-edit"><span className="billing-sr">Edit</span></th>
                </tr>
              </thead>
              <tbody>
                {value.customers.map((customer) =>
                  editing === customer.customerId ? (
                    <tr key={customer.customerId} className="is-editing">
                      <td colSpan={4}>
                        <CustomerForm initial={customer} saveLabel="Save" onSave={(fields) => update(customer, fields)} onCancel={() => setEditing(null)} onReload={reloadForm} />
                      </td>
                    </tr>
                  ) : (
                    <tr key={customer.customerId}>
                      <td className="col-name">
                        <strong>{customer.name}</strong>
                        {customer.email ? <span className="billing-sub">{customer.email}</span> : null}
                      </td>
                      <td className="col-phone">{customer.phone}</td>
                      <td className="col-address billing-address">{customer.billingAddress}</td>
                      <td className="col-edit">
                        <button type="button" className="billing-button is-quiet" onClick={() => setEditing(customer.customerId)} aria-label={`Edit ${customer.name}`}>Edit</button>
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>
        )}
      </ReadGate>
    </section>
  );
}
