import { browserDeviceStorage, createDeviceStorage, type KeyValueStorage } from '../offline/device-storage.ts';
import type { DrawCommand } from './commands.ts';
import { assertBookComputable } from './engine.ts';
import { recoverAfterReload, shownBook, worksOffline, type DrawsBase, type LocalDraws } from './offline-draft.ts';
import { hostDaysFrom } from './owner-items.ts';

const prefix = 'diligent.draws.draft.v1:';
const saveStates = ['synced', 'local', 'sending', 'uncertain', 'conflict', 'refused'];
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Read facts are optional: keep only well-formed host days, exactly as the network decoder does. */
function withHostDays<T extends object>(value: T, key: string): T {
  const days = (value as Record<string, unknown>)[key];
  return days === undefined ? value : { ...value, [key]: hostDaysFrom(days) };
}

function validBook(jobId: string, book: unknown): boolean {
  if (!isObject(book) || book.jobId !== jobId || !Array.isArray(book.categories) || !Array.isArray(book.lines)
    || !Array.isArray(book.draws) || !Array.isArray(book.bills) || !isObject(book.contingency)) return false;
  try {
    assertBookComputable(book as DrawsBase['book']);
    return true;
  } catch {
    return false;
  }
}

const format = {
  prefix,
  parse(jobId: string, value: unknown): LocalDraws | null {
    if (!isObject(value) || value.version !== 1 || !isObject(value.record)) return null;
    const record = value.record as Partial<LocalDraws>;
    const { base, queue, saveState, conflict, refusal, sendingAt } = record;
    if (record.jobId !== jobId || !isObject(base) || !isRevision(base.revision)
      || !validBook(jobId, base.book) || !isObject(base.invoices)) return null;
    if (typeof saveState !== 'string' || !saveStates.includes(saveState) || typeof record.retryScheduled !== 'boolean'
      || (sendingAt !== null && !isRevision(sendingAt))) return null;
    if (!Array.isArray(queue) || (saveState === 'synced') !== (queue.length === 0)) return null;
    if (!queue.every((edit) => isObject(edit) && typeof edit.requestId === 'string' && !!edit.requestId
      && isObject(edit.command) && worksOffline(edit.command as DrawCommand)
      && (edit.sentBaseRevision === null || isRevision(edit.sentBaseRevision)))) return null;
    if ((saveState === 'sending' || saveState === 'uncertain') && !isRevision(queue[0]?.sentBaseRevision)) return null;
    if (conflict !== null && (saveState !== 'conflict' || !isObject(conflict) || !isRevision(conflict.serverRevision)
      || conflict.serverRevision <= base.revision || !validBook(jobId, conflict.serverBook) || !isObject(conflict.serverInvoices))) return null;
    if (saveState === 'refused') {
      if (!isObject(refusal) || refusal.requestId !== queue[0]?.requestId || typeof refusal.code !== 'string' || typeof refusal.message !== 'string') return null;
    } else if (refusal !== null) return null;
    try {
      shownBook(record as LocalDraws);
      return { ...record, base: withHostDays(base, 'ownerItemDays'),
        conflict: conflict && withHostDays(conflict, 'serverOwnerItemDays') } as LocalDraws;
    } catch {
      return null;
    }
  },
  afterReload(record: LocalDraws, source: 'reload' | 'storage-event') {
    return {
      record: source === 'reload' ? recoverAfterReload(record) : record,
      recoveredFromSending: source === 'reload' && record.saveState === 'sending',
    };
  },
};

export function createDrawsDraftStorage(backing: KeyValueStorage | null) {
  return createDeviceStorage(format, backing);
}

/** Inspect the durable record without recovering a send or moving a damaged entry. */
export function peekDrawsDraft(jobId: string, backing?: KeyValueStorage): LocalDraws | null | 'unknown' {
  try {
    const text = (backing ?? localStorage).getItem(prefix + jobId);
    if (text === null) return null;
    return format.parse(jobId, JSON.parse(text)) ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

let storage: ReturnType<typeof browserDeviceStorage<LocalDraws>> | undefined;

/** Standing reads and the workspace share the same memory fallback within this page. */
export function browserDrawsDraftStorage() {
  return storage ??= browserDeviceStorage(format);
}
