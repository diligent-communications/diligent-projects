import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Estimate header identity gives width to its four amounts and two rates', () => {
  const css = readFileSync(new URL('job.css', import.meta.url), 'utf8');
  assert.match(css, /\.view-job-heading \{\s*flex: 0 1 auto/);
  assert.match(css, /\.view-job-identity > :first-child \{[^}]*text-overflow: ellipsis/);
  assert.match(css, /\.view-meta \{\s*flex: 0 0 auto/);
  const src = readFileSync(new URL('EstimateScreen.tsx', import.meta.url), 'utf8');
  for (const label of ['Cost', 'After markup', 'Tax', 'Total', 'Default markup', 'Tax rate']) assert.ok(src.includes(label));
});
