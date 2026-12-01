import { useState } from 'react';
import { maxProposalTextLength } from '../estimate/proposal';
import { CellMessage } from '../grid/cells';
import type { JobDocument } from '../jobs/revision';
import type { ProposalField, ProposalSheetRow } from './estimate-sheet';

export function ProposalPane({ row, locked, field, onField, onSave, onRevert, onRemove }: {
  row: Extract<ProposalSheetRow, { kind: 'proposal-row' }>;
  locked: boolean;
  field?: ProposalField;
  onField: (field: ProposalField) => void;
  onSave: (field: ProposalField) => void;
  onRevert: () => void;
  onRemove: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const cost = 'costCents' in row.row ? row.row.costCents : null;
  const saved = {
    text: row.row.text,
    amount: cost === null ? '' : `${Math.trunc(cost / 100)}.${String(cost % 100).padStart(2, '0')}`,
  };
  const shown = locked ? saved : field ?? saved;

  function change(key: 'text' | 'amount', value: string) {
    const next = { text: shown.text, amount: shown.amount, [key]: value };
    if (next.text === saved.text && next.amount === saved.amount) onRevert();
    else onField(next);
  }

  return (
    <form className="estimate-helper" onSubmit={(event) => {
      event.preventDefault();
      if (!locked && field) onSave(field);
    }} onKeyDown={(event) => {
      if (event.key !== 'Escape' || (!field && !confirming)) return;
      event.preventDefault();
      if (confirming) setConfirming(false);
      else onRevert();
    }}>
      <label className="helper-field">
        {row.label}
        <textarea rows={3} maxLength={maxProposalTextLength} value={shown.text} readOnly={locked}
          onChange={(event) => change('text', event.target.value)} />
      </label>
      {row.hasCost ? (
        <label className="helper-field">
          Amount
          <input inputMode="decimal" placeholder="Unknown" value={shown.amount} readOnly={locked}
            onChange={(event) => change('amount', event.target.value)} />
        </label>
      ) : null}
      {!locked && field?.error ? <CellMessage onRevert={onRevert}>{field.error}</CellMessage> : null}
      {!locked ? (
        <div className="helper-actions">
          <button type="submit" className="button button-main" disabled={!field || confirming}>Save</button>
          {confirming ? (
            <span className="inline-confirm" role="group" aria-label={`Remove ${row.row.text}?`}>
              <span>Remove?</span>
              <button type="button" className="button" onClick={onRemove}>Remove</button>
              <button type="button" className="button" onClick={() => setConfirming(false)}>Cancel</button>
            </span>
          ) : <button type="button" className="button" onClick={() => setConfirming(true)}>Remove</button>}
        </div>
      ) : null}
    </form>
  );
}

export function ProposalPlans({ documents, selected, locked, onToggle }: {
  documents: readonly JobDocument[];
  selected: readonly string[];
  locked: boolean;
  onToggle: (id: string, checked: boolean) => void;
}) {
  if (documents.length === 0) return <p className="page-state">No documents</p>;
  return (
    <div className="estimate-helper">
      {documents.map(({ id, name }) => (
        <label className="proposal-document" key={id}>
          <input type="checkbox" checked={selected.includes(id)} disabled={locked}
            onChange={(event) => onToggle(id, event.target.checked)} />
          <span>{name}</span>
        </label>
      ))}
    </div>
  );
}
