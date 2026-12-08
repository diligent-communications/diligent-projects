import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  contingencyFormAfterAdd,
  contingencyFormPending,
  createJobWriter,
  draftKey,
  drawIssuedWithoutInvoice,
  emptyContingencyForm,
  freshAddIdentity,
  identityAfterOutcome,
  identityForSubmit,
  issueGate,
  newRequestId,
  newerState,
  offersReload,
  ownValue,
  pendingForDraw,
  resolveDrawId,
  withDraft,
  withoutDrawDrafts,
  type BillDocumentBytes,
  type CommandHandler,
  type CommandOutcome,
  type ContingencyForm,
  type DrawInvoiceFact,
  type JobWriter,
  type DraftTable,
  type FieldDraft,
  type PendingState,
  type ScreenState,
} from './client.ts';
import type { DrawCommand, LineFinishCommand } from './commands.ts';
import { DrawHelperPanel, sheetMoney } from './DrawHelperPanel.tsx';
import { CustomerDraws } from './CustomerDraws.tsx';
import type { RecordCustomerDraw } from './customer-draws.ts';
import type { CustomerDrawCapabilities } from './host-capabilities.ts';
import { ChangeOrderPane, changeOrderMessageRow, changeOrderSheetRows, useChangeOrderControls } from './ChangeOrderPane.tsx';
import { ChangeOrderDetailsFields } from './ChangeOrderDetailsFields.tsx';
import { parseChangeOrderDetails } from './change-orders.ts';
import { drawColumnKey, drawColumns, drawKindLabel, drawNarrow, drawNumbers, drawPickerLabel, pendingDrawNumber, drawSheetRows, drawSheetView, drawShowOptions, lineIdOfKey, lineKey, type DrawShow } from './draws-sheet.ts';
import { drawColumnAmounts, drawJobSummary, sheetDraws } from './sheet-figures.ts';
import type { BillToChoice, DrawsBillingReads, drawsScreenHooks } from './http-transport.ts';
import { invoiceHref } from '../billing/BillingChrome.tsx';
import { SheetGrid, useNarrowScreen, type SheetRow } from '../grid/SheetGrid.tsx';
import { SheetChoice, SheetChoices, SheetCount, SheetFilter } from '../grid/SheetBar.tsx';
import { ViewHead } from '../shell/AppShell.tsx';
import { HelperPane } from '../shell/HelperPane.tsx';
import { FormDialog } from '../shell/FormDialog.tsx';
import { HeldHistoryFacts } from './HeldHistory.tsx';
import { OwnerContractFacts, OwnerItemChangeLog } from './OwnerItemAdjustment.tsx';
import { ownerContractAmounts, workingDrawAllocationLabel } from './owner-items.ts';
import { useDocumentTitle } from '../ui/document-title.ts';
import { contingencyLedger, drawHelperRows, drawTotals, isHeldCarriedContingencyRowLocked, isHeldCarriedDraft, isHeldCarriedLineAmountLocked, issueBlockers, issuedDraws, lineFinishTransferCents, type DrawHelperRow } from './engine.ts';
import { errorMessage, formatMoney, isBillingHeld, localBusinessDate, messageForCode, parseMoney, type Actor, type BillDocument, type Draw, type DrawBook } from './model.ts';
import { groupLinesForPacket } from './packet.ts';
import { drawsStatus, removeStatusItem, setStatusItem, type StatusItem } from '../shell/status.ts';
import { drawNoteProps, LineFields, PanelNote, sheetRowsFor } from './DrawsSheet.tsx';
import { PoolPane, ChargePane, AddChargePane, TaxChoice } from './DrawsPanes.tsx';
import { DrawsRefusal, DrawSummary } from './DrawSummary.tsx';
import { DrawsSheetPrint } from './DrawsSheetPrint.tsx';
import { VendorBillPanel } from './VendorBills.tsx';
import { InvoiceTab, PacketView } from './PacketView.tsx';
import { customerDrawSheet } from './draws-workbook.ts';
import { downloadDrawsWorkbook } from './draws-xlsx.ts';
import { type ApplyOptions, type Apply, localId, type PaneKey, DraftContext, type DraftStore } from './draws-screen-shared.ts';
import { useDrawsDeviceChoice } from './useDraft.ts';
import './draws.css';

type Props = {
  /** Standalone starting book. The screen keeps its own copy and applies commands locally. */
  initialBook?: DrawBook;
  /** Controlled book from the server. When it or `baseRevision` changes, the screen shows it (never an older one). */
  book?: DrawBook;
  /** Saved revision of the controlled book; sent with every command as its base revision. */
  baseRevision?: number | null;
  actor?: Actor;
  /** The local workspace currently runs on its owner's behalf. A signed-in host can hide owner controls. */
  owner?: boolean;
  /**
   * Sends each command (with its request id and base revision) to the shared operations. The screen
   * shows the book its host returns; a refusal leaves it unchanged and is shown in words.
   */
  onCommand?: CommandHandler;
  onFinishInvoice?: ReturnType<typeof drawsScreenHooks>['onFinishInvoice'];
  /**
   * Reads the current book and revision again (for example with `draws.get_book`). Used by "Reload"
   * after a stale revision, and after a replayed answer when the server has moved on.
   */
  onReload?: () => Promise<ScreenState | null> | ScreenState | null;
  /**
   * Reads a stored bill file's bytes (for example with `draws.read_bill_document`, see
   * `readBillDocumentRequestFor` and `billDocumentFromReadAnswer`, passing `expectedSha256` on), so a
   * bill file can be opened or downloaded when the screen runs against the server. The screen shows
   * the bytes only when they hash to the bill record's SHA-256. Active types (SVG, HTML, XML) only download.
   */
  onReadBillDocument?: (billId: string, expectedSha256: string | null) => Promise<BillDocumentBytes | null>;
  onReadChangeOrderDocument?: (changeOrderId: string, expectedSha256: string) => Promise<BillDocumentBytes | null>;
  /** Invoice facts for each issued Draw, from the same `draws.get_book` read as `book`. */
  invoices?: Record<string, DrawInvoiceFact>;
  /** The host business day of each owner-item change, from the same read (kept with the device copy). */
  ownerItemDays?: Readonly<Record<string, string>>;
  /** Billing reads for the Bill to choice and the Invoice tab. Without them (standalone) issue has no Bill to and the tab shows the packet. */
  billing?: DrawsBillingReads;
  /** The Draw to open first (a link from its invoice); otherwise the newest Draw. */
  initialDrawId?: string | null;
  device?: { status: StatusItem; panel: ReactNode };
  issueDisabledReason?: string;
  queuedCustomerPurchase?: RecordCustomerDraw;
  customerDrawCapabilities?: CustomerDrawCapabilities;
};

type Run = (command: DrawCommand, options?: ApplyOptions) => Promise<CommandOutcome>;

/** A write failure for the saved invoice identity, before or after a reload. */
type UnfinishedIssue = { drawId: string; drawNumber: number | null; invoiceId: string; message: string };

export type BillToRead = { status: 'idle' | 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; value: BillToChoice };

/** Issue Draw confirmation state, bound to the Draw that opened it and its own Bill to read/choice. */
export type IssueConfirm = {
  drawId: string;
  openId: number;
  billTo: BillToRead;
  /** The chosen Bill to customer ID; '' bills the job's customer label with no address. */
  billToId: string;
};

export function openIssueConfirmState(drawId: string, openId: number, hasReadBillTo: boolean): IssueConfirm {
  return {
    drawId,
    openId,
    billTo: { status: hasReadBillTo ? 'loading' : 'idle' },
    billToId: '',
  };
}

export function activeIssueConfirm(
  confirm: IssueConfirm | null,
  selectedDrawId: string | null,
  issueReady: boolean,
  locked: boolean,
): IssueConfirm | null {
  if (!confirm || !selectedDrawId || confirm.drawId !== selectedDrawId || !issueReady || locked) return null;
  return confirm;
}

export function issueConfirmWithBillToRead(
  confirm: IssueConfirm | null,
  drawId: string,
  openId: number,
  read: { ok: true; value: BillToChoice } | { ok: false; message: string },
): IssueConfirm | null {
  if (!confirm || confirm.drawId !== drawId || confirm.openId !== openId) return confirm;
  if (!read.ok) return { ...confirm, billTo: { status: 'failed', message: read.message } };
  return { ...confirm, billTo: { status: 'ready', value: read.value }, billToId: read.value.defaultCustomerId ?? '' };
}

export function issueConfirmWithBillToId(confirm: IssueConfirm | null, drawId: string, billToId: string): IssueConfirm | null {
  if (!confirm || confirm.drawId !== drawId) return confirm;
  return { ...confirm, billToId };
}

export function issueCommandForConfirm(
  confirm: IssueConfirm | null,
  base: Extract<DrawCommand, { type: 'issue_draw' }>,
): DrawCommand | null {
  if (!confirm || confirm.drawId !== base.drawId) return null;
  return confirm.billToId ? { ...base, billToCustomerId: confirm.billToId } : base;
}

/** The waivers an issue can require, named as the Packet lists them. */
const requiredWaiverNames: Readonly<Record<string, string>> = {
  'waiver.conditional_progress': 'Conditional progress waiver',
  'waiver.conditional_final': 'Conditional final waiver',
};

/**
 * The one alert for an Issue Draw refused because a required waiver's wording is not loaded, naming that
 * waiver; null for every other answer, which keeps its existing alerts.
 */
export function missingWaiverAlert(outcome: Pick<CommandOutcome, 'ok' | 'code' | 'details'>): string | null {
  if (outcome.ok || outcome.code !== 'wording_not_loaded') return null;
  const paper = outcome.details?.paper;
  const name = typeof paper === 'string' ? ownValue(requiredWaiverNames, paper) : undefined;
  return name ? `Load the ${name} wording in Settings before issuing this Draw.` : null;
}

const emptyFormView: ContingencyForm = { description: '', amount: '', lineId: '', costCode: '', taxable: null, error: null, identity: { rowId: '', requestId: '', payloadKey: null, uncertain: false } };

const POOL = 'pool';
const ADD = 'contingency-add';
const CHANGE_ORDER_ADD = 'change-orders-add';
type AddRowKey = typeof ADD | typeof CHANGE_ORDER_ADD;
type AddRow = ContingencyForm & { offer?: ReturnType<typeof offersReload> };
type AddRows = { drawId: string | null; forms: Partial<Record<AddRowKey, AddRow>> };

/**
 * The Draws screen for one job. It is mounted per job ID, so switching jobs starts a fresh screen: no
 * open confirmation, typed value, chosen file, refusal or queued write carries over to another job.
 */
export function DrawsScreen(props: Props) {
  const startBook = props.book ?? props.initialBook;
  if (!startBook) throw new Error('DrawsScreen needs a book or an initialBook.');
  return <DrawsScreenForJob key={startBook.jobId} {...props} />;
}

function DrawsScreenForJob({ initialBook, book: controlledBook, baseRevision = null, actor = { kind: 'person' }, owner = true, onCommand, onReload, onFinishInvoice, onReadBillDocument, onReadChangeOrderDocument, invoices: controlledInvoices, ownerItemDays, billing, initialDrawId = null, device, issueDisabledReason, queuedCustomerPurchase, customerDrawCapabilities }: Props) {
  const startBook = controlledBook ?? initialBook;
  if (!startBook) throw new Error('DrawsScreen needs a book or an initialBook.');
  const [state, setState] = useState<ScreenState>({ book: startBook, revision: controlledBook ? baseRevision : null, invoices: controlledInvoices });
  const [synced, setSynced] = useState({ book: controlledBook, revision: baseRevision, invoices: controlledInvoices });
  if (controlledBook && (synced.book !== controlledBook || synced.revision !== baseRevision || synced.invoices !== controlledInvoices)) {
    setSynced({ book: controlledBook, revision: baseRevision, invoices: controlledInvoices });
    // A pushed book older than the one already shown (an answer the screen has already moved past) is ignored.
    const next = newerState(state, { book: controlledBook, revision: baseRevision, invoices: controlledInvoices });
    if (next !== state) setState(next);
  }
  const book = state.book;
  const invoices = state.invoices;
  const jobId = book.jobId;
  // The chosen Draw, resolved against the book shown: a Draw that arrives later (for example one an agent created)
  // is selected, and a Draw that is gone falls back to the newest one.
  const [chosenDrawId, setDrawId] = useState<string | null>(initialDrawId ?? startBook.draws.at(-1)?.drawId ?? null);
  const [linkedDrawId, setLinkedDrawId] = useState(initialDrawId);
  if (initialDrawId !== linkedDrawId) {
    // A link to another Draw of this job (from its invoice) while the screen is open.
    setLinkedDrawId(initialDrawId);
    if (initialDrawId) setDrawId(initialDrawId);
  }
  const drawId = resolveDrawId(book, chosenDrawId);
  const narrow = useNarrowScreen();
  // The row with focus (a wide screen's pane follows it), the row a phone opened with a tap, and the row whose pane
  // Escape closed (it opens again when another row takes focus). The Contingency pool opens from the header.
  const [focusedKey, setFocusedKey] = useState<PaneKey | null>(null);
  const [openedKey, setOpenedKey] = useState<PaneKey | null>(null);
  const [dismissedKey, setDismissedKey] = useState<PaneKey | null>(null);
  const [poolOpen, setPoolOpen] = useState(false);
  const [commandError, setError] = useState<string | null>(null);
  // `stale`: a stale revision. `refresh`: the screen's own check refused a change, and its copy may be out of date.
  const [commandReloadOffer, setReloadOffer] = useState<'stale' | 'refresh' | null>(null);
  // A refused download belongs to the figures and unsaved edits it was asked with, so it goes once either changes.
  const [downloadRefusal, setDownloadRefusal] = useState<{ book: DrawBook; waiting: string | null; message: string } | null>(null);
  const [fieldReload, setFieldReload] = useState<{ key: string; offer: 'stale' | 'refresh' | null } | null>(null);
  const [view, setView] = useState<'sheet' | 'packet'>('sheet');
  const [inFlight, setInFlight] = useState(0);
  const busy = inFlight > 0;
  // Typed field text for this job. The screen is mounted per job, so it never carries over to another job.
  const [drafts, setDrafts] = useState<DraftTable>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [unfinished, setUnfinished] = useState<UnfinishedIssue | null>(null);
  const [confirmReopen, setConfirmReopen] = useState(false);
  const [lineFinish, setLineFinish] = useState<{ command: LineFinishCommand; book: DrawBook; label: string } | null>(null);
  const lineFinishFocus = useRef<string | null>(null);
  const [issueConfirm, setIssueConfirm] = useState<IssueConfirm | null>(null);
  const issueConfirmSeq = useRef(0);
  const [issueError, setIssueError] = useState<{ drawId: string; message: string } | null>(null);
  /** Bill file bytes kept by SHA-256 when the screen runs standalone (the synthetic bill store). */
  const documents = useRef(new Map<string, { bytes: Uint8Array; document: BillDocument }>());
  const stateRef = useRef(state);
  stateRef.current = state;
  // Read when a write starts, so a write always uses the newest handler and actor for this job.
  const runOptions = useRef({ actor, onCommand });
  runOptions.current = { actor, onCommand };
  const reloadRef = useRef(onReload);
  reloadRef.current = onReload;
  const serverMode = onCommand != null;
  const writerRef = useRef<JobWriter | null>(null);
  // One writer per mounted job screen; it reads everything else through refs. Closing it on unmount (a job
  // switch) stops queued writes and drops late answers; a remount (React's development double mount) gets a fresh one.
  useEffect(() => {
    const writer = createJobWriter({
      jobId,
      getState: () => stateRef.current,
      show,
      onOutcome: (outcome, fieldKey) => {
        const offer = offersReload(outcome, runOptions.current.onCommand != null);
        if (fieldKey === ADD || fieldKey === CHANGE_ORDER_ADD) {
          if (outcome.needsReload) void reloadNow();
          return;
        }
        if (fieldKey) {
          setFieldReload(outcome.ok ? null : { key: fieldKey, offer });
        } else {
        // An issue whose Draw was saved but whose invoice was not has its own banner (below), never "Nothing was saved".
          setError(drawIssuedWithoutInvoice(outcome) ? null : outcome.error);
          setReloadOffer(offer);
        }
        if (outcome.needsReload) void reloadNow();
      },
      options: () => runOptions.current,
      onInFlight: setInFlight,
    });
    writerRef.current = writer;
    return () => {
      writer.close();
      if (writerRef.current === writer) writerRef.current = null;
    };
  }, [jobId]);

  const updateJobDrafts = useCallback((update: (table: DraftTable) => DraftTable) => setDrafts((table) => update(table)), []);
  const setDraft = useCallback((key: string, draft: FieldDraft | null) => updateJobDrafts((table) => withDraft(table, key, draft)), [updateJobDrafts]);
  const updateDraft = useCallback(
    (key: string, update: (current: FieldDraft | null) => FieldDraft | null) => updateJobDrafts((table) => withDraft(table, key, update(ownValue(table, key) ?? null))),
    [updateJobDrafts],
  );
  const draftStore = useMemo<DraftStore>(() => ({ drafts, setDraft, updateDraft }), [drafts, setDraft, updateDraft]);

  const draw = book.draws.find((item) => item.drawId === drawId) ?? null;
  const orderedDraws = useMemo(() => sheetDraws(book), [book]);
  const numbers = useMemo(() => drawNumbers(orderedDraws), [orderedDraws]);
  const costPlusJob = book.pricing === 'cost_plus';
  const columns = useMemo(
    () => drawColumns(orderedDraws, draw, costPlusJob, invoices, narrow),
    [orderedDraws, draw, costPlusJob, invoices, narrow],
  );
  const locked = draw?.status === 'issued';
  // Unsubmitted add rows and their refusals belong to this editable Draw visit.
  const editableDrawId = locked ? null : drawId;
  const [addRows, setAddRows] = useState<AddRows>({ drawId: editableDrawId, forms: {} });
  const addForms = addRows.drawId === editableDrawId ? addRows.forms : {};
  if (addRows.drawId !== editableDrawId) setAddRows({ drawId: editableDrawId, forms: {} });
  const form = addForms[ADD] ?? emptyFormView;
  const changeOrderForm = addForms[CHANGE_ORDER_ADD] ?? emptyFormView;
  const pendingAdds = ([ADD, CHANGE_ORDER_ADD] as const).flatMap((key) => {
    const row = addForms[key];
    const pending = contingencyFormPending(row);
    return row && pending ? [{ key, row, pending }] : [];
  });
  const invoiceFact = draw ? ownValue(invoices, draw.drawId) : undefined;
  const issueFailure = draw && unfinished?.drawId === draw.drawId && (!invoiceFact || invoiceFact.invoiceId === unfinished.invoiceId)
    ? unfinished : null;
  const missingInvoiceId = invoiceFact?.status === 'missing' ? invoiceFact.invoiceId : !invoiceFact ? issueFailure?.invoiceId : undefined;
  const nextDrawNumber = pendingDrawNumber(orderedDraws);
  const shownNumber = draw ? numbers.get(draw.drawId) : undefined;
  const drawLabel = !draw ? '' : shownNumber === undefined ? 'Draft' : `Draw ${shownNumber}`;
  useDocumentTitle(`Draws · ${book.jobLabel}`, 1);
  // Sheet and Draw Helper share one order: categories grouped in Draw-screen order, keyed by stable line id.
  const computed = useMemo(() => {
    try {
      const rows = draw ? groupLinesForPacket(book, drawHelperRows(book, draw.drawId)).flatMap((group) => group.lines) : [];
      const amounts = drawColumnAmounts(book, orderedDraws);
      return { rows, amounts, sheet: draw ? drawSheetRows(book, rows, orderedDraws, amounts, !locked) : [], problem: null };
    } catch (caught) {
      return { rows: [] as DrawHelperRow[], amounts: new Map(), sheet: [], problem: errorMessage(caught) };
    }
  }, [book, draw, orderedDraws, locked]);
  const { rows, amounts } = computed;
  const [sheetFilter, setSheetFilter] = useState('');
  const [sheetShow, setSheetShow] = useState<DrawShow>('All');
  const { sheet, shown, total } = useMemo(() => drawSheetView(computed.sheet, book, draw?.drawId ?? '', amounts, sheetFilter, sheetShow),
    [computed, book, draw, amounts, sheetFilter, sheetShow]);
  const summary = useMemo(() => drawJobSummary(book), [book]);
  const billedPercent = summary.contractCents != null && summary.contractCents > 0
    ? Math.round(summary.billedCents / summary.contractCents * 100)
    : null;
  const ledger = contingencyLedger(book);
  // Every unapplied or refused edit for this Draw, kept by the screen whether or not its field is showing.
  const draftPending: Record<string, PendingState> = {};
  if (draw && !locked) {
    Object.assign(draftPending, pendingForDraw(drafts, draw.drawId));
    for (const { key, pending } of pendingAdds) draftPending[draftKey(key, draw.drawId)] = pending;
  }
  const issueReady = draw != null && !locked && !issueDisabledReason && issueGate(issueBlockers(book, draw.drawId), draftPending).canIssue;
  const activeConfirm = activeIssueConfirm(issueConfirm, draw?.drawId ?? null, issueReady, locked);
  if (issueConfirm && !activeConfirm) setIssueConfirm(null);
  const activeIssueError = issueError && draw && issueError.drawId === draw.drawId ? issueError.message : null;
  if (issueError && !activeIssueError) setIssueError(null);
  const readBillTo = billing?.readBillTo;
  const billToReady = !readBillTo || activeConfirm?.billTo.status === 'ready';

  async function loadBillTo(targetDrawId: string, openId: number) {
    if (!readBillTo) return;
    setIssueConfirm((current) =>
      current && current.drawId === targetDrawId && current.openId === openId ? { ...current, billTo: { status: 'loading' } } : current,
    );
    const read = await readBillTo();
    setIssueConfirm((current) => issueConfirmWithBillToRead(current, targetDrawId, openId, read));
  }

  function openIssueConfirm() {
    if (!draw || locked || !issueReady) return;
    const openId = ++issueConfirmSeq.current;
    setIssueError(null);
    setIssueConfirm(openIssueConfirmState(draw.drawId, openId, Boolean(readBillTo)));
    void loadBillTo(draw.drawId, openId);
  }

  async function issueDraw() {
    const confirm = activeIssueConfirm(issueConfirm, draw?.drawId ?? null, issueReady, locked);
    if (!confirm || !draw || locked) return;
    // Re-check at the moment of confirming: any pending or refused edit stops the issue.
    if (!issueGate(issueBlockers(book, draw.drawId), draftPending).canIssue) {
      setIssueConfirm(null);
      return;
    }
    // The packet prints the issuer's own calendar day, frozen with it, never the UTC day of the issue time.
    const base = { type: 'issue_draw', drawId: draw.drawId, issueDate: localBusinessDate(new Date()) } as const;
    const command = issueCommandForConfirm(confirm, base);
    if (!command) return;
    const requestId = newRequestId('issue');
    const outcome = await run(command, { requestId });
    setIssueConfirm((current) => (current?.openId === confirm.openId ? null : current));
    // A missing required waiver shows once, by name, in the screen's refusal banner (and its footer detail).
    const waiverAlert = missingWaiverAlert(outcome);
    if (waiverAlert) setError(waiverAlert);
    setIssueError(
      outcome.ok || drawIssuedWithoutInvoice(outcome) || waiverAlert
        ? null
        : { drawId: confirm.drawId, message: outcome.error ?? messageForCode(outcome.code ?? 'command_invalid') },
    );
    afterIssue(outcome, confirm.drawId);
  }

  const downloadWaiting = issueDisabledReason
    ?? (Object.keys(draftPending).length ? 'Apply or revert the edits not yet saved, then download again.' : null);

  /** The customer's copy of this sheet as a file. Reads only: nothing is saved, sent or issued. */
  function downloadWorkbook() {
    const result = downloadWaiting ? { ok: false as const, reason: downloadWaiting } : customerDrawSheet(book, invoices);
    if (result.ok) downloadDrawsWorkbook(result.sheet);
    setDownloadRefusal(result.ok ? null : { book, waiting: downloadWaiting, message: result.reason });
  }

  const refusedField = Object.keys(draftPending).find((key) => drafts[key]?.error);
  const fieldBanner = fieldReload && draftPending[fieldReload.key] === 'invalid' ? drafts[fieldReload.key]?.error : null;
  const bannerError = commandError ?? fieldBanner;
  const reloadOffer = commandError ? commandReloadOffer : fieldBanner ? fieldReload?.offer : null;
  const addRefusals = pendingAdds.flatMap(({ key, row }) => row.error ? [{ key, message: row.error, offer: row.offer }] : []);
  const refusalDetail = [
    commandError ?? (refusedField ? drafts[refusedField]?.error : null),
    ...addRefusals.map(({ message }) => message),
  ].filter(Boolean).join(' ') || null;
  const footerOffer = reloadOffer ?? addRefusals.find(({ offer }) => offer)?.offer;

  function show(next: ScreenState) {
    stateRef.current = next;
    setState(next);
  }

  // The footer's Draws item, while this screen is open.
  useEffect(() => {
    setStatusItem(drawsStatus({
      sending: inFlight,
      error: refusalDetail,
      pendingAdd: pendingAdds.length > 0,
      device: device?.status,
      reload: footerOffer && onReload && serverMode ? () => void reloadNow() : undefined,
      reloadLabel: footerOffer === 'refresh' ? 'Refresh from server' : 'Reload',
    }));
  });
  useEffect(() => () => removeStatusItem('draws'), []);

  async function reloadNow() {
    const writer = writerRef.current;
    const load = reloadRef.current;
    if (!load || !writer) return;
    const result = await writer.reload(load);
    if (result === 'failed') setError(messageForCode('server_unreachable'));
    if (result === 'loaded') {
      setReloadOffer(null);
      setFieldReload(null);
      setError(null);
      setAddRows((current) => {
        const forms = { ...current.forms };
        for (const key of [ADD, CHANGE_ORDER_ADD] as const) {
          const row = forms[key];
          if (row?.offer) forms[key] = { ...row, error: null, offer: null };
        }
        return { ...current, forms };
      });
    }
  }

  /**
   * One write at a time for this job: each starts from the newest saved state and revision, a repeat of
   * a write still running is not sent again, an answer never puts back an older book, and nothing is
   * sent or shown once this job's screen is gone.
   */
  const run: Run = (command, options = {}) => {
    const writer = writerRef.current;
    if (!writer) return Promise.resolve({ state: stateRef.current, ok: false, code: 'job_left', error: null, requestId: '', confirmed: false, needsReload: false });
    return writer.run(command, options);
  };

  const apply: Apply = async (command, options) => {
    const outcome = await run(command, options);
    return outcome.ok ? null : (outcome.error ?? messageForCode(outcome.code ?? 'command_invalid'));
  };

  function requestLineFinish(line: DrawHelperRow) {
    if (!draw || locked || busy) return;
    const current = stateRef.current;
    if (isBillingHeld(current.book)) {
      setError(messageForCode('carried_billing_held'));
      return;
    }
    const pendingBilling = current.book.draws.some(({ drawId: id }) =>
      ['amount', 'percent'].some((field) => drafts[draftKey(field, id, line.lineId)]?.state != null));
    if (issueDisabledReason || pendingBilling) {
      setError(issueDisabledReason ?? 'Save or revert the pending billing for this line, then try again.');
      return;
    }
    try {
      setError(null);
      setLineFinish({
        book: current.book, label: line.label,
        command: {
          type: line.done ? 'reopen_line' : 'finish_line', drawId: draw.drawId, lineId: line.lineId,
          confirmedRevision: current.revision ?? 0,
          confirmedCents: lineFinishTransferCents(current.book, draw.drawId, line.lineId, !line.done),
        },
      });
    } catch (error) {
      setError(errorMessage(error));
    }
  }

  const lineFinishStale = lineFinish && (lineFinish.command.drawId !== draw?.drawId || locked
    || lineFinish.command.confirmedRevision !== (state.revision ?? 0)
    || (state.revision === null && lineFinish.book !== book) || Boolean(issueDisabledReason));

  useEffect(() => {
    if (lineFinish) {
      lineFinishFocus.current = lineFinish.command.lineId;
      return;
    }
    const lineId = lineFinishFocus.current;
    lineFinishFocus.current = null;
    if (lineId && document.activeElement === document.body) {
      document.querySelector<HTMLElement>(`[data-line-id="${CSS.escape(lineId)}"] > .row-open`)?.focus({ preventScroll: true });
    }
  }, [lineFinish]);

  async function confirmLineFinish() {
    if (!lineFinish || busy || lineFinishStale) return;
    await run(lineFinish.command);
    setLineFinish(null);
  }

  function updateAddRow(key: AddRowKey, update: (current: AddRow | undefined) => AddRow | undefined) {
    setAddRows((current) => {
      if (current.drawId !== editableDrawId) return current;
      return { ...current, forms: { ...current.forms, [key]: update(current.forms[key]) } };
    });
  }

  const discardAddRow = (key: AddRowKey) => updateAddRow(key, () => undefined);
  const editAddRow = (key: AddRowKey, patch: Partial<ContingencyForm>) => updateAddRow(key, (current) => ({
    ...(current ?? newAddRow(key)), ...patch, error: null, offer: null,
  }));

  function newAddRow(key: AddRowKey): AddRow {
    return key === ADD ? emptyContingencyForm() : { ...emptyFormView, identity: freshAddIdentity('co') };
  }

  async function addRow(key: AddRowKey) {
    if (!editableDrawId || busy) return;
    const current = addForms[key] ?? newAddRow(key);
    if (current.taxable == null) {
      openRow(key);
      return;
    }
    let cents: number;
    let details: ReturnType<typeof parseChangeOrderDetails> = {};
    try {
      const parsed = parseMoney(current.amount);
      if (parsed == null) throw new Error(messageForCode('money_required'));
      cents = parsed;
      if (key === CHANGE_ORDER_ADD) details = parseChangeOrderDetails(current);
    } catch (caught) {
      updateAddRow(key, () => ({ ...current, error: errorMessage(caught), offer: null }));
      return;
    }
    const content = { description: current.description, amountCents: cents, taxable: current.taxable, ...details };
    const charge = { ...content, attributedLineId: current.lineId || null, costCode: current.costCode || null };
    const identity = identityForSubmit(current.identity, JSON.stringify(key === ADD ? charge : content));
    updateAddRow(key, () => ({ ...current, identity }));
    const command: DrawCommand = key === ADD
      ? { type: 'add_contingency_row', drawId: editableDrawId, row: { rowId: identity.rowId, ...charge } }
      : { type: 'add_change_order', changeOrder: { changeOrderId: identity.rowId, ...content } };
    const outcome = await run(command, { requestId: identity.requestId, fieldKey: key });
    if (outcome.ok && key === CHANGE_ORDER_ADD) openRow(lineKey(identity.rowId));
    const after = identityAfterOutcome(identity, outcome);
    if (key === CHANGE_ORDER_ADD && after.identity.rowId !== identity.rowId) after.identity = freshAddIdentity('co');
    const refusal = outcome.ok ? null : (outcome.error ?? messageForCode(outcome.code ?? 'command_invalid'));
    updateAddRow(key, (latest) => {
      if (latest?.identity !== identity) return latest;
      const settled = contingencyFormAfterAdd(latest, current, after, refusal);
      if (!contingencyFormPending(settled) && !settled.identity.uncertain) return undefined;
      return {
        ...settled,
        offer: settled.error ? offersReload(outcome, serverMode) : null,
      };
    });
  }

  const changeOrders = useChangeOrderControls(apply, {
    form: changeOrderForm,
    edit: (field, value) => editAddRow(CHANGE_ORDER_ADD, { [field]: value }),
    discard: () => discardAddRow(CHANGE_ORDER_ADD),
    add: () => openRow(CHANGE_ORDER_ADD),
  });

  async function newDraft() {
    const preferred = `draft-${book.draws.length + 1}`;
    const id = book.draws.some((item) => item.drawId === preferred) ? localId('draft') : preferred;
    if ((await apply({ type: 'create_draft', drawId: id })) == null) {
      setDrawId(id);
      setIssueConfirm(null);
      setIssueError(null);
      setView('sheet');
    }
  }
  const chooseNewDraft = useDrawsDeviceChoice(busy ? null : { kind: 'new_draw_draft', label: 'New draft', run: newDraft });

  /** Reload the invoice fact after issuing, including when only the Draw was saved. */
  function afterIssue(outcome: CommandOutcome, issuingDrawId: string) {
    if (outcome.ok) {
      setUnfinished(null);
      setView('packet');
      // The issue answer carries the book, not the register: read the book again for the invoice number.
      void reloadNow();
      return;
    }
    if (drawIssuedWithoutInvoice(outcome)) {
      const drawNumber = typeof outcome.details?.drawNumber === 'number' ? outcome.details.drawNumber : null;
      const invoiceId = outcome.details?.invoiceId;
      if (typeof invoiceId === 'string') setUnfinished({ drawId: issuingDrawId, drawNumber, invoiceId, message: outcome.error ?? '' });
      void reloadNow();
    }
  }

  async function finishInvoice() {
    if (!draw || !onFinishInvoice || !missingInvoiceId) return;
    const { drawId } = draw;
    setInFlight((count) => count + 1);
    const result = await onFinishInvoice(drawId, missingInvoiceId);
    setInFlight((count) => count - 1);
    if (result.ok) {
      setView('packet');
      await reloadNow();
      setUnfinished(null);
    } else {
      setUnfinished({ drawId, drawNumber: draw.issue?.drawNumber ?? issueFailure?.drawNumber ?? null, invoiceId: missingInvoiceId, message: result.error.message });
    }
  }

  async function reopenDraw() {
    if (!draw || !locked) return;
    const outcome = await run({ type: 'reopen_draw', drawId: draw.drawId });
    setConfirmReopen(false);
    if (outcome.ok) {
      setView('sheet');
      void reloadNow();
    }
  }

  const draftDeleteHeld = draw != null && !locked && isHeldCarriedDraft(book, draw.drawId);

  async function deleteDraft() {
    if (!draw || locked || draftDeleteHeld) return;
    const removed = draw.drawId;
    if ((await apply({ type: 'remove_draft', drawId: removed })) == null) {
      setConfirmDelete(false);
      setIssueConfirm(null);
      setIssueError(null);
      // A new draft may reuse this id: none of this Draw's typed or refused values may come back on it.
      updateJobDrafts((table) => withoutDrawDrafts(table, removed));
      setDrawId(stateRef.current.book.draws.filter((item) => item.drawId !== removed).at(-1)?.drawId ?? null);
      setView('sheet');
    }
  }

  // The pane follows the focused row on a wide screen; on a phone it opens when a row is tapped. The pool opens
  // from the header and stays until it is closed or a row takes focus.
  const rowPane = narrow ? openedKey : focusedKey;
  const paneKey: PaneKey | null = poolOpen ? POOL : rowPane && rowPane !== dismissedKey && view === 'sheet' && draw ? rowPane : null;
  const paneLine = paneKey ? rows.find((row) => lineKey(row.lineId) === paneKey) ?? null : null;
  const paneOrder = book.changeOrders?.find((order) => order.status !== 'void' && lineKey(order.changeOrderId) === paneKey) ?? null;
  const paneRow = sheet.find((row) => row.key === paneKey);
  const paneCharge = paneRow?.kind === 'contingency' ? paneRow : null;
  const paneAdd = paneKey === ADD && draw && !locked;
  const paneAddOrder = paneKey === CHANGE_ORDER_ADD && draw && !locked;
  const paneTitle = paneKey === POOL ? ledger.label : paneLine ? paneLine.label : paneOrder ? paneOrder.description : paneCharge ? paneCharge.row.description : paneAdd ? `New ${ledger.label} charge` : paneAddOrder ? 'New change order' : '';
  const paneOpen = paneKey === POOL || paneLine != null || paneOrder != null || paneCharge != null || Boolean(paneAdd) || Boolean(paneAddOrder);

  function openRow(key: PaneKey) {
    setPoolOpen(false);
    setFocusedKey(key);
    setOpenedKey(key);
    setDismissedKey(null);
  }

  function closePane() {
    const closing = paneKey;
    setPoolOpen(false);
    setDismissedKey(closing === POOL ? null : closing);
    setOpenedKey(null);
    // Back to the line's amount, so the keyboard carries on down the column.
    if (!narrow && closing && closing !== POOL) {
      const box = document.querySelector<HTMLInputElement>(`.cell-slot[data-row="${closing}"] [data-cell-input]`);
      if (box?.isConnected) box.focus();
    }
  }

  const editForm = (patch: Partial<ContingencyForm>) => editAddRow(ADD, patch);

  const sheetRows: SheetRow[] = draw
    ? sheet.flatMap((row) => [
        ...(changeOrderSheetRows(row, changeOrders, { busy, open: openRow, draw, amounts, locked, apply, drafts }) ?? sheetRowsFor(row, {
          book,
          draw,
          amounts,
          locked,
          busy,
          drafts,
          form,
          apply,
          open: openRow,
          requestLineFinish,
          editForm,
          add: () => void addRow(ADD),
          discard: () => discardAddRow(ADD),
        })),
        ...changeOrderMessageRow(row.key, changeOrders),
      ])
    : [];

  function selectDraw(id: string | null) {
    if (id === drawId) return;
    setDrawId(id);
    setConfirmDelete(false);
    setConfirmReopen(false);
    setIssueConfirm(null);
    setIssueError(null);
  }

  const drawPicker = (
    <select
      className="view-select"
      aria-label="Draw"
      value={drawId ?? ''}
      onChange={(event) => selectDraw(event.target.value || null)}
    >
      {book.draws.length === 0 ? <option value="">No Draws yet</option> : null}
      {book.draws.map((item) => (
        <option key={item.drawId} value={item.drawId}>
          {drawPickerLabel(item, numbers.get(item.drawId), ownValue(invoices, item.drawId), nextDrawNumber)}
        </option>
      ))}
    </select>
  );

  const issueTotals = activeConfirm && draw && !locked ? drawTotals(book, draw.drawId) : null;
  const ownerAmounts = book.ownerItemAdjustments?.length ? ownerContractAmounts(book) : null;
  const finalDraft = Boolean(draw?.final && !locked);

  function markFinal(target: Draw, final: boolean) {
    setIssueConfirm(null);
    void apply({ type: 'mark_draw_final', drawId: target.drawId, final });
  }

  const paneLineAmountLocked = paneLine && draw ? isHeldCarriedLineAmountLocked(book, draw.drawId, paneLine.lineId) : false;
  const lineHelp = paneLine && draw ? (
    <DrawHelperPanel
      key={paneLine.lineId}
      row={paneLine}
      locked={locked}
      amountLocked={paneLineAmountLocked}
      busy={busy}
      lineFields={narrow ? <LineFields row={paneLine} drawId={draw.drawId} locked={locked} busy={busy} apply={apply} costPlusJob={costPlusJob} requestLineFinish={requestLineFinish} finishHeld={isBillingHeld(book) && (paneLine.transfersOnFinish || Boolean(book.transfer?.closedLines?.some((entry) => entry.lineId === paneLine.lineId)))} amountLocked={paneLineAmountLocked} /> : null}
      lineNote={<PanelNote {...drawNoteProps(draw, paneLine.lineId, locked, apply)} />}
      changeOrder={Boolean(paneOrder)}
      onUseSuggestion={(lineId) => apply({ type: 'apply_suggestion', drawId: draw.drawId, lineId })}
      onOverride={(lineId, cents) => apply({ type: 'set_cost_override', lineId, overrideCostCents: cents })}
      onManualCost={(lineId, cents) => apply({ type: 'set_manual_cost', lineId, manualCostCents: cents })}
      onMarkup={(lineId, bps) => apply({ type: 'set_markup', lineId, markupBps: bps })}
    />
  ) : null;

  return (
    <DraftContext.Provider value={draftStore}>
      {lineFinish && <FormDialog
        title={lineFinish.command.type === 'finish_line' ? 'Finish line' : 'Reopen line'}
        pending={busy} onClose={() => setLineFinish(null)} onSubmit={() => void confirmLineFinish()}
        actions={<>
          <button type="button" className="button" autoFocus disabled={busy} onClick={() => setLineFinish(null)}>Cancel</button>
          <button type="submit" className="button button-main" disabled={busy || Boolean(lineFinishStale)}>
            {lineFinish.command.type === 'finish_line' ? 'Finish line' : 'Reopen line'}
          </button>
        </>}>
        <p><strong>{lineFinish.label}</strong></p>
        {lineFinishStale ? <p role="status">{messageForCode('line_finish_confirmation_stale')}</p>
          : lineFinish.command.type === 'finish_line'
            ? <p>Move {formatMoney(lineFinish.command.confirmedCents)} to Contingency and finish this line. Its original bid amount and saved billing will stay on record.</p>
            : <p>{lineFinish.command.confirmedCents > 0
              ? `Return ${formatMoney(lineFinish.command.confirmedCents)} from Contingency and reopen this line for billing.`
              : 'Reopen this line for billing. The Contingency balance stays the same.'}</p>}
      </FormDialog>}
      <ViewHead
        title="Draws"
        meta={
          <>
            {drawPicker}
            {costPlusJob ? <span className="status-word" data-draws-pricing="">Cost-Plus</span> : null}
          </>
        }
        actions={
          <>
            <button type="button" className={!draw ? 'button button-main' : 'button'} disabled={busy} onClick={chooseNewDraft}>
              New draft
            </button>
            {draw ? (
              <button type="button" className="button" aria-pressed={view === 'packet'} onClick={() => setView(view === 'packet' ? 'sheet' : 'packet')}>
                {locked && !draw.issue?.original && (!draw.issue?.paper ||draw.issue.preparedInvoice?.invoicePaper || draw.issue.preparedInvoice?.invoiceLayout) ? 'Invoice' : 'Packet'}
              </button>
            ) : null}
            {draw ? (
              <button type="button" className="button" disabled={busy} onClick={downloadWorkbook}>
                Download Excel
              </button>
            ) : null}
            {draw && !locked && !activeConfirm ? (
              <button
                type="button"
                className="button button-main"
                disabled={busy || !issueReady}
                title={issueDisabledReason}
                onClick={() => openIssueConfirm()}
              >
                Issue Draw…
              </button>
            ) : null}
          </>
        }
      />
      <section className="draws-screen" aria-label="Draws" aria-busy={busy || undefined}>
        {device?.panel}
        {activeConfirm && draw && !locked && issueTotals ? (
          <div className="confirm-panel no-print" role="group" aria-label="Confirm issue">
            <p>
              Issue this as {drawKindLabel(draw)} {nextDrawNumber} and invoice it for {formatMoney(issueTotals.grossCents)}?
              {finalDraft ? <span className="draw-waiver-kind">Waiver: conditional final</span> : null}
            </p>
            {shownNumber === undefined ? <p>The other draft becomes Draw {nextDrawNumber + 1}.</p> : null}
            {readBillTo ? (
              <label className="draws-field bill-to-field">
                <span>Bill to</span>
                {activeConfirm.billTo.status === 'ready' ? (
                  <select
                    value={activeConfirm.billToId}
                    onChange={(event) => setIssueConfirm((current) => issueConfirmWithBillToId(current, activeConfirm.drawId, event.target.value))}
                  >
                    <option value="">{book.customerLabel || 'Job customer'} (job customer, no address)</option>
                    {activeConfirm.billTo.value.customers.map((customer) => (
                      <option key={customer.customerId} value={customer.customerId}>
                        {customer.name}
                      </option>
                    ))}
                  </select>
                ) : activeConfirm.billTo.status === 'failed' ? (
                  <span className="draws-error" role="alert">
                    {activeConfirm.billTo.message}{' '}
                    <button type="button" className="button" onClick={() => void loadBillTo(activeConfirm.drawId, activeConfirm.openId)}>
                      Retry
                    </button>
                  </span>
                ) : (
                  <span className="draws-meta" role="status">Loading customers…</span>
                )}
              </label>
            ) : null}
            <button type="button" className="button button-main" disabled={busy || !issueReady || !billToReady} onClick={() => void issueDraw()}>
              Issue Draw
            </button>
            <button type="button" className="button button-plain" onClick={() => setIssueConfirm(null)} disabled={busy}>
              Cancel
            </button>
          </div>
        ) : null}
        {activeIssueError ? (
          <p className="draws-error is-banner alert-strip is-danger" role="alert">
            {activeIssueError}
          </p>
        ) : null}
        {bannerError && <DrawsRefusal message={bannerError} offer={reloadOffer} reload={onReload && serverMode ? reloadNow : undefined} busy={busy} />}
        {downloadRefusal?.book === book && downloadRefusal.waiting === downloadWaiting ? <p className="draws-error is-banner alert-strip is-danger" role="alert">{downloadRefusal.message}</p> : null}
        {addRefusals.map(({ key, message, offer }) => (
          <DrawsRefusal key={key} message={message} offer={offer} reload={onReload && serverMode ? reloadNow : undefined} busy={busy} />
        ))}

        {missingInvoiceId ? (
          <div className="draws-error is-banner alert-strip is-danger draws-invoice-banner" role="alert" data-invoice-unfinished="">
            <span>
              Draw {draw?.issue?.drawNumber ?? issueFailure?.drawNumber ?? ''} is issued. Its invoice is not finished.
              {issueFailure?.message ? ` ${issueFailure.message}` : null}
            </span>
            {onFinishInvoice ? (
              <button type="button" className="button button-main" disabled={busy} onClick={() => void finishInvoice()}>
                Finish the invoice
              </button>
            ) : null}
          </div>
        ) : null}
        {draw && locked && invoiceFact?.status === 'void' ? (
          <div className="draws-pending is-banner alert-strip is-attention draws-invoice-banner" role="status" data-invoice-void="">
            {confirmReopen ? (
              <>
                <span>
                  Reopen Draw {draw.issue?.drawNumber} as a draft? Its amounts stay for editing, and invoice {invoiceFact.number} stays on record as void.
                </span>
                <button type="button" className="button button-main" disabled={busy} onClick={() => void reopenDraw()}>
                  Reopen Draw
                </button>
                <button type="button" className="button button-plain" onClick={() => setConfirmReopen(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <span>
                  Invoice <a href={invoiceHref(invoiceFact.invoiceId)}>{invoiceFact.number}</a> is void. Reopen Draw {draw.issue?.drawNumber} to fix it and invoice it again.
                </span>
                <button type="button" className="button button-main" disabled={busy || !serverMode} onClick={() => setConfirmReopen(true)}>
                  Reopen Draw…
                </button>
              </>
            )}
          </div>
        ) : null}
        {computed.problem ? (
          <p className="draws-error is-banner alert-strip is-danger" role="alert">
            {computed.problem}
          </p>
        ) : null}
        {draw && !locked && view === 'packet' && Object.keys(draftPending).length > 0 ? (
          <p className="draws-pending is-banner alert-strip is-attention" role="status">
            Edits not yet applied are not in this preview.
          </p>
        ) : null}

        <div className="draws-job-summary no-print" role="group" aria-label="Draws job summary">
          {'billingHeld' in summary ? <>
            <span>Billing <strong>Held</strong></span>
            <span>Billed to date <strong className="money">{sheetMoney(summary.billedCents)}</strong></span>
          </> : <>
            <span>{ownerAmounts ? workingDrawAllocationLabel : 'Contract'} <strong className="money">{summary.contractCents == null ? '—' : sheetMoney(summary.contractCents)}</strong></span>
            <span>Billed <strong className="money">{sheetMoney(summary.billedCents)}</strong>{billedPercent === null ? '' : ` (${billedPercent}%)`}</span>
            <span>Left <strong className="money">{summary.leftCents == null ? '—' : sheetMoney(summary.leftCents)}</strong></span>
          </>}
          <button
            type="button"
            className="button button-plain"
            aria-expanded={poolOpen}
            data-remaining-cents={ledger.remainingCents ?? 'unfunded'}
            onClick={() => setPoolOpen((open) => !open)}
          >
            {ledger.label} <span className="money">{'billingHeld' in summary ? 'held' : ledger.allocatedCents == null ? 'not funded' : `${sheetMoney(ledger.remainingCents ?? 0)} left`}</span>
          </button>
        </div>
        {view === 'sheet' && <HeldHistoryFacts book={book} />}
        {view === 'sheet' && ownerAmounts && <OwnerContractFacts amounts={ownerAmounts} />}
        <CustomerDraws book={book} revision={state.revision ?? 0} owner={owner} blocked={issueDisabledReason} busy={busy}
          apply={apply} visible={view === 'sheet'} queuedPurchase={queuedCustomerPurchase} capabilities={customerDrawCapabilities} />
        {view === 'sheet' && Boolean(book.ownerItems?.length) && <section className="customer-draws" aria-label="Owner items">
          <div className="customer-draws-toolbar"><h2>Owner items</h2><span>Project cost</span></div>
          <ul className="customer-draws-entries">
            {book.ownerItems?.map(({ lineId, label, costCents }) => <li key={lineId}>
              <span>{label}</span><strong className="money">{formatMoney(costCents)}</strong>
            </li>)}
          </ul>
        </section>}
        {view === 'sheet' && <OwnerItemChangeLog book={book} revision={state.revision ?? 0} hostDays={ownerItemDays ?? {}}
          canAttach={owner && serverMode && state.revision !== null && !busy && !issueDisabledReason}
          onReload={reloadNow} />}
        {!draw ? (
          <p className="draws-empty">No Draws yet.</p>
        ) : view === 'packet' ? (
          locked && billing && draw.issue?.invoiceId && (!draw.issue.paper || draw.issue.preparedInvoice?.invoicePaper || draw.issue.preparedInvoice?.invoiceLayout) ? (
            <InvoiceTab
              key={draw.issue.invoiceId}
              jobId={book.jobId}
              drawId={draw.drawId}
              invoiceId={draw.issue.invoiceId}
              invoiceNumber={invoiceFact?.number ?? draw.issue.preparedInvoice?.face.number ?? null}
              status={invoiceFact?.status ?? null}
              keptComposite={Boolean(draw.issue.preparedInvoice?.invoicePaper || draw.issue.preparedInvoice?.invoiceLayout)}
              expectedCompositeSha256={draw.issue.preparedInvoice?.invoicePaper?.sha256}
              packetPaperSha256={draw.issue.paper?.sha256}
              allowProgressWaiver={owner && serverMode && Boolean(draw.issue.paper) && !draw.issue.snapshot.final && draw.issue.snapshot.totals.customerChargeCents > 0}
              readInvoice={billing.readInvoice}
            />
          ) : (
            <PacketView book={book} draw={draw} invoiceStatus={invoiceFact?.status} />
          )
        ) : (
          <>
            <SheetGrid
              table="draws"
              label={`Lines on ${drawLabel}`}
              columns={columns}
              narrow={drawNarrow(draw.drawId)}
              rows={sheetRows}
              rowNoun="lines"
              empty="This Draw has no lines."
              toolbarActions={<>
                <SheetFilter label="Filter lines" value={sheetFilter} onChange={setSheetFilter} />
                <SheetChoices narrow={narrow}>
                  <SheetChoice label="Show" value={sheetShow} options={drawShowOptions} onChange={setSheetShow} />
                </SheetChoices>
                <SheetCount shown={shown} total={total} noun="lines" />
              </>}
              onPressHeading={(key) => {
                if (key.startsWith('draw:')) selectDraw(key.slice('draw:'.length));
              }}
              onFocusRow={(key) => {
                if (key === null) {
                  setFocusedKey(null);
                  setOpenedKey(null);
                  return;
                }
                if (!lineIdOfKey(key) && !key.startsWith('contingency')) return;
                if (key !== focusedKey) setDismissedKey(null);
                setPoolOpen(false);
                setFocusedKey(key);
              }}
              onEscape={(key) => setDismissedKey(key)}
            />
            <DrawSummary
              issueDisabledReason={issueDisabledReason}
              key={`s-${draw.drawId}`}
              book={book}
              draw={draw}
              locked={locked}
              pending={draftPending}
              draftControls={locked ? null : (
                <>
                  {finalDraft ? (
                    <span className="confirm-inline">
                      <strong>Final Draw</strong>
                      <button type="button" className="button button-plain" disabled={busy} onClick={() => markFinal(draw, false)}>Unmark</button>
                    </span>
                  ) : (
                    <button type="button" className="button button-plain" disabled={busy} onClick={() => markFinal(draw, true)}>Mark as Final Draw</button>
                  )}
                  {draftDeleteHeld ? (
                    <span className="confirm-inline">
                      <button type="button" className="button button-plain" disabled title={messageForCode('carried_billing_held')}>
                        Delete draft…
                      </button>
                      <span className="draws-meta">Carried draft preserved while billing is held.</span>
                    </span>
                  ) : confirmDelete ? (
                    <span className="confirm-inline" role="group" aria-label="Delete draft">
                      <span>
                        Delete {drawLabel}
                        {draw.contingencyRows.length > 0 ? ` and release its ${formatMoney(draw.contingencyRows.reduce((sum, row) => sum + row.amountCents, 0))} Contingency hold` : ''}?
                      </span>
                      <button type="button" className="button draws-danger" disabled={busy} onClick={() => void deleteDraft()}>
                        Delete draft
                      </button>
                      <button type="button" className="button button-plain" onClick={() => setConfirmDelete(false)}>
                        Keep it
                      </button>
                    </span>
                  ) : (
                    <button type="button" className="button button-plain" disabled={busy} onClick={() => setConfirmDelete(true)}>
                      Delete draft…
                    </button>
                  )}
                </>
              )}
            />
            <DrawsSheetPrint
              book={book}
              draw={draw}
              drawLabel={drawLabel}
              locked={locked}
              costPlusJob={costPlusJob}
              orderedDraws={orderedDraws}
              numbers={numbers}
              invoices={invoices}
              sheet={sheet}
              amounts={amounts}
              shown={shown}
              total={total}
              filter={sheetFilter}
              show={sheetShow}
              ownerAmounts={ownerAmounts}
              pendingCount={Object.keys(draftPending).length}
            />
          </>
        )}
        {/* Vendor bills can be added, looked up and matched at any time, even before the first draft Draw. */}
        {!draw || view === 'sheet' ? (
          <VendorBillPanel book={book} apply={apply} busy={busy} documents={documents.current} standalone={!onCommand} readDocument={onReadBillDocument} />
        ) : null}
      </section>
      <HelperPane open={paneOpen} title={paneTitle} onClose={closePane} rowKey={paneKey ?? undefined} firstFigure={draw ? drawColumnKey(draw.drawId) : undefined}>
        {paneKey === POOL ? (
          <PoolPane ledger={ledger} held={'billingHeld' in summary} apply={apply} />
        ) : paneOrder && draw ? (
          <ChangeOrderPane
            key={JSON.stringify([draw.drawId, paneOrder.changeOrderId])}
            order={paneOrder}
            lines={book.lines}
            canVoid={!book.draws.some((item) => item.entries.some((entry) => entry.lineId === paneOrder.changeOrderId && entry.currentCents > 0))
              && !book.carriedOrderUses?.some((use) => use.changeOrderId === paneOrder.changeOrderId)}
            busy={busy}
            controls={changeOrders}
            documents={documents.current}
            readDocument={onReadChangeOrderDocument}
          >
            {paneOrder.status === 'draft' ? (
              <div className="helper-fields"><PanelNote {...drawNoteProps(draw, paneOrder.changeOrderId, locked, apply)} /></div>
            ) : lineHelp}
          </ChangeOrderPane>
        ) : lineHelp ? (
          lineHelp
        ) : paneCharge && draw ? (
          <ChargePane book={book} row={paneCharge.row} locked={locked || paneCharge.drawId !== draw.drawId}
            removeHeld={isHeldCarriedContingencyRowLocked(book, paneCharge.drawId, paneCharge.row.rowId)} busy={busy}
            onRemove={() => void apply({ type: 'remove_contingency_row', drawId: paneCharge.drawId, rowId: paneCharge.row.rowId })}
            onChooseTax={(taxable) => void apply({ type: 'choose_contingency_tax', drawId: paneCharge.drawId, rowId: paneCharge.row.rowId, taxable })}
          />
        ) : paneAdd && draw ? (
          <AddChargePane book={book} form={form} busy={busy} remainingCents={ledger.remainingCents} edit={editForm} add={() => void addRow(ADD)} discard={() => discardAddRow(ADD)} />
        ) : paneAddOrder ? (
          <div className="helper-fields">
            <TaxChoice value={changeOrderForm.taxable} disabled={busy} onChange={(taxable) => editAddRow(CHANGE_ORDER_ADD, { taxable })} />
            <ChangeOrderDetailsFields fields={changeOrderForm} disabled={busy}
              onChange={(field, value) => editAddRow(CHANGE_ORDER_ADD, { [field]: value })} />
            {changeOrderForm.error && <p className="field-error" role="alert">{changeOrderForm.error}</p>}
            <button type="button" className="button" disabled={busy || changeOrderForm.taxable == null} onClick={() => void addRow(CHANGE_ORDER_ADD)}>Add change order</button>
          </div>
        ) : null}
      </HelperPane>
    </DraftContext.Provider>
  );
}
