/**
 * Every Billing read has three distinct states: loading, failed with Retry, and empty. A failed read never shows
 * the empty message, and a read that is refreshing keeps what it already showed.
 *
 * A failed read sits where the content would be, with Retry, as the other areas show a sheet that could not start.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ReadOutcome } from './http-transport.ts';

export type ReadState<T> = { status: 'loading' } | { status: 'failed'; message: string; code?: string } | { status: 'ready'; value: T };

/**
 * What a failed read says. When the local API did not answer it names what could not be read, since a write's
 * "Nothing was confirmed as saved" does not fit a read. Any other failure keeps the server's own message.
 */
export function failedReadText(state: { message: string; code?: string }, what: string): string {
  return state.code === 'server_unreachable' ? `The local API did not answer, so ${what} could not be read.` : state.message;
}

export function useBillingRead<T>(load: () => Promise<ReadOutcome<T>>, deps: readonly unknown[]) {
  const [state, setState] = useState<ReadState<T>>({ status: 'loading' });
  const serial = useRef(0);
  const run = useCallback(() => {
    const mine = ++serial.current;
    setState((current) => (current.status === 'ready' ? current : { status: 'loading' }));
    void load().then((outcome) => {
      if (mine !== serial.current) return;
      setState(outcome.ok ? { status: 'ready', value: outcome.value } : { status: 'failed', message: outcome.message, code: outcome.code });
    });
  }, deps);
  useEffect(() => {
    setState({ status: 'loading' });
    run();
  }, [run]);
  const set = useCallback((value: T) => {
    serial.current += 1;
    setState({ status: 'ready', value });
  }, []);
  return { state, reload: run, set };
}

export function ReadGate<T>({
  state,
  onRetry,
  loading,
  what = 'this',
  empty,
  isEmpty,
  children,
}: {
  state: ReadState<T>;
  onRetry: () => void;
  loading: string;
  /** What is read, for the failed state: "the invoices", "this invoice". */
  what?: string;
  empty?: ReactNode;
  isEmpty?: (value: T) => boolean;
  children: (value: T) => ReactNode;
}) {
  if (state.status === 'loading') {
    return <p className="billing-state" role="status" data-read-state="loading">{loading}</p>;
  }
  if (state.status === 'failed') {
    return (
      <div className="sheet-alert billing-read-failed" role="alert" data-read-state="failed">
        <span>{failedReadText(state, what)}</span>
        <button type="button" className="button" onClick={onRetry}>Retry</button>
      </div>
    );
  }
  if (isEmpty?.(state.value)) {
    return <div className="billing-state is-empty" data-read-state="empty">{empty}</div>;
  }
  return <>{children(state.value)}</>;
}
