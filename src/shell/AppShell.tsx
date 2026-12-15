/**
 * The one app shell: the navigation (a sidebar from 1000 px wide, a bar along the top below that), one header line,
 * an open job's tabs under it, the helper pane's slot on the right, and the status footer along the foot.
 *
 * A screen that names itself (Billing) fills the header line through `ViewHead`; inside a job the header line is a
 * way back to Jobs and the job's name, with the screen's actions at the right.
 */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { settingsHref, type SettingsAvailability } from '../settings/sections.ts';
import { HelperContents, HelperSlotContext } from './HelperPane.tsx';
import { Icon } from './icons.tsx';
import { navModel, type JobStage, type NavEntry } from './nav.ts';
import { HELPER_MIN, SIDEBAR_MAX, SIDEBAR_RAIL, dragPanel, helperMax, helperWidth, loadShellLayout, movePanel, resetPanel, resizeArrow, saveShellLayout, sidebarWidth, writePanelWidths, type ShellLayout } from './resize.ts';
import type { Route } from './routes.ts';
import { clearTabCountMotion, hostedSessionStatus, phoneFooterItems, removeStatusItem, setStatusItem, tabCountMotion, useStatusItems, useTabCounts, type StatusItem } from './status.ts';
import { useHostedRuntimeStatus, useHostedSessionActions } from '../ui/HostedAuthGate.tsx';

const HeadSlot = createContext<HTMLElement | null>(null);
/** Inside a job, the job's own facts that open every screen's header line: its ID and its customer. */
const JobFacts = createContext<ReactNode>(null);
const shellStorage = () => window.localStorage;

export function focusResizeHandle(handle: HTMLElement) {
  const current = handle.ownerDocument.activeElement;
  if (current?.matches('.sheet-grid .cell-slot :is(input:not([type="checkbox"], [type="radio"]), textarea, select, [contenteditable="true"])')) return;
  handle.focus({ preventScroll: true });
}

export function AppShell({ route, jobId, customer, stage, jobCount, title, meta, actions, children, settings, showJobTabs = true }: {
  route: Route;
  jobId: string;
  /** The open job's customer, shown beside its ID in the header line. */
  customer?: string | null;
  showJobTabs?: boolean;
  stage: JobStage;
  jobCount: number;
  /** The header line's name. Null when the screen fills the header line itself through ViewHead. */
  title: string | null;
  meta?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  settings?: SettingsAvailability & { backHref?: string; sectionBack?: { label: string; href: string } };
}) {
  const counts = useTabCounts();
  const scheduleCountKey = `schedule:${jobId}`;
  const countMotion = route.name === 'schedule' ? tabCountMotion(scheduleCountKey) : undefined;
  useLayoutEffect(() => {
    if (!countMotion) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const retire = () => clearTabCountMotion(scheduleCountKey, countMotion);
    if (reduced.matches) {
      retire();
      return;
    }
    const onPreference = (event: MediaQueryListEvent) => { if (event.matches) retire(); };
    reduced.addEventListener('change', onPreference);
    // Clear the presentation state even if CSS never dispatches an animation event.
    const timeout = window.setTimeout(retire, 140);
    return () => {
      reduced.removeEventListener('change', onPreference);
      window.clearTimeout(timeout);
    };
  }, [countMotion, scheduleCountKey]);
  const hostedRuntime = useHostedRuntimeStatus();
  const hostedActions = useHostedSessionActions();
  useEffect(() => {
    const item = hostedSessionStatus(hostedRuntime, {
      reenter: () => void hostedActions.reenter(),
      recheck: () => void hostedActions.recheck(),
    });
    if (item) setStatusItem(item);
    else removeStatusItem('hosted-session');
    return () => removeStatusItem('hosted-session');
  }, [hostedRuntime, hostedActions]);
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
  const content = useRef<HTMLDivElement>(null);
  const activeDrag = useRef<(() => void) | null>(null);
  const [layout, setLayout] = useState(() => loadShellLayout(shellStorage));
  const [viewport, setViewport] = useState(() => typeof window === 'undefined' ? 0 : window.innerWidth);
  const applyLayout = useCallback((next: ShellLayout) => {
    setLayout(next);
    saveShellLayout(shellStorage, next);
  }, []);
  const toggleSidebar = useCallback(() => applyLayout({ ...layout, collapsed: !layout.collapsed }), [applyLayout, layout]);
  useLayoutEffect(() => {
    const resize = () => {
      if (frame.current && !activeDrag.current) writePanelWidths(frame.current, layout, viewport, content.current);
    };
    resize();
    const body = content.current;
    if (!body || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(resize);
    observer.observe(body);
    return () => observer.disconnect();
  }, [layout, viewport]);
  const helperBelowChrome = paneOpen && viewport > 600 && viewport < 1200;
  const topNavigation = viewport < 1000;
  useLayoutEffect(() => {
    const shell = frame.current;
    if (!shell || !helperBelowChrome) return;
    const chrome = [...shell.querySelectorAll(`${topNavigation ? '.bar, ' : ''}.app-main > :is(.view-head, .job-tabs)`)];
    const measure = () => {
      const bottom = Math.max(0, ...chrome.map((part) => part.getBoundingClientRect().bottom));
      shell.style.setProperty('--helper-chrome-bottom', `${Math.ceil(bottom)}px`);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    for (const part of chrome) observer?.observe(part);
    shell.addEventListener('scroll', measure, { passive: true });
    return () => {
      shell.removeEventListener('scroll', measure);
      observer?.disconnect();
      shell.style.removeProperty('--helper-chrome-bottom');
    };
  }, [helperBelowChrome, topNavigation, route, showJobTabs]);
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      activeDrag.current?.();
    };
  }, []);
  const [sessionAlert, setSessionAlert] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const shell = frame.current;
    if (!shell || !sessionAlert) return;
    const measure = () => shell.style.setProperty('--session-alert-bottom', `${Math.ceil(sessionAlert.getBoundingClientRect().bottom + shell.scrollTop)}px`);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    // The alert moves when a line above it grows, not only when its own words do.
    for (const element of [sessionAlert, ...shell.querySelectorAll('.bar, .view-head, .job-tabs')]) observer?.observe(element);
    return () => {
      observer?.disconnect();
      shell.style.removeProperty('--session-alert-bottom');
    };
  }, [sessionAlert, route, showJobTabs]);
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
            (delta) => writePanelWidths(element, movePanel(layout, panel, delta, window.innerWidth, false), window.innerWidth, content.current),
            (delta) => {
              activeDrag.current = null;
              const next = movePanel(layout, panel, delta, window.innerWidth);
              writePanelWidths(element, next, window.innerWidth, content.current);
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
  const jobTabs = showJobTabs ? nav.jobTabs : null;
  const invoiceHead = route.name === 'billing' && route.view.name === 'invoice';
  const fitHead = Boolean(jobTabs || invoiceHead);
  const back = jobTabs ? (
    <a className="back" href="#/"><Icon name="back" /><span>Jobs</span></a>
  ) : invoiceHead ? (
    <a className="back" href="#/billing"><Icon name="back" /><span>Invoices</span></a>
  ) : null;
  const jobFacts = jobTabs ? (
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
              {nav.back ? <NavLink entry={nav.back} className="nav-link settings-back" rail={layout.collapsed} />
                : <a className="home" href="#/"><img className="home-mark" src="/icons/projects-48.png" alt="" width={20} height={20} />Projects</a>}
              {nav.back && layout.collapsed ? null : toggle}
            </div>
            <nav className="nav" aria-label={nav.back ? 'Settings sections' : 'Main'} id="projects-main-navigation">
              {nav.sections.map((section) => (
                <div className="nav-section" key={section.heading ?? 'top'}>
                  {section.heading ? <p className="nav-head" aria-hidden="true">{section.heading}</p> : null}
                  {section.entries.map((entry) => <NavLink key={entry.key} entry={entry} className="nav-link" rail={layout.collapsed} />)}
                </div>
              ))}
              {nav.back ? layout.collapsed && <div className="nav-section nav-foot">{toggle}</div>
                : <div className="nav-section nav-foot">
                  {nav.foot.map((entry) => <NavLink key={entry.key} entry={entry} className="nav-link" rail={layout.collapsed} />)}
                </div>}
            </nav>
            {resizeHandle('sidebar')}
          </header>
          <main className="app-main">
            {nav.back ? (
              <header className="view-head settings-head" data-settings-detail={settings?.sectionBack ? true : undefined}>
                <span className="settings-path" aria-hidden="true">Settings <span>/</span></span>
                <a className="settings-mobile-back" href={settings?.sectionBack?.href ?? (settingsIndex ? nav.back.href ?? '#/' : settingsHref())}
                  aria-label={settings?.sectionBack?.label ?? (settingsIndex ? nav.back.label : undefined)}>
                  <Icon name="back" />
                  {settingsIndex || settings?.sectionBack ? null : 'Settings'}
                </a>
                {settings?.sectionBack && <span className="settings-path theme-section-back"><a href={settings.sectionBack.href}>{settings.sectionBack.label}</a> <span>/</span></span>}
                <h1><span className="settings-index-title">Settings</span><span className="settings-path-title">{title}</span></h1>
                {actions}
              </header>
            ) : title === null ? (
              <header className="view-head" data-fit-header={fitHead || undefined}>
                {back}
                <div className="view-head-slot" ref={setSlot} />
              </header>
            ) : (
              <header className="view-head" data-fit-header={fitHead || undefined}>
                {back}
                <HeadLine title={title} facts={jobFacts} meta={meta} actions={actions} />
              </header>
            )}
            {jobTabs ? (
              <nav className="job-tabs" aria-label="Job">
                {jobTabs.map((entry) => {
                  const scheduleCount = route.name === 'schedule' && entry.key === 'schedule';
                  return <NavLink key={entry.key} entry={entry} className="job-tab" scheduleCount={scheduleCount}
                    motionFrom={scheduleCount ? countMotion?.from : undefined} />;
                })}
              </nav>
            ) : null}
            <div className="app-content" ref={content}>
              {hostedRuntime.kind === 'auth_required' ? (
                <div className="alert-strip is-attention no-print" role="status" data-hosted-session-alert="auth_required" ref={setSessionAlert}>
                  <span>{hostedRuntime.message} Your device drafts are kept on this device.</span>
                  <button type="button" className="button button-main" onClick={() => void hostedActions.reenter()}>
                    Sign in with Cloudflare Access
                  </button>
                  <button type="button" className="button" onClick={() => void hostedActions.recheck()}>
                    Check session
                  </button>
                </div>
              ) : hostedRuntime.kind === 'forbidden' || hostedRuntime.kind === 'workspace_mismatch' ? (
                <div className="alert-strip is-danger no-print" role="alert" data-hosted-session-alert={hostedRuntime.kind} ref={setSessionAlert}>
                  <span>{hostedRuntime.message}</span>
                  <button type="button" className="button" onClick={() => void hostedActions.recheck()}>
                    Check session
                  </button>
                </div>
              ) : null}
              {children}
            </div>
          </main>
          <aside className="helper-pane" id="projects-helper-pane" aria-label="Helper" hidden={!paneOpen} ref={setPane}>
            {paneOpen && !paneRequested ? <HelperContents title="Helper" onClose={() => setPaneOverride(false)} visible /> : null}
          </aside>
          {paneOpen ? resizeHandle('helper') : null}
        </div>
        {route.name !== 'settings' && <StatusBar phone={viewport > 0 && viewport <= 600} />}
      </HelperSlotContext.Provider>
     </JobFacts.Provider>
    </HeadSlot.Provider>
  );
}

function NavLink({ entry, className, rail = false, scheduleCount = false, motionFrom }: { entry: NavEntry; className: string; rail?: boolean; scheduleCount?: boolean; motionFrom?: number }) {
  const count = entry.count?.toString();
  const oldCount = motionFrom?.toString();
  let unchanged = 0;
  while (count && oldCount?.length === count.length && count[unchanged] !== undefined && count[unchanged] === oldCount[unchanged]) unchanged += 1;
  const inner = (
    <>
      <Icon name={entry.icon} />
      <span className="nav-name">{entry.label}</span>
      {count !== undefined ? <span className={scheduleCount ? 'count schedule-confirmation-count' : 'count'}>{oldCount === undefined ? count : (
        <>
          <span className="visually-hidden">{count}</span>
          <span aria-hidden="true">{count.slice(0, unchanged)}<span key={count} className="schedule-count-digit">{count.slice(unchanged)}</span></span>
        </>
      )}</span> : null}
      {className.startsWith('nav-link') ? <span className="sidebar-tooltip" aria-hidden="true">{entry.label}</span> : null}
    </>
  );
  if (entry.href === null) {
    return <span className={`${className} is-muted`} aria-disabled="true" data-nav={entry.key}>{inner}</span>;
  }
  return <a className={className} href={entry.href} aria-current={entry.current ? 'page' : undefined} data-nav={entry.key} aria-label={rail ? entry.label : undefined}>{inner}</a>;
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
 * Keep one instance of each fact and action so a resize can move a live editor or picker into More.
 */
function HeadLine({ title, facts, meta, actions }: { title: ReactNode; facts: ReactNode; meta?: ReactNode; actions?: ReactNode }) {
  const [more, setMore] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<HTMLElement>(null);
  const returnFocusFrom = useRef<{ element: HTMLElement; onEscape: boolean } | null>(null);
  const tailId = useId();

  useLayoutEffect(() => {
    const head = heading.current?.closest<HTMLElement>('.view-head');
    if (!head || typeof ResizeObserver === 'undefined') return;
    const phone = window.matchMedia('(max-width: 600px)');
    let wasPhone = phone.matches;
    const fit = () => {
      if (!head.isConnected) return;
      if (!head.hasAttribute('data-fit-header')) {
        if (!phone.matches) setMore(false);
        head.removeAttribute('data-compact');
        return;
      }
      const active = head.ownerDocument.activeElement;
      const hadFocus = active instanceof HTMLElement && tail.current?.contains(active);
      const wasCompact = head.hasAttribute('data-compact');
      const available = head.clientWidth;
      // Moving focus out of the grid can close its helper and make the header wider during a More interaction.
      const usingMore = wasCompact && (tail.current?.hasAttribute('data-open') || active === trigger.current);

      // Read the width of the full row with the incumbent spacing and the current labels, then restore its layout.
      head.setAttribute('data-measuring', '');
      const compact = !phone.matches && (usingMore || head.scrollWidth > available);
      head.removeAttribute('data-measuring');
      if (compact) head.dataset.compact = available >= 650 ? 'roomy' : '';
      else head.removeAttribute('data-compact');

      const movedIntoMore = (phone.matches && !wasPhone) || (compact && !wasCompact);
      const leftMoreLayout = !phone.matches && !compact && (wasPhone || wasCompact);
      wasPhone = phone.matches;
      if (movedIntoMore && hadFocus && !active.getClientRects().length) {
        pendingFocus.current = active;
        setMore(true);
      } else if (leftMoreLayout) {
        setMore(false);
        if (active === trigger.current) heading.current?.focus({ preventScroll: true });
      }
    };
    fit();
    const size = new ResizeObserver(fit);
    size.observe(head);
    const content = new MutationObserver(fit);
    content.observe(head, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['data-fit-header', 'data-open'] });
    const leftMore = (event: FocusEvent) => {
      if (event.target === trigger.current) queueMicrotask(fit);
    };
    head.addEventListener('focusout', leftMore);
    phone.addEventListener('change', fit);
    return () => {
      size.disconnect();
      content.disconnect();
      head.removeEventListener('focusout', leftMore);
      phone.removeEventListener('change', fit);
      head.removeAttribute('data-compact');
    };
  }, []);

  useLayoutEffect(() => {
    if (more) pendingFocus.current?.focus({ preventScroll: true });
    pendingFocus.current = null;
  }, [more]);

  const closeMore = useCallback((onEscape = false) => {
    const focused = tail.current?.ownerDocument.activeElement;
    returnFocusFrom.current = focused instanceof HTMLElement && tail.current?.contains(focused) ? { element: focused, onEscape } : null;
    setMore(false);
  }, []);

  useLayoutEffect(() => {
    if (more) return;
    const previous = returnFocusFrom.current;
    returnFocusFrom.current = null;
    const button = trigger.current;
    if (!previous || !button?.getClientRects().length || (!previous.onEscape && previous.element.getClientRects().length)) return;
    const doc = button.ownerDocument;
    if ((doc.activeElement === previous.element || doc.activeElement === doc.body) && !doc.querySelector('dialog[open]')) {
      button.focus({ preventScroll: true });
    }
  }, [more]);

  const closeOnEscape = useCallback((event: KeyboardEvent | ReactKeyboardEvent<HTMLElement>) => {
    if (!more || event.key !== 'Escape' || event.defaultPrevented || tail.current?.ownerDocument.querySelector('dialog[open]')) return;
    const target = event.target;
    const inMore = target instanceof Node && (target === trigger.current || tail.current?.contains(target));
    // The compact desktop disclosure also owns Escape from the adjacent Job tabs.
    const compactJobTab = target instanceof Element && target.matches('.job-tabs .job-tab')
      && trigger.current?.closest('.view-head')?.hasAttribute('data-compact');
    if (inMore || compactJobTab) {
      event.preventDefault();
      event.stopPropagation();
    }
    if (compactJobTab) trigger.current?.focus({ preventScroll: true });
    closeMore(inMore);
  }, [more, closeMore]);

  useEffect(() => {
    if (!more) return;
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [more, closeOnEscape]);

  const closeAfterAction = (event: MouseEvent<HTMLDivElement>) => {
    if (!more || !(event.target instanceof Element) || event.target.closest('dialog') || !event.target.closest('button')) return;
    closeMore();
  };
  const hasTail = Boolean(facts || meta || actions);
  return (
    <>
      <h1 className={facts ? 'view-job-heading' : undefined} ref={heading} tabIndex={-1}>
        {facts ? <span className="view-job-identity">{facts}</span> : null}
        {facts ? <span className="view-job-screen">{title}</span> : title}
      </h1>
      {hasTail ? (
        <>
          <button type="button" className="button button-plain view-more" ref={trigger} aria-controls={tailId} aria-expanded={more} aria-label="More" onKeyDown={closeOnEscape} onClick={() => more ? closeMore() : setMore(true)}>
            <Icon name="more" />
          </button>
          <div className="view-tail" id={tailId} ref={tail} data-open={more || undefined} onKeyDown={closeOnEscape} onClick={closeAfterAction}>
            {facts || meta ? <div className="view-meta">{facts ? <span className="view-job-mobile">{facts}</span> : null}{meta}</div> : null}
            {actions ? <div className="view-actions">{actions}</div> : null}
          </div>
        </>
      ) : null}
    </>
  );
}

/** The status footer: one item for each record open in this session. A click opens its full line and action. */
export function StatusBar({ phone }: { phone: boolean }) {
  const items = useStatusItems();
  const [open, setOpen] = useState<string | null>(null);
  const [openState, setOpenState] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const footer = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const bar = footer.current;
    if (!phone || !bar) return;
    const rootStyle = bar.ownerDocument.documentElement.style;
    // Reserve the height CSS actually laid out so a taller footer cannot cover the sheet.
    const reserve = () => rootStyle.setProperty('--phone-status-room', `${bar.getBoundingClientRect().height}px`);
    const observer = new ResizeObserver(reserve);
    reserve();
    observer.observe(bar);
    return () => {
      observer.disconnect();
      rootStyle.removeProperty('--phone-status-room');
    };
  }, [phone]);
  const { visible, overflow, hiddenAttention } = phone
    ? phoneFooterItems(items)
    : { visible: items, overflow: [], hiddenAttention: 0 };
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
    <footer className="status-bar" aria-label="Status" ref={footer}>
      {shown && !revertedDraw ? <StatusDetail item={shown} onClose={() => setOpen(null)} /> : null}
      <div className="status-items">
        {phone ? <div className="status-primary">{visible.map(renderItem)}</div> : visible.map(renderItem)}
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
    </footer>
  );
}

function StatusLabel({ item }: { item: StatusItem }) {
  return (
    <>
      <span className="status-dot" aria-hidden="true">
        {item.scheduleReceiptId && (
          <svg key={item.scheduleReceiptId} className="schedule-save-check" viewBox="0 0 12 12">
            <path d="m2 6 2.5 2.5L10 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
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
