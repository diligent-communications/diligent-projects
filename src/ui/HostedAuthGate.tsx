import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { appAppearance } from '../theme/appearance.ts';
import {
  applyHostedSessionProbeAsync,
  consumeHostedReturnHash,
  getHostedRuntimeStatus,
  isHostedAwaitingConnection,
  isHostedOffline,
  isHostedSyncPaused,
  probeHostedSession,
  recheckHostedSession,
  reenterHostedAccess,
  subscribeHostedRuntime,
  type HostedRuntimeStatus,
  type HostedSessionMode,
  type HostedSessionState,
} from './hosted-session.ts';
import './hosted-auth-gate.css';

export { probeHostedSession, type HostedRuntimeStatus, type HostedSessionMode, type HostedSessionState };

export type HostedSessionActions = {
  reenter: () => Promise<void>;
  recheck: () => Promise<HostedSessionState>;
};

const defaultActions: HostedSessionActions = {
  reenter: async () => { await reenterHostedAccess(); },
  recheck: () => recheckHostedSession(),
};

const HostedSessionModeContext = createContext<HostedSessionMode>('local');
const HostedSessionActionsContext = createContext<HostedSessionActions>(defaultActions);

export function useHostedSessionMode(): HostedSessionMode {
  return useContext(HostedSessionModeContext);
}

export function useHostedRuntimeStatus(): HostedRuntimeStatus {
  return useSyncExternalStore(subscribeHostedRuntime, getHostedRuntimeStatus, getHostedRuntimeStatus);
}

function subscribeConnection(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

export function useHostedAwaitingConnection(): boolean {
  const runtime = useHostedRuntimeStatus();
  const read = () => isHostedAwaitingConnection(runtime);
  return useSyncExternalStore(subscribeConnection, read, read);
}

export function useHostedSessionActions(): HostedSessionActions {
  return useContext(HostedSessionActionsContext);
}

function restoreSavedReturnHash() {
  if (typeof window === 'undefined') return;
  const restored = consumeHostedReturnHash(window.location);
  if (restored) window.location.hash = restored;
}

export function HostedAuthGate({
  children,
  fetcher = fetch,
  onReenter,
}: {
  children: ReactNode;
  fetcher?: typeof fetch;
  onReenter?: () => Promise<void> | void;
}) {
  const [state, setState] = useState<HostedSessionState>({ status: 'checking' });

  const applyProbeResult = useCallback(async (next: HostedSessionState) => {
    const runtime = await applyHostedSessionProbeAsync(next);
    if (next.status === 'open' && next.mode === 'cloudflare_access' && runtime.kind === 'active') {
      restoreSavedReturnHash();
      try {
        void appAppearance()?.revert();
      } catch {
        // Appearance may not be initialized in isolated tests.
      }
    }
    setState(next);
  }, []);

  const refresh = useCallback(async () => {
    setState({ status: 'checking' });
    const next = await probeHostedSession(fetcher);
    await applyProbeResult(next);
  }, [fetcher, applyProbeResult]);

  const recheck = useCallback(async () => {
    const next = await recheckHostedSession(fetcher);
    if (next.status === 'open' && next.mode === 'cloudflare_access') {
      setState(next);
      try {
        void appAppearance()?.revert();
      } catch {
        // Appearance may not be initialized in isolated tests.
      }
    }
    return next;
  }, [fetcher]);

  const reenter = useCallback(async () => {
    if (onReenter) {
      await onReenter();
      return;
    }
    await reenterHostedAccess();
  }, [onReenter]);

  const actions = useMemo<HostedSessionActions>(() => ({ reenter, recheck }), [reenter, recheck]);

  useEffect(() => {
    let live = true;
    void probeHostedSession(fetcher).then(async (next) => {
      if (!live) return;
      const runtime = await applyHostedSessionProbeAsync(next);
      if (!live) return;
      if (next.status === 'open' && next.mode === 'cloudflare_access' && runtime.kind === 'active') {
        restoreSavedReturnHash();
      }
      setState(next);
    });
    return () => { live = false; };
  }, [fetcher]);

  // While open on a hosted origin (offline cold start or expired session), re-verify on reconnect or tab focus
  // so pending draft sync resumes automatically once the same authenticated owner workspace is verified.
  const openMode = state.status === 'open' ? state.mode : null;
  useEffect(() => {
    if (openMode === null || openMode === 'local') return undefined;
    const maybeVerify = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (isHostedOffline()) return;
      if (!isHostedSyncPaused()) return;
      void recheck();
    };
    window.addEventListener('online', maybeVerify);
    window.addEventListener('focus', maybeVerify);
    document.addEventListener('visibilitychange', maybeVerify);
    return () => {
      window.removeEventListener('online', maybeVerify);
      window.removeEventListener('focus', maybeVerify);
      document.removeEventListener('visibilitychange', maybeVerify);
    };
  }, [openMode, recheck]);

  if (state.status === 'open') {
    return (
      <HostedSessionActionsContext.Provider value={actions}>
        <HostedSessionModeContext.Provider value={state.mode}>{children}</HostedSessionModeContext.Provider>
      </HostedSessionActionsContext.Provider>
    );
  }

  if (state.status === 'checking') {
    return (
      <main className="hosted-auth-shell" aria-busy="true">
        <section className="hosted-auth-panel" aria-label="Checking session">
          <div className="hosted-auth-brand">
            <img className="hosted-auth-mark" src="/icons/projects-48.png" alt="" width={24} height={24} />
            <h1 className="hosted-auth-heading">Diligent Projects</h1>
          </div>
          <p className="hosted-auth-copy">Checking owner session…</p>
        </section>
      </main>
    );
  }

  if (state.status === 'blocked') {
    return (
      <main className="hosted-auth-shell">
        <section className="hosted-auth-panel" aria-label="Access refused">
          <div className="hosted-auth-brand">
            <img className="hosted-auth-mark" src="/icons/projects-48.png" alt="" width={24} height={24} />
            <h1 className="hosted-auth-heading">Owner access required</h1>
          </div>
          <p className="field-error" role="alert">{state.reason}</p>
          <div className="hosted-auth-actions">
            <button type="button" className="button" onClick={() => void refresh()}>Retry</button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="hosted-auth-shell">
      <section className="hosted-auth-panel" aria-label="Owner sign in">
        <div className="hosted-auth-brand">
          <img className="hosted-auth-mark" src="/icons/projects-48.png" alt="" width={24} height={24} />
          <h1 className="hosted-auth-heading">Sign in to Projects</h1>
        </div>
        <p className="hosted-auth-copy">Sign in through Cloudflare Access to open your workspace.</p>
        {state.error && <p className="field-error" role="alert">{state.error}</p>}
        <div className="hosted-auth-actions">
          <button type="button" className="button button-main" onClick={() => void reenter()}>
            Continue with Cloudflare Access
          </button>
        </div>
      </section>
    </main>
  );
}
