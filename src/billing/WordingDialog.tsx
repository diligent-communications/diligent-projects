import { useEffect, useState } from 'react';
import { exclusionsId, papers, sampleWordingNotice, type PaperId, type Slot, type Slots, type WordingId, type WordingPack, type WordingRead } from '../documents/wording.ts';
import { FormDialog } from '../shell/FormDialog.tsx';
import { readDocuments } from './http-transport.ts';

const slotTitles: Record<Slot, string> = { body: 'Body', title: 'Title', citation: 'Citation', note: 'Note' };

type Draft = { slots: Slots } | { rows: string[] };
type ReadState = { value: WordingRead | null } | { error: string };

function beginDraft(paper: WordingId, record: WordingRead | null): Draft {
  if (paper === exclusionsId) return { rows: record && 'rows' in record ? record.rows : [''] };
  return { slots: record && 'slots' in record ? record.slots : { body: '' } };
}

export function wordingEditPack(paper: WordingId, draft: Draft, sample: boolean): WordingPack {
  const pack = { schema: 'wording-pack/v1' as const, source: 'Edited in Settings', sample };
  return 'rows' in draft ? { ...pack, lists: { [exclusionsId]: draft.rows } }
    : { ...pack, papers: { [paper as PaperId]: draft.slots } };
}

export function WordingDialog({ paper, title, pending, onClose, onSave, onRemove }: {
  paper: WordingId;
  title: string;
  pending: boolean;
  onClose: () => void;
  onSave: (pack: WordingPack) => Promise<string | null>;
  onRemove: () => Promise<string | null>;
}) {
  const [read, setRead] = useState<ReadState | null>(null);
  const [retry, setRetry] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void readDocuments<WordingRead>('read_wording', { paper }).then((result) => {
      if (!live) return;
      if (result.ok) setRead({ value: result.value });
      else if (result.code === 'wording_not_loaded') setRead({ value: null });
      else setRead({ error: result.message });
    });
    return () => { live = false; };
  }, [paper, retry]);

  const ready = read && 'value' in read ? read : null;
  const record = ready?.value ?? null;
  const readError = read && 'error' in read ? read.error : null;
  const isList = paper === exclusionsId;
  const slots = isList ? [] : Object.keys(papers[paper].limits) as Slot[];

  async function submit() {
    if (pending || (!draft && !removing)) return;
    setError(null);
    const problem = removing ? await onRemove() : await onSave(wordingEditPack(paper, draft!, record?.sample === true));
    if (problem) setError(problem);
    else onClose();
  }

  function cancel() {
    if (pending) return;
    if (draft || removing) {
      setDraft(null);
      setRemoving(false);
      setError(null);
    } else onClose();
  }

  if (draft) return <WordingEditor title={title} paper={paper} draft={draft} pending={pending} sample={record?.sample === true}
    error={error} onChange={setDraft} onClose={cancel} onSubmit={() => { void submit(); }} />;

  return (
    <FormDialog title={title} onClose={cancel} onSubmit={() => { void submit(); }} actions={<>
      <button type="button" className="button" disabled={pending} onClick={cancel}>{removing ? 'Cancel' : 'Close'}</button>
      {readError && <button type="button" className="button" onClick={() => { setRead(null); setRetry((count) => count + 1); }}>Retry</button>}
      {ready && !removing && <>
        {record && <button type="button" className="button" onClick={() => setRemoving(true)}>Remove…</button>}
        <button type="button" className="button button-main" onClick={() => setDraft(beginDraft(paper, record))}>Edit</button>
      </>}
      {removing && <button type="submit" className="button button-main" disabled={pending}>Remove wording</button>}
    </>}>
      {!read && <p role="status">Loading wording…</p>}
      {readError && <p className="field-error" role="alert">{readError}</p>}
      {record?.sample && <p className="settings-sample-notice">{sampleWordingNotice}</p>}
      {removing && <p>Remove this wording?</p>}
      {ready && !removing && <>
        {record ? <p className="settings-wording-source">{record.source} · {new Date(record.loadedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</p> : <p>Not loaded.</p>}
        {record && 'slots' in record && slots.map((slot) => record.slots[slot] ? (
          <div className="helper-field" key={slot}><strong>{slotTitles[slot]}</strong><p className="settings-wording-text">{record.slots[slot]}</p></div>
        ) : null)}
        {record && 'rows' in record && <ol className="settings-wording-text">{record.rows.map((row, index) => <li key={index}>{row}</li>)}</ol>}
      </>}
      {error && <p className="field-error" role="alert">{error}</p>}
    </FormDialog>
  );
}

export function WordingEditor({ title, paper, draft, pending, sample, error, onChange, onClose, onSubmit }: {
  title: string;
  paper: WordingId;
  draft: Draft;
  pending: boolean;
  sample: boolean;
  error: string | null;
  onChange: (draft: Draft) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return <FormDialog title={title} onClose={onClose} onSubmit={onSubmit} actions={<>
    <button type="button" className="button" disabled={pending} onClick={onClose}>Cancel</button>
    <button type="submit" className="button button-main" disabled={pending}>Save</button>
  </>}>
      {sample && <p className="settings-sample-notice">{sampleWordingNotice}</p>}
      {'slots' in draft && paper !== exclusionsId && <>
        {(Object.keys(papers[paper].limits) as Slot[]).map((slot) => <label className="helper-field" key={slot}>
          {slotTitles[slot]}
          <textarea className="form-input settings-wording-editor" rows={slot === 'body' ? 6 : 2}
            maxLength={(papers[paper].limits as Partial<Record<Slot, number>>)[slot]}
            readOnly={pending} aria-invalid={error ? true : undefined} value={draft.slots[slot] ?? ''}
            onChange={(event) => onChange({ slots: { ...draft.slots, [slot]: event.target.value } })} />
        </label>)}
        <div className="settings-wording-fields">
          <span>Available fields</span>
          <ul>{papers[paper].fields.map((field) => <li key={field}><code>{`{${field}}`}</code></li>)}</ul>
        </div>
      </>}
      {'rows' in draft && <>
        {draft.rows.map((row, index) => <div className="helper-field" key={index}>
          <label className="helper-field">{`Exclusion ${index + 1}`}
            <textarea className="form-input settings-wording-editor" rows={2} maxLength={500} readOnly={pending} value={row}
              onChange={(event) => onChange({ rows: draft.rows.map((item, slot) => slot === index ? event.target.value : item) })} />
          </label>
          <button type="button" className="button" disabled={pending} aria-label={`Remove exclusion ${index + 1}`}
            onClick={() => onChange({ rows: draft.rows.filter((_, slot) => slot !== index) })}>Remove row</button>
        </div>)}
        <button type="button" className="button" disabled={pending || draft.rows.length >= 50}
          onClick={() => onChange({ rows: [...draft.rows, ''] })}>Add row</button>
      </>}
      {error && <p className="field-error" role="alert">{error}</p>}
    </FormDialog>;
}
