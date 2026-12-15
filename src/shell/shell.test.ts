/**
 * The shell: routes keep their addresses, the navigation follows the route and the job's stage (the owner's option B,
 * a job's parts as tabs), and the status footer has one item per open record. The TSX parts are loaded through
 * Vite's server-side module loader and rendered to HTML, as the Billing screen tests do.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { jobTabs, navModel } from './nav.ts';
import { billingViewFromParts, jobHref, routeFromHash, themeEditorHref, type Route } from './routes.ts';
import { drawsStatus, estimateStatus, invoiceDraftStatus, phoneFooterItems, removeStatusItem, scheduleStatus, setStatusItem, setTabCount, statusItems, subscribeStatus, tabCounts, type StatusItem } from './status.ts';
import type { LocalRecord } from '../jobs/revision.ts';
import type { LocalSchedule } from '../schedule/offline-draft.ts';

const jobId = 'SYN-JOB-1';
const root = fileURLToPath(new URL('../..', import.meta.url));
let vite: ViteDevServer;

before(async () => {
  vite = await createServer({
    root,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
});

after(async () => {
  await vite?.close();
});

async function load<T>(path: string): Promise<T> {
  return (await vite.ssrLoadModule(path)) as T;
}

test('every route keeps its address', () => {
  assert.deepEqual(routeFromHash(''), { name: 'home' });
  assert.deepEqual(routeFromHash('#/'), { name: 'home' });
  assert.deepEqual(routeFromHash('#/job/SYN-JOB-1'), { name: 'job', jobId });
  assert.deepEqual(routeFromHash('#/job/SYN-JOB-1/estimate'), { name: 'estimate', jobId });
  assert.deepEqual(routeFromHash('#/job/SYN-JOB-1/preview'), { name: 'preview', jobId });
  assert.deepEqual(routeFromHash('#/job/SYN-JOB-1/schedule'), { name: 'schedule', jobId });
  assert.deepEqual(routeFromHash('#/job/SYN-JOB-1/draws'), { name: 'draws', jobId, drawId: null });
  assert.deepEqual(routeFromHash('#/job/SYN-JOB-1/draws/d%202'), { name: 'draws', jobId, drawId: 'd 2' });
  assert.deepEqual(routeFromHash(jobHref('SYN-JOB-2', 'estimate')), { name: 'estimate', jobId: 'SYN-JOB-2' });
  assert.deepEqual(routeFromHash('#/job/SYN-JOB-2/draws/draw-1'), { name: 'draws', jobId: 'SYN-JOB-2', drawId: 'draw-1' });
  assert.deepEqual(routeFromHash('#/unknown'), { name: 'home' });
  assert.deepEqual(routeFromHash('#/job'), { name: 'home' });
  assert.deepEqual(routeFromHash('#/billing'), { name: 'billing', view: { name: 'invoices' } });
  assert.deepEqual(routeFromHash('#/billing/invoice/inv%2F1'), { name: 'billing', view: { name: 'invoice', invoiceId: 'inv/1' } });
  assert.deepEqual(routeFromHash('#/billing/customers'), { name: 'billing', view: { name: 'customers' } });
  assert.deepEqual(routeFromHash('#/billing/settings'), { name: 'settings', section: null });
  assert.deepEqual(routeFromHash('#/settings'), { name: 'settings', section: null });
  assert.deepEqual(routeFromHash('#/settings/documents'), { name: 'settings', section: 'documents' });
  assert.deepEqual(routeFromHash(themeEditorHref('theme_a0123456789b')),
    { name: 'settings', section: 'appearance', themeId: 'theme_a0123456789b' });
  assert.deepEqual(routeFromHash('#/settings/appearance/theme/%'), { name: 'settings', section: 'appearance' });
  assert.deepEqual(routeFromHash('#/settings/appearance'), { name: 'settings', section: 'appearance' });
  assert.deepEqual(routeFromHash('#/settings/unknown'), { name: 'settings', section: 'unknown' });
  assert.equal(billingViewFromParts(['job']), null);
  assert.equal(billingViewFromParts(['billing', 'settings']), null);
});

const keys = (entries: { key: string }[]) => entries.map((entry) => entry.key);
const current = (entries: { key: string; current: boolean }[]) => entries.filter((entry) => entry.current).map((entry) => entry.key);

test('the sidebar holds Jobs, then Invoices and Customers under Billing, and Settings at the foot', () => {
  const prospect = { hasEstimate: false, accepted: false };
  for (const route of [{ name: 'home' }, { name: 'estimate', jobId }, { name: 'billing', view: { name: 'customers' } }] as Route[]) {
    const nav = navModel(route, jobId, prospect, 1);
    assert.deepEqual(nav.sections.map((section) => section.heading), [null, 'Billing']);
    assert.deepEqual(nav.sections.map((section) => keys(section.entries)), [['jobs'], ['invoices', 'customers']]);
    assert.deepEqual(keys(nav.foot), ['settings']);
    assert.equal(nav.foot[0]?.href, '#/settings');
    assert.equal(nav.back, null);
  }
  assert.equal(navModel({ name: 'home' }, jobId, prospect, 1).sections[0]?.entries[0]?.count, 1, 'Jobs carries its count');
  assert.deepEqual(current(navModel({ name: 'billing', view: { name: 'invoice', invoiceId: 'i' } }, jobId, prospect, 1).sections[1]!.entries), ['invoices'], 'an invoice is under Invoices');
  assert.deepEqual(current(navModel({ name: 'schedule', jobId }, jobId, prospect, 1).sections[0]!.entries), ['jobs'], 'inside a job, Jobs is where you are');
});

test('Settings places replace the app places and carry the selected section and exact return href', () => {
  const stage = { hasEstimate: false, accepted: false };
  const backHref = '#/billing/invoice/synthetic%2Fone';
  for (const [address, selected] of [
    ['#/settings', 'business'], ['#/settings/documents', 'documents'], ['#/settings/appearance', 'appearance'],
    [themeEditorHref('theme_a0123456789b'), 'appearance'],
    ['#/settings/backup', 'backup'], ['#/settings/agents', 'agents'], ['#/settings/unknown', 'business'], ['#/billing/settings', 'business'],
  ] as const) {
    const nav = navModel(routeFromHash(address), '', stage, 1, { backHref, estimates: true });
    assert.deepEqual(keys(nav.sections[0]!.entries), ['business', 'invoices', 'documents', 'estimates', 'appearance', 'backup', 'agents']);
    assert.deepEqual(current(nav.sections[0]!.entries), [selected]);
    assert.deepEqual(current(nav.foot), ['settings']);
    assert.deepEqual(nav.back, { key: 'back-to-app', label: 'Back to app', icon: 'back', href: backHref, current: false });
    assert.equal(nav.jobTabs, null);
  }
  assert.equal(navModel(routeFromHash('#/settings'), '', stage, 1).back?.href, '#/');
});

test('Settings has a desktop path and same-shell rail labels, plus the mobile index and its way back', async () => {
  const { SettingsPage } = await load<typeof import('../settings/SettingsPage.tsx')>('/src/settings/SettingsPage.tsx');
  const screen = (section: string | null) => renderToStaticMarkup(createElement(SettingsPage, {
    route: { name: 'settings', section }, backHref: '#/billing/customers', jobCount: 0, themeNavigationGuard: { current: null },
  }));
  const index = screen(null);
  assert.match(index, /data-route="settings" data-settings-index="true"/);
  assert.match(index, /class="settings-mobile-back" href="#\/billing\/customers" aria-label="Back to app"/);
  assert.match(index, /<nav class="settings-mobile-list" aria-label="Settings sections"><a class="settings-section-link" href="#\/settings\/business">/);
  assert.doesNotMatch(index, /data-nav="jobs"|data-nav="customers"/);
  const section = screen('documents');
  assert.equal((section.match(/class="view-head settings-head"/g) ?? []).length, 1);
  assert.match(section, /class="settings-path"[^>]*>Settings <span>\/<\/span><\/span>/);
  assert.match(section, /class="settings-path-title">Documents<\/span>/);
  assert.match(section, /class="settings-mobile-back" href="#\/settings">[\s\S]*?<\/svg>Settings<\/a>/);
  assert.match(section, /aria-current="page" data-nav="documents"><svg[\s\S]*?<span class="nav-name">Documents<\/span><span class="sidebar-tooltip" aria-hidden="true">Documents<\/span>/);
  assert.doesNotMatch(section, /settings-mobile-list|view-actions|view-more|data-nav="jobs"/);
});

test("a job's parts are tabs; one that cannot open yet is muted, and Schedule carries its count", () => {
  assert.equal(navModel({ name: 'home' }, jobId, { hasEstimate: true, accepted: true }, 1).jobTabs, null, 'no tabs outside a job');
  assert.equal(navModel({ name: 'billing', view: { name: 'invoices' } }, jobId, { hasEstimate: true, accepted: true }, 1).jobTabs, null);

  const fresh = jobTabs({ name: 'job', jobId }, jobId, { hasEstimate: false, accepted: false });
  assert.deepEqual(keys(fresh), ['job', 'estimate', 'preview', 'schedule', 'draws']);
  assert.deepEqual(fresh.map((tab) => tab.href), ['#/job/SYN-JOB-1', null, null, '#/job/SYN-JOB-1/schedule', null]);
  assert.deepEqual(current(fresh), ['job']);
  assert.equal(fresh.find((tab) => tab.key === 'schedule')?.count, undefined, 'no count before the schedule is read');

  const estimating = jobTabs({ name: 'estimate', jobId }, jobId, { hasEstimate: true, accepted: false, toConfirm: 3 });
  assert.deepEqual(estimating.map((tab) => tab.href), ['#/job/SYN-JOB-1', '#/job/SYN-JOB-1/estimate', '#/job/SYN-JOB-1/preview', '#/job/SYN-JOB-1/schedule', null]);
  assert.equal(estimating.find((tab) => tab.key === 'schedule')?.count, 3);

  const accepted = jobTabs({ name: 'draws', jobId, drawId: 'd1' }, jobId, { hasEstimate: true, accepted: true, toConfirm: 0 });
  assert.equal(accepted.find((tab) => tab.key === 'draws')?.href, '#/job/SYN-JOB-1/draws');
  assert.deepEqual(current(accepted), ['draws']);
  assert.equal(accepted.find((tab) => tab.key === 'schedule')?.count, 0);
});

function record(overrides: Partial<LocalRecord>): LocalRecord {
  return {
    snapshot: { jobId, customerName: '', customerPhone: '', siteLabel: '', templateId: 't', draft: null, documents: [] },
    baseRevision: 5,
    pending: null,
    conflict: null,
    tabNotice: null,
    saveState: 'synced',
    documentSync: {},
    documentLocal: {},
    pinnedPreview: null,
    localRevision: 1,
    stored: true,
    browserSaveError: false,
    ...overrides,
  };
}

test("the estimate's save state is a footer item: saved, saving, waiting, two versions, not saved", () => {
  const saved = estimateStatus(record({}), false, true);
  assert.deepEqual([saved.name, saved.short, saved.tone, saved.state], ['Job', 'Saved', 'ok', 'synced']);
  assert.match(saved.detail, /^Saved revision 5\. /);
  assert.equal(saved.action, undefined);

  assert.deepEqual([estimateStatus(record({ saveState: 'local', pending: { opId: 'o', snapshot: record({}).snapshot, submitted: false } }), false, true).short, estimateStatus(record({ stored: false }), false, true).tone], ['Saving', 'busy']);

  let retried = 0;
  const offline = estimateStatus(record({ saveState: 'offline', syncError: 'unreachable' }), false, true, () => retried++);
  assert.deepEqual([offline.short, offline.tone], ['Waiting to send', 'attention']);
  assert.equal(offline.action?.label, 'Try the local API again', 'a stopped API offers its action in the footer');
  offline.action?.run();
  assert.equal(retried, 1);

  const conflict = estimateStatus(record({ saveState: 'conflict', conflict: { serverRevision: 7, serverSnapshot: record({}).snapshot } }), false, true, () => undefined);
  assert.deepEqual([conflict.short, conflict.tone, conflict.action], ['Two versions', 'attention', undefined], 'the choice itself stays in the page');

  const unsaved = estimateStatus(record({}), true, true);
  assert.deepEqual([unsaved.short, unsaved.tone, unsaved.state], ['Not saved', 'attention', 'unsaved']);
  assert.match(unsaved.detail, /Not saved yet/);
});

test('a hosted estimate draft stored on the device waits for a connection instead of claiming to be saving', () => {
  const pending = { opId: 'o', snapshot: record({}).snapshot, submitted: false };
  const awaiting = (overrides: Partial<LocalRecord>) => estimateStatus(record(overrides), false, true, undefined, false, undefined, true);

  const waiting = awaiting({ saveState: 'local', pending });
  assert.deepEqual([waiting.short, waiting.tone, waiting.state], ['Waiting to send', 'attention', 'local']);
  assert.equal(waiting.detail, 'Draft. Saved in this browser. Waiting for a connection to sync your changes.');
  assert.doesNotMatch(waiting.detail, /workspace|local API/);

  // A send that already failed reads the same way while the connection is still gone.
  assert.equal(awaiting({ saveState: 'offline', syncError: 'unreachable', pending }).detail, waiting.detail);

  assert.equal(awaiting({ saveState: 'local', pending, stored: false }).short, 'Saving', 'a write still reaching this device is saving');
  assert.equal(awaiting({}).short, 'Saved', 'nothing unsent stays saved');
  assert.equal(awaiting({ saveState: 'conflict', pending, conflict: { serverRevision: 7, serverSnapshot: record({}).snapshot } }).short, 'Two versions');
  assert.equal(awaiting({ saveState: 'offline', syncError: 'auth_required', pending }).short, 'Sign in needed');
  assert.equal(awaiting({ saveState: 'offline', syncError: 'forbidden', pending }).short, 'Access refused');
  assert.equal(awaiting({ saveState: 'local', pending, browserSaveError: true }).short, 'Not saved');
  assert.doesNotMatch(awaiting({ saveState: 'offline', syncError: 'rejected', pending }).detail, /Waiting for a connection/, 'a refused save is not a connection wait');
});

test("the schedule's save state is a footer item, with Check now while a save is not confirmed", () => {
  const base = { jobId, document: {} as LocalSchedule['document'], baseRevision: 2, pending: null, conflict: null, retryScheduled: false, refusal: null } as const;
  const words = (saveState: LocalSchedule['saveState']) => {
    const item = scheduleStatus({ ...base, saveState } as LocalSchedule, 'detail', () => undefined);
    return [item.short, item.tone, item.action?.label ?? null];
  };
  assert.deepEqual(words('synced'), ['Saved', 'ok', null]);
  const synced = { ...base, saveState: 'synced' } as LocalSchedule;
  const cellRefused = scheduleStatus(synced, 'Saved revision 2.', undefined, 'Days must be 1 or more.', undefined, 'schedule-receipt');
  assert.deepEqual([cellRefused.short, cellRefused.state, cellRefused.tone], ['Not saved', 'unsaved', 'attention']);
  assert.equal(cellRefused.scheduleReceiptId, undefined);
  assert.match(cellRefused.detail, /Days must be 1 or more/);
  assert.equal(scheduleStatus(synced, 'Saved revision 2.').short, 'Saved', 'Revert exposes the saved schedule again');
  assert.equal(scheduleStatus(synced, 'Saved revision 2.', undefined, '', undefined, 'schedule-receipt').scheduleReceiptId, 'schedule-receipt');
  assert.deepEqual(words('local'), ['Not sent', 'busy', null]);
  assert.deepEqual(words('sending'), ['Sending', 'busy', 'Check now']);
  assert.deepEqual(words('uncertain'), ['Not confirmed', 'attention', 'Check now']);
  assert.deepEqual(words('conflict'), ['Two versions', 'attention', null]);
  assert.deepEqual(words('refused'), ['Refused', 'attention', null]);
});

test('the footer store keeps one item per record, preserves order among saved items, and wakes its readers only on a change', () => {
  let wakes = 0;
  const stop = subscribeStatus(() => wakes++);
  const item = (key: string, short: string) => ({ key, name: key, short, detail: short, tone: 'ok' as const, state: 'synced' });
  setStatusItem(item('schedule', 'Saved'));
  setStatusItem(item('estimate', 'Saved'));
  assert.deepEqual(statusItems().map((one) => one.key), ['estimate', 'schedule']);
  assert.equal(wakes, 2);
  setStatusItem(item('estimate', 'Saved'));
  assert.equal(wakes, 2, 'the same words do not wake the footer');
  setStatusItem(item('estimate', 'Saving'));
  assert.equal(wakes, 3);
  removeStatusItem('estimate');
  removeStatusItem('schedule');
  assert.deepEqual(statusItems(), []);
  stop();
  setTabCount('schedule', 4);
  assert.equal(tabCounts().schedule, 4);
  setTabCount('schedule', null);
  assert.equal(tabCounts().schedule, undefined);
});

test('the phone footer gives saved items to More while the desktop keeps the established order', () => {
  const keys = (items: StatusItem[]) => items.map((item) => item.key);
  const put = (key: string, tone: 'ok' | 'attention' | 'busy', short: string) =>
    setStatusItem({ key, name: key, short, detail: short, tone, state: short });
  try {
    put('proposal', 'ok', 'Saved');
    put('schedule', 'ok', 'Saved');
    put('estimate', 'ok', 'Saved');
    assert.deepEqual(keys(statusItems()), ['estimate', 'schedule', 'proposal']);
    assert.deepEqual(keys(phoneFooterItems(statusItems()).visible), ['estimate']);

    put('proposal', 'attention', 'Not saved');
    assert.deepEqual(keys(phoneFooterItems(statusItems()).visible), ['proposal']);
    assert.deepEqual(keys(phoneFooterItems(statusItems()).overflow), ['estimate', 'schedule']);

    put('schedule', 'busy', 'Not sent');
    assert.deepEqual(keys(phoneFooterItems(statusItems()).visible), ['schedule', 'proposal']);
    assert.deepEqual(keys(phoneFooterItems(statusItems()).overflow), ['estimate']);
    assert.deepEqual(keys(statusItems()), ['estimate', 'schedule', 'proposal'], 'desktop order stays fixed across tones');
  } finally {
    for (const key of ['estimate', 'schedule', 'proposal']) removeStatusItem(key);
  }
});

type ShellModule = typeof import('./AppShell.tsx');
type StatusModule = typeof import('./status.ts');

const footerItems = (html: string) => [...html.matchAll(/data-status-item="([^"]+)"/g)].map((match) => match[1]);

for (const count of [1, 2, 3, 5]) {
  test(`at 360 px the first two of ${count} attention statuses render in full and any others are counted`, async () => {
    const { StatusBar } = await load<ShellModule>('/src/shell/AppShell.tsx');
    const status = await load<StatusModule>('/src/shell/status.ts');
    const keys = Array.from({ length: count }, (_, index) => `job-list:SYN-JOB-${index + 1}`);
    try {
      for (const key of keys) {
        status.setStatusItem({ key, name: key, detail: 'Waiting to send', short: 'Waiting to send', tone: 'attention', state: 'offline' });
      }
      const html = renderToStaticMarkup(createElement(StatusBar, { phone: 360 <= 600 }));
      assert.deepEqual(footerItems(html), keys.slice(0, 2));
      assert.equal([...html.matchAll(/<span class="status-short">Waiting to send<\/span>/g)].length, Math.min(count, 2));
      const changes = phoneFooterItems(status.statusItems());
      assert.deepEqual(changes.overflow.map((item) => item.key), keys.slice(2));
      if (count <= 2) assert.doesNotMatch(html, /class="status-item status-more/);
      else assert.ok(html.includes(`aria-label="Attention (${count - 2}), more status"`));
    } finally {
      for (const key of keys) status.removeStatusItem(key);
    }
  });
}

test('at 360 px the offline Estimate and the typed Proposal row both show without an attention counter', async () => {
  const { StatusBar } = await load<ShellModule>('/src/shell/AppShell.tsx');
  const status = await load<StatusModule>('/src/shell/status.ts');
  try {
    status.setStatusItem({ key: 'estimate', name: 'Estimate', short: 'Unlocked working copy · Waiting to send', detail: 'Offline', tone: 'attention', state: 'offline' });
    status.setStatusItem({ key: 'proposal', name: 'Proposal', short: 'Not saved', detail: 'Typed row', tone: 'attention', state: 'unsaved' });
    const html = renderToStaticMarkup(createElement(StatusBar, { phone: true }));
    assert.deepEqual(footerItems(html), ['estimate', 'proposal']);
    assert.match(html, /Unlocked working copy · Waiting to send/);
    assert.match(html, /Proposal<\/span><span class="status-short">Not saved/);
    assert.doesNotMatch(html, /class="status-item status-more/);
  } finally {
    status.removeStatusItem('estimate');
    status.removeStatusItem('proposal');
  }
});

test('the phone footer can grow and wrap full items and labels without horizontal scrolling or clipping', () => {
  const css = readFileSync(new URL('../design/ui.css', import.meta.url), 'utf8');
  const footer = css.slice(css.indexOf('/* --------------------------------------------------------- the status footer */'));
  const phone = footer.slice(footer.indexOf('@media (max-width: 600px)'), footer.indexOf('.status-overflow'));
  assert.match(phone, /\.status-bar\s*\{\s*height: auto;/);
  assert.match(phone, /\.status-items\s*\{[^}]*overflow: visible;/);
  assert.match(phone, /\.status-primary\s*\{[^}]*flex-wrap: wrap;[^}]*min-width: 0;/);
  assert.match(phone, /\.status-primary \.status-item\s*\{[^}]*max-width: 100%;[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/);
});

test('pointer-down on either resize handle leaves a sheet editor focused', async () => {
  const { focusResizeHandle } = await load<ShellModule>('/src/shell/AppShell.tsx');
  const editor = { matches: (selector: string) => {
    assert.match(selector, /^\.sheet-grid \.cell-slot /);
    return true;
  } };
  const outside = { matches: () => false };
  const ownerDocument = { activeElement: editor };
  const focusCalls: string[] = [];
  const handles = ['sidebar', 'helper'].map((panel) => ({
    ownerDocument,
    focus(options: FocusOptions) {
      assert.deepEqual(options, { preventScroll: true });
      focusCalls.push(panel);
    },
  }) as unknown as HTMLElement);

  for (const handle of handles) focusResizeHandle(handle);
  assert.deepEqual(focusCalls, []);
  ownerDocument.activeElement = outside;
  for (const handle of handles) focusResizeHandle(handle);
  assert.deepEqual(focusCalls, ['sidebar', 'helper']);
});

test('the shell draws the navigation, one header line, the job tabs, the helper slot and the footer', async () => {
  const { AppShell } = await load<ShellModule>('/src/shell/AppShell.tsx');
  const status = await load<StatusModule>('/src/shell/status.ts');
  status.setStatusItem({ key: 'estimate', name: 'Estimate', short: 'Waiting to send', detail: 'The local API is unreachable.', tone: 'attention', state: 'offline' });
  const otherJob = 'SYN-JOB-2';
  status.setTabCount(`schedule:${jobId}`, 2);
  status.setTabCount(`schedule:${otherJob}`, 18);
  const render = (id: string, customer?: string) => renderToStaticMarkup(createElement(AppShell, {
    route: { name: 'estimate', jobId: id },
    jobId: id,
    customer,
    stage: { hasEstimate: true, accepted: false },
    jobCount: 2,
    title: id,
    meta: 'Sample Customer',
    actions: createElement('button', { type: 'button', className: 'button' }, 'Preview this saved revision'),
    children: createElement('p', null, 'sheet'),
  }));
  const html = render(jobId);
  const other = render(otherJob, 'ABCDEFGHIJKLMNOPQRSTUVWX');
  status.removeStatusItem('estimate');
  status.setTabCount(`schedule:${jobId}`, null);
  status.setTabCount(`schedule:${otherJob}`, null);
  assert.equal((html.match(/<header class="view-head" data-fit-header="true">/g) ?? []).length, 1, 'one adaptive header line');
  assert.match(html, /<nav class="nav" aria-label="Main" id="projects-main-navigation">/);
  assert.match(html, /<a class="back" href="#\/">/, 'a way back to Jobs');
  // The same heading supplies the job's identity at both widths.
  assert.match(html, /<h1 class="view-job-heading" tabindex="-1"><span class="view-job-identity"><span>SYN-JOB-1<\/span><\/span><span class="view-job-screen">SYN-JOB-1<\/span><\/h1>/);
  assert.match(html, /<button type="button" class="button button-plain view-more" aria-controls="([^"]+)"[^>]*>[\s\S]*?<\/button><div class="view-tail" id="\1"><div class="view-meta"><span class="view-job-mobile"><span>SYN-JOB-1<\/span><\/span>Sample Customer<\/div><div class="view-actions">/);
  assert.match(other, /<span class="view-job-identity"><span>SYN-JOB-2<\/span><span class="view-job-customer">ABCDEFGHIJKLMNOPQRSTUVWX<\/span><\/span>/);
  assert.match(html, /<nav class="job-tabs" aria-label="Job">/);
  assert.match(html, /<a class="job-tab" href="#\/job\/SYN-JOB-1\/estimate" aria-current="page" data-nav="estimate">/);
  assert.match(html, /<span class="job-tab is-muted" aria-disabled="true" data-nav="draws">/, 'Draws is muted before acceptance');
  assert.match(html, /data-nav="schedule">[\s\S]*?<span class="count">2<\/span>/);
  assert.match(other, /href="#\/job\/SYN-JOB-2\/schedule"[^>]*data-nav="schedule">[\s\S]*?<span class="count">18<\/span>/);
  assert.match(html, /<aside class="helper-pane" id="projects-helper-pane" aria-label="Helper" hidden=""><\/aside>/, 'the helper pane slot is there, empty');
  assert.match(html, /<footer class="status-bar" aria-label="Status">/);
  assert.match(html, /class="status-item status-attention"[^>]*data-status-item="estimate" data-save-state="offline"/);
  assert.match(html, /Waiting to send/);
  assert.doesNotMatch(html, /Jobs · Billing|app-bar|billing-nav/, 'the old navigation is gone');
});

test('a Billing screen fills the header line itself and has no tabs; an invoice screen has a back link to Invoices', async () => {
  const { AppShell } = await load<ShellModule>('/src/shell/AppShell.tsx');
  const html = renderToStaticMarkup(createElement(AppShell, {
    route: { name: 'billing', view: { name: 'invoices' } },
    jobId,
    stage: { hasEstimate: true, accepted: true },
    jobCount: 1,
    title: null,
    children: createElement('p', null, 'register'),
  }));
  assert.match(html, /<header class="view-head"><div class="view-head-slot"><\/div><\/header>/, 'an empty header line the screen draws into');
  assert.doesNotMatch(html, /job-tabs/);
  assert.match(html, /<a class="nav-link" href="#\/billing" aria-current="page" data-nav="invoices">/);

  const invoiceHtml = renderToStaticMarkup(createElement(AppShell, {
    route: { name: 'billing', view: { name: 'invoice', invoiceId: 'inv-1' } },
    jobId,
    stage: { hasEstimate: true, accepted: true },
    jobCount: 1,
    title: null,
    children: createElement('p', null, 'invoice'),
  }));
  assert.match(invoiceHtml, /<header class="view-head" data-fit-header="true">/);
  assert.match(invoiceHtml, /<a class="back" href="#\/billing">[\s\S]*?<span>Invoices<\/span><\/a>/, 'an invoice screen links back to Invoices');

  const emptyHead = renderToStaticMarkup(createElement(AppShell, {
    route: { name: 'home' },
    jobId,
    stage: { hasEstimate: true, accepted: true },
    jobCount: 1,
    title: 'Jobs',
    children: createElement('p', null, 'jobs'),
  }));
  assert.doesNotMatch(emptyHead, /view-more/, 'no More button when the header has no facts or actions');
});

test('Draws and an open invoice draft have their own footer items: saving, saved, and a failed change in the attention colour', () => {
  assert.deepEqual([drawsStatus({ sending: 0, error: null }).short, drawsStatus({ sending: 2, error: null }).short], ['Saved', 'Saving']);
  const reloads: string[] = [];
  const failed = drawsStatus({ sending: 1, error: 'This Draw was changed elsewhere.', reload: () => reloads.push('reload') });
  assert.equal(failed.key, 'draws');
  assert.deepEqual([failed.short, failed.tone, failed.detail], ['Not saved', 'attention', 'This Draw was changed elsewhere.'], 'a failure wins over a change still out');
  failed.action?.run();
  assert.deepEqual(reloads, ['reload']);
  const savedDraft = invoiceDraftStatus({ sending: 0, problem: null, unsaved: [], revision: 4 });
  assert.equal(savedDraft.short, 'Saved');
  assert.equal(savedDraft.detail, 'Saved, revision 4.');
  assert.doesNotMatch(invoiceDraftStatus({ sending: 0, problem: null, unsaved: [] }).detail, /Every edit to this draft is saved/);
  assert.equal(invoiceDraftStatus({ sending: 1, problem: null, unsaved: [] }).short, 'Saving');
  const typed = invoiceDraftStatus({ sending: 0, problem: null, unsaved: ['Tax rate'] });
  assert.deepEqual([typed.key, typed.short, typed.tone, typed.detail], ['invoice', 'Not saved', 'attention', 'Not saved yet: Tax rate.']);
  assert.equal(invoiceDraftStatus({ sending: 0, problem: 'Amount must be 1 cent or more.', unsaved: ['an amount'] }).detail, 'Amount must be 1 cent or more.');
  setStatusItem(invoiceDraftStatus({ sending: 0, problem: null, unsaved: [] }));
  setStatusItem(drawsStatus({ sending: 0, error: null }));
  setStatusItem({ key: 'estimate', name: 'Estimate', short: 'Saved', detail: 'Saved', tone: 'ok', state: 'synced' });
  assert.deepEqual(statusItems().map((one) => one.key), ['estimate', 'draws', 'invoice'], 'saved items keep their established order');
  for (const key of ['estimate', 'draws', 'invoice']) removeStatusItem(key);
});

test('Draws add rows take the footer until submitted or discarded, then the device queue takes over', () => {
  const options = { sending: 0, error: null };
  const checkNow = { label: 'Check now', run: () => {} };
  const device = { ...drawsStatus(options), state: 'local', short: 'Not sent', detail: 'One change on this device.', action: checkNow };
  const pending = drawsStatus({ ...options, pendingAdd: true, device });
  assert.equal(pending.short, 'Not saved');
  assert.match(pending.detail, /not been added yet.*One change on this device/);
  assert.equal(pending.action, checkNow);
  assert.equal(drawsStatus({ ...options, device }), device);

  let refreshed = false;
  const refusal = drawsStatus({
    ...options, pendingAdd: true, error: 'Amount exceeds the pool.',
    reloadLabel: 'Refresh from server', reload: () => { refreshed = true; },
  });
  assert.equal(refusal.short, 'Not saved');
  assert.equal(refusal.detail, 'Amount exceeds the pool.');
  assert.equal(refusal.action?.label, 'Refresh from server');
  refusal.action?.run();
  assert.equal(refreshed, true);
  assert.equal(drawsStatus(options).short, 'Saved');

  const refused = { ...device, state: 'refused', short: 'Refused', detail: 'The server refused this edit.', action: undefined };
  assert.equal(drawsStatus({ ...options, device: refused }), refused);
});

test('a missing job has a return link and the shell withholds its job navigation', async () => {
  const source = readFileSync(new URL('../ui/JobApp.tsx', import.meta.url), 'utf8');
  assert.match(source, /loadRefreshSettled \? 'This job was not found on this device or the server\.'/);
  assert.match(source, /loadRefreshSettled && <a className="button" href="#\/">Back to Jobs<\/a>/);
  assert.match(source, /showJobTabs=\{record !== null\}/);
  const { AppShell } = await load<typeof import('./AppShell.tsx')>('/src/shell/AppShell.tsx');
  const html = renderToStaticMarkup(createElement(AppShell, {
    route: { name: 'job', jobId: 'SYN-MISSING' },
    jobId: 'SYN-MISSING', stage: { hasEstimate: false, accepted: false },
    jobCount: 0, showJobTabs: false, title: 'Job', children: null,
  }));
  assert.doesNotMatch(html, /class="job-tabs"|view-job-identity/);
});
