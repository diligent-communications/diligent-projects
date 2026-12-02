import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

test('sheet-only quiet states retain accessible names and other status words', () => {
  const estimate = readFileSync(new URL('../ui/EstimateScreen.tsx', import.meta.url), 'utf8');
  const draws = readFileSync(new URL('DrawsSheet.tsx', import.meta.url), 'utf8');
  assert.ok(estimate.includes('quiet ? "visually-hidden" : "helper-word"}>Calculated'));
  assert.ok(estimate.includes("row.helperLabel === 'Calculated' ? 'visually-hidden'"));
  assert.ok(draws.includes('className="visually-hidden">Not figured'));
  assert.ok(draws.includes('className="visually-hidden">Not billed on Draw'));
  assert.ok(draws.includes(': <StatusWord row={line} />'));
  assert.ok(draws.includes('totals.amounts[drawId] ?? 0'));
});
