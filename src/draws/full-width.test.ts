import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const css = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

test('the Draws stylesheet lifts the page cap for .draws-shell', () => {
  const draws = css('./draws.css');
  const rule = draws.match(/\.estimate-app\.draws-shell \{([^}]*)\}/);
  assert.ok(rule, '.draws-shell lifts the shared page cap');
  assert.match(rule[1] ?? '', /max-width:\s*none;/);
  assert.match(draws, /\.draws-screen \.draw-packet \{[^}]*max-width:\s*900px;/, 'the Draw packet keeps its paper width');
});

test('the Job page uses two columns from 900 px with full-width facts and files, and one column below that', () => {
  const job = css('../ui/job.css');
  const wide = job.slice(job.indexOf('@media (min-width: 900px)'));
  assert.ok(wide.startsWith('@media (min-width: 900px)'), 'the wide Job page rules sit in one query');
  const block = wide.slice(0, wide.indexOf('@media', 1) === -1 ? undefined : wide.indexOf('@media', 1));
  assert.match(job, /\.estimate-app:has\(> \.job-page\), \.form-page\.job-page \{[^}]*max-width:\s*none;/);
  assert.match(block, /\.form-page\.job-page \{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(block, /\.job-facts, \.job-documents \{[^}]*grid-column:\s*1 \/ -1;/);
  assert.match(job, /\.form-page\.job-page \{[^}]*gap:\s*var\(--base-size-24\) var\(--base-size-32\);/);
  assert.match(job, /\.form-page\.job-page > section \+ section \{[^}]*margin-top:\s*0;/);
  assert.match(job, /\.job-page \.form-input \{[^}]*max-width:\s*560px;/);
  assert.doesNotMatch(job.slice(0, job.indexOf('@media (min-width: 900px)')), /\.job-page \{[^}]*grid-template-columns:/, 'below 900 px the Job page stays one column');
});
