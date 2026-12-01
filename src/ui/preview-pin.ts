/**
 * What opening the Preview tab does with the job record on screen. Pure, so the order can be tested without a browser.
 *
 * The page reads the local API once when it loads. Until that read has settled (refreshed, current, skipped or
 * failed), the record on screen may be older than the saved revision, such as after an agent's write, and pinning it
 * would also displace the read. So the visit waits for it, then pins the current saved revision once.
 */
import { canonicalJson, type LocalRecord } from '../jobs/revision.ts';
import { canPinPreview } from '../jobs/packet.ts';

/** wait: not yet. pin: pin the current saved revision. shown: the pin already holds it. */
export type PreviewPinStep = 'wait' | 'pin' | 'shown';

export function previewPinStep(record: LocalRecord, unsavedEdit: boolean, loadRefreshSettled: boolean): PreviewPinStep {
  if (!loadRefreshSettled || !canPinPreview(record, unsavedEdit)) return 'wait';
  const pinned = record.pinnedPreview;
  if (pinned && pinned.revision === record.baseRevision && canonicalJson(pinned.snapshot) === canonicalJson(record.snapshot)) return 'shown';
  return 'pin';
}
