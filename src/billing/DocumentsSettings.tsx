import { useRef, useState } from 'react';
import { exclusionsId, paperIds, papers, wordingFileLimit, type ListStatus, type PaperStatus, type WordingId, type WordingPack, type WordingStatus } from '../documents/wording.ts';
import { SettingsRow } from '../shell/SettingsRow.tsx';
import { createDocumentsWriter, readDocuments } from './http-transport.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { WordingDialog } from './WordingDialog.tsx';

const exclusionTitle = 'Standard exclusions';
const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

export function wordingDate(at: string) {
  return dateFormat.format(new Date(at));
}

export function wordingSummary(status: PaperStatus | ListStatus) {
  const list = 'rowCount' in status;
  if (!status.loaded || !status.loadedAt) return list ? 'Not loaded.' : 'Not loaded. This document cannot be printed yet.';
  const loaded = `Loaded ${wordingDate(status.loadedAt)}.`;
  if (!list) return status.sample ? 'Sample wording. Cannot be issued.' : loaded;
  return `${status.sample ? 'Sample wording.' : loaded} ${status.rowCount} ${status.rowCount === 1 ? 'row' : 'rows'}.`;
}

export function DocumentsSettings() {
  const { state, reload } = useBillingRead(() => readDocuments<WordingStatus>('wording_status'), []);
  return (
    <section className="documents-settings" aria-label="Documents">
      <h2 className="section-head">Documents</h2>
      <ReadGate state={state} onRetry={reload} what="document wording" loading="Loading document wording…">
        {(status) => <DocumentsRows key={status.revision} initial={status} reload={reload} />}
      </ReadGate>
    </section>
  );
}

export function DocumentsRows({ initial, reload }: { initial: WordingStatus; reload: () => void }) {
  const [status, setStatus] = useState(initial);
  const [paper, setPaper] = useState<WordingId | null>(null);
  const [send] = useState(createDocumentsWriter);
  const pending = useRef(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ row: string; message: string; stale?: boolean } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  async function write(row: string, operation: string, input: Record<string, unknown>) {
    if (pending.current) return 'Another document setting is saving.';
    pending.current = true;
    setSaving(row);
    setRefusal(null);
    const result = await send<WordingStatus>(operation, { baseRevision: status.revision, ...input });
    pending.current = false;
    setSaving(null);
    if (result.ok) {
      setStatus(result.data);
      return null;
    }
    if (row !== 'dialog') setRefusal({ row, message: result.message, stale: result.kind === 'stale' });
    return result.message;
  }

  async function loadFile(file: File) {
    const row = 'load-wording';
    if (file.size > wordingFileLimit) {
      setRefusal({ row, message: 'Choose a wording file at most 256 KB.' });
      return;
    }
    let pack: unknown;
    try {
      pack = JSON.parse(await file.text());
    } catch {
      setRefusal({ row, message: 'Choose a JSON wording file.' });
      return;
    }
    await write(row, 'load_wording', { pack });
  }

  function rowRefusal(row: string) {
    return refusal?.row === row ? {
      message: refusal.message,
      revert: () => { setRefusal(null); if (refusal.stale) reload(); },
    } : undefined;
  }

  const entries = [...paperIds.map((id) => ({ id, title: papers[id].title, status: status.papers[id] })),
    { id: exclusionsId, title: exclusionTitle, status: status.lists[exclusionsId] }] as const;
  const switchId = 'waiver-on-every-draw';
  return <>
    {entries.map((entry) => <SettingsRow key={entry.id} id={entry.id} title={entry.title} description={wordingSummary(entry.status)}>
      <button type="button" className="button" aria-label={`View ${entry.title}`} onClick={() => setPaper(entry.id)}>View</button>
    </SettingsRow>)}
    <SettingsRow id={switchId} title="Lien waiver on every Draw" inputId={`setting-${switchId}`} refusal={rowRefusal(switchId)}
      description="Each Draw's invoice carries its waiver. A Draw cannot be issued until that wording is loaded.">
      <button id={`setting-${switchId}`} className="documents-switch" role="switch" type="button"
        aria-checked={status.waiverOnEveryDraw} aria-describedby={`setting-${switchId}-description`} disabled={saving !== null}
        onClick={() => { void write(switchId, 'update_settings', { waiverOnEveryDraw: !status.waiverOnEveryDraw }); }} />
      {saving === switchId && <span className="settings-feedback" role="status">Saving…</span>}
    </SettingsRow>
    <SettingsRow id="load-wording" title="Load wording" description="Load a wording file made for this business." refusal={rowRefusal('load-wording')}>
      <input ref={fileInput} type="file" hidden accept=".json,application/json" onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void loadFile(file);
      }} />
      <button type="button" className="button" disabled={saving !== null} onClick={() => fileInput.current?.click()}>Load…</button>
      {saving === 'load-wording' && <span className="settings-feedback" role="status">Saving…</span>}
    </SettingsRow>
    {paper && <WordingDialog key={paper} paper={paper} title={paper === exclusionsId ? exclusionTitle : papers[paper].title}
      pending={saving === 'dialog'} onClose={() => setPaper(null)}
      onSave={(pack: WordingPack) => write('dialog', 'load_wording', { pack })}
      onRemove={() => write('dialog', 'remove_wording', { paper })} />}
  </>;
}
