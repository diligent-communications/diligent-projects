import { createContext, useContext, useEffect, useLayoutEffect, useRef } from 'react';
import type { createDrawsDeviceActions, DrawsScreenChoice } from '../offline/draws-device-edits.ts';
import {
  commitDraftField,
  draftAfterType,
  draftForSaved,
  liveDraft,
  ownValue,
  refusedDraft,
  typedDraft,
  type CommitOptions,
  type DraftTable,
  type FieldDraft,
  type PendingState,
} from './client.ts';

export type { CommitOptions } from './client.ts';

/**
 * Where typed field text lives. The Draws screen owns the table, so a refused or unapplied value
 * survives the packet preview, a Draw switch or a collapsed Draw Helper tile, and keeps blocking issue.
 * `updateDraft` works on the newest draft, so an answer that arrives after more typing sees that typing.
 */
export type DraftStore = {
  drafts: DraftTable;
  setDraft: (key: string, draft: FieldDraft | null) => void;
  updateDraft: (key: string, update: (current: FieldDraft | null) => FieldDraft | null) => void;
};

export const DraftContext = createContext<DraftStore | null>(null);

export const DrawsDeviceChoices = createContext<Pick<ReturnType<typeof createDrawsDeviceActions>, 'register' | 'chooseScreen'> | null>(null);

/** Only mounted, enabled controls can publish a choice. The page and the button share its callback. */
export function useDrawsDeviceChoice(choice: DrawsScreenChoice | null) {
  const controls = useContext(DrawsDeviceChoices);
  useLayoutEffect(() => choice && controls ? controls.register(choice) : undefined, [controls, choice]);
  return () => {
    if (choice) void (controls ? controls.chooseScreen(choice) : choice.run());
  };
}

export type DraftField = {
  text: string;
  error: string | null;
  state: PendingState | null;
  /** The person typed: keep the text unless it is exactly the saved text and nothing is being sent. */
  type: (text: string) => void;
  /** The value was refused before it was sent: keep it with its reason; it blocks issue. */
  refuse: (error: string) => void;
  /** The typed text means the saved value (for example `5000` for `5000.00`): no error, nothing pending. */
  clearError: () => void;
  /** The person chose to go back to the saved value. */
  discard: () => void;
  /**
   * Send the typed value (see `commitDraftField`): newer typing while a write is out is never
   * dropped, and a commit compares against the newest value already sent.
   */
  commit: <T>(options: CommitOptions<T>) => Promise<boolean>;
};

export function useDraftField(key: string, savedText: string, stateOf: (text: string) => PendingState | null): DraftField {
  const store = useContext(DraftContext);
  if (!store) throw new Error('useDraftField needs a DraftContext.');
  const { drafts, setDraft, updateDraft } = store;
  const stored = ownValue(drafts, key);
  const draft = liveDraft(drafts, key, savedText);
  const savedRef = useRef(savedText);
  savedRef.current = savedText;
  // A draft typed over an older saved value no longer applies once that value changes (unless its own
  // write is still out, or it was refused). A draft an answer just settled takes this saved value as its base.
  useEffect(() => {
    if (!stored) return;
    const next = draftForSaved(stored, savedText);
    if (next !== stored) setDraft(key, next);
  }, [stored, savedText, key, setDraft]);
  const text = draft?.text ?? savedText;

  return {
    text,
    error: draft?.error ?? null,
    state: draft?.state ?? null,
    type: (next) => updateDraft(key, (current) => draftAfterType(current, next, savedText, stateOf(next))),
    refuse: (error) => setDraft(key, refusedDraft(text, savedText, error)),
    clearError: () => updateDraft(key, (current) => (current?.submitted ? { ...current, error: null } : typedDraft(text, savedText, null))),
    discard: () => setDraft(key, null),
    commit: (options) => commitDraftField({ read: () => draft, update: (change) => updateDraft(key, change), savedText: () => savedRef.current }, options),
  };
}
