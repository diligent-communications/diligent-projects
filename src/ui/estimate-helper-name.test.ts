import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

test('Estimate helper puts names in fields and preserves a wrapping proposal title', () => {
  const source = readFileSync(new URL('EstimateScreen.tsx', import.meta.url), 'utf8');
  assert.ok(source.includes("paneLine ? 'Line' : paneItem ? 'Item' : paneCategory ? 'Category'"));
  assert.ok(source.includes("paneProposal.row.text : 'Plans'"));
  assert.ok(source.includes('estimate-helper-name-text" aria-hidden="true">{field?.text ?? saved}'));
  const css = readFileSync(new URL('job.css', import.meta.url), 'utf8');
  assert.match(css, /\.estimate-helper-name-text \{[^}]*overflow-wrap: anywhere/);
  assert.match(css, /\.helper-head h2:has\(\.estimate-helper-title\) \{[^}]*line-clamp: 2/);
});
