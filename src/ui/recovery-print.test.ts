import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('print CSS hides the conflict and tab-notice recovery panel', () => {
  const css = readFileSync(new URL('./estimate.css', import.meta.url), 'utf8');
  const app = readFileSync(new URL('./JobApp.tsx', import.meta.url), 'utf8');
  const screen = readFileSync(new URL('./EstimateScreen.tsx', import.meta.url), 'utf8');
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  assert.match(app, /<section className="recovery-strip no-print recovery-panel"/);
  const printBlock = css.slice(css.indexOf('@media print'));
  assert.match(printBlock, /\.no-print/);
  assert.match(printBlock, /\.recovery-panel/);
  assert.match(printBlock, /display:\s*none/);
  assert.match(screen, /Rounded to nearest cent/);
  assert.equal(screen.split('Rounded to nearest cent').length, 2);
  assert.doesNotMatch(screen, /current synthetic default/);
  assert.match(readme, /half-up to the nearest cent/);
  assert.match(readme, /current synthetic default/);
});
