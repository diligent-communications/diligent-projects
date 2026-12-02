import type { DrawCommand } from './commands.ts';
import type { drawsScreenHooks } from './http-transport.ts';

export type ReadBillDocument = ReturnType<typeof drawsScreenHooks>['onReadBillDocument'] | undefined;

export type ApplyOptions = { documentBytes?: Uint8Array; requestId?: string; fieldKey?: string };
/** What `apply` reports: null when the change was saved, otherwise the message to show. */
export type Apply = (command: DrawCommand, options?: ApplyOptions) => Promise<string | null>;

let localCounter = 0;
export function localId(prefix: string): string {
  localCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${localCounter}`;
}

export const pctText = (bps: number | null) => (bps == null ? '' : String(bps / 100));

/** What the helper pane shows: the Contingency pool, a line, a Contingency charge, or the add row's charge. */
export type PaneKey = string;

export { DraftContext, useDraftField, type DraftStore } from './useDraft.ts';
