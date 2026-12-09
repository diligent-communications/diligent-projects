import assert from 'node:assert/strict';
import test from 'node:test';
import { contractTemplateDraftReview, createContractTemplateDraftEntry } from './contract-template-draft.ts';
import { hostedTemplateSelectionKey, readContractTemplates } from './contract-transport.ts';

function answering(result: unknown): typeof fetch {
  return (async () => Response.json({ ok: true, operation: 'documents.template_status', result })) as typeof fetch;
}

const view = { templateId: 'invented-template', title: 'invented-template', state: 'verified', version: 3,
  templateByteLength: 1, bodyParagraphs: 1, tables: 0, places: 1, verificationScope: 'installed_pin' };

test('hosted template selection is keyed by custody version, needs no digest, and invalidates drafts on a new version', async () => {
  const hosted = await readContractTemplates(answering({ revision: 4, templates: [view], previewTemplates: [view] }), true);
  assert.equal(hosted.ok, true);
  assert.ok(hosted.ok);
  assert.equal(hosted.value[0]!.pinDigest, hostedTemplateSelectionKey('invented-template', 3));
  assert.doesNotMatch(hosted.value[0]!.pinDigest, /[0-9a-f]{64}/);

  const missingVersion = await readContractTemplates(answering({ revision: 4, templates: [], previewTemplates: [{ ...view, version: undefined }] }), true);
  assert.equal(missingVersion.ok, false, 'a hosted selection without a custody version is refused');

  // Local listener semantics are unchanged: its own pin digest is kept as reported.
  const local = await readContractTemplates(answering({ templates: [{ ...view, pinDigest: 'a'.repeat(64) }] }));
  assert.ok(local.ok);
  assert.equal(local.value[0]!.pinDigest, 'a'.repeat(64));

  const entry = createContractTemplateDraftEntry({
    templateId: 'invented-template', acceptanceKey: 'acceptance-1', estimateRevision: 1, packetDigest: 'b'.repeat(64),
    pinDigest: hostedTemplateSelectionKey('invented-template', 3),
  });
  const review = (version: number) => contractTemplateDraftReview({
    entry, currentAcceptanceKey: 'acceptance-1', currentRevision: 1, hasActiveRenderedPdf: false,
    activeTemplate: { ...hosted.value[0]!, pinDigest: hostedTemplateSelectionKey('invented-template', version) },
  });
  assert.equal(review(3), null);
  assert.equal(review(4)?.kind, 'template_changed');
});
