import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SHELL_LAYOUT, SHELL_LAYOUT_KEY, helperBeside, helperMax, helperWidth, loadShellLayout, movePanel, resetPanel, resizeArrow, saveShellLayout, sidebarWidth } from './resize.ts';

test('sidebar follows the drag within its limits, snaps only on release, and restores its last width', () => {
  const start = DEFAULT_SHELL_LAYOUT;
  assert.equal(sidebarWidth(start), 192);
  const wide = movePanel(start, 'sidebar', 500, 1440);
  assert.equal(sidebarWidth(wide), 400);
  const preview = movePanel(wide, 'sidebar', -500, 1440, false);
  assert.equal(sidebarWidth(preview), 176);
  assert.equal(preview.collapsed, false);
  const rail = movePanel(wide, 'sidebar', -500, 1440);
  assert.equal(sidebarWidth(rail), 40);
  assert.equal(rail.sidebarWidth, 400);
  assert.equal(movePanel(rail, 'sidebar', -16, 1440), rail);
  assert.equal(movePanel(rail, 'sidebar', 0, 1440), rail);
  assert.deepEqual(movePanel(rail, 'sidebar', 16, 1440), wide);
  assert.deepEqual(resetPanel(rail, 'sidebar'), start);
});

test('helper protects the sheet room, respects device breakpoints and resets to the viewport default', () => {
  const start = DEFAULT_SHELL_LAYOUT;
  assert.equal(helperWidth(start, 1280), 288);
  assert.equal(helperWidth(start, 1439), 288);
  assert.equal(helperWidth(start, 1440), 320);
  assert.equal(helperMax(1440, 192), 608);
  assert.equal(helperMax(1920, 192), 720);
  assert.equal(helperMax(1200, 400), 240);
  const wide = movePanel(start, 'helper', -500, 1920);
  assert.equal(helperWidth(wide, 1920), 720);
  assert.equal(helperWidth(wide, 1440), 608);
  assert.equal(helperWidth(wide, 1440, 40), 720);
  assert.equal(helperWidth(wide, 1100), 420);
  assert.equal(helperWidth(wide, 999), 288);
  assert.equal(helperWidth(wide, 1920), 720, 'the narrower viewport does not replace the remembered width');
  assert.equal(helperWidth(movePanel(start, 'helper', 500, 1440), 1440), 240);
  assert.deepEqual(resetPanel(wide, 'helper'), start);
});

test('separator keys move the edge 16 pixels in the indicated direction', () => {
  const start = DEFAULT_SHELL_LAYOUT;
  const left = resizeArrow('ArrowLeft');
  const right = resizeArrow('ArrowRight');
  assert.equal(resizeArrow('Enter'), 0);
  const minimum = movePanel(start, 'sidebar', left, 1440);
  assert.equal(sidebarWidth(minimum), 176);
  assert.equal(sidebarWidth(movePanel(minimum, 'sidebar', left, 1440)), 40);
  assert.equal(sidebarWidth(movePanel(start, 'sidebar', right, 1440)), 208);
  assert.equal(helperWidth(movePanel(start, 'helper', left, 1440), 1440), 336);
  assert.equal(helperWidth(movePanel(start, 'helper', right, 1440), 1440), 304);
});

test('the helper needs 1,100 px of sheet, including its gutters, and follows the sidebar and handle', () => {
  assert.equal(helperBeside(1661, 1661, 192, 320, 15), true);
  assert.equal(helperBeside(1661, 1660, 192, 320, 15), false);
  assert.equal(helperBeside(1199, 2000, 40, 240, 0), false);
  assert.equal(helperBeside(1520, 1520, 192, 320, 15), false);
  assert.equal(helperBeside(1520, 1520, 40, 320, 15), true);
  assert.equal(helperBeside(1440, 1440, 40, 320, 15), false);
  assert.equal(helperBeside(1440, 1440, 40, 240, 15), true);
});

test('one device key remembers the rail and clamps invalid widths without depending on storage access', () => {
  const memory = new Map<string, string>();
  const storage = () => ({ getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => { memory.set(key, value); } });
  const layout = { sidebarWidth: 250, collapsed: true, helperWidth: 518 };
  saveShellLayout(storage, layout);
  assert.deepEqual([...memory.keys()], [SHELL_LAYOUT_KEY]);
  assert.deepEqual(loadShellLayout(storage), layout);
  memory.set(SHELL_LAYOUT_KEY, JSON.stringify({ sidebarWidth: -4, collapsed: 'true', helperWidth: 900 }));
  assert.deepEqual(loadShellLayout(storage), { sidebarWidth: 176, collapsed: false, helperWidth: 720 });
  memory.set(SHELL_LAYOUT_KEY, JSON.stringify({ sidebarWidth: 200.8, collapsed: true, helperWidth: 10 }));
  assert.deepEqual(loadShellLayout(storage), { sidebarWidth: 201, collapsed: true, helperWidth: 240 });
  memory.set(SHELL_LAYOUT_KEY, '{');
  assert.deepEqual(loadShellLayout(storage), DEFAULT_SHELL_LAYOUT);
  const denied = () => { throw new Error('Storage unavailable'); };
  assert.deepEqual(loadShellLayout(denied), DEFAULT_SHELL_LAYOUT);
  assert.doesNotThrow(() => saveShellLayout(denied, layout));
});
