/**
 * The one app shell: the navigation (a sidebar from 1000 px wide, a bar along the top below that), one header line,
 * an open job's tabs under it, the helper pane's slot on the right, and the status footer along the foot.
 *
 * A screen that names itself (Billing) fills the header line through `ViewHead`; inside a job the header line is a
 * way back to Jobs and the job's name, with the screen's actions at the right.
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { settingsHref, type SettingsAvailability } from '../settings/sections.ts';
import { HelperContents, HelperSlotContext } from './HelperPane.tsx';
import { Icon } from './icons.tsx';
import { navModel, type JobStage, type NavEntry } from './nav.ts';
import { HELPER_MIN, SIDEBAR_MAX, SIDEBAR_RAIL, dragPanel, helperMax, helperWidth, loadShellLayout, movePanel, resetPanel, resizeArrow, saveShellLayout, sidebarWidth, writePanelWidths, type ShellLayout } from './resize.ts';
import type { Route } from './routes.ts';
import { useStatusItems, useTabCounts, type StatusItem } from './status.ts';

const HeadSlot = createContext<HTMLElement | null>(null);
/** Inside a job, the job's own facts that open every screen's header line: its ID and its customer. */
const JobFacts = createContext<ReactNode>(null);
const shellStorage = () => window.localStorage;

export function focusResizeHandle(handle: HTMLElement) {
  const current = handle.ownerDocument.activeElement;
  if (current?.matches('.sheet-grid .cell-slot :is(input:not([type="checkbox"], [type="radio"]), textarea, select, [contenteditable="true"])')) return;
  handle.focus({ preventScroll: true });
}

export function AppShell({ route, jobId, customer, stage, jobCount, title, meta, actions, children, settings }: {
  route: Route;
  jobId: string;
  /** The open job's customer, shown beside its ID in the header line. */
  customer?: string | null;
  stage: JobStage;
  jobCount: number;
  /** The header line's name. Null when the screen fills the header line itself through ViewHead. */
  title: string | null;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  settings?: SettingsAvailability & { backHref?: string };
}) {
  const counts = useTabCounts();
  const nav = navModel(route, jobId, { ...stage, toConfirm: stage.toConfirm ?? counts[`schedule:${jobId}`] ?? null }, jobCount, settings);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const [paneRequested, requestPane] = useState(false);
  const [paneOverride, setPaneOverride] = useState<boolean | null>(null);
  const paneOpen = paneOverride ?? paneRequested;
  const setPaneOpen = useCallback((open: boolean) => {
    requestPane(open);
    setPaneOverride(null);
  }, []);
  const helper = useMemo(() => ({ node: pane, setOpen: setPaneOpen, visible: paneOpen }), [pane, paneOpen, setPaneOpen]);
  const frame = useRef<HTMLDivElement>(null);
  const activeDrag = useRef<(() => void) | null>(null);
  const [layout, setLayout] = useState(() => loadShellLayout(shellStorage));
  const [viewport, setViewport] = useState(() => typeof window === 'undefined' ? 0 : window.innerWidth);
  const applyLayout = useCallback((next: ShellLayout) => {
    setLayout(next);
    saveShellLayout(shellStorage, next);
  }, []);
  const toggleSidebar = useCallback(() => applyLayout({ ...layout, collapsed: !layout.collapsed }), [applyLayout, layout]);
  useLayoutEffect(() => {
    if (frame.current && !activeDrag.current) writePanelWidths(frame.current, layout, viewport);
  }, [layout, viewport]);
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      activeDrag.current?.();
    };
  }, []);
  useEffect(() => setPaneOverride(null), [route, jobId]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || !event.ctrlKey || event.metaKey || event.shiftKey || event.code !== 'KeyB') return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], [role="textbox"], dialog')) return;
      if (!event.altKey && window.innerWidth < 1000) return;
      event.preventDefault();
      if (event.altKey) setPaneOverride(!paneOpen);
      else toggleSidebar();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paneOpen, toggleSidebar]);

  function resizeHandle(panel: 'sidebar' | 'helper') {
    const sidebar = panel === 'sidebar';
    return (
      <div
        className={`shell-resize-handle shell-resize-${panel}`}
        role="separator"
        aria-label={sidebar ? 'Resize sidebar' : 'Resize helper panel'}
        aria-controls={sidebar ? 'projects-main-navigation' : 'projects-helper-pane'}
        aria-orientation="vertical"
        aria-valuemin={sidebar ? SIDEBAR_RAIL : HELPER_MIN}
        aria-valuemax={sidebar ? SIDEBAR_MAX : helperMax(viewport, sidebarWidth(layout))}
        aria-valuenow={sidebar ? sidebarWidth(layout) : helperWidth(layout, viewport)}
        tabIndex={0}
        onPointerDown={(event) => {
          const element = frame.current;
          if (!element || activeDrag.current || !event.isPrimary || event.button !== 0) return;
          event.preventDefault();
          focusResizeHandle(event.currentTarget);
          activeDrag.current = dragPanel(event.nativeEvent, event.currentTarget,
            (delta) => writePanelWidths(element, movePanel(layout, panel, delta, window.innerWidth, false), window.innerWidth),
            (delta) => {
              activeDrag.current = null;
              const next = movePanel(layout, panel, delta, window.innerWidth);
              writePanelWidths(element, next, window.innerWidth);
              if (next !== layout) applyLayout(next);
            });
        }}
        onDoubleClick={() => applyLayout(resetPanel(layout, panel))}
        onKeyDown={(event) => {
          const delta = resizeArrow(event.key);
          if (!delta || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || activeDrag.current) return;
          event.preventDefault();
          applyLayout(movePanel(layout, panel, delta, viewport));
        }}
      />
    );
  }
  const back = nav.jobTabs ? (
    <a className="back" href="#/"><Icon name="back" /><span>Jobs</span></a>
  ) : route.name === 'billing' && route.view.name === 'invoice' ? (
    <a className="back" href="#/billing"><Icon name="back" /><span>Invoices</span></a>
  ) : null;
  const jobFacts = nav.jobTabs ? (
    <>
      <span>{jobId}</span>
      {customer ? <span className="view-job-customer">{customer}</span> : null}
    </>
  ) : null;
  const settingsIndex = route.name === 'settings' && route.section === null;
  const toggle = (
    <button type="button" className="button button-plain sidebar-toggle" aria-controls="projects-main-navigation" aria-expanded={!layout.collapsed} aria-label={layout.collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onClick={toggleSidebar}>
      <Icon name="back" />
      <span className="sidebar-tooltip" aria-hidden="true">{layout.collapsed ? 'Expand sidebar' : 'Collapse sidebar'}</span>
    </button>
  );
  return (
    <HeadSlot.Provider value={slot}>
     <JobFacts.Provider value={jobFacts}>
      <HelperSlotContext.Provider value={helper}>
        <div className="app-shell" ref={frame} data-route={route.name} data-helper={paneOpen ? 'open' : undefined} data-sidebar={layout.collapsed ? 'rail' : undefined}
          data-settings-index={settingsIndex || undefined}>
          <header className="bar">
            <div className="sidebar-brand">
              {nav.back ? <NavLink entry={nav.back} className="nav-link settings-back" />
                : <a className="home" href="#/"><span className="home-mark" aria-hidden="true">P</span>Projects</a>}
              {nav.back && layout.collapsed ? null : toggle}
            </div>
            <nav className="nav" aria-label={nav.back ? 'Settings sections' : 'Main'} id="projects-main-navigation">
              {nav.sections.map((section) => (
                <div className="nav-section" key={section.heading ?? 'top'}>
                  {section.heading ? <p className="nav-head" aria-hidden="true">{section.heading}</p> : null}
                  {section.entries.map((entry) => <NavLink key={entry.key} entry={entry} className="nav-link" />)}
                </div>
              ))}
              {nav.back ? layout.collapsed && <div className="nav-section nav-foot">{toggle}</div>
                : <div className="nav-section nav-foot">
                  {nav.foot.map((entry) => <NavLink key={entry.key} entry={entry} className="nav-link" />)}
                </div>}
            </nav>
            {resizeHandle('sidebar')}
          </header>
          <main className="app-main">
            {nav.back ? (
              <header className="view-head settings-head">
                <span className="settings-path" aria-hidden="true">Settings <span>/</span></span>
                <a className="settings-mobile-back" href={settingsIndex ? nav.back.href ?? '#/' : settingsHref()}
                  aria-label={settingsIndex ? nav.back.label : undefined}>
                  <Icon name="back" />
                  {settingsIndex ? null : 'Settings'}
                </a>
                <h1><span className="settings-index-title">Settings</span><span className="settings-path-title">{title}</span></h1>
              </header>
            ) : title === null ? (
              <header className="view-head">
                {back}
                <div className="view-head-slot" ref={setSlot} />
              </header>
            ) : (
              <header className="view-head">
                {back}
                <HeadLine title={title} facts={jobFacts} meta={meta} actions={actions} />
              </header>
            )}
            {nav.jobTabs ? (
              <nav className="job-tabs" aria-label="Job">
                {nav.jobTabs.map((entry) => <NavLink key={entry.key} entry={entry} className="job-tab" />)}
              </nav>
            ) : null}
            <div className="app-content">{children}</div>
          </main>
          <aside className="helper-pane" id="projects-helper-pane" aria-label="Helper" hidden={!paneOpen} ref={setPane}>
            {paneOpen && !paneRequested ? <HelperContents title="Helper" onClose={() => setPaneOverride(false)} visible /> : null}
          </aside>
          {paneOpen ? resizeHandle('helper') : null}
        </div>
        <StatusBar />
      </HelperSlotContext.Provider>
     </JobFacts.Provider>
    </HeadSlot.Provider>
  );
}

function NavLink({ entry, className }: { entry: NavEntry; className: string }) {
  const inner = (
    <>
      <Icon name={entry.icon} />
      <span className="nav-name">{entry.label}</span>
      {entry.count != null ? <span className="count">{entry.count}</span> : null}
      {className.startsWith('nav-link') ? <span className="sidebar-tooltip" aria-hidden="true">{entry.label}</span> : null}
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
  const facts = useContext(JobFacts);
  const content = <HeadLine title={title} facts={facts} meta={meta} actions={actions} />;
  if (slot) return createPortal(content, slot);
  return <header className="view-head">{content}</header>;
}

/**
 * The one header line every screen draws: its name; then, muted, the job's facts inside a job and the screen's own;
 * then its actions at the right. On a phone it stays one line: the name and the screen's main action, with the facts
 * and the other actions under More, which opens them from the foot of the screen.
 */
function HeadLine({ title, facts, meta, actions }: { title: ReactNode; facts: ReactNode; meta?: ReactNode; actions?: ReactNode }) {
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (!more) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMore(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [more]);
  // Pressing an action in the opened sheet does it and closes the sheet; a picker stays open until it is left.
  const closeAfterAction = (event: MouseEvent<HTMLDivElement>) => {
    if (more && event.target instanceof Element && event.target.closest('button')) setMore(false);
  };
  const hasTail = Boolean(facts || meta || actions);
  return (
    <>
      <h1>{title}</h1>
      {hasTail ? (
        <>
          <button type="button" className="button button-plain view-more" aria-expanded={more} aria-label="More" onClick={() => setMore((open) => !open)}>
            <Icon name="more" />
          </button>
          <div className="view-tail" data-open={more || undefined} onClick={closeAfterAction}>
            {facts || meta ? <div className="view-meta">{facts}{meta}</div> : null}
            {actions ? <div className="view-actions">{actions}</div> : null}
          </div>
        </>
      ) : null}
    </>
  );
}

/** Fit a prefix of the attention-first status list, reserving space for its disclosure when needed. */
export function fitStatusRow(widths: readonly number[], attention: number, room: number, gap: number, moreWidth: number, attentionWidth: number) {
  let used = widths.reduce((sum, width) => sum + width + gap, -gap);
  if (used <= room) return { visible: widths.length, hiddenAttention: 0 };

  used += moreWidth + gap;
  let visible = widths.length;
  while (visible > attention && used > room) {
    visible--;
    used -= widths[visible]! + gap;
  }
  if (used <= room) return { visible, hiddenAttention: 0 };

  // Preserve the first whole status when it fits beside the attention count.
  visible = widths[0]! + gap + attentionWidth <= room ? 1 : 0;
  return { visible, hiddenAttention: attention - visible };
}

/** The status footer: one item for each record open in this session. A click opens its full line and action. */
export function StatusBar() {
  const items = useStatusItems();
  const [open, setOpen] = useState<string | null>(null);
  const [openState, setOpenState] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [fit, setFit] = useState<ReturnType<typeof fitStatusRow> | null>(null);
  const attention = items.filter((item) => item.tone !== 'ok').length;
  const row = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!row.current || !measure.current) return;
    const available = row.current;
    const sizing = measure.current;
    const update = () => {
      const widths = Array.from(sizing.children, (child) => child.getBoundingClientRect().width);
      const attentionWidth = widths.pop() ?? 0;
      const moreWidth = widths.pop() ?? 0;
      const gap = Number.parseFloat(getComputedStyle(sizing).columnGap);
      const room = available.getBoundingClientRect().width;
      const next = fitStatusRow(widths, attention, room, gap, moreWidth, attentionWidth);
      setFit((previous) => previous?.visible === next.visible && previous.hiddenAttention === next.hiddenAttention ? previous : next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(available);
    observer.observe(sizing);
    return () => observer.disconnect();
  }, [items, attention]);
  const visible = items.slice(0, fit?.visible ?? items.length);
  const overflow = items.slice(fit?.visible ?? items.length);
  const hiddenAttention = fit?.hiddenAttention ?? 0;
  const shown = items.find((item) => item.key === open) ?? null;
  const revertedDraw = shown?.key === 'draws' && openState === 'failed' && shown.state === 'saved';
  useEffect(() => {
    if (revertedDraw) setOpen(null);
    else if (shown?.key === 'draws' && shown.state === 'failed') setOpenState('failed');
  }, [revertedDraw, shown?.key, shown?.state]);
  useEffect(() => {
    if (!shown && !moreOpen) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(null);
        setMoreOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown, moreOpen]);
  const renderItem = (item: StatusItem) => (
    <button
      key={item.key}
      type="button"
      className={`status-item status-${item.tone}`}
      aria-expanded={open === item.key && !revertedDraw}
      title={item.detail}
      data-status-item={item.key}
      data-save-state={item.state}
      onClick={() => {
        setMoreOpen(false);
        setOpen(open === item.key ? null : item.key);
        setOpenState(item.state);
      }}
    >
      <StatusLabel item={item} />
    </button>
  );
  return (
    <footer className="status-bar" aria-label="Status">
      {shown && !revertedDraw ? <StatusDetail item={shown} onClose={() => setOpen(null)} /> : null}
      <div className="status-items" ref={row}>
        {visible.map(renderItem)}
        {overflow.length > 0 ? (
          <button
            type="button"
            className={`status-item status-more${hiddenAttention ? ' status-attention' : ''}`}
            aria-label={hiddenAttention ? `Attention (${hiddenAttention}), more status` : 'More status'}
            aria-expanded={moreOpen}
            onClick={() => {
              setOpen(null);
              setMoreOpen(!moreOpen);
            }}
          >
            {hiddenAttention ? `Attention (${hiddenAttention})` : 'More'}
          </button>
        ) : null}
      </div>
      {moreOpen && overflow.length > 0 ? (
        <div className="status-detail status-overflow" aria-label="More status">
          {overflow.map(renderItem)}
        </div>
      ) : null}
      <div className="status-measure" aria-hidden="true">
        <div className="status-items" ref={measure}>
          {items.map((item) => <span key={item.key} className="status-item"><StatusLabel item={item} /></span>)}
          <span className="status-item status-more">More</span>
          <span className="status-item status-more">Attention ({attention})</span>
        </div>
      </div>
    </footer>
  );
}

function StatusLabel({ item }: { item: StatusItem }) {
  return (
    <>
      <span className="status-dot" aria-hidden="true" />
      <span className="status-name">{item.name}</span>
      <span className="status-short">{item.short}</span>
    </>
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
