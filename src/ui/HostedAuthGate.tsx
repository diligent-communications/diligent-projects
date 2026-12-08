import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { appAppearance } from '../theme/appearance.ts';
import { probeHostedSession, type HostedSessionMode, type HostedSessionState } from './hosted-session.ts';
import './hosted-auth-gate.css';

export { probeHostedSession, type HostedSessionMode, type HostedSessionState };

const HostedSessionModeContext = createContext<HostedSessionMode>('local');

export function useHostedSessionMode(): HostedSessionMode {
  return useContext(HostedSessionModeContext);
}

export function HostedAuthGate({ children, fetcher = fetch }: { children: ReactNode; fetcher?: typeof fetch }) {
  const [state, setState] = useState<HostedSessionState>({ status: 'checking' });

  const refresh = useCallback(async () => {
    setState({ status: 'checking' });
    const next = await probeHostedSession(fetcher);
    setState(next);
    if (next.status === 'open' && next.mode === 'cloudflare_access') {
      try {
        void appAppearance()?.revert();
      } catch {
        // Appearance may not be initialized in isolated tests.
      }
    }
  }, [fetcher]);

  useEffect(() => {
    let live = true;
    void probeHostedSession(fetcher).then((next) => {
      if (!live) return;
      setState(next);
    });
    return () => { live = false; };
  }, [fetcher]);

  if (state.status === 'open') {
    return <HostedSessionModeContext.Provider value={state.mode}>{children}</HostedSessionModeContext.Provider>;
  }

  if (state.status === 'checking') {
    return (
      <main className="hosted-auth-shell" aria-busy="true">
        <section className="hosted-auth-panel" aria-label="Checking session">
          <div className="hosted-auth-brand">
            <img className="hosted-auth-mark" src="/icons/projects.svg" alt="" width={24} height={24} />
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
            <img className="hosted-auth-mark" src="/icons/projects.svg" alt="" width={24} height={24} />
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
          <img className="hosted-auth-mark" src="/icons/projects.svg" alt="" width={24} height={24} />
          <h1 className="hosted-auth-heading">Sign in to Projects</h1>
        </div>
        <p className="hosted-auth-copy">Sign in through Cloudflare Access to open your workspace.</p>
        {state.error && <p className="field-error" role="alert">{state.error}</p>}
        <div className="hosted-auth-actions">
          <button type="button" className="button button-main" onClick={() => window.location.reload()}>
            Continue with Cloudflare Access
          </button>
        </div>
      </section>
    </main>
  );
}
