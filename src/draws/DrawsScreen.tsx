import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  billBytesMatch,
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
  liveDraft,
  newRequestId,
  newerState,
  offersReload,
  ownValue,
  pendingForDraw,
  resolveDrawId,
  textState,
  withDraft,
  withoutDrawDrafts,
  type BillDocumentBytes,
  type CommandHandler,
  type CommandOutcome,
  type CommandRequest,
  type ContingencyForm,
  type DrawInvoiceFact,
  type JobWriter,
  type DraftTable,
  type FieldDraft,
  type PendingState,
  type ScreenState,
} from './client.ts';
import type { DrawCommand } from './commands.ts';
import { DrawHelperPanel, FieldNote, Money, MoneyField, sheetMoney, StatusWord } from './DrawHelperPanel.tsx';
import { ChangeOrderPane, changeOrderMessageRow, changeOrderSheetRows, useChangeOrderControls } from './ChangeOrderPane.tsx';
import { readChosenFile, showDocument, type ChosenFile, type DocumentStore } from './draws-documents.ts';
import { DrawPacket } from './DrawPacket.tsx';
import { contingencyKey, costPlusDrawColumns, drawColumns, drawKindLabel, drawNarrow, drawSheetRows, lineIdOfKey, lineKey, lineLimitCell, type DrawSheetRow } from './draws-sheet.ts';
import type { BillToChoice, DrawsBillingReads } from './http-transport.ts';
import { draftNumberText, InvoiceFace, printableFromFrozen } from '../billing/InvoiceFace.tsx';
import { invoiceHref } from '../billing/BillingChrome.tsx';
import { buildDrawFace } from '../billing/engine.ts';
import { buildDrawWaiver } from '../billing/waiver.ts';
import type { Reprint, SettingsView } from '../billing/http-transport.ts';
import { CellInput, CellMessage } from '../grid/cells.tsx';
import { SheetGrid, useNarrowScreen, type SheetRow } from '../grid/SheetGrid.tsx';
import { ViewHead } from '../shell/AppShell.tsx';
import { HelperPane } from '../shell/HelperPane.tsx';
import { Icon } from '../shell/icons.tsx';
import { useDocumentTitle } from '../ui/document-title.ts';
import { contingencyLedger, drawHelperRows, drawTotals, issueBlockers, issuedDraws, type DrawHelperRow } from './engine.ts';
import {
  drawChargeLabels,
  errorMessage,
  formatMoney,
  formatRate,
  localBusinessDate,
  maxCostCodeLength,
  messageForCode,
  parseMoney,
  parsePercent,
  type Actor,
  type BillDocument,
  type ContingencyRow,
  type Draw,
  type DrawBook,
  type VendorBill,
} from './model.ts';
import {
  buildDraftPacketPreview,
  buildPacketSnapshot,
  formatVariance,
  groupLinesForPacket,
  reprintPacket,
  sha256HexBytes,
  type DrawPacketView,
} from './packet.ts';
import { DraftContext, useDraftField, type DraftStore } from './useDraft.ts';
import { billDocumentBlobType, billDocumentOpenMode, billFileAccept, duplicateOf, lookupBills, readBillDocumentView, suggestMatches, unresolvedBills } from './vendor-bills.ts';
import { drawsStatus, removeStatusItem, setStatusItem, type StatusItem } from '../shell/status.ts';
import './draws.css';

type Props = {
  /** Standalone starting book. The screen keeps its own copy and applies commands locally. */
  initialBook?: DrawBook;
  /** Controlled book from the server. When it or `baseRevision` changes, the screen shows it (never an older one). */
  book?: DrawBook;
  /** Saved revision of the controlled book; sent with every command as its base revision. */
  baseRevision?: number | null;
  actor?: Actor;
  /**
   * Sends each command (with its request id and base revision) to the shared operations. The screen
   * shows the book its host returns; a refusal leaves it unchanged and is shown in words.
   */
  onCommand?: CommandHandler;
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
  /** Billing reads for the Bill to choice and the Invoice tab. Without them (standalone) issue has no Bill to and the tab shows the packet. */
  billing?: DrawsBillingReads;
  /** The Draw to open first (a link from its invoice); otherwise the newest Draw. */
  initialDrawId?: string | null;
  device?: { status: StatusItem; panel: ReactNode };
  issueDisabledReason?: string;
};

type ReadBillDocument = Props['onReadBillDocument'];

type ApplyOptions = { documentBytes?: Uint8Array; requestId?: string; fieldKey?: string };
/** What `apply` reports: null when the change was saved, otherwise the message to show. */
type Apply = (command: DrawCommand, options?: ApplyOptions) => Promise<string | null>;
type Run = (command: DrawCommand, options?: ApplyOptions) => Promise<CommandOutcome>;

const blockerText: Record<string, string> = {
  tax_rate_missing: 'Choose a tax rate.',
  draw_empty: 'Bill at least one line or Contingency row.',
  line_ceiling_exceeded: 'A line would bill past its billing limit.',
  contingency_overdraw: 'Contingency rows exceed the pool balance.',
  contingency_not_funded: 'Fund Contingency first (Contingency, in the header).',
  draw_already_issued: 'Already issued.',
  percent_complete_stale: 'A percent-complete amount is out of date. Recalculate it on the marked line.',
  pending_edits: 'Finish, fix or revert the marked edits first, including Approved Contingency and rows not yet added.',
};

function reasonText(code: string): string {
  return ownValue(blockerText, code) ?? messageForCode(code);
}

/**
 * "Draw 2 · INV-0007" for an issued Draw (its invoice number read from Billing; a Draw issued before Draw invoices
 * carries its old preview number), "Draft, reopened Draw 2" for a reopened draft, otherwise "Draft <id>".
 */
export function drawName(draw: Draw, invoices?: Record<string, DrawInvoiceFact>): string {
  if (!draw.issue) {
    if (draw.final) return 'Draft (Final)';
    const reopened = draw.priorIssues?.at(-1);
    return reopened ? `Draft, reopened Draw ${reopened.drawNumber}` : `Draft ${draw.drawId}`;
  }
  const number = ownValue(invoices, draw.drawId)?.number ?? draw.issue.invoiceNumber;
  const label = `${drawKindLabel(draw)} ${draw.issue.drawNumber}`;
  return number ? `${label} · ${number}` : label;
}

/** An issue whose Draw was saved but whose invoice was not: the exact request to send again to finish it. */
type UnfinishedIssue = { drawId: string; drawNumber: number | null; request: CommandRequest; message: string };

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

function actorText(actor: Actor | undefined): string {
  if (!actor) return 'someone';
  return actor.label ?? (actor.kind === 'agent' ? 'an agent' : 'a person');
}

let localCounter = 0;
function localId(prefix: string): string {
  localCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${localCounter}`;
}

const emptyFormView: ContingencyForm = { description: '', amount: '', lineId: '', costCode: '', error: null, identity: { rowId: '', requestId: '', payloadKey: null, uncertain: false } };

const pctText = (bps: number | null) => (bps == null ? '' : String(bps / 100));

/** What the helper pane shows: the Contingency pool, a line, a Contingency charge, or the add row's charge. */
type PaneKey = string;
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

function DrawsScreenForJob({ initialBook, book: controlledBook, baseRevision = null, actor = { kind: 'person' }, onCommand, onReload, onReadBillDocument, onReadChangeOrderDocument, invoices: controlledInvoices, billing, initialDrawId = null, device, issueDisabledReason }: Props) {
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
  const [fieldReload, setFieldReload] = useState<{ key: string; offer: 'stale' | 'refresh' | null } | null>(null);
  const [view, setView] = useState<'sheet' | 'packet'>('sheet');
  const [inFlight, setInFlight] = useState(0);
  const busy = inFlight > 0;
  // Typed field text for this job. The screen is mounted per job, so it never carries over to another job.
  const [drafts, setDrafts] = useState<DraftTable>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [unfinished, setUnfinished] = useState<UnfinishedIssue | null>(null);
  const [confirmReopen, setConfirmReopen] = useState(false);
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
  const drawLabel = draw ? drawName(draw, invoices) : '';
  useDocumentTitle(`Draws · ${book.jobLabel}`, 1);
  // Sheet and Draw Helper share one order: categories grouped in Draw-screen order, keyed by stable line id.
  const computed = useMemo(() => {
    try {
      return { rows: draw ? groupLinesForPacket(book, drawHelperRows(book, draw.drawId)).flatMap((group) => group.lines) : [], problem: null };
    } catch (caught) {
      return { rows: [] as DrawHelperRow[], problem: errorMessage(caught) };
    }
  }, [book, draw]);
  const rows = computed.rows;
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
    setIssueError(
      outcome.ok || drawIssuedWithoutInvoice(outcome)
        ? null
        : { drawId: confirm.drawId, message: outcome.error ?? messageForCode(outcome.code ?? 'command_invalid') },
    );
    // A retry must send exactly this request: the same command, request ID and base revision.
    afterIssue(outcome, { command, requestId: outcome.requestId || requestId, baseRevision: outcome.baseRevision ?? null }, confirm.drawId);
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
    let cents: number;
    try {
      const parsed = parseMoney(current.amount);
      if (parsed == null) throw new Error(messageForCode('money_required'));
      cents = parsed;
    } catch (caught) {
      updateAddRow(key, () => ({ ...current, error: errorMessage(caught), offer: null }));
      return;
    }
    const content = { description: current.description, amountCents: cents };
    const charge = { ...content, attributedLineId: current.lineId || null, costCode: current.costCode || null };
    const identity = identityForSubmit(current.identity, JSON.stringify(key === ADD ? charge : content));
    updateAddRow(key, () => ({ ...current, identity }));
    const command: DrawCommand = key === ADD
      ? { type: 'add_contingency_row', drawId: editableDrawId, row: { rowId: identity.rowId, ...charge } }
      : { type: 'add_change_order', changeOrder: { changeOrderId: identity.rowId, ...content } };
    const outcome = await run(command, { requestId: identity.requestId, fieldKey: key });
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
    add: () => void addRow(CHANGE_ORDER_ADD),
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

  /** After Issue: an issued Draw whose invoice was not saved is reloaded and offered a retry of the same request. */
  function afterIssue(outcome: CommandOutcome, request: CommandRequest, issuingDrawId: string) {
    if (outcome.ok) {
      setUnfinished(null);
      setView('packet');
      // The issue answer carries the book, not the register: read the book again for the invoice number.
      void reloadNow();
      return;
    }
    if (drawIssuedWithoutInvoice(outcome)) {
      const drawNumber = typeof outcome.details?.drawNumber === 'number' ? outcome.details.drawNumber : null;
      setUnfinished({ drawId: issuingDrawId, drawNumber, request, message: outcome.error ?? '' });
      void reloadNow();
    }
  }

  /** Finish an unfinished Draw invoice: the same command, request ID and base revision, so the same invoice is finished. */
  async function finishInvoice() {
    if (!unfinished) return;
    const handler = runOptions.current.onCommand;
    if (!handler) return;
    setInFlight((count) => count + 1);
    let result: Awaited<ReturnType<CommandHandler>> | null;
    try {
      result = await handler(unfinished.request, stateRef.current.book);
    } catch {
      result = null;
    }
    setInFlight((count) => count - 1);
    if (result && result.ok) {
      setUnfinished(null);
      setView('packet');
      void reloadNow();
      return;
    }
    const message = result && !result.ok ? (result.message ?? messageForCode(result.code)) : messageForCode('server_unreachable');
    setUnfinished((current) => (current ? { ...current, message } : current));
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

  async function deleteDraft() {
    if (!draw || locked) return;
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
  const paneCharge = paneKey && draw ? draw.contingencyRows.find((row) => contingencyKey(row.rowId) === paneKey) ?? null : null;
  const paneAdd = paneKey === ADD && draw && !locked;
  const paneTitle = paneKey === POOL ? ledger.label : paneLine ? paneLine.label : paneOrder ? paneOrder.description : paneCharge ? paneCharge.description : paneAdd ? `New ${ledger.label} charge` : '';
  const paneOpen = paneKey === POOL || paneLine != null || paneOrder != null || paneCharge != null || Boolean(paneAdd);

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
    // Back to the line's This Draw, so the keyboard carries on down the column.
    if (!narrow && closing && closing !== POOL) {
      const box = document.querySelector<HTMLInputElement>(`.cell-slot[data-row="${closing}"] [data-cell-input]`);
      if (box?.isConnected) box.focus();
    }
  }

  const editForm = (patch: Partial<ContingencyForm>) => editAddRow(ADD, patch);

  const sheet = draw ? drawSheetRows(book, rows, draw.contingencyRows, !locked) : [];
  const sheetRows: SheetRow[] = draw
    ? sheet.flatMap((row) => [
        ...(changeOrderSheetRows(row, changeOrders, busy, openRow) ?? sheetRowsFor(row, {
          book,
          draw,
          locked,
          busy,
          drafts,
          form,
          apply,
          open: openRow,
          editForm,
          add: () => void addRow(ADD),
          discard: () => discardAddRow(ADD),
        })),
        ...changeOrderMessageRow(row.key, changeOrders),
      ])
    : [];

  const drawPicker = (
    <select
      className="view-select"
      aria-label="Draw"
      value={drawId ?? ''}
      onChange={(event) => {
        setDrawId(event.target.value || null);
        setConfirmDelete(false);
        setConfirmReopen(false);
        setIssueConfirm(null);
        setIssueError(null);
      }}
    >
      {book.draws.length === 0 ? <option value="">No Draws yet</option> : null}
      {book.draws.map((item) => (
        <option key={item.drawId} value={item.drawId}>
          {drawName(item, invoices)}
        </option>
      ))}
    </select>
  );

  const issueTotals = activeConfirm && draw && !locked ? drawTotals(book, draw.drawId) : null;
  const finalDraft = Boolean(draw?.final && !locked);

  function markFinal(target: Draw, final: boolean) {
    setIssueConfirm(null);
    void apply({ type: 'mark_draw_final', drawId: target.drawId, final });
  }

  return (
    <DraftContext.Provider value={draftStore}>
      <ViewHead
        title="Draws"
        meta={<>{drawPicker}{book.pricing === 'cost_plus' ? <span className="status-word" data-draws-pricing="">Cost-Plus</span> : null}</>}
        actions={
          <>
            <button
              type="button"
              className="button button-plain head-figure"
              aria-expanded={poolOpen}
              data-remaining-cents={ledger.remainingCents ?? 'unfunded'}
              onClick={() => setPoolOpen((open) => !open)}
            >
              {ledger.label} <span className="money">{ledger.fundedCents == null ? 'not funded' : `${sheetMoney(ledger.remainingCents ?? 0)} left`}</span>
            </button>
            <button type="button" className={!draw ? 'button button-main' : 'button'} disabled={busy} onClick={() => void newDraft()}>
              New draft
            </button>
            {draw ? (
              <button type="button" className="button" aria-pressed={view === 'packet'} onClick={() => setView(view === 'packet' ? 'sheet' : 'packet')}>
                {locked ? 'Invoice' : 'Packet'}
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
              Issue this as {drawKindLabel(draw)} {issuedDraws(book).length + 1} and invoice it for {formatMoney(issueTotals.customerChargeCents)} ({formatMoney(issueTotals.subtotalCents)} before tax, tax {formatRate(draw.taxRateBps)})?
              {finalDraft ? <span className="draw-waiver-kind">Waiver: conditional final</span> : null}
            </p>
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
        {addRefusals.map(({ key, message, offer }) => (
          <DrawsRefusal key={key} message={message} offer={offer} reload={onReload && serverMode ? reloadNow : undefined} busy={busy} />
        ))}

        {unfinished && unfinished.drawId === draw?.drawId ? (
          <div className="draws-error is-banner alert-strip is-danger draws-invoice-banner" role="alert" data-invoice-unfinished="">
            <span>
              Draw {unfinished.drawNumber ?? ''} is issued. Its invoice is not finished: {unfinished.message}
            </span>
            <button type="button" className="button button-main" disabled={busy} onClick={() => void finishInvoice()}>
              Finish the invoice
            </button>
          </div>
        ) : draw && locked && invoiceFact?.status === 'missing' ? (
          <p className="draws-error is-banner alert-strip is-danger" role="alert" data-invoice-unfinished="">
            {drawLabel} is issued. Its invoice is not finished. The local API finishes it when it next starts.
          </p>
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

        {!draw ? (
          <p className="draws-empty">No Draws yet.</p>
        ) : view === 'packet' ? (
          locked && billing && draw.issue?.invoiceId ? (
            <InvoiceTab key={draw.issue.invoiceId} invoiceId={draw.issue.invoiceId} status={invoiceFact?.status ?? null} readInvoice={billing.readInvoice} />
          ) : (
            <PacketView book={book} draw={draw} billing={billing} billToId={activeConfirm?.billTo.status === 'ready' ? activeConfirm.billToId : undefined} />
          )
        ) : (
          <>
            <SheetGrid
              key={draw.drawId}
              table="draws"
              label={`Lines on ${drawLabel}`}
              columns={book.pricing === 'cost_plus' ? costPlusDrawColumns : drawColumns}
              narrow={drawNarrow}
              rows={sheetRows}
              rowNoun="lines"
              empty="This Draw has no lines."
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
              apply={apply}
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
                  {confirmDelete ? (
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
          </>
        )}
        {/* Vendor bills can be added, looked up and matched at any time, even before the first draft Draw. */}
        {!draw || view === 'sheet' ? (
          <VendorBillPanel book={book} apply={apply} busy={busy} documents={documents.current} standalone={!onCommand} readDocument={onReadBillDocument} />
        ) : null}
      </section>
      <HelperPane open={paneOpen} title={paneTitle} onClose={closePane}>
        {paneKey === POOL ? (
          <PoolPane ledger={ledger} apply={apply} />
        ) : (paneLine || paneOrder) && draw ? (
          <>
            {paneOrder ? (
              <ChangeOrderPane
                key={JSON.stringify([draw.drawId, paneOrder.changeOrderId])}
                order={paneOrder}
                lines={book.lines}
                canVoid={!book.draws.some((item) => item.entries.some((entry) => entry.lineId === paneOrder.changeOrderId && entry.currentCents > 0))}
                busy={busy}
                controls={changeOrders}
                documents={documents.current}
                readDocument={onReadChangeOrderDocument}
              />
            ) : null}
            {paneLine ? (
                <DrawHelperPanel
                  key={paneLine.lineId}
                  row={paneLine}
                  locked={locked}
                  busy={busy}
                  lineFields={narrow ? <LineFields row={paneLine} drawId={draw.drawId} locked={locked} busy={busy} apply={apply} costPlusJob={book.pricing === 'cost_plus'} /> : null}
                  onUseSuggestion={(lineId, cents) => apply({ type: 'set_line_amount', drawId: draw.drawId, lineId, currentCents: cents })}
                  onOverride={(lineId, cents) => apply({ type: 'set_cost_override', lineId, overrideCostCents: cents })}
                  onManualCost={(lineId, cents) => apply({ type: 'set_manual_cost', lineId, manualCostCents: cents })}
                  onMarkup={(lineId, bps) => apply({ type: 'set_markup', lineId, markupBps: bps })}
                />
            ) : null}
          </>
        ) : paneCharge && draw ? (
          <ChargePane book={book} row={paneCharge} locked={locked} busy={busy} onRemove={() => void apply({ type: 'remove_contingency_row', drawId: draw.drawId, rowId: paneCharge.rowId })} />
        ) : paneAdd && draw ? (
          <AddChargePane book={book} form={form} busy={busy} remainingCents={ledger.remainingCents} edit={editForm} add={() => void addRow(ADD)} discard={() => discardAddRow(ADD)} />
        ) : null}
      </HelperPane>
    </DraftContext.Provider>
  );
}

type RowContext = {
  book: DrawBook;
  draw: Draw;
  locked: boolean;
  busy: boolean;
  drafts: DraftTable;
  form: ContingencyForm;
  apply: Apply;
  open: (key: PaneKey) => void;
  editForm: (patch: Partial<ContingencyForm>) => void;
  add: () => void;
  discard: () => void;
};

/**
 * A sheet row for the grid (what each cell shows, and the cells you can type in), and under a line or the add row
 * that holds a refused or unapplied value, a row of its own for the message and its Revert. The message runs across
 * that row's empty cells, so it never covers a neighbouring cell.
 */
function sheetRowsFor(row: DrawSheetRow, context: RowContext): SheetRow[] {
  const one = sheetRowFor(row, context);
  const message = messageRowFor(row, context);
  return message ? [one, message] : [one];
}

function messageRowFor(row: DrawSheetRow, context: RowContext): SheetRow | null {
  const { draw, locked } = context;
  if (row.kind === 'add') {
    const { form } = context;
    const message = form.error ?? (contingencyFormPending(form) != null ? 'Not added yet' : null);
    if (!message) return null;
    return {
      key: `${row.key}:message`,
      className: `row-message${form.error ? ' is-refused' : ''}`,
      values: {},
      cells: { item: <div className="cell cell-main"><CellMessage onRevert={context.discard}>{message}</CellMessage></div> },
      fallback: null,
    };
  }
  if (row.kind !== 'line' || locked) return null;
  const line = row.line;
  const amountDraft = liveDraft(context.drafts, draftKey('amount', draw.drawId, line.lineId), formatMoney(line.actualDrawCents));
  const percentDraft = liveDraft(context.drafts, draftKey('percent', draw.drawId, line.lineId), pctText(line.percentCompleteBps));
  const kinds = `${amountDraft?.error ? ' msg-amount' : ''}${percentDraft?.error ? ' msg-percent' : !percentDraft?.state && line.percentCompleteStale ? ' msg-stale' : ''}`;
  if (!kinds) return null;
  return {
    key: `${row.key}:message`,
    className: `row-message${kinds}`,
    values: {},
    cells: { item: <LineMessageCell row={line} drawId={draw.drawId} busy={context.busy} apply={context.apply} /> },
    fallback: null,
  };
}

/** One sheet row for the grid: what each cell shows, and the cells you can type in. */
function sheetRowFor(row: DrawSheetRow, context: RowContext): SheetRow {
  const { draw, locked } = context;
  const costPlusJob = context.book.pricing === 'cost_plus';
  if (row.kind === 'band') {
    return { key: row.key, className: row.className, values: {}, cells: { item: <div className="cell band-title">{row.name}</div> }, fallback: <strong>{row.name}</strong> };
  }
  if (row.kind === 'total') {
    const { totals } = row;
    const limit = costPlusJob ? totals.billableCents ?? null : totals.leftCents;
    return {
      key: row.key,
      className: row.className,
      values: {},
      cells: {
        item: (
          <div className="cell cell-main" data-lines-total={row.key === 'total' ? totals.thisDrawCents : undefined}>
            <span className="row-title">{row.label}</span>
            <span className="row-narrow">{costPlusJob ? 'Billable' : 'Left'} <Money cents={limit} /></span>
          </div>
        ),
        approved: <div className="cell cell-money"><Money cents={totals.approvedCents} /></div>,
        prior: <div className="cell cell-money"><Money cents={totals.priorCents} /></div>,
        thisDraw: <div className="cell cell-money cell-side"><Money cents={totals.thisDrawCents} /></div>,
        left: <div className="cell cell-money"><Money cents={limit} /></div>,
      },
      fallback: <><strong>{row.label}</strong><span className="money">{sheetMoney(totals.thisDrawCents)}</span></>,
    };
  }
  if (row.kind === 'contingency') {
    const charge = row.row;
    const meta = [row.lineLabel ? `For ${row.lineLabel}` : null, charge.costCode ? `Cost code ${charge.costCode}` : null].filter(Boolean).join(' · ');
    return {
      key: row.key,
      className: row.className,
      values: {},
      cells: {
        item: (
          <div className="cell cell-main" data-row-id={charge.rowId} title={meta || undefined}>
            <button type="button" className="row-title row-open" onClick={() => context.open(row.key)}>{charge.description}</button>
            {meta ? <span className="row-narrow">{meta}</span> : null}
          </div>
        ),
        thisDraw: <div className="cell cell-money cell-side"><Money cents={charge.amountCents} /></div>,
        done: locked ? null : (
          <div className="cell">
            <button
              type="button"
              className="button button-plain draws-cell-button"
              aria-label={`Remove ${charge.description}`}
              disabled={context.busy}
              onClick={() => void context.apply({ type: 'remove_contingency_row', drawId: draw.drawId, rowId: charge.rowId })}
            >
              <Icon name="close" />
            </button>
          </div>
        ),
      },
      fallback: <><span>{charge.description}</span><span className="money">{sheetMoney(charge.amountCents)}</span></>,
    };
  }
  if (row.kind === 'add') {
    const { form } = context;
    const typed = contingencyFormPending(form) != null;
    const state = form.error ? 'refused' : typed ? 'pending' : 'saved';
    const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') context.discard();
      else if (!context.busy) context.add();
    };
    // Add sits in the item cell's second line, as on the Change orders row, so a phone can tap it.
    // The wide sheet still shows it in Done. Two elements, so the phone copy is not the wide one.
    const addButton = (place: string) => (
      <button key={place} type="button" className="button button-plain draws-cell-button" disabled={context.busy} onClick={context.add}>Add</button>
    );
    return {
      key: row.key,
      className: row.className,
      values: {},
      cells: {
        item: (
          <div className="cell cell-main">
            <span className="cell-edit" data-cell-state={state}>
              <input aria-label="New Contingency charge" placeholder="New charge" value={form.description} onChange={(event) => context.editForm({ description: event.target.value })} onKeyDown={onEnter} />
            </span>
            <span className="row-narrow">
              {addButton('phone')}
              <button type="button" className="row-open" onClick={() => context.open(row.key)}>Line and cost code</button>
            </span>
          </div>
        ),
        thisDraw: (
          <div className="cell cell-money cell-side">
            <span className="cell-edit" data-cell-state={state}>
              <input aria-label="New Contingency charge amount" inputMode="decimal" placeholder="Amount" value={form.amount} aria-invalid={form.error ? true : undefined} onChange={(event) => context.editForm({ amount: event.target.value })} onKeyDown={onEnter} />
            </span>
          </div>
        ),
        done: <div className="cell">{addButton('wide')}</div>,
      },
      fallback: null,
    };
  }
  if (row.kind !== 'line') throw new Error('Expected a Draw line');
  const line = row.line;
  const costPlusLine = line.pricing === 'cost_plus';
  return {
    key: row.key,
    className: row.className,
    values: {},
    editable: locked ? [] : costPlusLine || costPlusJob ? ['thisDraw'] : ['thisDraw', 'percent'],
    cells: {
      item: <LineItemCell row={line} rowKey={row.key} drawId={draw.drawId} locked={locked} apply={context.apply} open={context.open} />,
      approved: <div className="cell cell-money"><Money cents={line.approvedCents} /></div>,
      prior: <div className="cell cell-money"><Money cents={line.priorBilledCents} /></div>,
      thisDraw: (
        <div className="cell cell-money cell-side">
          {locked ? <Money cents={line.actualDrawCents} /> : <AmountCell row={line} rowKey={row.key} drawId={draw.drawId} apply={context.apply} />}
        </div>
      ),
      percent: (
        <div className="cell cell-money">
          {costPlusLine ? 'Cost+' : locked ? (line.percentCompleteBps == null ? <span className="money-missing">—</span> : formatRate(line.percentCompleteBps)) : <PercentCell row={line} rowKey={row.key} drawId={draw.drawId} apply={context.apply} />}
        </div>
      ),
      left: <div className="cell cell-money"><Money cents={lineLimitCell(line, costPlusJob)} /></div>,
      done: (
        <div className="cell draws-done">
          <input
            type="checkbox"
            aria-label={`${line.label} done`}
            checked={line.done}
            disabled={locked || context.busy}
            onChange={(event) => void context.apply({ type: 'mark_line_done', lineId: line.lineId, done: event.target.checked })}
          />
        </div>
      ),
      suggested: <div className="cell cell-money">{line.done ? <span className="money-missing">Closed</span> : <Money cents={line.suggestedBillCents} />}</div>,
      status: <div className="cell cell-text"><StatusWord row={line} /></div>,
    },
    fallback: (
      <>
        <span>{line.label}</span>
        <StatusWord row={line} />
        <span className="money">{sheetMoney(line.actualDrawCents)}</span>
      </>
    ),
  };
}

type LineCellProps = { row: DrawHelperRow; rowKey: string; drawId: string; apply: Apply };

/** A line's This Draw and percent fields. Typed text lives in the screen's draft table, so it outlasts the row. */
function useLineFields({ row, drawId, apply }: Omit<LineCellProps, 'rowKey'>) {
  const amountKey = draftKey('amount', drawId, row.lineId);
  const percentKey = draftKey('percent', drawId, row.lineId);
  const amount = useDraftField(amountKey, formatMoney(row.actualDrawCents), (text) =>
    textState(text, row.actualDrawCents, (typed) => parseMoney(typed) ?? 0),
  );
  const percent = useDraftField(percentKey, pctText(row.percentCompleteBps), (text) =>
    text.trim() === '' ? null : textState(text, row.percentCompleteBps, (typed) => parsePercent(typed)),
  );
  // A refused amount stays in the box with its reason and blocks issue; it is never swapped for the old
  // value, and anything typed while a write is out stays pending.
  const commitAmount = () =>
    amount.commit({
      parse: (typed) => parseMoney(typed) ?? 0,
      saved: row.actualDrawCents,
      toText: formatMoney,
      normalize: true,
      send: (cents) => apply({ type: 'set_line_amount', drawId, lineId: row.lineId, currentCents: cents }, { fieldKey: amountKey }),
    });
  const commitPercent = (force = false) =>
    percent.commit({
      parse: (typed) => parsePercent(typed),
      saved: row.percentCompleteBps,
      toText: pctText,
      skip: (bps) => bps == null,
      force,
      send: (bps) => apply({ type: 'apply_percent_complete', drawId, lineId: row.lineId, percentCompleteBps: bps ?? 0 }, { fieldKey: percentKey }),
    });
  return { amount, percent, commitAmount, commitPercent };
}

function cellState(field: { error: string | null; state: PendingState | null }, flagged = false): 'saved' | 'pending' | 'refused' {
  return field.error ? 'refused' : field.state != null || flagged ? 'pending' : 'saved';
}

function AmountCell({ row, rowKey, drawId, apply }: LineCellProps) {
  const { amount, commitAmount } = useLineFields({ row, drawId, apply });
  return (
    <CellInput
      row={rowKey}
      column="thisDraw"
      label={`This Draw for ${row.label}`}
      inputMode="decimal"
      text={amount.text}
      saved={formatMoney(row.actualDrawCents)}
      state={cellState(amount)}
      onText={amount.type}
      onCommit={commitAmount}
      onRevert={amount.discard}
    />
  );
}

function PercentCell({ row, rowKey, drawId, apply }: LineCellProps) {
  const { percent, commitPercent } = useLineFields({ row, drawId, apply });
  return (
    <CellInput
      row={rowKey}
      column="percent"
      label={`Percent complete for ${row.label}`}
      inputMode="decimal"
      text={percent.text}
      saved={pctText(row.percentCompleteBps)}
      state={cellState(percent, row.percentCompleteStale)}
      onText={percent.type}
      onCommit={() => commitPercent()}
      onRevert={percent.discard}
    />
  );
}

/** The Item cell: the name (a tap opens the line in the pane), and on a phone the status word with any mark. */
function LineItemCell({ row, rowKey, drawId, locked, apply, open }: LineCellProps & { locked: boolean; open: (key: PaneKey) => void }) {
  const { amount, percent } = useLineFields({ row, drawId, apply });
  const amountState = locked ? null : amount.state;
  const flag = locked ? 'saved' : amount.error || percent.error ? 'refused' : amountState != null || percent.state != null || row.percentCompleteStale ? 'pending' : 'saved';
  return (
    <div className="cell cell-main" data-line-id={row.lineId}>
      <button type="button" className="row-title row-open" onClick={() => open(rowKey)}>{row.label}</button>
      <span className="row-narrow">
        {flag === 'saved' ? <StatusWord row={row} /> : <span className="cell-flag" data-cell-state={flag}><StatusWord row={row} /></span>}
        {row.done ? ' · Closed' : ''}
      </span>
    </div>
  );
}

/** A line's refused amount or percent, or its out-of-date percent, with Revert or Recalculate, on its own row. */
function LineMessageCell({ row, drawId, busy, apply }: { row: DrawHelperRow; drawId: string; busy: boolean; apply: Apply }) {
  const { amount, percent, commitPercent } = useLineFields({ row, drawId, apply });
  return (
    <div className="cell cell-main" data-message-for={row.lineId}>
      {amount.error ? <CellMessage onRevert={amount.discard}>{amount.error}</CellMessage> : null}
      {percent.error ? <CellMessage onRevert={percent.discard}>{percent.error}</CellMessage> : null}
      {!percent.error && percent.state == null && row.percentCompleteStale ? (
        <span className="cell-message" role="alert">
          <span className="cell-message-text">Out of date after a later Draw.</span>
          <button type="button" className="cell-message-revert" disabled={busy} onClick={() => void commitPercent(true)}>
            Recalculate {formatRate(row.percentCompleteBps)}
          </button>
        </span>
      ) : null}
    </div>
  );
}

/** On a phone the pane carries the rest of the line: Approved, Prior, percent complete, Left and Done. */
function LineFields({ row, drawId, locked, busy, apply, costPlusJob }: { row: DrawHelperRow; drawId: string; locked: boolean; busy: boolean; apply: Apply; costPlusJob: boolean }) {
  const { percent, commitPercent } = useLineFields({ row, drawId, apply });
  return (
    <>
      <h3>Line</h3>
      <dl className="helper-rows">
        <div>
          <dt>{costPlusJob ? 'Estimate' : 'Approved'}</dt>
          <dd><Money cents={row.approvedCents} /></dd>
        </div>
        <div>
          <dt>Prior</dt>
          <dd><Money cents={row.priorBilledCents} /></dd>
        </div>
        <div>
          <dt>{costPlusJob ? 'Billable' : 'Left'}</dt>
          <dd><Money cents={lineLimitCell(row, costPlusJob)} /></dd>
        </div>
        {!costPlusJob && row.pricing === 'cost_plus' ? <div><dt>%</dt><dd>Cost+</dd></div> : null}
      </dl>
      <div className="helper-fields">
        {locked || costPlusJob || row.pricing === 'cost_plus' ? null : (
          <label className="helper-field">
            % complete
            <input
              inputMode="decimal"
              value={percent.text}
              aria-invalid={percent.error ? true : undefined}
              onChange={(event) => percent.type(event.target.value)}
              onBlur={() => void commitPercent()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void commitPercent();
              }}
            />
            <FieldNote field={percent} />
          </label>
        )}
        <label className="helper-check">
          <input type="checkbox" checked={row.done} disabled={locked || busy} onChange={(event) => void apply({ type: 'mark_line_done', lineId: row.lineId, done: event.target.checked })} />
          Done
        </label>
      </div>
    </>
  );
}

/** The Contingency pool: what is funded, issued, held by drafts and left, and the approved amount. */
function PoolPane({ ledger, apply }: { ledger: ReturnType<typeof contingencyLedger>; apply: Apply }) {
  return (
    <div className="draws-pool-detail" data-remaining-cents={ledger.remainingCents ?? 'unfunded'}>
      <dl className="helper-rows">
        <div>
          <dt>Funded</dt>
          <dd><Money cents={ledger.fundedCents} missing="Not funded" /></dd>
        </div>
        <div>
          <dt>Issued</dt>
          <dd><Money cents={ledger.issuedCents} /></dd>
        </div>
        <div>
          <dt>Held by drafts</dt>
          <dd><Money cents={ledger.reservedDraftCents} /></dd>
        </div>
        <div>
          <dt>Left</dt>
          <dd><Money cents={ledger.remainingCents} missing="Not funded" /></dd>
        </div>
      </dl>
      {/* Scope `*`: the pool is on every Draw's packet, so an unapplied or refused amount blocks every issue. */}
      <div className="helper-fields">
        <MoneyField draftKey={draftKey('fund', '*')} label={`Approved ${ledger.label}`} value={ledger.fundedCents} onCommit={(cents) => apply({ type: 'fund_contingency', fundedCents: cents })} />
      </div>
    </div>
  );
}

/** A Contingency charge on this Draw: its amount, the line it is for, its cost code, and Remove. */
function ChargePane({ book, row, locked, busy, onRemove }: { book: DrawBook; row: ContingencyRow; locked: boolean; busy: boolean; onRemove: () => void }) {
  const line = book.lines.find((item) => item.lineId === row.attributedLineId);
  return (
    <div data-row-id={row.rowId}>
      <dl className="helper-rows">
        <div>
          <dt>This Draw</dt>
          <dd><Money cents={row.amountCents} /></dd>
        </div>
        <div>
          <dt>For</dt>
          <dd>{line ? line.label : '—'}</dd>
        </div>
        <div>
          <dt>Cost code</dt>
          <dd>{row.costCode ?? '—'}</dd>
        </div>
      </dl>
      {locked ? null : (
        <div className="helper-actions">
          <button type="button" className="button" disabled={busy} onClick={onRemove}>Remove</button>
        </div>
      )}
    </div>
  );
}

/** The add row's charge in full: description, amount, the line it is for and its cost code. */
function AddChargePane({ book, form, busy, remainingCents, edit, add, discard }: {
  book: DrawBook;
  form: ContingencyForm;
  busy: boolean;
  remainingCents: number | null;
  edit: (patch: Partial<ContingencyForm>) => void;
  add: () => void;
  discard: () => void;
}) {
  const typed = contingencyFormPending(form) != null;
  return (
    <form
      className="helper-fields"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        discard();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        add();
      }}
    >
      <label className="helper-field">
        Description
        <input value={form.description} onChange={(event) => edit({ description: event.target.value })} />
      </label>
      <label className="helper-field">
        Amount
        <input inputMode="decimal" value={form.amount} aria-invalid={form.error ? true : undefined} placeholder={remainingCents == null ? 'Not funded' : `Up to ${sheetMoney(remainingCents)}`} onChange={(event) => edit({ amount: event.target.value })} />
      </label>
      <label className="helper-field">
        For line
        <select value={form.lineId} onChange={(event) => edit({ lineId: event.target.value })}>
          <option value="">None</option>
          {book.lines.map((line) => (
            <option key={line.lineId} value={line.lineId}>
              {line.label}
              {line.costCode ? ` (${line.costCode})` : ''}
            </option>
          ))}
        </select>
      </label>
      <label className="helper-field">
        Cost code
        <input value={form.costCode} maxLength={maxCostCodeLength} onChange={(event) => edit({ costCode: event.target.value })} />
      </label>
      {form.error ? <p className="field-error" role="alert">{form.error}</p> : null}
      <div className="helper-actions">
        <button type="submit" className="button" disabled={busy}>Add charge</button>
        {typed ? <button type="button" className="button button-plain" disabled={busy} onClick={discard}>Discard</button> : null}
      </div>
    </form>
  );
}

function DrawsRefusal({ message, offer, reload, busy }: {
  message: string;
  offer?: ReturnType<typeof offersReload>;
  reload?: () => void;
  busy: boolean;
}) {
  return (
    <p className="draws-error is-banner alert-strip is-danger" role="alert">
      {message}
      {offer && reload && <> <button type="button" className="button" disabled={busy} onClick={reload}>
        {offer === 'stale' ? 'Reload' : 'Refresh from server'}
      </button></>}
    </p>
  );
}

function DrawSummary({
  book,
  draw,
  locked,
  pending,
  apply,
  draftControls,
  issueDisabledReason,
}: {
  book: DrawBook;
  draw: Draw;
  locked: boolean;
  pending: Record<string, PendingState>;
  apply: Apply;
  draftControls: ReactNode;
  issueDisabledReason?: string;
}) {
  const totals = drawTotals(book, draw.drawId);
  const closeout = !locked && draw.final ? buildDraftPacketPreview(book, draw.drawId).totals.final?.overall : undefined;
  const blockers = issueBlockers(book, draw.drawId);
  const tax = useDraftField(draftKey('tax', draw.drawId), pctText(draw.taxRateBps), (text) => textState(text, draw.taxRateBps, (typed) => parsePercent(typed)));
  const gate = issueGate(blockers, pending);

  const commitTax = () =>
    tax.commit({
      parse: (typed) => {
        try {
          return parsePercent(typed);
        } catch {
          throw new Error(messageForCode('tax_rate_out_of_range'));
        }
      },
      saved: draw.taxRateBps,
      toText: pctText,
      send: (bps) => apply({ type: 'set_tax_rate', drawId: draw.drawId, taxRateBps: bps }),
    });

  return (
    <section className="draw-summary" aria-label="Draw totals">
      <dl className="draw-totals">
        {totals.charges.map((charge) => (
          <div key={charge.kind}>
            <dt>{charge.kind === 'contingency' ? book.contingency.label : drawChargeLabels[charge.kind]}</dt>
            <dd>{formatMoney(charge.amountCents)}</dd>
          </div>
        ))}
        <div>
          <dt>Before tax</dt>
          <dd>{formatMoney(totals.subtotalCents)}</dd>
        </div>
        <div>
          <dt>
            {locked ? (
              `Tax ${formatRate(draw.taxRateBps)}`
            ) : (
              <label className="tax-field">
                Tax rate %
                <span className="cell-edit" data-cell-state={tax.error ? 'refused' : tax.state ? 'pending' : 'saved'}>
                  <input
                    inputMode="decimal"
                    value={tax.text}
                    placeholder="—"
                    aria-invalid={tax.error ? true : undefined}
                    onChange={(event) => tax.type(event.target.value)}
                    onBlur={() => void commitTax()}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') void commitTax();
                    }}
                  />
                </span>
              </label>
            )}
          </dt>
          <dd>{totals.taxCents == null ? 'Choose tax rate' : formatMoney(totals.taxCents)}</dd>
        </div>
        <div className="is-total">
          <dt>Customer charge</dt>
          <dd>{totals.customerChargeCents == null ? 'Not ready' : formatMoney(totals.customerChargeCents)}</dd>
        </div>
        {closeout ? <>
          <div><dt>Billed to date</dt><dd>{formatMoney(closeout.billedCents)}</dd></div>
          <div><dt>Variance</dt><dd>{formatVariance(closeout.varianceCents)}</dd></div>
        </> : null}
      </dl>
      {!locked && (tax.error || tax.state === 'dirty') ? <FieldNote field={tax} /> : null}
      {locked ? (
        <p className="draws-meta">
          Issued {draw.issue?.snapshot.issueDate} as {drawKindLabel(draw)} {draw.issue?.drawNumber}{draw.issue?.invoiceNumber ? ` (${draw.issue.invoiceNumber})` : ''} by {actorText(draw.issue?.actor)}.
        </p>
      ) : (
        <div className="issue-row">
          {gate.reasons.length > 0 || issueDisabledReason ? (
            <ul className="issue-blockers" aria-label="Before this Draw can be issued">
              {issueDisabledReason && <li>{issueDisabledReason}</li>}
              {gate.reasons.map((code) => (
                <li key={code}>{reasonText(code)}</li>
              ))}
            </ul>
          ) : null}
          <div className="draw-draft-actions">{draftControls}</div>
        </div>
      )}
    </section>
  );
}

function VendorBillPanel({
  book,
  apply,
  busy,
  documents,
  standalone,
  readDocument,
}: {
  book: DrawBook;
  apply: Apply;
  busy: boolean;
  documents: DocumentStore;
  standalone: boolean;
  readDocument: ReadBillDocument;
}) {
  const unresolved = unresolvedBills(book);
  const [query, setQuery] = useState('');
  const emptyUpload = { vendorLabel: '', billNumber: '', description: '', amount: '', costCode: '' };
  const [upload, setUpload] = useState(emptyUpload);
  const [file, setFile] = useState<ChosenFile | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // While its own add is out the form is locked, so nothing typed meanwhile can be cleared by the answer.
  const [uploading, setUploading] = useState(false);
  const found = query.trim() ? lookupBills(book, query) : [];
  const possibleDuplicate =
    upload.vendorLabel.trim() && upload.billNumber.trim()
      ? duplicateOf(book, { billId: '', vendorLabel: upload.vendorLabel, billNumber: upload.billNumber, documentSha256: file?.document.sha256 ?? null })
      : null;

  async function chooseFile(chosen: File | undefined) {
    setFile(null);
    setUploadError(null);
    const read = await readChosenFile(chosen);
    if (typeof read === 'string') setUploadError(read);
    else setFile(read);
  }

  async function registerUpload() {
    let cents: number | null;
    try {
      cents = parseMoney(upload.amount);
    } catch (caught) {
      setUploadError(errorMessage(caught));
      return;
    }
    if (cents == null) {
      setUploadError(messageForCode('bill_field_required'));
      return;
    }
    setUploading(true);
    let problem: string | null;
    try {
      problem = await apply(
        {
          type: 'register_bill',
          source: 'manual_upload',
          bill: {
            billId: localId('bill'),
            vendorLabel: upload.vendorLabel,
            billNumber: upload.billNumber,
            description: upload.description,
            amountCents: cents,
            costCode: upload.costCode || null,
            documentSha256: file?.document.sha256 ?? null,
            document: file?.document ?? null,
          },
        },
        { documentBytes: file?.bytes },
      );
    } finally {
      setUploading(false);
    }
    setUploadError(problem);
    if (problem == null) {
      if (file && standalone) documents.set(file.document.sha256, { bytes: file.bytes, document: file.document });
      setUpload(emptyUpload);
      setFile(null);
      setFileKey((key) => key + 1);
    }
  }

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
        <section aria-label="Add a vendor bill">
          <h2 className="section-head">Add a bill by hand</h2>
          <form
            className="upload-form"
            aria-busy={uploading || undefined}
            onSubmit={(event) => {
              event.preventDefault();
              void registerUpload();
            }}
          >
            <fieldset className="draws-fieldset" disabled={uploading}>
              <label className="draws-field">
                <span>Bill file (PDF, PNG, JPEG or WebP, up to 8 MB)</span>
                <input key={fileKey} type="file" accept={billFileAccept} onChange={(event) => void chooseFile(event.target.files?.[0])} />
                {file ? (
                  <small>
                    {file.document.fileName} · {Math.max(1, Math.round(file.document.byteLength / 1024))} KB · fingerprint {file.document.sha256.slice(0, 12)}
                  </small>
                ) : null}
              </label>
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
                  <input value={upload[key]} inputMode={key === 'amount' ? 'decimal' : undefined} onChange={(event) => setUpload({ ...upload, [key]: event.target.value })} />
                </label>
              ))}
              {possibleDuplicate ? (
                <p className="draws-error" role="status">
                  Already in the invoice lookup as {possibleDuplicate.vendorLabel} · {possibleDuplicate.billNumber} ({formatMoney(possibleDuplicate.amountCents)}). Attach that copy instead.
                </p>
              ) : null}
              <button type="submit" className="button" disabled={busy || uploading}>
                Add to invoice lookup
              </button>
            </fieldset>
            {uploadError ? (
              <p className="draws-error" role="alert">
                {uploadError}
              </p>
            ) : null}
          </form>
        </section>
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

type InvoiceRead = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; value: Reprint };

/**
 * The Invoice tab of an issued Draw: the frozen invoice face read through `billing.reprint_invoice`, with the Draw's
 * supporting packet under it (the face carries its own copy of the packet). Read again when the invoice's status changes.
 */
function InvoiceTab({ invoiceId, status, readInvoice }: { invoiceId: string; status: DrawInvoiceFact['status'] | null; readInvoice: DrawsBillingReads['readInvoice'] }) {
  const [read, setRead] = useState<InvoiceRead>({ status: 'loading' });
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let live = true;
    setRead({ status: 'loading' });
    void readInvoice(invoiceId).then((answer) => {
      if (!live) return;
      setRead(answer.ok ? { status: 'ready', value: answer.value } : { status: 'failed', message: answer.message });
    });
    return () => {
      live = false;
    };
  }, [invoiceId, status, reads, readInvoice]);
  useDocumentTitle(read.status === 'ready' ? read.value.number : null, 2);
  if (read.status === 'loading') return <p className="draws-meta" role="status">Loading invoice…</p>;
  if (read.status === 'failed') {
    return (
      <p className="draws-error is-banner alert-strip is-danger" role="alert">
        {read.message}{' '}
        <button type="button" className="button" onClick={() => setReads((count) => count + 1)}>
          Retry
        </button>
      </p>
    );
  }
  const reprint = read.value;
  return (
    <div className="draws-invoice">
      <div className="draws-invoice-tools no-print">
        <button type="button" className="button" onClick={() => window.print()}>
          Print
        </button>
        <a className="button button-plain" href={invoiceHref(reprint.invoiceId)}>
          Open {reprint.number} in Billing
        </a>
      </div>
      <InvoiceFace face={printableFromFrozen(reprint.face)} voided={reprint.status === 'void'} digest={reprint.digest} />
    </div>
  );
}

function PacketView({ book, draw, billing, billToId }: { book: DrawBook; draw: Draw; billing?: DrawsBillingReads; billToId?: string }) {
  let packet: DrawPacketView | null = null;
  let problem: string | null = null;
  try {
    packet = draw.status === 'issued' ? reprintPacket(book, draw.drawId) : buildDraftPacketPreview(book, draw.drawId);
  } catch (caught) {
    problem = errorMessage(caught);
  }
  if (problem || !packet) return <p className="draws-error is-banner alert-strip is-danger" role="alert">{problem}</p>;
  const preview = draw.status === 'draft';
  return <>
    <DrawPacket packet={packet} preview={preview} />
    {preview && billing && packet.totals.customerChargeCents != null ? (
      <DraftWaiver book={book} draw={draw} drawNumber={packet.drawNumber} billing={billing} billToId={billToId} />
    ) : null}
  </>;
}

type DraftWaiverRead = { ok: true; settings: SettingsView; billTo: BillToChoice } | { ok: false; message: string };

function DraftWaiver({ book, draw, drawNumber, billing, billToId }: { book: DrawBook; draw: Draw; drawNumber: number; billing: DrawsBillingReads; billToId?: string }) {
  const [read, setRead] = useState<DraftWaiverRead | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void Promise.all([billing.readSettings(), billing.readBillTo()]).then(([settings, billTo]) => {
      if (!live) return;
      if (!settings.ok) setRead(settings);
      else if (!billTo.ok) setRead(billTo);
      else setRead({ ok: true, settings: settings.value, billTo: billTo.value });
    });
    return () => { live = false; };
  }, [billing, attempt]);

  if (!read) return <p className="draws-meta" role="status">Loading waiver…</p>;
  if (!read.ok) return (
    <p className="draws-error" role="alert">
      {read.message}{' '}
      <button type="button" className="button" onClick={() => { setRead(null); setAttempt((count) => count + 1); }}>Retry</button>
    </p>
  );
  const { settings, billTo } = read;
  if (!(draw.final ? settings.waivers.finalText : settings.waivers.progressText).trim()) {
    return draw.final ? <p className="draws-error" role="status">{messageForCode('waiver_text_missing')}</p> : null;
  }
  const customer = billTo.customers.find((item) => item.customerId === (billToId ?? billTo.defaultCustomerId));
  const issueDate = localBusinessDate(new Date());
  const packet = buildPacketSnapshot(book, draw.drawId, { drawNumber, chargeId: '', issuedAt: '', issueDate });
  const face = buildDrawFace({
    packet, number: draftNumberText, seller: settings.business, replacesNumber: null,
    billTo: { customerId: customer?.customerId ?? null, name: customer?.name ?? book.customerLabel, billingAddress: customer?.billingAddress ?? '' },
  });
  const waiver = buildDrawWaiver(face, settings.waivers);
  if (!waiver) return null;
  return (
    <section className="draw-packet invoice-waiver draws-draft-waiver" aria-label={waiver.title}>
      <h2>{waiver.title}</h2>
      <p className="invoice-waiver-body">{waiver.body}</p>
      <dl className="invoice-waiver-terms">
        <div><dt>Invoice number</dt><dd>{draftNumberText}</dd></div>
        <div><dt>Amount</dt><dd>{formatMoney(waiver.amountCents)}</dd></div>
        <div><dt>Through date</dt><dd>{waiver.throughDate}</dd></div>
      </dl>
      <div className="invoice-waiver-signer">
        {waiver.claimant ? <strong>{waiver.claimant}</strong> : null}
        {waiver.signerName ? <span>{waiver.signerName}</span> : null}
        {waiver.signerTitle ? <span>{waiver.signerTitle}</span> : null}
      </div>
      <div className="invoice-waiver-signature"><span>Signature</span><span>Date</span></div>
    </section>
  );
}
