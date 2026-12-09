import { useRef, useState, type FormEvent } from 'react';
import {
  contractTemplateIdPattern, maxApprovedFormBytes, maxContractPinBytes, maxContractTemplateBytes,
} from '../documents/approved-source-limits.ts';
import { bytesToBase64 } from '../draws/client.ts';
import { SettingsRow } from '../shell/SettingsRow.tsx';
import { getHostedRuntimeStatus, isHostedOffline } from '../ui/hosted-session.ts';
import { useHostedAwaitingConnection } from '../ui/HostedAuthGate.tsx';
import { newRequestId, readDocuments, type ReadOutcome } from './http-transport.ts';
import { ReadGate, useBillingRead } from './ReadGate.tsx';

type SourceStatus = {
  state: 'verified' | 'missing' | 'unverified' | 'unreadable';
  version?: number;
  approvalScope: 'synthetic_fixture' | 'agency_registry' | 'private_approval';
  /** Present when a private approval governs this workspace: whether this version is the approved one. */
  approved?: boolean;
};
type FormStatus = SourceStatus & { form: string; title: string; revision: string; registryRevision: string };
/** Readiness only. Which exact files are approved stays in protected server configuration. */
type PrivateApprovalStatus = { state: 'active' | 'unavailable'; intake: boolean; render: boolean; complete: boolean };
type Inventory = {
  revision: number; templates: SourceStatus[]; templateIntakeAvailable: boolean; formIntakeAvailable: boolean;
  forms: FormStatus[]; privateApproval?: PrivateApprovalStatus;
};
type SourceKind = 'template' | 'form';
type Submission = {
  kind: SourceKind; baseRevision: number; requestId: string; workspace: string; file: File; pin?: File; form?: string;
};

const connectedFetch: typeof fetch = (resource, options) => fetch(resource, { ...options, redirect: 'manual', cache: 'no-store' });

async function readInventory(): Promise<ReadOutcome<Inventory>> {
  const [templates, forms] = await Promise.all([
    readDocuments<Omit<Inventory, 'forms' | 'formIntakeAvailable'>>('template_status', {}, connectedFetch),
    readDocuments<Pick<Inventory, 'revision' | 'forms'> & { formIntakeAvailable?: unknown }>('form_status', {}, connectedFetch),
  ]);
  if (!templates.ok) return templates;
  if (!forms.ok) return forms;
  if (templates.value.revision !== forms.value.revision) {
    return { ok: false, code: 'stale_base_revision', message: 'Approved sources changed while loading. Refresh their status.' };
  }
  return {
    ok: true,
    value: {
      ...templates.value,
      templateIntakeAvailable: templates.value.templateIntakeAvailable === true,
      // Older hosted builds always accepted the registry form, so an absent flag keeps that behavior.
      formIntakeAvailable: forms.value.formIntakeAvailable !== false,
      forms: forms.value.forms,
    },
  };
}

function displaySource(source: SourceStatus) {
  if (source.state === 'missing') return 'No version loaded.';
  const approval = { synthetic_fixture: 'Synthetic fixture', agency_registry: 'Agency registry', private_approval: 'Private approval' }[source.approvalScope];
  const verification = { verified: 'Verified', unverified: 'Verification failed', unreadable: 'Storage unavailable' }[source.state];
  const current = source.approved === false ? ' Not approved for this release.' : '';
  return `Selected version ${source.version}. ${verification}. ${approval}.${current}`;
}

function displayPrivateApproval(status: PrivateApprovalStatus | undefined) {
  if (!status) return null;
  if (status.state === 'unavailable') return 'The private source approval for this workspace is unavailable. Uploads and working Contracts are off.';
  return [
    status.intake ? 'Intake is open for this account.' : 'Intake is closed.',
    status.complete ? 'The approved set is complete.' : 'The approved set is incomplete.',
    status.render ? 'Working Contract checks are open.' : 'Working Contract checks are closed.',
  ].join(' ');
}

function selectedFile(data: FormData, field: string, max: number, message: string) {
  const file = data.get(field);
  if (!(file instanceof File) || !file.size || file.size > max) throw new Error(message);
  return file;
}

async function uploadInput(submission: Submission) {
  const { file, pin, form, baseRevision, requestId } = submission;
  const bytesBase64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
  if (!pin) return { form, bytesBase64, baseRevision, requestId };
  let pinData: unknown;
  try {
    pinData = JSON.parse((await pin.text()).replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Choose a readable contract pin JSON file.');
  }
  const templateId = (pinData as { templateId?: unknown } | null)?.templateId;
  if (typeof templateId !== 'string' || !contractTemplateIdPattern.test(templateId.trim())) {
    throw new Error('Choose a reviewed pin with a template ID.');
  }
  return { templateId: templateId.trim(), pin: pinData, docxBase64: bytesBase64, baseRevision, requestId };
}

function intakeAvailable(kind: SourceKind, inventory: Inventory) {
  return kind === 'template' ? inventory.templateIntakeAvailable : inventory.formIntakeAvailable;
}

export function ApprovedSourceSettings() {
  const { state, reload } = useBillingRead(readInventory, []);
  const awaitingConnection = useHostedAwaitingConnection();
  const [selected, setSelected] = useState<SourceKind | null>(null);
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean } | null>(null);
  const pending = useRef<Submission | null>(null);
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>, kind: SourceKind, inventory: Inventory) {
    event.preventDefault();
    const { revision, forms } = inventory;
    const isTemplate = kind === 'template';
    if (!intakeAvailable(kind, inventory)) return;
    const runtime = getHostedRuntimeStatus();
    if (sending.current || runtime.kind !== 'active' || runtime.mode !== 'cloudflare_access'
      || !runtime.identity || isHostedOffline(runtime)) return;
    setFeedback(null);
    try {
      const data = new FormData(event.currentTarget);
      const workspace = JSON.stringify(runtime.identity);
      const submission = pending.current ?? {
        kind, baseRevision: revision, requestId: newRequestId('approved-source'), workspace,
        file: selectedFile(data, 'original', isTemplate ? maxContractTemplateBytes : maxApprovedFormBytes,
          isTemplate ? 'Choose a DOCX up to 8 MB.' : 'Choose a PDF up to 4 MB.'),
        pin: isTemplate ? selectedFile(data, 'pin', maxContractPinBytes, 'Choose a reviewed pin up to 512 KB.') : undefined,
        form: isTemplate ? undefined : forms[0]?.form,
      };
      if (submission.workspace !== workspace) throw new Error('Reconnect to the original workspace to retry this request.');
      sending.current = true;
      setBusy(true);
      const input = await uploadInput(submission);
      if (getHostedRuntimeStatus() !== runtime || isHostedOffline(runtime)) {
        throw new Error('Reconnect to the same workspace before submitting.');
      }
      const operation = submission.kind === 'template' ? 'load_contract_template' : 'load_form';
      const result = await readDocuments<{ loaded: boolean }>(operation, input, connectedFetch);
      if (result.ok) {
        pending.current = null;
        setSelected(null);
        setFeedback({ message: result.value.loaded ? 'Source verified and selected.' : 'The selected version is already verified.' });
        reload();
      } else if (result.code === 'server_unreachable' || result.code === 'approved_source_unavailable'
        || result.code === 'unauthorized') {
        pending.current = submission;
        setFeedback({ message: 'The save could not be confirmed. Refresh status or retry the same request.', error: true });
      } else {
        pending.current = null;
        setFeedback({ message: result.message, error: true });
        if (result.code === 'stale_base_revision' || result.code === 'approved_source_authorization_required') reload();
      }
    } catch (error) {
      setFeedback({ message: error instanceof Error ? error.message : 'The files could not be read.', error: true });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function sourceControls(kind: SourceKind, inventory: Inventory) {
    const isTemplate = kind === 'template';
    if (!intakeAvailable(kind, inventory)) return null;
    const activeSelection = selected !== null && !intakeAvailable(selected, inventory) ? null : selected;
    if (activeSelection !== kind) {
      return <button type="button" className="button" disabled={awaitingConnection || busy || activeSelection !== null} onClick={() => {
        pending.current = null;
        setFeedback(null);
        setSelected(kind);
      }}>Choose {isTemplate ? 'DOCX and pin' : 'PDF'}…</button>;
    }
    return (
      <form className="settings-notice-entry" onSubmit={(event) => { void submit(event, kind, inventory); }}>
        <div className="settings-source-files">
          <label>{isTemplate ? 'Original DOCX' : 'Original PDF'}
            <input name="original" type="file" accept={isTemplate ? '.docx' : '.pdf'} required disabled={busy || pending.current !== null} />
          </label>
          {isTemplate && <label>Reviewed pin JSON
            <input name="pin" type="file" accept=".json" required disabled={busy || pending.current !== null} />
          </label>}
        </div>
        <div className="settings-entry">
          <button type="submit" className="button" disabled={awaitingConnection || busy}>
            {busy ? 'Verifying…' : pending.current ? 'Retry same request' : 'Verify and load'}
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => {
            pending.current = null;
            setSelected(null);
            setFeedback(null);
            reload();
          }}>{pending.current ? 'Close and refresh' : 'Cancel'}</button>
        </div>
      </form>
    );
  }

  return (
    <section className="settings-group" aria-label="Approved sources">
      <h3>Approved sources</h3>
      <ReadGate state={state} onRetry={reload} what="approved sources" loading="Checking approved sources…">
        {(inventory) => <div className="settings-block">
          <SettingsRow id="approved-template" title="Original contract template"
            description={[
              inventory.templates.length
                ? `DOCX and pin JSON. ${inventory.templates.map(displaySource).join(' ')}`
                : inventory.templateIntakeAvailable ? 'DOCX and reviewed pin JSON. No version loaded.' : 'No version loaded.',
              inventory.templateIntakeAvailable ? null : 'Template uploads are unavailable.',
            ].filter(Boolean).join(' ')}>
            {sourceControls('template', inventory)}
          </SettingsRow>
          {inventory.forms.map((form) => <SettingsRow key={form.form} id="approved-notice" title="Washington L&I Notice to Customer"
            description={`PDF · ${form.form} · Revision ${form.revision}. ${displaySource(form)}${form.registryRevision !== form.revision
              ? ` Registry revision ${form.registryRevision} is available.` : ''}`}>
            {sourceControls('form', inventory)}
          </SettingsRow>)}
          {inventory.privateApproval && <SettingsRow id="approved-source-private" title="Private approval"
            description={displayPrivateApproval(inventory.privateApproval) ?? ''}>{null}</SettingsRow>}
          <SettingsRow id="approved-source-status" title="Verification" description="">
            <button type="button" className="button" onClick={reload} disabled={busy || awaitingConnection}>Refresh status</button>
          </SettingsRow>
        </div>}
      </ReadGate>
      {feedback && <p className={feedback.error ? 'field-error' : 'settings-feedback'} role={feedback.error ? 'alert' : 'status'}>
        {feedback.message}
      </p>}
    </section>
  );
}
