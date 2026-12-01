/**
 * The one app shell: the navigation (a sidebar from 1000 px wide, a bar along the top below that), one header line,
 * an open job's tabs under it, the helper pane's slot on the right, and the status footer along the foot.
 *
 * A screen that names itself (Billing) fills the header line through `ViewHead`; inside a job the header line is a
 * way back to Jobs and the job's name, with the screen's actions at the right.
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HelperSlotContext } from './HelperPane.tsx';
import { Icon } from './icons.tsx';
import { navModel, type JobStage, type NavEntry } from './nav.ts';
import type { Route } from './routes.ts';
import { useStatusItems, useTabCounts, type StatusItem } from './status.ts';

const HeadSlot = createContext<HTMLElement | null>(null);

export function AppShell({ route, jobId, stage, jobCount, title, meta, actions, children }: {
  route: Route;
  jobId: string;
  stage: JobStage;
  jobCount: number;
  /** The header line's name. Null when the screen fills the header line itself through ViewHead. */
  title: string | null;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const counts = useTabCounts();
  const nav = navModel(route, jobId, { ...stage, toConfirm: stage.toConfirm ?? counts.schedule ?? null }, jobCount);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const [paneOpen, setPaneOpen] = useState(false);
  const helper = useMemo(() => ({ node: pane, setOpen: setPaneOpen }), [pane]);
  return (
    <HeadSlot.Provider value={slot}>
      <HelperSlotContext.Provider value={helper}>
        <div className="app-shell" data-route={route.name} data-helper={paneOpen ? 'open' : undefined}>
          <header className="bar">
            <a className="home" href="#/"><span className="home-mark" aria-hidden="true">P</span>Projects</a>
            <nav className="nav" aria-label="Main">
              {nav.sections.map((section) => (
                <div className="nav-section" key={section.heading ?? 'top'}>
                  {section.heading ? <p className="nav-head" aria-hidden="true">{section.heading}</p> : null}
                  {section.entries.map((entry) => <NavLink key={entry.key} entry={entry} className="nav-link" />)}
                </div>
              ))}
              <div className="nav-section nav-foot">
                {nav.foot.map((entry) => <NavLink key={entry.key} entry={entry} className="nav-link" />)}
              </div>
            </nav>
          </header>
          <main className="app-main">
            {title === null ? (
              <header className="view-head" ref={setSlot} />
            ) : (
              <header className="view-head">
                {nav.jobTabs ? <a className="back" href="#/"><Icon name="back" /><span>Jobs</span></a> : null}
                <h1>{title}</h1>
                {meta ? <span className="view-meta">{meta}</span> : null}
                {actions ? <div className="view-actions">{actions}</div> : null}
              </header>
            )}
            {nav.jobTabs ? (
              <nav className="job-tabs" aria-label="Job">
                {nav.jobTabs.map((entry) => <NavLink key={entry.key} entry={entry} className="job-tab" />)}
              </nav>
            ) : null}
            {children}
          </main>
          <aside className="helper-pane" aria-label="Helper" hidden={!paneOpen} ref={setPane} />
        </div>
        <StatusBar />
      </HelperSlotContext.Provider>
    </HeadSlot.Provider>
  );
}

function NavLink({ entry, className }: { entry: NavEntry; className: string }) {
  const inner = (
    <>
      <Icon name={entry.icon} />
      <span className="nav-name">{entry.label}</span>
      {entry.count != null ? <span className="count">{entry.count}</span> : null}
    </>
  );
  if (entry.href === null) {
    return <span className={`${className} is-muted`} aria-disabled="true" data-nav={entry.key}>{inner}</span>;
  }
  return <a className={className} href={entry.href} aria-current={entry.current ? 'page' : undefined} data-nav={entry.key}>{inner}</a>;
}

/**
 * A screen's own header line: its name, a line of facts and its actions. Inside the shell it is drawn into the
 * shell's header line; on its own (a test, a preview) it draws the same header in place.
 */
export function ViewHead({ title, meta, actions }: { title: ReactNode; meta?: ReactNode; actions?: ReactNode }) {
  const slot = useContext(HeadSlot);
  const content = (
    <>
      <h1>{title}</h1>
      {meta ? <div className="view-meta">{meta}</div> : null}
      {actions ? <div className="view-actions">{actions}</div> : null}
    </>
  );
  if (slot) return createPortal(content, slot);
  return <header className="view-head">{content}</header>;
}

/** The status footer: one item for each record open in this session. A click opens its full line and action. */
export function StatusBar() {
  const items = useStatusItems();
  const [open, setOpen] = useState<string | null>(null);
  const shown = items.find((item) => item.key === open) ?? null;
  useEffect(() => {
    if (!shown) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown]);
  return (
    <footer className="status-bar" aria-label="Status">
      {shown ? <StatusDetail item={shown} onClose={() => setOpen(null)} /> : null}
      <div className="status-items">
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            className={`status-item status-${item.tone}`}
            aria-expanded={open === item.key}
            title={item.detail}
            data-status-item={item.key}
            data-save-state={item.state}
            onClick={() => setOpen(open === item.key ? null : item.key)}
          >
            <span className="status-dot" aria-hidden="true" />
            <span className="status-name">{item.name}</span>
            <span className="status-short">{item.short}</span>
          </button>
        ))}
      </div>
    </footer>
  );
}

function StatusDetail({ item, onClose }: { item: StatusItem; onClose: () => void }) {
  return (
    <div className="status-detail" role="status" data-status-detail={item.key}>
      <p>{item.detail}</p>
      <div className="status-detail-actions">
        {item.action ? (
          <button type="button" className="button button-main" onClick={() => { item.action?.run(); onClose(); }}>{item.action.label}</button>
        ) : null}
        <button type="button" className="button button-plain" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
