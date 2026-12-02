import { useEffect, useRef, useState } from 'react';
import { billBytesMatch, type BillDocumentBytes, type JobWriter } from './client.ts';
import { readChosenFile, showDocument, type DocumentStore } from './draws-documents.ts';
import { errorMessage, formatMoney, messageForCode, parseMoney, type DrawBook, type VendorBill } from './model.ts';
import { sha256HexBytes } from './packet.ts';
import { billDocumentBlobType, billDocumentOpenMode, billFileAccept, lookupBills, readBillDocumentView, suggestMatches, unresolvedBills } from './vendor-bills.ts';
import { type Apply, type ReadBillDocument } from './draws-screen-shared.ts';
import { VendorBillDialog } from './VendorBillDialog.tsx';
import { heldBillAfterReadback, type HeldVendorBill } from './vendor-bill-dialog.ts';

export function VendorBillPanel({
  book,
  apply,
  run,
  heldBill,
  setHeldBill,
  busy,
  documents,
  standalone,
  readDocument,
}: {
  book: DrawBook;
  apply: Apply;
  run: JobWriter['run'];
  heldBill: HeldVendorBill | null;
  setHeldBill: (held: HeldVendorBill | null) => void;
  busy: boolean;
  documents: DocumentStore;
  standalone: boolean;
  readDocument: ReadBillDocument;
}) {
  const unresolved = unresolvedBills(book);
  const [query, setQuery] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const held = heldBillAfterReadback(heldBill, book);
  useEffect(() => {
    if (heldBill && !held) setHeldBill(null);
  }, [heldBill, held, setHeldBill]);
  const found = query.trim() ? lookupBills(book, query) : [];
  return (
    <details className="vendor-panel" open={unresolved.bills.length > 0}>
      <summary>
        Vendor bills · {unresolved.bills.length} unresolved ({formatMoney(unresolved.totalCents)})
      </summary>
      <div className="vendor-body">
        <section aria-label="Unresolved vendor bills">
          <h2 className="section-head">Review matches</h2>
          {unresolved.bills.length === 0 ? <p className="draws-meta">Every vendor bill is counted on a line.</p> : null}
          <ul className="bill-list">
            {unresolved.bills.map((bill) => {
              const suggestions = suggestMatches(book, bill.billId);
              return (
                <li key={bill.billId} className="bill-card" data-bill-id={bill.billId}>
                  <p className="bill-head">
                    <span>
                      {bill.vendorLabel} · {bill.billNumber}
                    </span>
                    <span className="draws-num">{formatMoney(bill.amountCents)}</span>
                  </p>
                  <p className="draws-meta">{bill.description || 'No description'}</p>
                  {suggestions.length === 0 ? <p className="draws-meta">No suggested line.</p> : null}
                  <ul className="suggestions">
                    {suggestions.map((suggestion) => (
                      <li key={suggestion.lineId}>
                        <span>
                          {suggestion.label} <small className="draws-meta">({suggestion.reasons.join('; ')})</small>
                        </span>
                        <span className="suggestion-actions">
                          <button type="button" className="button" disabled={busy} onClick={() => void apply({ type: 'attach_bill', billId: bill.billId, lineId: suggestion.lineId })}>
                            Accept
                          </button>
                          <button
                            type="button"
                            className="button button-plain"
                            disabled={busy}
                            onClick={() => void apply({ type: 'reject_bill_match', billId: bill.billId, lineId: suggestion.lineId })}
                          >
                            Reject
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                  <AttachSelect book={book} billId={bill.billId} apply={apply} busy={busy} />
                  <BillTools bill={bill} apply={apply} busy={busy} documents={documents} standalone={standalone} readDocument={readDocument} />
                </li>
              );
            })}
          </ul>
        </section>
        <section aria-label="Invoice lookup">
          <h2 className="section-head">Invoice lookup</h2>
          <label className="draws-field">
            <span>Search vendor, number, description or cost code</span>
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <ul className="bill-list">
            {found.map((bill) => {
              const line = book.lines.find((item) => item.lineId === bill.attachedLineId);
              return (
                <li key={bill.billId} className="bill-card">
                  <p className="bill-head">
                    <span>
                      {bill.vendorLabel} · {bill.billNumber}
                    </span>
                    <span className="draws-num">{formatMoney(bill.amountCents)}</span>
                  </p>
                  <p className="draws-meta">
                    {bill.source === 'manual_upload' ? 'Uploaded by hand' : 'From bill feed'} · {line ? `Counted on ${line.label}` : 'Unresolved'}
                  </p>
                  {line ? (
                    <button type="button" className="button button-plain" disabled={busy} onClick={() => void apply({ type: 'detach_bill', billId: bill.billId })}>
                      Return to unresolved
                    </button>
                  ) : (
                    <AttachSelect book={book} billId={bill.billId} apply={apply} busy={busy} />
                  )}
                  <BillTools bill={bill} apply={apply} busy={busy} documents={documents} standalone={standalone} readDocument={readDocument} />
                </li>
              );
            })}
          </ul>
        </section>
        <div>
          <button ref={addButton} type="button" className="button" onClick={() => setDialogOpen(true)}>
            Add a bill by hand
          </button>
        </div>
        {dialogOpen ? <VendorBillDialog
          book={book} busy={busy} held={held} run={run}
          onSaved={(file) => {
            if (file && standalone) documents.set(file.document.sha256, { bytes: file.bytes, document: file.document });
          }}
          onClose={(result, draft) => {
            if (result === 'saved') setHeldBill(null);
            else if (draft) setHeldBill(heldBillAfterReadback(draft, book));
            setDialogOpen(false);
            requestAnimationFrame(() => addButton.current?.focus());
          }}
        /> : null}
      </div>
    </details>
  );
}

/** A bill's file (open, download or attach one) and, while it is unattached, Edit and Remove. */
function BillTools({
  bill,
  apply,
  busy,
  documents,
  standalone,
  readDocument,
}: {
  bill: VendorBill;
  apply: Apply;
  busy: boolean;
  documents: DocumentStore;
  standalone: boolean;
  readDocument: ReadBillDocument;
}) {
  const [mode, setMode] = useState<'none' | 'edit' | 'remove'>('none');
  const fromBill = () => ({
    vendorLabel: bill.vendorLabel,
    billNumber: bill.billNumber,
    description: bill.description,
    amount: (bill.amountCents / 100).toFixed(2),
    costCode: bill.costCode ?? '',
  });
  const [fields, setFields] = useState(fromBill);
  const [problem, setProblem] = useState<string | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const unattached = bill.attachedLineId == null;
  const stored = bill.document ? documents.get(bill.document.sha256) : undefined;
  const [saving, setSaving] = useState(false);
  const [opening, setOpening] = useState(false);
  // Standalone the bytes are in memory; against the server they are read back when asked for.
  const canOpen = stored != null || (readDocument != null && bill.documentSha256 != null);
  const openMode = stored ? billDocumentOpenMode(stored.document) : bill.document ? billDocumentOpenMode(bill.document) : 'download';

  async function openFile() {
    if (stored) {
      showDocument(stored.bytes, stored.document.fileName, billDocumentOpenMode(stored.document), billDocumentBlobType(stored.document));
      return;
    }
    if (!readDocument) return;
    setOpening(true);
    setProblem(null);
    let read: BillDocumentBytes | null;
    try {
      read = await readDocument(bill.billId, bill.documentSha256);
    } catch {
      read = null;
    } finally {
      setOpening(false);
    }
    // Only the file this bill record points at is shown: the bytes must hash to the bill's own SHA-256.
    if (!read || !billBytesMatch(read, bill.documentSha256, sha256HexBytes)) {
      setProblem(messageForCode('unknown_document'));
      return;
    }
    const view = readBillDocumentView(bill.document, read);
    showDocument(read.bytes, view.fileName, view.mode, view.blobType);
  }

  async function save() {
    let cents: number | null;
    try {
      cents = parseMoney(fields.amount);
    } catch (caught) {
      setProblem(errorMessage(caught));
      return;
    }
    if (cents == null) {
      setProblem(messageForCode('bill_field_required'));
      return;
    }
    const changes = {
      vendorLabel: fields.vendorLabel,
      billNumber: fields.billNumber,
      description: fields.description,
      amountCents: cents,
      costCode: fields.costCode.trim() ? fields.costCode : null,
    };
    // The correction form is locked while its save is out, so the answer never closes over newer edits.
    setSaving(true);
    let refused: string | null;
    try {
      refused = await apply({ type: 'update_bill', billId: bill.billId, changes });
    } finally {
      setSaving(false);
    }
    setProblem(refused);
    if (refused == null) setMode('none');
  }

  async function attachFile(chosen: File | undefined) {
    setProblem(null);
    const read = await readChosenFile(chosen);
    setFileKey((key) => key + 1);
    if (read == null) return;
    if (typeof read === 'string') {
      setProblem(read);
      return;
    }
    const refused = await apply({ type: 'attach_bill_document', billId: bill.billId, document: read.document }, { documentBytes: read.bytes });
    setProblem(refused);
    if (refused == null && standalone) documents.set(read.document.sha256, { bytes: read.bytes, document: read.document });
  }

  return (
    <div className="bill-tools">
      {bill.document ? (
        <p className="draws-meta">
          File {bill.document.fileName} ({Math.max(1, Math.round(bill.document.byteLength / 1024))} KB)
          {canOpen ? (
            <>
              {' '}
              <button type="button" className="link-button" disabled={opening} onClick={() => void openFile()}>
                {opening ? 'Reading…' : openMode === 'open' ? 'Open' : 'Download'}
              </button>
            </>
          ) : null}
        </p>
      ) : (
        <label className="draws-field is-inline">
          <span>Attach file</span>
          <input key={fileKey} type="file" accept={billFileAccept} disabled={busy} onChange={(event) => void attachFile(event.target.files?.[0])} />
        </label>
      )}
      {unattached && mode === 'none' ? (
        <span className="suggestion-actions">
          <button
            type="button"
            className="button button-plain"
            disabled={busy}
            onClick={() => {
              setFields(fromBill());
              setProblem(null);
              setMode('edit');
            }}
          >
            Edit
          </button>
          <button type="button" className="button button-plain" disabled={busy} onClick={() => setMode('remove')}>
            Remove…
          </button>
        </span>
      ) : null}
      {unattached && mode === 'remove' ? (
        <span className="confirm-inline" role="group" aria-label="Remove bill">
          <span>Remove {bill.vendorLabel} · {bill.billNumber} from the invoice lookup?</span>
          <button
            type="button"
            className="button draws-danger"
            disabled={busy}
            onClick={() =>
              void apply({ type: 'remove_bill', billId: bill.billId }).then((refused) => {
                setProblem(refused);
                if (refused == null) setMode('none');
              })
            }
          >
            Remove bill
          </button>
          <button type="button" className="button button-plain" onClick={() => setMode('none')}>
            Keep it
          </button>
        </span>
      ) : null}
      {unattached && mode === 'edit' ? (
        <form
          className="upload-form"
          aria-label="Correct bill"
          aria-busy={saving || undefined}
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset className="draws-fieldset" disabled={saving}>
            {(
              [
                ['vendorLabel', 'Vendor'],
                ['billNumber', 'Bill number'],
                ['description', 'Description'],
                ['amount', 'Amount'],
                ['costCode', 'Cost code (optional)'],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="draws-field">
                <span>{label}</span>
                <input value={fields[key]} inputMode={key === 'amount' ? 'decimal' : undefined} onChange={(event) => setFields({ ...fields, [key]: event.target.value })} />
              </label>
            ))}
            <button type="submit" className="button" disabled={busy || saving}>
              Save bill
            </button>
            <button type="button" className="button button-plain" onClick={() => setMode('none')}>
              Cancel
            </button>
          </fieldset>
        </form>
      ) : null}
      {problem ? (
        <p className="draws-error" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}

function AttachSelect({ book, billId, apply, busy }: { book: DrawBook; billId: string; apply: Apply; busy: boolean }) {
  return (
    <label className="draws-field is-inline">
      <span>Attach to</span>
      <select
        value=""
        disabled={busy}
        onChange={(event) => {
          if (event.target.value) void apply({ type: 'attach_bill', billId, lineId: event.target.value });
        }}
      >
        <option value="">Choose a line…</option>
        {book.lines.map((line) => (
          <option key={line.lineId} value={line.lineId}>
            {line.label}
            {line.costCode ? ` (${line.costCode})` : ''}
          </option>
        ))}
      </select>
    </label>
  );
}
