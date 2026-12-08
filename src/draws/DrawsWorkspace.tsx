import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { holdDeviceScreen, registerDeviceAdapter } from '../offline/device-edits-bridge.ts';
import { isDevicePageOrigin } from '../offline/device-edits.ts';
import { createDrawsDeviceActions, type DrawsQueueChoice } from '../offline/draws-device-edits.ts';
import type { SyncController } from '../offline/sync-controller.ts';
import { ViewHead } from '../shell/AppShell.tsx';
import { drawsDeviceStatus, removeStatusItem, setStatusItem } from '../shell/status.ts';
import type { CommandHandler } from './client.ts';
import { browserDrawsDraftStorage, peekDrawsDraft } from './draft-storage.ts';
import { createDrawsSyncController, drawsDraftTransport } from './draft-sync.ts';
import { DrawsScreen } from './DrawsScreen.tsx';
import {
  customerDrawCommandBlockedMessage,
  customerDrawRecordUnavailableMessage,
  customerDrawReverseUnavailableMessage,
  initialCustomerDrawCapabilities,
  readCustomerDrawCapabilities,
  type CustomerDrawCapabilities,
} from './host-capabilities.ts';
import { drawsBillingReads, drawsScreenHooks } from './http-transport.ts';
import { useHostedRuntimeStatus, useHostedSessionActions, useHostedSessionMode } from '../ui/HostedAuthGate.tsx';
import { isHostedSyncPaused, subscribeHostedResume } from '../ui/hosted-session.ts';
import { formatMoney, formatRate } from './model.ts';
import {
  adoptNewerServer, canRunOnline, drawsDifferences, enqueue, localFromServer,
  shownBook, worksOffline, type DrawsBase, type LocalDraws, type OfflineDrawCommand,
} from './offline-draft.ts';
import { DrawsDeviceChoices } from './useDraft.ts';

const waitForEdits = 'Send or resolve the Draws edits on this device first.';

function editLabel(command: OfflineDrawCommand, base: DrawsBase) {
  const draft = 'drawId' in command ? `Draft ${command.drawId}` : null;
  const line = 'lineId' in command ? base.book.lines.find((item) => item.lineId === command.lineId)?.label ?? command.lineId : null;
  let edit: string;
  switch (command.type) {
    case 'create_draft': edit = 'New draft'; break;
    case 'remove_draft': edit = 'Delete draft'; break;
    case 'mark_draw_final': edit = command.final ? 'Mark as Final Draw' : 'Unmark Final Draw'; break;
    case 'set_tax_rate': edit = `Tax rate ${formatRate(command.taxRateBps)}`; break;
    case 'apply_suggestion': edit = 'Bill suggested'; break;
    case 'set_line_amount': edit = `This Draw ${formatMoney(command.currentCents)}`; break;
    case 'bill_remainder': edit = 'Bill remainder'; break;
    case 'set_line_note': edit = command.note ? `Note: ${command.note}` : 'Clear note'; break;
    case 'apply_percent_complete': edit = `Percent complete ${formatRate(command.percentCompleteBps)}`; break;
    case 'add_contingency_row': edit = `Contingency charge · ${command.row.description} ${formatMoney(command.row.amountCents)}`; break;
    case 'remove_contingency_row': edit = 'Remove Contingency charge'; break;
    case 'mark_line_done': edit = command.done ? 'Mark Done' : 'Reopen line'; break;
    case 'finish_line': edit = `Finish line · ${formatMoney(command.confirmedCents)}`; break;
    case 'reopen_line': edit = `Reopen line · ${formatMoney(command.confirmedCents)}`; break;
    case 'record_customer_draw': edit = `Customer draw · ${formatMoney(command.amountCents)} · ${command.description}`; break;
    case 'reverse_customer_draw': edit = `Reverse customer draw · ${formatMoney(command.confirmedCents)}`; break;
    case 'set_manual_cost': edit = `Manual cost ${formatMoney(command.manualCostCents)}`; break;
    case 'set_cost_override': edit = `Cost override ${formatMoney(command.overrideCostCents)}`; break;
    case 'set_markup': edit = `Markup ${formatRate(command.markupBps)}`; break;
  }
  return [draft, line, edit].filter(Boolean).join(' · ');
}

function ResolutionStrip({ record, check, choose, hostedAuthNeeded, onReenter }: {
  record: LocalDraws;
  check: () => void;
  choose: (action: DrawsQueueChoice) => void;
  hostedAuthNeeded?: boolean;
  onReenter?: () => void;
}) {
  const [confirm, setConfirm] = useState<'send' | 'drop' | 'saved' | null>(null);
  const { conflict, refusal } = record;
  if (record.saveState === 'conflict' && !conflict) {
    return <section className="sync-panel is-conflict draws-sync no-print" aria-label="Draws have two versions">
      <p className="sync-title">
        {hostedAuthNeeded
          ? 'A revision was saved elsewhere. Sign in with Cloudflare Access to see the saved copy.'
          : 'A revision was saved elsewhere. Reconnect to see the saved copy.'}
      </p>
      <div className="sync-actions">
        {hostedAuthNeeded && onReenter && (
          <button type="button" className="button button-main" onClick={onReenter}>Sign in with Cloudflare Access</button>
        )}
        <button type="button" className="button" onClick={check}>Check now</button>
      </div>
    </section>;
  }
  if (!conflict && !refusal) return null;
  const differences = conflict ? drawsDifferences(shownBook(record), conflict.serverBook) : [];
  const behind = record.queue.length - 1;
  const refusedCommand = refusal && record.queue[0]?.command;
  const refusalMessage = refusal?.code === 'operation_not_hosted_yet'
    ? refusedCommand?.type === 'record_customer_draw'
      ? customerDrawRecordUnavailableMessage
      : refusedCommand?.type === 'reverse_customer_draw'
        ? customerDrawReverseUnavailableMessage
        : refusal.message
    : refusal?.message;
  const send = confirm === 'send';
  const drop = confirm === 'drop';
  const action = send ? 'Send my edits' : drop ? 'Drop this edit' : 'Use saved copy';
  return (
    <section className={`sync-panel draws-sync no-print ${conflict ? 'is-conflict' : 'is-refused'}`} aria-label={conflict ? 'Draws have two versions' : 'Draws edit refused'}>
      {refusedCommand && <p className="sync-title">{editLabel(refusedCommand, record.base)}</p>}
      <p className="sync-title" role="status">
        {conflict
          ? `Revision ${conflict.serverRevision} was saved elsewhere while this device had unsent edits.${differences.length ? '' : ' The two copies show the same values.'}`
          : `The server refused this edit: ${refusalMessage}`}
      </p>
      {differences.length > 0 && <ul className="sync-differences">
        {differences.map((line, index) => <li key={index}>{line}</li>)}
      </ul>}
      {refusal && behind > 0 && <p className="sync-title">
        {behind} later {behind === 1 ? 'edit is' : 'edits are'} waiting behind this edit.
      </p>}
      <div className="sync-actions">
        {confirm ? (
          <span className="inline-confirm" role="group" aria-label={`${action}?`}>
            <span>{send ? 'Apply the edits on this device to the saved copy.' : drop
              ? refusal?.requestId === record.queue[0]?.requestId && record.queue[0]?.command.type === 'create_draft'
                ? 'Discard this new draft and its queued edits.'
                : 'Discard this edit and send the edits waiting behind it.'
              : 'Discard the unsent edits on this device.'}</span>
            <button type="button" className={send ? 'button button-main' : 'button button-danger'} onClick={() => {
              setConfirm(null);
              choose(send ? 'send_my_edits' : drop ? 'drop_edit' : 'use_saved_copy');
            }}>{action}</button>
            <button type="button" className="button" onClick={() => setConfirm(null)}>Cancel</button>
          </span>
        ) : (
          <>
            <button type="button" className="button button-main" onClick={() => setConfirm(conflict ? 'send' : 'drop')}>{conflict ? 'Send my edits' : 'Drop this edit'}</button>
            <button type="button" className="button" onClick={() => setConfirm('saved')}>Use saved copy</button>
          </>
        )}
      </div>
    </section>
  );
}

type WorkspaceProps = { jobId: string; base: DrawsBase; source: 'server' | 'device'; initialDrawId: string | null };

/**
 * Draws for one job, once this tab holds the job's Draws screen. On a paired desktop, the shell's background owner in
 * any tab may be running an agent's choice on the same stored draft; until it ends, the screen stays on its opening line
 * and neither loads, edits, syncs nor saves the draft. Then it opens on the draft the choice left. Other jobs open at
 * once, and off the paired origin there is nothing to wait for.
 */
export function DrawsWorkspace(props: WorkspaceProps) {
  const { jobId } = props;
  const [owned, setOwned] = useState<string | null>(null);
  useEffect(() => holdDeviceScreen(`draws/${jobId}`, () => setOwned(jobId)), [jobId]);
  if (owned !== jobId) return <><ViewHead title="Draws" /><p className="page-state" role="status">Opening Draws…</p></>;
  return <OwnedDrawsWorkspace {...props} />;
}

function OwnedDrawsWorkspace({ jobId, base, source, initialDrawId }: WorkspaceProps) {
  const sessionMode = useHostedSessionMode();
  const hostedRuntime = useHostedRuntimeStatus();
  const hostedActions = useHostedSessionActions();
  const [customerDrawCaps, setCustomerDrawCaps] = useState<CustomerDrawCapabilities>(() => initialCustomerDrawCapabilities(sessionMode));
  const customerDrawCapsRef = useRef(customerDrawCaps);
  customerDrawCapsRef.current = customerDrawCaps;
  const storage = useMemo(browserDrawsDraftStorage, []);
  const transport = useMemo(() => drawsDraftTransport(), []);
  const hooks = useMemo(() => drawsScreenHooks(jobId), [jobId]);
  const billing = useMemo(() => drawsBillingReads(jobId), [jobId]);

  useEffect(() => {
    setCustomerDrawCaps(initialCustomerDrawCapabilities(sessionMode));
    let live = true;
    void readCustomerDrawCapabilities().then((caps) => {
      if (live && caps) setCustomerDrawCaps(caps);
    });
    return () => { live = false; };
  }, [sessionMode]);
  const [record, setRecordState] = useState(() => {
    const loaded = storage.load(jobId);
    return loaded.status === 'loaded' ? loaded.record : localFromServer(jobId, base);
  });
  const recordRef = useRef(record);
  const renderedRecord = useRef(record);
  useLayoutEffect(() => { renderedRecord.current = record; }, [record]);
  const controller = useRef<SyncController | null>(null);
  const [persistFailed, setPersistFailed] = useState(!storage.durable);
  const persistFailedRef = useRef(persistFailed);

  const setRecord = useCallback((next: LocalDraws) => {
    if (next === recordRef.current) return;
    recordRef.current = next;
    persistFailedRef.current = !storage.save(next) || !storage.durable;
    setPersistFailed(persistFailedRef.current);
    setRecordState(next);
  }, [storage]);

  useEffect(() => {
    const current = recordRef.current;
    if (source === 'server' && (current.saveState !== 'refused' || base.revision === current.base.revision)) {
      setRecord(adoptNewerServer(current, base));
    }
  }, [base, setRecord, source]);

  useEffect(() => storage.subscribe(jobId, (loaded) => {
    if (loaded.status !== 'loaded') return;
    recordRef.current = loaded.record;
    setRecordState(loaded.record);
  }), [jobId, storage]);

  useEffect(() => {
    const sync = createDrawsSyncController(
      jobId,
      { get: () => recordRef.current, set: setRecord },
      transport,
      { draftWorkspace: () => storage.workspaceOf?.(jobId) ?? null },
    );
    controller.current = sync;
    const check = () => {
      if (isHostedSyncPaused()) return;
      void sync.checkNow();
    };
    const visible = () => { if (document.visibilityState === 'visible') check(); };
    const unsubResume = subscribeHostedResume(() => void sync.checkNow());
    window.addEventListener('online', check);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', visible);
    return () => {
      sync.dispose();
      unsubResume();
      controller.current = null;
      window.removeEventListener('online', check);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [jobId, setRecord, transport, storage]);

  useEffect(() => controller.current?.kick(), [record]);
  useEffect(() => () => removeStatusItem('draws'), []);

  const choices = useMemo(() => createDrawsDeviceActions({
    jobId, get: () => recordRef.current, set: setRecord,
    peek: () => peekDrawsDraft(jobId),
    durable: () => !persistFailedRef.current,
    rendered: () => renderedRecord.current === recordRef.current,
    controller: () => controller.current, transport,
  }), [jobId, setRecord, transport]);
  const active = useRef(false);
  const devicePage = typeof location !== 'undefined' && isDevicePageOrigin(location.origin) && Boolean(navigator.locks);
  useEffect(() => {
    active.current = true;
    const unregister = devicePage ? registerDeviceAdapter(choices.adapter) : undefined;
    return () => {
      active.current = false;
      unregister?.();
    };
  }, [choices, devicePage]);

  const onCommand: CommandHandler = async (request, preview) => {
    const blockedMessage = customerDrawCommandBlockedMessage(request.command, customerDrawCapsRef.current);
    if (blockedMessage) {
      return { ok: false, code: 'operation_not_hosted_yet', message: blockedMessage };
    }
    const current = recordRef.current;
    if (worksOffline(request.command)) {
      const queued = enqueue(current, request.command, () => request.requestId);
      if (!queued.ok) return { ok: false, code: queued.code, message: queued.message };
      setRecord(queued.record);
      return { ok: true, book: shownBook(queued.record), revision: current.base.revision, requestId: request.requestId };
    }
    const sync = controller.current;
    if (!canRunOnline(current)) {
      await sync?.checkNow();
      if (!canRunOnline(recordRef.current)) return { ok: false, code: 'draws_edits_unsent', message: waitForEdits };
    }
    if (controller.current !== sync) return { ok: false, code: 'job_left' };
    const onlineRequest = canRunOnline(current) ? request : { ...request, baseRevision: recordRef.current.base.revision };
    const answer = await hooks.onCommand(onlineRequest, preview);
    const latest = recordRef.current;
    const revision = answer.revision ?? (answer.ok ? null : answer.serverRevision);
    if (controller.current === sync && answer.book && revision != null) {
      setRecord(adoptNewerServer(latest, { book: answer.book, revision, invoices: latest.base.invoices, ownerItemDays: latest.base.ownerItemDays }));
    }
    return answer;
  };

  const onReload = async (): Promise<DrawsBase | null> => {
    const sync = controller.current;
    const saved = await hooks.onReload();
    if (!saved || saved.revision === null || controller.current !== sync) return null;
    const current = recordRef.current;
    const savedBase = { book: saved.book, revision: saved.revision, invoices: saved.invoices ?? {}, ownerItemDays: saved.ownerItemDays };
    const next = current.saveState === 'refused' && savedBase.revision !== current.base.revision
      ? current : adoptNewerServer(current, savedBase);
    setRecord(next);
    return { ...next.base, book: shownBook(next) };
  };

  const hostedAuthNeeded = hostedRuntime.kind === 'auth_required';
  const hostedAuthAction = hostedAuthNeeded
    ? { label: 'Sign in with Cloudflare Access', run: () => void hostedActions.reenter() }
    : undefined;
  const choose = (action: DrawsQueueChoice) => void choices.chooseHuman(record, action, () => active.current);
  const check = () => {
    if (isHostedSyncPaused()) {
      void hostedActions.recheck().then(() => {
        if (!isHostedSyncPaused()) choose('check_now');
      });
      return;
    }
    choose('check_now');
  };
  const book = useMemo(() => shownBook(record), [record]);
  const resolutionKey = record.conflict?.serverRevision ?? record.refusal?.requestId ?? record.saveState;
  return <DrawsDeviceChoices value={devicePage ? choices : null}><DrawsScreen
    book={book}
    baseRevision={record.base.revision}
    invoices={record.base.invoices}
    ownerItemDays={record.base.ownerItemDays}
    billing={billing}
    initialDrawId={initialDrawId}
    onCommand={onCommand}
    onReload={onReload}
    onFinishInvoice={hooks.onFinishInvoice}
    onReadBillDocument={hooks.onReadBillDocument}
    onReadChangeOrderDocument={hooks.onReadChangeOrderDocument}
    issueDisabledReason={canRunOnline(record) ? undefined : waitForEdits}
    queuedCustomerPurchase={record.queue.map(({ command }) => command).find((command) => command.type === 'record_customer_draw')}
    customerDrawCapabilities={customerDrawCaps}
    device={{
      status: drawsDeviceStatus(record, check, persistFailed, hostedAuthAction),
      panel: <ResolutionStrip key={resolutionKey} record={record} check={check} choose={choose}
        hostedAuthNeeded={hostedAuthNeeded} onReenter={() => void hostedActions.reenter()} />,
    }}
  /></DrawsDeviceChoices>;
}
