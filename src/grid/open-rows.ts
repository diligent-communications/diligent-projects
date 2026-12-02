import { deviceStorage, type KeyValueStore } from './layout.ts';

/** The open rows are local to this sheet and this device. `live` includes closed rows that can still open. */
export function openRowsStore(name: string, storage: Pick<KeyValueStore, 'getItem' | 'setItem'> | null = deviceStorage()) {
  const key = `projects.sheet-open.v1:${name}`;
  return {
    load(): Set<string> {
      try {
        const stored: unknown = JSON.parse(storage?.getItem(key) ?? 'null');
        if (Array.isArray(stored) && stored.every((value): value is string => typeof value === 'string')) return new Set(stored);
      } catch {
        // Missing or unreadable device preferences leave every row closed.
      }
      return new Set();
    },
    save(open: ReadonlySet<string>, live: ReadonlySet<string>) {
      try {
        storage?.setItem(key, JSON.stringify([...open].filter((row) => live.has(row))));
      } catch {
        // The host can still open and close rows in this session.
      }
    },
  };
}
