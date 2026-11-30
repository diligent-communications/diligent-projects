import { createContext, useContext, useEffect } from 'react';
import { liveDraft, refusedDraft, typedDraft, type DraftTable, type FieldDraft, type PendingState } from './client.ts';

/**
 * Where typed field text lives. The Draws screen owns the table, so a refused or unapplied value
 * survives the packet preview, a Draw switch or a collapsed Draw Helper tile, and keeps blocking issue.
 */
export type DraftStore = { drafts: DraftTable; setDraft: (key: string, draft: FieldDraft | null) => void };

export const DraftContext = createContext<DraftStore | null>(null);

export type DraftField = {
  text: string;
  error: string | null;
  state: PendingState | null;
  /** The person typed: keep the text unless it is exactly the saved text. */
  type: (text: string) => void;
  /** The value was refused: keep it with its reason; it blocks issue. */
  refuse: (error: string) => void;
  /** The typed text means the saved value (for example `5000` for `5000.00`): no error, nothing pending. */
  clearError: () => void;
  /** Saved, or the person chose to go back to the saved value. */
  discard: () => void;
};

export function useDraftField(key: string, savedText: string, stateOf: (text: string) => PendingState | null): DraftField {
  const store = useContext(DraftContext);
  if (!store) throw new Error('useDraftField needs a DraftContext.');
  const { drafts, setDraft } = store;
  const stored = Object.hasOwn(drafts, key) ? drafts[key] : undefined;
  const draft = liveDraft(drafts, key, savedText);
  // A draft typed over an older saved value no longer applies once that value changes.
  useEffect(() => {
    if (stored && stored.base !== savedText) setDraft(key, null);
  }, [stored, savedText, key, setDraft]);
  const text = draft?.text ?? savedText;
  return {
    text,
    error: draft?.error ?? null,
    state: draft?.state ?? null,
    type: (next) => setDraft(key, typedDraft(next, savedText, stateOf(next))),
    refuse: (error) => setDraft(key, refusedDraft(text, savedText, error)),
    clearError: () => setDraft(key, typedDraft(text, savedText, null)),
    discard: () => setDraft(key, null),
  };
}
