export const SHELL_LAYOUT_KEY = 'projects.shell.v1';
export const SIDEBAR_DEFAULT = 192;
export const SIDEBAR_MIN = 176;
export const SIDEBAR_MAX = 400;
export const SIDEBAR_RAIL = 40;
export const HELPER_MIN = 240;
const HELPER_MAX = 720;
const SHEET_ROOM = 640;
const SHEET_DOCK_MIN = 1100;
const SHEET_GUTTERS = 34; // two 16 px page gutters and the grid's two 1 px borders
const OVERLAY_MAX = 420;
const ARROW_STEP = 16;

type Panel = 'sidebar' | 'helper';
export type ShellLayout = { sidebarWidth: number; collapsed: boolean; helperWidth: number | null };
export const DEFAULT_SHELL_LAYOUT: ShellLayout = { sidebarWidth: SIDEBAR_DEFAULT, collapsed: false, helperWidth: null };
type StorageAccess = () => Pick<Storage, 'getItem' | 'setItem'>;

function clamp(width: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(width)));
}

export function sidebarWidth(layout: ShellLayout): number {
  return layout.collapsed ? SIDEBAR_RAIL : layout.sidebarWidth;
}

export function helperDefault(viewport: number): number {
  return viewport >= 1440 ? 320 : 288;
}

export function helperMax(viewport: number, sidebar: number): number {
  if (viewport < 1200) return OVERLAY_MAX;
  // At the widest sidebar setting near 1200 px, keep the helper usable even if 640 px cannot be reserved.
  return clamp(viewport - sidebar - SHEET_ROOM, HELPER_MIN, HELPER_MAX);
}

export function helperWidth(layout: ShellLayout, viewport: number, sidebar = sidebarWidth(layout)): number {
  const width = helperDefault(viewport);
  if (viewport < 1000) return width;
  return clamp(layout.helperWidth ?? width, HELPER_MIN, helperMax(viewport, sidebar));
}

export function helperBeside(viewport: number, frameWidth: number, sidebar: number, helper: number, scrollGutter: number): boolean {
  return viewport >= 1200 && frameWidth - sidebar - helper - SHEET_GUTTERS - scrollGutter >= SHEET_DOCK_MIN;
}

export function loadShellLayout(storage: StorageAccess): ShellLayout {
  try {
    const saved = JSON.parse(storage().getItem(SHELL_LAYOUT_KEY) ?? 'null');
    if (!saved || typeof saved !== 'object') return DEFAULT_SHELL_LAYOUT;
    return {
      sidebarWidth: Number.isFinite(saved.sidebarWidth) ? clamp(saved.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX) : SIDEBAR_DEFAULT,
      collapsed: saved.collapsed === true,
      helperWidth: Number.isFinite(saved.helperWidth) ? clamp(saved.helperWidth, HELPER_MIN, HELPER_MAX) : null,
    };
  } catch {
    return DEFAULT_SHELL_LAYOUT;
  }
}

export function saveShellLayout(storage: StorageAccess, layout: ShellLayout): void {
  try {
    storage().setItem(SHELL_LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // Storage can be unavailable. The shell still keeps its state for this session.
  }
}

export function resetPanel(layout: ShellLayout, panel: Panel): ShellLayout {
  return panel === 'sidebar'
    ? { ...layout, sidebarWidth: SIDEBAR_DEFAULT, collapsed: false }
    : { ...layout, helperWidth: null };
}

export function movePanel(layout: ShellLayout, panel: Panel, delta: number, viewport: number, released = true): ShellLayout {
  if (delta === 0) return layout;
  if (panel === 'helper') {
    const width = helperWidth(layout, viewport);
    const next = clamp(width - delta, HELPER_MIN, helperMax(viewport, sidebarWidth(layout)));
    return next === width ? layout : { ...layout, helperWidth: next };
  }
  if (layout.collapsed) return delta > 0 ? { ...layout, collapsed: false } : layout;
  const target = layout.sidebarWidth + delta;
  if (released && target < SIDEBAR_MIN) return { ...layout, collapsed: true };
  return { ...layout, sidebarWidth: clamp(target, SIDEBAR_MIN, SIDEBAR_MAX) };
}

export function resizeArrow(key: string): number {
  if (key === 'ArrowLeft') return -ARROW_STEP;
  return key === 'ArrowRight' ? ARROW_STEP : 0;
}

export function writePanelWidths(frame: HTMLElement, layout: ShellLayout, viewport: number, content: HTMLElement | null): void {
  const sidebar = sidebarWidth(layout);
  const helper = helperWidth(layout, viewport, sidebar);
  const gutter = content ? content.offsetWidth - content.clientWidth : 0;
  frame.style.setProperty('--sidebar-panel-width', `${sidebar}px`);
  frame.style.setProperty('--helper-panel-width', `${helper}px`);
  const placement = helperBeside(viewport, frame.clientWidth, sidebar, helper, gutter) ? 'beside' : 'over';
  if (frame.dataset.helperPlacement !== placement) frame.dataset.helperPlacement = placement;
}

/** Keep the gesture over the page, including over frames and other controls. */
export function dragPanel(event: PointerEvent, handle: HTMLElement, preview: (delta: number) => void, finish: (delta: number) => void): () => void {
  const overlay = document.createElement('div');
  overlay.className = 'shell-resize-overlay';
  document.body.append(overlay);
  handle.setPointerCapture(event.pointerId);
  handle.dataset.dragging = '';
  let delta = 0;
  const move = (next: PointerEvent) => {
    if (next.pointerId !== event.pointerId) return;
    delta = next.clientX - event.clientX;
    preview(delta);
  };
  const clean = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', release);
    window.removeEventListener('pointercancel', release);
    window.removeEventListener('blur', stop);
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    delete handle.dataset.dragging;
    overlay.remove();
  };
  const stop = () => {
    clean();
    finish(delta);
  };
  const release = (next: PointerEvent) => {
    if (next.pointerId === event.pointerId) stop();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  window.addEventListener('blur', stop);
  return clean;
}
