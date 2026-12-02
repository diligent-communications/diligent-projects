import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('estimate lock states use the header facts and keep accepted price cells read-only', () => {
  const src = readFileSync(new URL('EstimateScreen.tsx', import.meta.url), 'utf8');
  assert.ok(src.includes('locked ? <a href="#/settings/estimates">Accepted, locked</a>'));
  assert.ok(src.includes('previouslyAccepted ? <span>Unlocked</span> : null'));
  assert.ok(src.includes('amountLocked ? money(line.unitCostCents) : editField'));
  assert.ok(src.includes("amountLocked ? ['item'] : ['item', 'quantity'"));
});
