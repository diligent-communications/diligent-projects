import { applyDrawCommand, type DrawCommand } from './commands.ts';
import { DrawsError, errorMessage, messageForCode, type Actor, type DrawBook } from './model.ts';
import type { InvoiceNumberFormatter } from './packet.ts';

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
  /** Bytes of a bill file chosen in the manual upload form, for `register_bill`. */
  documentBytes?: Uint8Array;
};

export type CommandResult =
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
    };

/** Gets each change. `localPreview` is the screen's own check of the change and is never shown as saved. */
export type CommandHandler = (request: CommandRequest, localPreview: DrawBook) => CommandResult | Promise<CommandResult>;

export type ScreenState = { book: DrawBook; revision: number | null };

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
};

let counter = 0;
export function newRequestId(prefix = 'req'): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}`;
}

export type RunOptions = {
  actor: Actor;
  formatInvoiceNumber?: InvoiceNumberFormatter;
  onCommand?: CommandHandler;
  requestId?: string;
  now?: () => string;
  documentBytes?: Uint8Array;
};

function refused(state: ScreenState, code: string, requestId: string, message?: string, confirmed = false): CommandOutcome {
  return { state, ok: false, code, error: message ?? messageForCode(code), requestId, confirmed, needsReload: false };
}

/** Check a change locally, then apply it (standalone) or send it and keep only the server's answer. */
export async function runScreenCommand(state: ScreenState, command: DrawCommand, options: RunOptions): Promise<CommandOutcome> {
  const requestId = options.requestId ?? newRequestId();
  const now = options.now?.() ?? new Date().toISOString();
  let preview: DrawBook;
  try {
    preview = applyDrawCommand(state.book, command, {
      actor: options.actor,
      requestId,
      now,
      chargeId: `chg-local-${state.book.jobId}-${'drawId' in command ? command.drawId : 'none'}`,
      formatInvoiceNumber: options.formatInvoiceNumber,
    });
  } catch (caught) {
    const code = caught instanceof DrawsError ? caught.code : 'command_invalid';
    return { state, ok: false, code, error: errorMessage(caught), requestId, confirmed: false, needsReload: false };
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
    result = await options.onCommand({ command, requestId, baseRevision: state.revision, documentBytes: options.documentBytes }, preview);
  } catch {
    return refused(state, 'server_unreachable', requestId);
  }
  if (!result || typeof result !== 'object') return refused(state, 'server_unreachable', requestId);
  if (!result.ok) {
    // Reload the server's book when it sent one (for example after a stale revision); never keep the local preview.
    if (result.book) {
      return refused({ book: result.book, revision: result.revision ?? result.serverRevision ?? state.revision }, result.code, result.requestId ?? requestId, result.message ?? messageForCode(result.code), true);
    }
    return refused(state, result.code, result.requestId ?? requestId, result.message ?? messageForCode(result.code));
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

/** `incoming` unless it is older than `current`. Standalone states have no revision and always follow order. */
export function newerState(current: ScreenState, incoming: ScreenState): ScreenState {
  if (current.revision == null || incoming.revision == null) return incoming;
  return incoming.revision >= current.revision ? incoming : current;
}

/* ------------------------------------------------------------------ one write at a time */

export type CommandQueue = {
  /**
   * Run `task` after every earlier task has finished, so each write starts from the newest saved
   * state and revision. A task with the same key as one still queued or running is not run again:
   * its caller gets the same answer (Enter followed by blur sends one write, not two).
   */
  run: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  /** Writes queued or running. */
  inFlight: () => number;
};

export function createCommandQueue(onChange?: (inFlight: number) => void): CommandQueue {
  let tail: Promise<unknown> = Promise.resolve();
  let count = 0;
  const active = new Map<string, Promise<unknown>>();
  return {
    inFlight: () => count,
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const existing = active.get(key);
      if (existing) return existing as Promise<T>;
      count += 1;
      onChange?.(count);
      const promise = tail.then(task, task).finally(() => {
        count -= 1;
        active.delete(key);
        onChange?.(count);
      });
      tail = promise.catch(() => undefined);
      active.set(key, promise);
      return promise;
    },
  };
}

/** Queue key for a command: the same change with the same file is the same write. */
export function commandKey(command: DrawCommand, documentBytes?: Uint8Array): string {
  return `${JSON.stringify(command)}|${documentBytes?.byteLength ?? ''}`;
}

/* ------------------------------------------------------------------ pending edits */

/** A typed value not yet applied (`dirty`) or refused (`invalid`). Either one blocks issue. */
export type PendingState = 'dirty' | 'invalid';

/**
 * Typed text for one field, kept by the screen (not by the field), so leaving the sheet for the packet
 * preview or switching Draws never loses it. `base` is the saved value the text was typed over; when the
 * saved value changes, the draft no longer applies. `state` is what it means for issue.
 */
export type FieldDraft = { text: string; error: string | null; base: string; state: PendingState | null };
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
  if (current && current.text === draft.text && current.error === draft.error && current.base === draft.base && current.state === draft.state) return table;
  return { ...table, [key]: draft };
}

/** The draft for a field, or null when there is none or its saved value has since changed. */
export function liveDraft(table: DraftTable, key: string, base: string): FieldDraft | null {
  const draft = Object.hasOwn(table, key) ? table[key] : undefined;
  return draft && draft.base === base ? draft : null;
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

export function freshAddIdentity(): AddIdentity {
  return { rowId: newRequestId('cont'), requestId: newRequestId('add'), payloadKey: null, uncertain: false };
}

/** The identity to send: the same request id for the same content; a new one (same row id) if the content changed. */
export function identityForSubmit(identity: AddIdentity, payloadKey: string): AddIdentity {
  if (identity.payloadKey == null || identity.payloadKey === payloadKey) return { ...identity, payloadKey };
  return { ...identity, requestId: newRequestId('add'), payloadKey };
}

/** No answer, or an answer that may hide a save: the add may have been saved. */
const uncertainCodes = new Set(['server_unreachable', 'store_damaged']);
/** Refusals that say nothing about this content, or say the row or request already exists. */
const keepIdentityCodes = new Set(['stale_base_revision', 'request_id_reused', 'contingency_row_exists', 'pending_edits']);

export function identityAfterOutcome(identity: AddIdentity, outcome: { ok: boolean; code: string | null }): { identity: AddIdentity; reset: boolean } {
  if (outcome.ok) return { identity: freshAddIdentity(), reset: true };
  if (outcome.code != null && uncertainCodes.has(outcome.code)) return { identity: { ...identity, uncertain: true }, reset: false };
  if (outcome.code != null && keepIdentityCodes.has(outcome.code)) return { identity, reset: false };
  // The content itself was refused. Nothing was saved, unless an earlier try had no answer: then keep the row id.
  return { identity: identity.uncertain ? identity : freshAddIdentity(), reset: false };
}

export type ContingencyForm = { description: string; amount: string; lineId: string; costCode: string; error: string | null; identity: AddIdentity };

export function emptyContingencyForm(): ContingencyForm {
  return { description: '', amount: '', lineId: '', costCode: '', error: null, identity: freshAddIdentity() };
}

/** A typed Contingency charge that was not added blocks issue; a refused one is invalid. */
export function contingencyFormPending(form: ContingencyForm | undefined): PendingState | null {
  if (!form) return null;
  if (form.error) return 'invalid';
  return form.description.trim() || form.amount.trim() || form.costCode.trim() || form.lineId ? 'dirty' : null;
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
  if (type === 'attach_bill_document') {
    // The server takes the bytes and works out the fingerprint and size itself.
    if (request.documentBytes) input.documentBase64 = bytesToBase64(request.documentBytes);
    const { fileName, mediaType } = request.command.document;
    input.document = { fileName, mediaType };
  }
  return { name: `draws.${type}`, input };
}

/** The read that reloads the screen after a stale revision, and the state it returns. */
export function reloadRequestFor(jobId: string): { name: string; input: Record<string, unknown> } {
  return { name: 'draws.get_book', input: { jobId } };
}

export function stateFromReadAnswer(answer: OperationAnswerLike): ScreenState | null {
  if (!answer.ok) return null;
  const result = answer.result as { revision?: unknown; data?: { book?: DrawBook } } | null;
  if (!result?.data?.book || typeof result.revision !== 'number') return null;
  return { book: result.data.book, revision: result.revision };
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
  const serverRevision = answer.error.details?.serverRevision;
  return {
    ok: false,
    code: answer.error.code,
    message: messageForCode(answer.error.code),
    serverRevision: typeof serverRevision === 'number' ? serverRevision : undefined,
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
