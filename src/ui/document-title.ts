/**
 * The browser tab title, and so the default "Save as PDF" name, follows what is on screen. A screen names itself at
 * level 1 (for example "Draws · Synthetic job"); a document shown inside it names itself at level 2 (for example
 * "Invoice SYN-0102"). The highest level wins; among equals the one mounted last.
 */
import { useEffect } from 'react';

export const defaultTitle = 'Projects';

type Entry = { title: string; level: number; order: number };
const entries: Entry[] = [];
let order = 0;

/** The title the current entries give. Exported for tests. */
export function titleFor(list: readonly Pick<Entry, 'title' | 'level' | 'order'>[]): string {
  let best: Pick<Entry, 'title' | 'level' | 'order'> | null = null;
  for (const entry of list) if (!best || entry.level > best.level || (entry.level === best.level && entry.order > best.order)) best = entry;
  return best?.title ?? defaultTitle;
}

function apply() {
  if (typeof document !== 'undefined') document.title = titleFor(entries);
}

export function useDocumentTitle(title: string | null, level = 1) {
  useEffect(() => {
    if (!title) return;
    order += 1;
    const entry: Entry = { title, level, order };
    entries.push(entry);
    apply();
    return () => {
      const index = entries.indexOf(entry);
      if (index >= 0) entries.splice(index, 1);
      apply();
    };
  }, [title, level]);
}
