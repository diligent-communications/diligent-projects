import { useRef, useState, type ReactNode } from 'react';
import { exclusionsId, paperIds, papers, wordingFileLimit, type ListStatus, type PaperStatus, type WordingId, type WordingPack, type WordingStatus } from '../documents/wording.ts';
import { displayDate } from '../ui/display-date.ts';
import { SettingsRow } from '../shell/SettingsRow.tsx';
import { createDocumentsWriter, readDocuments } from './http-transport.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';
import { WordingDialog } from './WordingDialog.tsx';
import { useHostedSessionMode } from '../ui/HostedAuthGate.tsx';
import { ApprovedSourceSettings } from './ApprovedSourceSettings.tsx';

const exclusionTitle = 'Standard exclusions';
export function wordingDate(at: string) {
  return displayDate(at);
}

export function wordingSummary(status: PaperStatus | ListStatus, optional = false) {
  const list = 'rowCount' in status;
  if (!status.loaded || !status.loadedAt) return list || optional ? 'Not loaded.' : 'Not loaded. This document cannot be printed yet.';
  const loaded = `Loaded ${wordingDate(status.loadedAt)}.`;
  if (!list) return status.sample ? 'Sample wording. Cannot be issued.' : loaded;
  return `${status.sample ? 'Sample wording.' : loaded} ${status.rowCount} ${status.rowCount === 1 ? 'row' : 'rows'}.`;
}

export type DocumentSettingsRows = Partial<Record<WordingId | 'load-wording' | 'waiver-on-every-draw', ReactNode>>;
type RenderDocumentGroups = (rows: DocumentSettingsRows) => ReactNode;

export function DocumentsSettings({ render }: { render: RenderDocumentGroups }) {
  const { state, reload } = useBillingRead(() => readDocuments<WordingStatus>('wording_status'), []);
  const mode = useHostedSessionMode();
  const wording = state.status === 'ready' ? <DocumentsRows key={state.value.revision} initial={state.value} reload={reload} render={render} /> : render({
    [paperIds[0]!]: <ReadGate key="read-wording" state={state} onRetry={reload} what="document wording" loading="Loading document wording…">
      {() => null}
    </ReadGate>,
  });
  return <>{mode !== 'local' && <ApprovedSourceSettings />}{wording}</>;
}

export function DocumentsRows({ initial, reload, render }: { initial: WordingStatus; reload: () => void; render: RenderDocumentGroups }) {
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
  const rows: DocumentSettingsRows = Object.fromEntries(entries.map((entry) => [
    entry.id, <SettingsRow key={entry.id} id={entry.id} title={entry.title} description={wordingSummary(entry.status, entry.id === 'draw.authorization' || entry.id === 'change_order.authorization' || entry.id === 'proposal.allowance_disclosure')}>
      <button type="button" className="button" aria-label={`View ${entry.title}`} onClick={() => setPaper(entry.id)}>View</button>
    </SettingsRow>,
  ]));
  rows[switchId] = (
    <SettingsRow key={switchId} id={switchId} kind="switch" title="Lien waiver on every Draw" inputId={`setting-${switchId}`} refusal={rowRefusal(switchId)}
      description="Each Draw's invoice carries its waiver. A Draw cannot be issued until that wording is loaded.">
      <button id={`setting-${switchId}`} className="documents-switch" role="switch" type="button"
        aria-checked={status.waiverOnEveryDraw} aria-describedby={`setting-${switchId}-description${rowRefusal(switchId) ? ` setting-${switchId}-error` : ""}`} disabled={saving !== null}
        onClick={() => { void write(switchId, 'update_settings', { waiverOnEveryDraw: !status.waiverOnEveryDraw }); }} />
      {saving === switchId && <span className="settings-feedback" role="status">Saving…</span>}
    </SettingsRow>
  );
  rows['load-wording'] = (
    <SettingsRow key="load-wording" id="load-wording" title="Load wording" description="Load a wording file made for this business." refusal={rowRefusal('load-wording')}>
      <input ref={fileInput} type="file" hidden accept=".json,application/json" onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void loadFile(file);
      }} />
      <button type="button" className="button" disabled={saving !== null} onClick={() => fileInput.current?.click()}>Load…</button>
      {saving === 'load-wording' && <span className="settings-feedback" role="status">Saving…</span>}
    </SettingsRow>
  );
  return <>
    {render(rows)}
    {paper && <WordingDialog key={paper} paper={paper} title={paper === exclusionsId ? exclusionTitle : papers[paper].title}
      pending={saving === 'dialog'} onClose={() => setPaper(null)}
      onSave={(pack: WordingPack) => write('dialog', 'load_wording', { pack })}
      onRemove={() => write('dialog', 'remove_wording', { paper })} />}
  </>;
}
