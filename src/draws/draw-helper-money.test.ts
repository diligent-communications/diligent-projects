import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { formatMoney, parseMoney } from './model.ts';

test('the Draw helper formats saved money and retains the original edit and parse path', () => {
  assert.equal(formatMoney(15_900_000), '$159,000.00');
  assert.equal(parseMoney('159000'), 15_900_000);
  const source = readFileSync(new URL('DrawHelperPanel.tsx', import.meta.url), 'utf8');
  assert.match(source, /useDraftField\(draftKey, moneyText\(value\)/);
  assert.match(source, /focused \|\| field.state \|\| field.error \|\| value == null \? field.text : formatMoney\(value\)/);
});
