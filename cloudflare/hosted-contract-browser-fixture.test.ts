import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostedContractBrowserFixture } from '../checks/hosted-contract-browser-fixture.ts';
import { hashBytes } from '../server/job-store-types.ts';

// The assembled browser check (checks/prove-inline-contract-viewer.mjs) serves this workspace to the real app.
// Keep its seam honest: the signed owner gets a verified, draft-marked working PDF and nothing else is reachable.
test('the synthetic hosted workspace behind the inline viewer check returns a verified working PDF to its signed owner', async () => {
  const fixture = await createHostedContractBrowserFixture();
  const call = (operation: string, input: Record<string, unknown>) => fixture.fetchApi(new Request(
    `https://synthetic.test/api/operations/${operation}`,
    { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://synthetic.test' }, body: JSON.stringify({ input, actor: { kind: 'person' } }) },
  ));

  const answer = await call('paper.contract', fixture.previewRequest);
  assert.equal(answer.status, 200);
  const { result } = await answer.json() as { result: {
    workingOnly: boolean; keepEligible: boolean; kept: boolean; renderedPageCount: number;
    paper: { bytesBase64: string; sha256: string; byteLength: number; fileName: string; mediaType: string };
  } };
  assert.deepEqual([result.workingOnly, result.keepEligible, result.kept], [true, false, false]);
  assert.equal(result.paper.mediaType, 'application/pdf');
  assert.match(result.paper.fileName, /-draft[.]pdf$/);
  const bytes = Buffer.from(result.paper.bytesBase64, 'base64');
  assert.equal(bytes.length, result.paper.byteLength);
  assert.equal(hashBytes(bytes), result.paper.sha256);
  assert.ok(bytes.includes('DRAFT WORKING PREVIEW - NOT FOR KEEP OR SIGNING'));

  // The harness signs for the browser, and a repeat of the same request returns the same bytes.
  assert.equal((await fixture.fetchApi(new Request('https://synthetic.test/api/auth/session'))).status, 200);
  const repeat = await (await call('paper.contract', fixture.previewRequest)).json() as { result: { paper: { sha256: string } } };
  assert.equal(repeat.result.paper.sha256, result.paper.sha256);
});
