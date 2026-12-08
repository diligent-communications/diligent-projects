import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { appAppearance } from '../theme/appearance.ts';
import { probeHostedSession, submitHostedLogin, type HostedSessionState } from './hosted-session.ts';
import './hosted-auth-gate.css';

export { probeHostedSession, submitHostedLogin, type HostedSessionState };

export function HostedAuthGate({ children, fetcher = fetch }: { children: ReactNode; fetcher?: typeof fetch }) {
  const [state, setState] = useState<HostedSessionState>({ status: 'checking' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const id = useId();

  const refresh = useCallback(async () => {
    setState({ status: 'checking' });
    const next = await probeHostedSession(fetcher);
    setState(next);
    if (next.status === 'open' && (next.mode === 'owner_session' || next.mode === 'cloudflare_access')) {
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

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    const trimmed = email.trim();
    if (!trimmed || !password) {
      setFormError('Enter your owner email and passphrase.');
      return;
    }
    setSubmitting(true);
    setFormError(null);
    const result = await submitHostedLogin(trimmed, password, fetcher);
    setSubmitting(false);
    if (result.ok) {
      setPassword('');
      setState({ status: 'open', mode: 'owner_session', email: result.email });
      try {
        void appAppearance()?.revert();
      } catch {
        // Ignore in isolated tests.
      }
      return;
    }
    setFormError(result.message);
  }

  if (state.status === 'open') return <>{children}</>;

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
        {state.loginEnabled ? (
          <form className="hosted-auth-form" onSubmit={(event) => void onSubmit(event)} noValidate>
            <div className="hosted-auth-field">
              <label htmlFor={`${id}-email`}>Owner email</label>
              <input
                id={`${id}-email`}
                className="form-input"
                type="email"
                autoComplete="username"
                value={email}
                disabled={submitting}
                onChange={(event) => {
                  setEmail(event.target.value);
                  if (formError) setFormError(null);
                }}
              />
            </div>
            <div className="hosted-auth-field">
              <label htmlFor={`${id}-password`}>Passphrase</label>
              <input
                id={`${id}-password`}
                className="form-input"
                type="password"
                autoComplete="current-password"
                value={password}
                disabled={submitting}
                onChange={(event) => {
                  setPassword(event.target.value);
                  if (formError) setFormError(null);
                }}
              />
            </div>
            {(formError || state.error) && (
              <p className="field-error" role="alert">{formError ?? state.error}</p>
            )}
            <div className="hosted-auth-actions">
              <button type="submit" className="button button-main" disabled={submitting}>
                {submitting ? 'Signing in…' : 'Sign in'}
              </button>
            </div>
          </form>
        ) : (
          <>
            <p className="hosted-auth-copy">Sign in through Cloudflare Access to open your workspace.</p>
            {state.error && <p className="field-error" role="alert">{state.error}</p>}
            <div className="hosted-auth-actions">
              <button type="button" className="button button-main" onClick={() => window.location.reload()}>
                Continue with Cloudflare Access
              </button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
