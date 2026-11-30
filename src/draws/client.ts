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
  | { ok: true; book: DrawBook; revision?: number | null; requestId?: string }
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

export type CommandOutcome = { state: ScreenState; ok: boolean; code: string | null; error: string | null; requestId: string };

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

function refused(state: ScreenState, code: string, requestId: string, message?: string): CommandOutcome {
  return { state, ok: false, code, error: message ?? messageForCode(code), requestId };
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
    return { state, ok: false, code, error: errorMessage(caught), requestId };
  }
  if (!options.onCommand) {
    return { state: { book: preview, revision: state.revision == null ? null : state.revision + 1 }, ok: true, code: null, error: null, requestId };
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
    const next = result.book ? { book: result.book, revision: result.revision ?? result.serverRevision ?? state.revision } : state;
    return refused(next, result.code, result.requestId ?? requestId, result.message ?? messageForCode(result.code));
  }
  if (command.type === 'issue_draw') {
    const issued = result.book.draws.find((draw) => draw.drawId === command.drawId);
    if (!issued || issued.status !== 'issued' || !issued.issue) {
      return refused({ book: result.book, revision: result.revision ?? state.revision }, 'draw_not_issued', requestId);
    }
  }
  return { state: { book: result.book, revision: result.revision ?? state.revision }, ok: true, code: null, error: null, requestId: result.requestId ?? requestId };
}

/* ------------------------------------------------------------------ pending edits */

/** A typed value not yet applied (`dirty`) or refused (`invalid`). Either one blocks issue. */
export type PendingState = 'dirty' | 'invalid';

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
  return { name: `draws.${type}`, input };
}

type OperationAnswerLike =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

/** Turn a shared-catalog answer for a Draws write into the screen's result. */
export function resultFromOperationAnswer(answer: OperationAnswerLike): CommandResult {
  if (answer.ok) {
    const result = answer.result as { book?: DrawBook; revision?: number; requestId?: string } | null;
    if (!result?.book) return { ok: false, code: 'server_unreachable' };
    return { ok: true, book: result.book, revision: result.revision ?? null, requestId: result.requestId };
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
