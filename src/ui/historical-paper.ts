import type { AcceptanceEntry, EstimateLockStatus } from '../draws/http-transport.ts';
import type { AcceptedPaperSelection } from '../shell/routes.ts';
import {
  readAcceptedProposalPaperByDigest, readKeptContractPaperByDigest,
  type ContractPaperPreviewFile, type EstimatePaperPreviewFile,
} from './preview-read.ts';

/**
 * Reading an earlier acceptance's kept papers. Every read names the acceptance's revision and exact packet digest, so
 * the host answers with that acceptance's frozen bytes or refuses. Nothing here renders a paper from current Settings,
 * falls back to another acceptance, or writes anything.
 */

export type HistoricalPaperKind = 'proposal' | 'contract';

export type HistoricalPaperState =
  | { kind: 'ready'; file: EstimatePaperPreviewFile | ContractPaperPreviewFile }
  | { kind: 'not_kept' | 'unverified' | 'unavailable' | 'unknown'; message: string };

const paperName = (kind: HistoricalPaperKind) => kind === 'proposal' ? 'proposal' : 'contract';

export const historicalMessage = {
  not_kept: (kind: HistoricalPaperKind) => `No kept ${paperName(kind)} PDF was saved for this acceptance.`,
  unverified: (kind: HistoricalPaperKind) => `The kept ${paperName(kind)} PDF for this acceptance could not be verified, so it is not shown.`,
  unavailable: () => 'Preview needs the local API.',
  unknown: () => 'This acceptance is not on record for this job.',
  invalidLink: () => 'This link to an earlier acceptance is incomplete or not valid, so no paper is shown.',
};

const unverifiedCodes = new Set([
  'paper_file_damaged', 'packet_digest_mismatch', 'proposal_damaged', 'proposal_mismatch', 'composed_document_invalid',
  'invalid_response', 'legacy_packet_unsupported',
]);

/** The acceptance named by the address, as the host lists it, or null when the job has no such acceptance. */
export function findAcceptance(lock: EstimateLockStatus | null, selection: AcceptedPaperSelection): AcceptanceEntry | null {
  return lock?.acceptances?.find((entry) =>
    entry.estimateRevision === selection.revision && entry.packetDigest === selection.packetDigest) ?? null;
}

/** Whether the selection is the acceptance the normal Preview shows. */
export function isCurrentAcceptance(lock: EstimateLockStatus | null, selection: AcceptedPaperSelection): boolean {
  return Boolean(lock?.locked && lock.acceptedRevision === selection.revision && lock.packet?.digest === selection.packetDigest);
}

/** The earlier acceptances a person can choose, newest first. The current acceptance is the default, not a choice. */
export function earlierAcceptances(lock: EstimateLockStatus | null): AcceptanceEntry[] {
  return (lock?.acceptances ?? [])
    .filter((entry) => !isCurrentAcceptance(lock, { revision: entry.estimateRevision, packetDigest: entry.packetDigest }))
    .reverse();
}

export const shortDigest = (digest: string) => digest.slice(0, 8);

export async function bytesMatchHash(file: { bytesBase64: string; sha256: string; byteLength: number }) {
  try {
    const bytes = Uint8Array.from(atob(file.bytesBase64), (char) => char.charCodeAt(0));
    if (bytes.length !== file.byteLength) return false;
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('') === file.sha256;
  } catch {
    return false;
  }
}

function refusal(kind: HistoricalPaperKind, code: string, message: string): HistoricalPaperState {
  if (code === 'paper_not_kept') return { kind: 'not_kept', message: historicalMessage.not_kept(kind) };
  if (unverifiedCodes.has(code)) return { kind: 'unverified', message: historicalMessage.unverified(kind) };
  if (code === 'server_unreachable') return { kind: 'unavailable', message: historicalMessage.unavailable() };
  return { kind: 'unavailable', message: message || historicalMessage.unavailable() };
}

/** Read one kept paper of an acceptance and verify that it is that acceptance's, kept, and byte-identical to its hash. */
export async function readHistoricalPaper(
  jobId: string,
  kind: HistoricalPaperKind,
  selection: AcceptedPaperSelection,
  fetcher?: typeof fetch,
): Promise<HistoricalPaperState> {
  const { revision, packetDigest } = selection;
  if (kind === 'proposal') {
    const answer = await readAcceptedProposalPaperByDigest(jobId, revision, packetDigest, fetcher);
    if (!answer.ok) return refusal(kind, answer.code, answer.message);
    const { file } = answer;
    const matches = file.revision === revision && file.packetDigest === packetDigest && file.accepted === true;
    return matches && await bytesMatchHash(file)
      ? { kind: 'ready', file }
      : { kind: 'unverified', message: historicalMessage.unverified(kind) };
  }
  const answer = await readKeptContractPaperByDigest(jobId, revision, packetDigest, fetcher);
  if (!answer.ok) return refusal(kind, answer.code, answer.message);
  const { file } = answer;
  // Kept only: the read above never composes or renders a draft. This is the guard if a draft ever came back anyway.
  if (file.kept !== true) return { kind: 'not_kept', message: historicalMessage.not_kept(kind) };
  const matches = file.revision === revision && file.packetDigest === packetDigest && file.accepted === true;
  return matches && await bytesMatchHash(file)
    ? { kind: 'ready', file }
    : { kind: 'unverified', message: historicalMessage.unverified(kind) };
}

/** A download name that tells two acceptances apart, including two of the same revision. The bytes are unchanged. */
export function historicalFileName(fileName: string, selection: AcceptedPaperSelection) {
  const suffix = `-revision-${selection.revision}-${shortDigest(selection.packetDigest)}`;
  return /\.pdf$/i.test(fileName) ? fileName.replace(/\.pdf$/i, `${suffix}.pdf`) : `${fileName}${suffix}`;
}

export const acceptanceTime = (at: string) => new Date(at).toLocaleString();

/** The text that names one acceptance, in the choice list and beside the paper. */
export function acceptanceLabel(entry: Pick<AcceptanceEntry, 'estimateRevision' | 'packetDigest' | 'acceptedAt'>) {
  return `Revision ${entry.estimateRevision} · ${acceptanceTime(entry.acceptedAt)} · ${shortDigest(entry.packetDigest)}`;
}

export type AcceptanceChoice = { value: string; label: string };

export const choiceValue = (selection: AcceptedPaperSelection) => `${selection.revision}:${selection.packetDigest}`;

/**
 * The choices for the acceptance list: the normal Preview first (value ''), then each earlier acceptance newest first,
 * then the selected acceptance when it is not one of those (the current one, or one this job does not list).
 * Empty when the job has no earlier acceptance and none is selected, so nothing is drawn.
 */
export function acceptanceChoices(lock: EstimateLockStatus | null, selected: AcceptedPaperSelection | null): AcceptanceChoice[] {
  const earlier = earlierAcceptances(lock);
  if (!lock || (!earlier.length && !selected)) return [];
  const choices: AcceptanceChoice[] = [{
    value: '',
    label: lock.locked ? `Current · revision ${lock.acceptedRevision ?? ''}`.trim() : 'Working copy',
  }];
  for (const entry of earlier) {
    choices.push({
      value: choiceValue({ revision: entry.estimateRevision, packetDigest: entry.packetDigest }),
      label: `Earlier · ${acceptanceLabel(entry)}`,
    });
  }
  if (selected && !choices.some((choice) => choice.value === choiceValue(selected))) {
    choices.push({
      value: choiceValue(selected),
      label: isCurrentAcceptance(lock, selected)
        ? `Current · revision ${selected.revision} · packet ${shortDigest(selected.packetDigest)}`
        : `Revision ${selected.revision} · ${shortDigest(selected.packetDigest)}`,
    });
  }
  return choices;
}
