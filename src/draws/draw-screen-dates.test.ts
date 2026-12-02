import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { displayDate } from '../ui/display-date.ts';

test('Draws formats approval and issued dates through the screen date function', () => {
  assert.equal(displayDate('2026-11-22'), '11/22/2026');
  for (const [file, expression] of [
    ['ApproveChangeOrderDialog.tsx', 'state.payload.approvedOn'],
    ['DrawSummary.tsx', 'draw.issue?.snapshot.issueDate'],
    ['ChangeOrderPane.tsx', 'order.approval?.approvedOn'],
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.ok(source.includes('displayDate(' + expression + ')'));
    assert.ok(!source.includes('{' + expression + '}'));
  }
});
