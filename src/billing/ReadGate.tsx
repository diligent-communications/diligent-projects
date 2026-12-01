/**
 * Every Billing read has three distinct states: loading, failed with Retry, and empty. A failed read never shows
 * the empty message, and a read that is refreshing keeps what it already showed.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ReadOutcome } from './http-transport.ts';

export type ReadState<T> = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'ready'; value: T };

export function useBillingRead<T>(load: () => Promise<ReadOutcome<T>>, deps: readonly unknown[]) {
  const [state, setState] = useState<ReadState<T>>({ status: 'loading' });
  const serial = useRef(0);
  const run = useCallback(() => {
    const mine = ++serial.current;
    setState((current) => (current.status === 'ready' ? current : { status: 'loading' }));
    void load().then((outcome) => {
      if (mine !== serial.current) return;
      setState(outcome.ok ? { status: 'ready', value: outcome.value } : { status: 'failed', message: outcome.message });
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
  empty,
  isEmpty,
  children,
}: {
  state: ReadState<T>;
  onRetry: () => void;
  loading: string;
  empty?: ReactNode;
  isEmpty?: (value: T) => boolean;
  children: (value: T) => ReactNode;
}) {
  if (state.status === 'loading') {
    return <p className="billing-state" role="status" data-read-state="loading">{loading}</p>;
  }
  if (state.status === 'failed') {
    return (
      <div className="billing-state is-failed" role="alert" data-read-state="failed">
        <p>{state.message}</p>
        <button type="button" className="billing-button" onClick={onRetry}>Retry</button>
      </div>
    );
  }
  if (isEmpty?.(state.value)) {
    return <div className="billing-state is-empty" data-read-state="empty">{empty}</div>;
  }
  return <>{children(state.value)}</>;
}
