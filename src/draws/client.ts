import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { DrawsError, errorMessage, hasMessage, messageForCode, type Actor, type DrawBook } from './model.ts';
import type { ChangeOrder } from './model.ts';

/**
 * How the Draws screen sends a change. Standalone (no handler) it applies commands to its own
 * synthetic book. With a handler it sends each command, with its request id and base revision, to
 * the shared operations and shows only what the server returns: a refusal never changes the
 * screen's book, and an issued Draw always carries the server's charge id, time and frozen packet.
 */

export type CommandRequest = {
  command: DrawCommand;
  /** Idempotency key. A retry of the same change must send the same id. */
  requestId: string;
  /** Revision the change is based on; null when the screen is standalone. */
  baseRevision: number | null;
  /** A retry uses the original base even if the screen has advanced. */
  retry?: true;
  /** Bytes of a bill file chosen in the manual upload form, for `register_bill`. */
  documentBytes?: Uint8Array;
};

export type CommandResult = (
  | {
      ok: true;
      book: DrawBook;
      /** Revision of `book` (for a replay, the revision the original write saved). */
      revision?: number | null;
      requestId?: string;
      replayed?: boolean;
      /** The server's newest revision. Newer than `revision` means the screen should reload. */
      latestRevision?: number | null;
    }
  | {
      ok: false;
      code: string;
      message?: string;
      /** The server's current revision, for a stale base revision. */
      serverRevision?: number;
      /** The server's current book, when the refusal came with one; the screen reloads it. */
      book?: DrawBook;
      revision?: number | null;
      requestId?: string;
      /** The refusal's details from the server (for example `drawIssued: true` when the Draw was saved but its invoice was not). */
      details?: Record<string, unknown>;
    }
) & { baseRevision?: number | null };

/** Gets each change. `localPreview` is the screen's own check of the change and is never shown as saved. */
export type CommandHandler = (request: CommandRequest, localPreview: DrawBook) => CommandResult | Promise<CommandResult>;

/** The invoice facts `draws.get_book` returns for each issued Draw, read from Billing. `missing`: the invoice write was lost. */
export type DrawInvoiceFact = { invoiceId: string; number: string | null; status: 'issued' | 'void' | 'missing'; replacedByNumber: string | null };

/**
 * What the screen shows: the book and its revision, and (from `draws.get_book`) each issued Draw's invoice facts.
 * A write answer carries no invoice facts; the facts last read are kept until the next read.
 */
export type ScreenState = { book: DrawBook; revision: number | null; invoices?: Record<string, DrawInvoiceFact> };

export type CommandOutcome = {
  state: ScreenState;
  ok: boolean;
  code: string | null;
  error: string | null;
  requestId: string;
  /**
   * True when `state` is a book the server (or, standalone, the engine) just confirmed. False when the
   * change was refused without a new book: `state` is then only the state the command started from,
   * and must never replace whatever the screen shows now.
   */
  confirmed: boolean;
  /** The server is already past the returned revision (a replay after later writes): read the book again. */
  needsReload: boolean;
  /**
   * True when the screen's own check refused the change before anything was sent. Against the server
   * the screen's copy may be out of date (an agent may have funded Contingency since), so the screen
   * offers to read the book again.
   */
  checkedLocally?: boolean;
  /** The server's refusal details, when it sent any. */
  details?: Record<string, unknown>;
  /** The base revision the change was sent with (set by the job writer). */
  baseRevision?: number | null;
};

/**
 * True when a refused issue still issued the Draw: its invoice was not saved (`draw_invoice_not_saved`, or a Billing
 * refusal sent with `drawIssued: true`). Sending the same request again, with the same request ID, finishes it.
 */
export function drawIssuedWithoutInvoice(outcome: Pick<CommandOutcome, 'ok' | 'code' | 'details'>): boolean {
  if (outcome.ok) return false;
  return outcome.code === 'draw_invoice_not_saved' || outcome.details?.drawIssued === true;
}

let counter = 0;
export function newRequestId(prefix = 'req'): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}`;
}

export type RunOptions = {
  actor: Actor;
  onCommand?: CommandHandler;
  requestId?: string;
  now?: () => string;
  documentBytes?: Uint8Array;
  retryBaseRevision?: number | null;
};

function refused(state: ScreenState, code: string, requestId: string, message?: string, confirmed = false, details?: Record<string, unknown>): CommandOutcome {
  return { state, ok: false, code, error: message ?? messageForCode(code), requestId, confirmed, needsReload: false, ...(details ? { details } : {}) };
}

/** Check a change locally, then apply it (standalone) or send it and keep only the server's answer. */
export async function runScreenCommand(state: ScreenState, command: DrawCommand, options: RunOptions): Promise<CommandOutcome> {
  const requestId = options.requestId ?? newRequestId();
  const { retryBaseRevision } = options;
  const retry = retryBaseRevision !== undefined;
  const baseRevision = retry ? retryBaseRevision : state.revision;
  const now = options.now?.() ?? new Date().toISOString();
  let preview: DrawBook;
  try {
    preview = applyDrawCommand(state.book, command, {
      actor: options.actor,
      requestId,
      now,
      chargeId: `chg-local-${state.book.jobId}-${'drawId' in command ? command.drawId : 'none'}`,
    });
  } catch (caught) {
    const code = caught instanceof DrawsError ? caught.code : 'command_invalid';
    return { state, ok: false, code, error: errorMessage(caught), requestId, confirmed: false, needsReload: false, checkedLocally: true };
  }
  if (!options.onCommand) {
    return {
      state: { book: preview, revision: state.revision == null ? null : state.revision + 1 },
      ok: true,
      code: null,
      error: null,
      requestId,
      confirmed: true,
      needsReload: false,
    };
  }
  let result: CommandResult;
  try {
    result = await options.onCommand({ command, requestId, baseRevision, documentBytes: options.documentBytes, ...(retry ? { retry: true } : {}) }, preview);
  } catch {
    return refused(state, 'server_unreachable', requestId);
  }
  if (!result || typeof result !== 'object') return refused(state, 'server_unreachable', requestId);
  if (!result.ok) {
    const sentBase = result.baseRevision === undefined ? baseRevision : result.baseRevision;
    // Reload the server's book when it sent one (for example after a stale revision); never keep the local preview.
    if (result.book) {
      return { ...refused({ book: result.book, revision: result.revision ?? result.serverRevision ?? state.revision }, result.code, result.requestId ?? requestId, result.message ?? messageForCode(result.code), true, result.details), baseRevision: sentBase };
    }
    return { ...refused(state, result.code, result.requestId ?? requestId, result.message ?? messageForCode(result.code), false, result.details), baseRevision: sentBase };
  }
  const revision = result.revision ?? state.revision;
  if (command.type === 'issue_draw') {
    const issued = result.book.draws.find((draw) => draw.drawId === command.drawId);
    if (!issued || issued.status !== 'issued' || !issued.issue) {
      return refused({ book: result.book, revision }, 'draw_not_issued', requestId, undefined, true);
    }
  }
  const needsReload = result.latestRevision != null && revision != null && result.latestRevision > revision;
  return { state: { book: result.book, revision }, ok: true, code: null, error: null, requestId: result.requestId ?? requestId, confirmed: true, needsReload };
}

/**
 * The state the screen shows after an outcome. A refusal without a server book keeps the current
 * state, and a confirmed book older than the one shown (an overlapping or replayed answer) never
 * replaces it, so the screen can never go back to an earlier book or revision.
 */
export function nextScreenState(current: ScreenState, outcome: Pick<CommandOutcome, 'state' | 'confirmed'>): ScreenState {
  if (!outcome.confirmed) return current;
  return newerState(current, outcome.state);
}

/**
 * `incoming` unless it is older than `current`. Standalone states have no revision and always follow
 * order. A book for another job never replaces the one shown: the screen is mounted per job (keyed by
 * job ID), so another job's book is a late answer for a job the person has left.
 */
export function newerState(current: ScreenState, incoming: ScreenState): ScreenState {
  if (current.book.jobId !== incoming.book.jobId) return current;
  const next = current.revision == null || incoming.revision == null || incoming.revision >= current.revision ? incoming : current;
  // A write answer has no invoice facts: keep the last ones read until the next read brings new ones.
  return next.invoices === undefined && current.invoices !== undefined ? { ...next, invoices: current.invoices } : next;
}

/** The Draw to show: the chosen one while it exists, otherwise the newest Draw (or none). */
export function resolveDrawId(book: Pick<DrawBook, 'draws'>, drawId: string | null): string | null {
  if (drawId != null && book.draws.some((draw) => draw.drawId === drawId)) return drawId;
  return book.draws.at(-1)?.drawId ?? null;
}

/** The line to highlight: the chosen one while it exists, otherwise the first line (or none). */
export function resolveLineId(book: Pick<DrawBook, 'lines'>, lineId: string | null): string | null {
  if (lineId != null && book.lines.some((line) => line.lineId === lineId)) return lineId;
  return book.lines[0]?.lineId ?? null;
}

/** A value kept under `key` in a plain record, never one inherited from Object.prototype (`constructor`, `toString`). */
export function ownValue<T>(record: Record<string, T> | null | undefined, key: string): T | undefined {
  return record != null && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** `record` with `key` set (or removed when `value` is undefined), always as an own property, even for `__proto__`. */
export function withOwnValue<T>(record: Record<string, T>, key: string, value: T | undefined): Record<string, T> {
  const next: Record<string, T> = {};
  const put = (name: string, item: T) => Object.defineProperty(next, name, { value: item, enumerable: true, writable: true, configurable: true });
  for (const [name, item] of Object.entries(record)) if (name !== key) put(name, item);
  if (value !== undefined) put(key, value);
  return next;
}

/* ------------------------------------------------------------------ one write at a time */

export type CommandQueue = {
  /**
   * Run `task` after every earlier task has finished, so each write starts from the newest saved
   * state and revision. A task with the same key as the last one queued (still queued or running)
   * is not run again: its caller gets the same answer (Enter followed by blur sends one write, not
   * two). A repeat of an earlier write with another write after it is sent again, so 100, 200, 100
   * ends on 100.
   */
  run: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  /** Writes queued or running. */
  inFlight: () => number;
  /** Whether `close` was called. A task that has not started yet checks this and sends nothing. */
  closed: () => boolean;
  /** Stop the queue (the screen for this job went away): tasks not yet started must not send. */
  close: () => void;
};

export function createCommandQueue(onChange?: (inFlight: number) => void): CommandQueue {
  let tail: Promise<unknown> = Promise.resolve();
  let count = 0;
  /** The last task queued, while it is still queued or running. Only it can absorb a repeat. */
  let last: { key: string; promise: Promise<unknown> } | null = null;
  let isClosed = false;
  return {
    inFlight: () => count,
    closed: () => isClosed,
    close: () => {
      isClosed = true;
    },
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      if (last && last.key === key) return last.promise as Promise<T>;
      count += 1;
      onChange?.(count);
      const entry: { key: string; promise: Promise<unknown> } = { key, promise: Promise.resolve() };
      const promise = tail.then(task, task).finally(() => {
        count -= 1;
        if (last === entry) last = null;
        if (!isClosed) onChange?.(count);
      });
      entry.promise = promise;
      tail = promise.catch(() => undefined);
      last = entry;
      return promise;
    },
  };
}

/** Queue key for a command: the same change to the same job with the same file is the same write. */
export function commandKey(jobId: string, command: DrawCommand, documentBytes?: Uint8Array): string {
  return `${JSON.stringify([jobId, command])}|${documentBytes?.byteLength ?? ''}`;
}

/* ------------------------------------------------------------------ one job's writes */

export type JobWriterConfig = {
  /** The job this screen instance shows. Nothing for another job is ever sent from, or shown by, it. */
  jobId: string;
  /** The state shown now (kept current synchronously, not only on render). */
  getState: () => ScreenState;
  /** Show a new state. Called only with a state for `jobId`, and never after `close`. */
  show: (state: ScreenState) => void;
  /** Report an outcome for `jobId` (banner text, reload offer). Never called after `close`. */
  onOutcome?: (outcome: CommandOutcome, fieldKey?: string) => void;
  /** The newest run options (actor, handler), read when a write starts. */
  options: () => Pick<RunOptions, 'actor' | 'onCommand'>;
  onInFlight?: (count: number) => void;
};

export type JobWriter = {
  run: (command: DrawCommand, extra?: Pick<RunOptions, 'documentBytes' | 'requestId' | 'retryBaseRevision'> & { fieldKey?: string }) => Promise<CommandOutcome>;
  /** Read the book again; an answer for another job, or one after `close`, is ignored. */
  reload: (load: () => Promise<ScreenState | null> | ScreenState | null) => Promise<'loaded' | 'failed' | 'ignored'>;
  inFlight: () => number;
  /** The screen for this job went away: queued writes are not sent and late answers are not shown. */
  close: () => void;
};

/** Text for a write whose job is no longer shown. It may still have been saved on that job. */
export const jobLeftMessage = 'You left this job before the change was answered, so it is not shown here. Open the job again to see whether it was saved.';

function droppedOutcome(state: ScreenState, requestId: string): CommandOutcome {
  return { state, ok: false, code: 'job_left', error: jobLeftMessage, requestId, confirmed: false, needsReload: false };
}

/**
 * Every write and reload for one job, one at a time. A write starts from the newest state shown for
 * this job; a write still queued when the job's screen closes is never sent; and an answer for another
 * job, or one that arrives after the screen closed, is never shown.
 */
export function createJobWriter(config: JobWriterConfig): JobWriter {
  const queue = createCommandQueue((count) => config.onInFlight?.(count));
  const isCurrent = (state: ScreenState) => !queue.closed() && state.book.jobId === config.jobId;
  return {
    inFlight: queue.inFlight,
    close: queue.close,
    run(command, extra = {}) {
      return queue.run(`${commandKey(config.jobId, command, extra.documentBytes)}|${extra.requestId ?? ''}`, async () => {
        const start = config.getState();
        const requestId = extra.requestId ?? newRequestId();
        if (!isCurrent(start)) return droppedOutcome(start, requestId);
        const result = await runScreenCommand(start, command, { ...config.options(), ...extra, requestId });
        const outcome = { ...result, baseRevision: result.baseRevision === undefined
          ? (extra.retryBaseRevision === undefined ? start.revision : extra.retryBaseRevision) : result.baseRevision };
        if (queue.closed() || (outcome.confirmed && outcome.state.book.jobId !== config.jobId)) return droppedOutcome(start, outcome.requestId);
        config.show(nextScreenState(config.getState(), outcome));
        config.onOutcome?.(outcome, extra.fieldKey);
        return outcome;
      });
    },
    reload(load) {
      return queue.run('reload', async () => {
        if (queue.closed()) return 'ignored' as const;
        let loaded: ScreenState | null;
        try {
          loaded = await load();
        } catch {
          loaded = null;
        }
        if (queue.closed()) return 'ignored' as const;
        if (!loaded) return 'failed' as const;
        if (loaded.book.jobId !== config.jobId) return 'ignored' as const;
        config.show(newerState(config.getState(), loaded));
        return 'loaded' as const;
      });
    },
  };
}

/**
 * Whether a refusal offers to read the book again: `stale` for a stale revision, `refresh` when
 * (against the server) the screen's own check refused it, since its copy may be out of date.
 */
export function offersReload(outcome: Pick<CommandOutcome, 'ok' | 'code' | 'checkedLocally'>, serverMode: boolean): 'stale' | 'refresh' | null {
  if (outcome.ok || !serverMode) return null;
  if (outcome.code === 'stale_base_revision') return 'stale';
  return outcome.checkedLocally ? 'refresh' : null;
}

/* ------------------------------------------------------------------ pending edits */

/** A typed value not yet applied (`dirty`) or refused (`invalid`). Either one blocks issue. */
export type PendingState = 'dirty' | 'invalid';

/**
 * Typed text for one field, kept by the screen (not by the field), so leaving the sheet for the packet
 * preview or switching Draws never loses it. `base` is the saved value the text was typed over; when the
 * saved value changes, the draft no longer applies. `state` is what it means for issue.
 */
export type FieldDraft = {
  text: string;
  error: string | null;
  base: string;
  state: PendingState | null;
  /**
   * The newest value sent and not yet answered: its id, the text sent, and the saved text it becomes.
   * While it is set the draft is never dropped for a changed saved value, newer typing is kept, and a
   * commit compares against it (not against the older saved value).
   */
  submitted?: SubmittedValue | null;
  /**
   * Set when an answer settled the draft and the saved value it read may not be rendered yet (a write
   * queued behind another one for the same field). The next saved value the field shows becomes the
   * base, so the draft is never dropped as outdated against a saved value that lagged one render.
   */
  rebase?: boolean;
};
export type SubmittedValue = { id: string; text: string; base: string };
export type DraftTable = Record<string, FieldDraft>;

/** Scope `*` marks a field that changes every Draw's packet (the Contingency pool); `-` one that changes none. */
export function draftKey(field: string, scope: string, id = ''): string {
  return `${field}:${scope}:${id}`;
}

export function withDraft(table: DraftTable, key: string, draft: FieldDraft | null): DraftTable {
  const current = Object.hasOwn(table, key) ? table[key] : undefined;
  if (draft == null) {
    if (!current) return table;
    const next = { ...table };
    delete next[key];
    return next;
  }
  if (
    current &&
    current.text === draft.text &&
    current.error === draft.error &&
    current.base === draft.base &&
    current.state === draft.state &&
    Boolean(current.rebase) === Boolean(draft.rebase) &&
    sameSubmitted(current.submitted, draft.submitted)
  )
    return table;
  return withOwnValue(table, key, draft);
}

function sameSubmitted(a: SubmittedValue | null | undefined, b: SubmittedValue | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.id === b.id && a.text === b.text && a.base === b.base;
}

/**
 * The draft for a field, or null when there is none or its saved value has since changed. A draft with
 * a write still out, a refused draft, and a draft waiting to take the next saved value as its base
 * always apply.
 */
export function liveDraft(table: DraftTable, key: string, base: string): FieldDraft | null {
  const draft = ownValue(table, key);
  return draft && (draft.base === base || draft.submitted || draft.rebase || draft.state === 'invalid') ? draft : null;
}

/**
 * Whether a stored draft should be dropped because the saved value it was typed over has changed. A
 * refused value is never dropped this way: it keeps its reason and blocks issue until the person edits
 * or reverts it.
 */
export function draftIsOutdated(draft: FieldDraft | null | undefined, savedText: string): boolean {
  return draft != null && !draft.submitted && !draft.rebase && draft.state !== 'invalid' && draft.base !== savedText;
}

/**
 * The draft once the field shows `savedText`: unchanged, rebased on it (after an answer), or dropped
 * (outdated, or rebased text that now equals the saved text). The field runs this after each render.
 */
export function draftForSaved(draft: FieldDraft | null | undefined, savedText: string): FieldDraft | null {
  if (!draft) return null;
  if (draft.rebase && !draft.submitted) {
    if (draft.text === savedText && !draft.error) return null;
    const { rebase: _done, ...rest } = draft;
    return { ...rest, base: savedText };
  }
  return draftIsOutdated(draft, savedText) ? null : draft;
}

/** Every field draft except those for one Draw (used when that draft Draw is deleted). */
export function withoutDrawDrafts(table: DraftTable, drawId: string): DraftTable {
  let next = table;
  for (const key of Object.keys(table)) if (key.split(':')[1] === drawId) next = withDraft(next, key, null);
  return next;
}

/** Typing into a field. While a write for it is out, the draft is kept (even text equal to the saved text). */
export function draftAfterType(current: FieldDraft | null | undefined, text: string, base: string, state: PendingState | null): FieldDraft | null {
  if (current?.submitted) return { text, error: null, base: current.base, state: 'dirty', submitted: current.submitted };
  return typedDraft(text, base, state);
}

/** The draft while `submitted` is being sent: the text stays, marked as not yet applied. */
export function draftForSubmit(current: FieldDraft | null | undefined, text: string, base: string, submitted: SubmittedValue): FieldDraft {
  return { text, error: null, base: current?.base ?? base, state: 'dirty', submitted };
}

/**
 * The draft once the answer for `submittedId` comes back. Only the newest write's answer settles the
 * draft, and only text that still equals what was sent is cleared (saved) or marked refused. Newer
 * typing stays pending, based on the value just saved (or on the current saved value after a refusal).
 */
export function draftAfterSettle(
  current: FieldDraft | null | undefined,
  submittedId: string,
  outcome: { ok: boolean; error: string | null; savedText: string },
): FieldDraft | null {
  if (!current) return null;
  const sent = current.submitted;
  if (!sent || sent.id !== submittedId) return current;
  // Newer text keeps its own state: still pending, or refused by its own check before it was sent.
  const kept = (base: string): FieldDraft => ({ text: current.text, error: current.error, base, state: current.error ? 'invalid' : 'dirty' });
  if (outcome.ok) {
    if (current.text === sent.text || (current.text === sent.base && !current.error)) return null;
    return kept(sent.base);
  }
  // The saved text read here may lag one render behind (an earlier queued write for this field was just
  // saved), so the draft takes its base from the next saved value the field shows.
  if (current.text === sent.text) return { ...refusedDraft(current.text, outcome.savedText, outcome.error ?? 'Not saved.'), rebase: true };
  return { ...kept(outcome.savedText), rebase: true };
}

/**
 * Whether a commit sends. `reference` is the value the field will hold once every write already sent
 * lands: the newest in-flight value, or the saved value when nothing is out. So 0, then 500, then 0
 * again before the 500 answers sends the final 0.
 */
export function commitDecision<T>(value: T, reference: T, force = false): 'send' | 'same' {
  return !force && value === reference ? 'same' : 'send';
}

export type CommitOptions<T> = {
  /** Read the typed text. A throw is shown as the refusal. */
  parse: (text: string) => T;
  /** The saved value. */
  saved: T;
  /** The saved text a value becomes (the same text the field shows once it is saved). */
  toText: (value: T) => string;
  /** Send the value; resolve to null when saved or to the refusal message. */
  send: (value: T) => Promise<string | null | void> | string | null | void;
  /** A value that is never sent (for example an empty percent); the field goes back to the value it will hold. */
  skip?: (value: T) => boolean;
  /** Send even when the value equals the saved one (a recalculation). */
  force?: boolean;
  /** Display the formatted saved value even when the typed text meant the same amount. */
  normalize?: boolean;
};

/** How a commit reads and changes one field's draft. `update` must work on the newest draft. */
export type DraftAccess = {
  read: () => FieldDraft | null;
  update: (change: (current: FieldDraft | null) => FieldDraft | null) => void;
  savedText: () => string;
};

/**
 * Send a field's typed value unless it equals the value the field will hold anyway (the newest value
 * already sent, or the saved one). When the answer comes back, only text still equal to what was sent
 * is cleared or marked refused; anything typed meanwhile stays pending and keeps blocking issue.
 */
export async function commitDraftField<T>(access: DraftAccess, options: CommitOptions<T>): Promise<boolean> {
  const current = access.read();
  const savedText = access.savedText();
  const text = current?.text ?? savedText;
  const inFlight = current?.submitted ?? null;
  let value: T;
  try {
    value = options.parse(text);
  } catch (caught) {
    const refusal = errorMessage(caught);
    access.update((latest) => (latest?.submitted ? { ...latest, error: refusal, state: 'invalid' } : refusedDraft(text, savedText, refusal)));
    return false;
  }
  if (options.skip?.(value)) {
    // A value that is never sent (an emptied percent): the box goes back to the value it will hold.
    access.update((latest) => (latest?.submitted ? { ...latest, text: latest.submitted.text, error: null, state: 'dirty' } : null));
    return true;
  }
  const valueText = options.toText(value);
  const referenceText = inFlight ? inFlight.base : options.toText(options.saved);
  if (commitDecision(valueText, referenceText, Boolean(options.force) && !inFlight) === 'same') {
    access.update((latest) => {
      if (latest?.submitted) return { ...latest, error: null };
      if (options.normalize && latest?.text === text) return null;
      return typedDraft(text, savedText, null);
    });
    return true;
  }
  const sent: SubmittedValue = { id: newRequestId('edit'), text, base: valueText };
  access.update((latest) => draftForSubmit(latest, text, savedText, sent));
  let problem: string | null;
  try {
    problem = (await options.send(value)) ?? null;
  } catch (caught) {
    problem = errorMessage(caught);
  }
  access.update((latest) => draftAfterSettle(latest, sent.id, { ok: problem == null, error: problem, savedText: access.savedText() }));
  return problem == null;
}

/** Draft for typed text: none when it is exactly the saved text; otherwise its pending state. */
export function typedDraft(text: string, base: string, state: PendingState | null): FieldDraft | null {
  return text === base ? null : { text, error: null, base, state };
}

/** A refused value: kept with its reason, and it blocks issue until fixed or discarded. */
export function refusedDraft(text: string, base: string, error: string): FieldDraft {
  return { text, error, base, state: 'invalid' };
}

/** Every unapplied or refused edit that affects this Draw's packet, whether or not its field is on screen. */
export function pendingForDraw(table: DraftTable, drawId: string): Record<string, PendingState> {
  const pending: Record<string, PendingState> = {};
  for (const [key, draft] of Object.entries(table)) {
    const scope = key.split(':')[1];
    if (draft.state != null && (scope === drawId || scope === '*')) pending[key] = draft.state;
  }
  return pending;
}

/* ------------------------------------------------------------------ Contingency add form */

/**
 * The request and row identity of one Contingency charge being added. They stay the same across a
 * retry until the add is known to be saved (or definitely refused with nothing saved), so a retry of
 * an answer that was lost replays the same request and row and can never charge the pool twice.
 */
export type AddIdentity = { rowId: string; requestId: string; payloadKey: string | null; uncertain: boolean };

export function freshAddIdentity(prefix = 'cont'): AddIdentity {
  return { rowId: newRequestId(prefix), requestId: newRequestId('add'), payloadKey: null, uncertain: false };
}

/** The identity to send: the same request id for the same content; a new one (same row id) if the content changed. */
export function identityForSubmit(identity: AddIdentity, payloadKey: string): AddIdentity {
  if (identity.payloadKey == null || identity.payloadKey === payloadKey) return { ...identity, payloadKey };
  return { ...identity, requestId: newRequestId('add'), payloadKey };
}

/** No answer, or an answer that may hide a save: the add may have been saved. */
const uncertainCodes = new Set(['server_unreachable', 'store_damaged']);
/** Refusals that say nothing about this content, or say the row or request already exists. */
const keepIdentityCodes = new Set(['stale_base_revision', 'request_id_reused', 'contingency_row_exists', 'pending_edits', 'store_busy']);

export function identityAfterOutcome(identity: AddIdentity, outcome: { ok: boolean; code: string | null }): { identity: AddIdentity; reset: boolean } {
  if (outcome.ok) return { identity: freshAddIdentity(), reset: true };
  if (outcome.code != null && uncertainCodes.has(outcome.code)) return { identity: { ...identity, uncertain: true }, reset: false };
  if (outcome.code != null && keepIdentityCodes.has(outcome.code)) return { identity, reset: false };
  // The content itself was refused. Nothing was saved, unless an earlier try had no answer: then keep the row id.
  return { identity: identity.uncertain ? identity : freshAddIdentity(), reset: false };
}

export type ContingencyForm = import('./change-orders.ts').ChangeOrderFormDetails & {
  description: string; amount: string; lineId: string; costCode: string; taxable: boolean | null; error: string | null; identity: AddIdentity;
};

export type ContingencyFields = Pick<ContingencyForm, 'description' | 'amount' | 'lineId' | 'costCode' | 'taxable' | 'scheduleImpactDays' | 'scope'>;

function sameContingencyFields(a: ContingencyFields, b: ContingencyFields): boolean {
  return a.description === b.description && a.amount === b.amount && a.lineId === b.lineId && a.costCode === b.costCode && a.taxable === b.taxable
    && (a.scheduleImpactDays ?? '') === (b.scheduleImpactDays ?? '') && (a.scope ?? '') === (b.scope ?? '');
}

/**
 * The Contingency form once an add answers. A saved add empties the form only when it still holds
 * exactly what was sent; a charge typed while the add was out stays, with a fresh identity (it is a
 * new row). A refusal is shown only on the content it refused.
 */
export function contingencyFormAfterAdd(
  latest: ContingencyForm,
  sent: ContingencyFields,
  after: { identity: AddIdentity; reset: boolean },
  error: string | null,
): ContingencyForm {
  const unchanged = sameContingencyFields(latest, sent);
  if (after.reset) return unchanged ? { ...emptyContingencyForm(), identity: after.identity } : { ...latest, error: null, identity: after.identity };
  if (!unchanged) return { ...latest, identity: after.identity };
  return { ...latest, identity: after.identity, error };
}

export function emptyContingencyForm(): ContingencyForm {
  return { description: '', amount: '', lineId: '', costCode: '', taxable: null, error: null, identity: freshAddIdentity() };
}

/** A typed Contingency charge that was not added blocks issue; a refused one is invalid. */
export function contingencyFormPending(form: ContingencyForm | undefined): PendingState | null {
  if (!form) return null;
  if (form.error) return 'invalid';
  return form.description.trim() || form.amount.trim() || form.costCode.trim() || form.lineId || form.taxable !== null
    || form.scheduleImpactDays?.trim() || form.scope?.trim() ? 'dirty' : null;
}

export type IssueGate = { canIssue: boolean; reasons: string[] };

/** Issue is allowed only with no blockers and no unapplied or refused edits anywhere on the Draw. */
export function issueGate(blockers: string[], pending: Record<string, PendingState>): IssueGate {
  const reasons = [...blockers];
  if (Object.keys(pending).length > 0) reasons.push('pending_edits');
  return { canIssue: reasons.length === 0, reasons };
}

/** Whether typed text differs from the saved value: null when it matches, `dirty` when it differs or cannot be read. */
export function textState<T>(text: string, saved: T, parse: (text: string) => T): PendingState | null {
  try {
    return parse(text) === saved ? null : 'dirty';
  } catch {
    return 'dirty';
  }
}

/* ------------------------------------------------------------------ operations adapter */

/** The operation name and input for a command, in the shared catalog's shape (`draws.<type>`). */
export function operationRequestFor(jobId: string, request: CommandRequest): { name: string; input: Record<string, unknown> } {
  const { type, ...fields } = request.command;
  const input: Record<string, unknown> = { jobId, baseRevision: request.baseRevision, requestId: request.requestId, ...fields };
  if (request.documentBytes && type === 'register_bill') input.documentBase64 = bytesToBase64(request.documentBytes);
  if (request.command.type === 'attach_bill_document' || request.command.type === 'attach_change_order_document') {
    // The server takes the bytes and works out the fingerprint and size itself.
    if (request.documentBytes) input.documentBase64 = bytesToBase64(request.documentBytes);
    const { fileName, mediaType } = request.command.document;
    input.document = { fileName, mediaType };
  }
  return { name: `draws.${type}`, input };
}

/** The read for a stored bill file (`draws.read_bill_document`). */
export function readBillDocumentRequestFor(jobId: string, billId: string): { name: string; input: Record<string, unknown> } {
  return { name: 'draws.read_bill_document', input: { jobId, billId } };
}

export function readChangeOrderDocumentRequestFor(jobId: string, changeOrderId: string): { name: string; input: Record<string, unknown> } {
  return { name: 'draws.read_change_order_document', input: { jobId, changeOrderId } };
}

export type ChangeOrderConfirmation = Extract<DrawCommand, { type: 'approve_change_order' | 'void_change_order' | 'remove_change_order' }>;

export function activeChangeOrderConfirmation(
  confirmation: ChangeOrderConfirmation | null,
  order: Pick<ChangeOrder, 'changeOrderId' | 'status'>,
  canVoid: boolean,
): ChangeOrderConfirmation | null {
  if (confirmation?.changeOrderId !== order.changeOrderId) return null;
  const eligible = confirmation.type === 'void_change_order' ? order.status === 'approved' && canVoid : order.status === 'draft';
  return eligible ? confirmation : null;
}

export type BillDocumentBytes = { name: string; mediaType: string; bytes: Uint8Array };

/**
 * The file from a `draws.read_bill_document` answer, or null when the read failed or the bytes do not
 * match the stored SHA-256. The screen still decides open or download from the name and type.
 */
export function billDocumentFromReadAnswer(
  answer: OperationAnswerLike,
  checkSha256: (bytes: Uint8Array) => string,
  /** The SHA-256 on the bill record the screen shows. A file with another fingerprint is refused. */
  expectedSha256?: string | null,
): BillDocumentBytes | null {
  if (!answer.ok) return null;
  const result = answer.result as { data?: { bytesBase64?: unknown; sha256?: unknown; document?: { fileName?: unknown; mediaType?: unknown } | null } } | null;
  const data = result?.data;
  if (!data || typeof data.bytesBase64 !== 'string' || typeof data.sha256 !== 'string') return null;
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(data.bytesBase64);
  } catch {
    return null;
  }
  if (checkSha256(bytes) !== data.sha256) return null;
  if (expectedSha256 != null && data.sha256 !== expectedSha256) return null;
  const fileName = data.document?.fileName;
  const mediaType = data.document?.mediaType;
  return {
    name: typeof fileName === 'string' && fileName.trim() ? fileName : 'bill',
    mediaType: typeof mediaType === 'string' && mediaType.trim() ? mediaType : 'application/octet-stream',
    bytes,
  };
}

/** The bytes the screen shows for a bill, only when they hash to the bill record's own SHA-256. */
export function billBytesMatch(read: Pick<BillDocumentBytes, 'bytes'>, expectedSha256: string | null | undefined, checkSha256: (bytes: Uint8Array) => string): boolean {
  return typeof expectedSha256 === 'string' && checkSha256(read.bytes) === expectedSha256;
}

/** The read that reloads the screen after a stale revision, and the state it returns. */
export function reloadRequestFor(jobId: string): { name: string; input: Record<string, unknown> } {
  return { name: 'draws.get_book', input: { jobId } };
}

export function stateFromReadAnswer(answer: OperationAnswerLike): ScreenState | null {
  if (!answer.ok) return null;
  const result = answer.result as { revision?: unknown; data?: { book?: DrawBook; invoices?: Record<string, DrawInvoiceFact> } } | null;
  if (!result?.data?.book || typeof result.revision !== 'number') return null;
  return { book: result.data.book, revision: result.revision, invoices: result.data.invoices ?? {} };
}

type OperationAnswerLike =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

/** Turn a shared-catalog answer for a Draws write into the screen's result. */
export function resultFromOperationAnswer(answer: OperationAnswerLike): CommandResult {
  if (answer.ok) {
    const result = answer.result as { book?: DrawBook; revision?: number; bookRevision?: number; latestRevision?: number; replayed?: boolean; requestId?: string } | null;
    if (!result?.book) return { ok: false, code: 'server_unreachable' };
    // The book is paired with its own revision; latestRevision says whether the server has moved on since.
    return {
      ok: true,
      book: result.book,
      revision: result.bookRevision ?? result.revision ?? null,
      requestId: result.requestId,
      replayed: result.replayed === true,
      latestRevision: result.latestRevision ?? null,
    };
  }
  const { code, details } = answer.error;
  const serverRevision = details?.serverRevision;
  // Draws codes have the screen's own words. A Billing refusal (invoice_number_taken, draw_invoice_exists,
  // unknown_customer) and an issued Draw whose invoice was not saved keep the server's message, which says what happened.
  const serverWords = !hasMessage(code) || details?.drawIssued === true;
  return {
    ok: false,
    code,
    message: serverWords && answer.error.message ? answer.error.message : messageForCode(code),
    serverRevision: typeof serverRevision === 'number' ? serverRevision : undefined,
    ...(details ? { details } : {}),
  };
}

const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 without Node's Buffer, so the browser and the server encode the same way. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index] ?? 0;
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    const triple = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += base64Alphabet[(triple >> 18) & 63];
    out += base64Alphabet[(triple >> 12) & 63];
    out += b === undefined ? '=' : base64Alphabet[(triple >> 6) & 63];
    out += c === undefined ? '=' : base64Alphabet[triple & 63];
  }
  return out;
}

/** Decode base64 without Node's Buffer. Throws on text that is not base64. */
export function base64ToBytes(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, '');
  if (clean.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(clean) || /=[^=]/.test(clean)) throw new Error('Not base64.');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let index = 0;
  for (let offset = 0; offset < clean.length; offset += 4) {
    let triple = 0;
    for (let part = 0; part < 4; part += 1) {
      const char = clean[offset + part] ?? '=';
      triple = (triple << 6) | (char === '=' ? 0 : base64Alphabet.indexOf(char));
    }
    if (index < out.length) out[index++] = (triple >> 16) & 255;
    if (index < out.length) out[index++] = (triple >> 8) & 255;
    if (index < out.length) out[index++] = triple & 255;
  }
  return out;
}
