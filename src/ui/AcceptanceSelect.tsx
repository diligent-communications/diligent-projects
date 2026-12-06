import type { EstimateLockStatus } from '../draws/http-transport';
import { acceptedPaperHref, jobHref, type AcceptedPaperSelection } from '../shell/routes';
import { acceptanceChoices, choiceValue } from './historical-paper';

/**
 * Chooses which acceptance's kept papers Preview shows. The first choice is the normal Preview; the others open an
 * earlier acceptance read-only. A choice only changes the address, so Back returns to where the person was.
 * Nothing is drawn while the job has no earlier acceptance and none is selected.
 */
export function AcceptanceSelect({ jobId, lock, selected }: {
  jobId: string;
  lock: EstimateLockStatus | null;
  selected: AcceptedPaperSelection | null;
}) {
  const choices = acceptanceChoices(lock, selected);
  if (!choices.length) return null;
  return (
    <select className="button" aria-label="Acceptance" value={selected ? choiceValue(selected) : ''}
      onChange={(event) => {
        const next = event.target.value;
        if (!next) {
          window.location.hash = jobHref(jobId, 'preview');
          return;
        }
        const [revision, packetDigest] = next.split(':');
        window.location.hash = acceptedPaperHref(jobId, { revision: Number(revision), packetDigest: packetDigest ?? '' });
      }}>
      {choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
    </select>
  );
}
