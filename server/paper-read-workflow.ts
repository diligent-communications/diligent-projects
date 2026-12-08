/**
 * Shared `paper.estimate` and `paper.draw` catalog operations decoupled from `node:fs`.
 * Used by both local Node (`server/paper-operations.ts`) and Cloudflare Workers (`cloudflare/hosted-operations.ts`)
 * over concrete runtime ports so schemas, refusal codes, kept-proposal custody, and PDF bytes stay identical.
 */
import type { Business } from '../src/billing/model.ts';
import { drawPaper, drawPaperFileName, drawPaperIdentity, drawPaperTextMode } from '../src/documents/draw-paper.ts';
import type { DrawPaperFile, PaperFile, PaperLogo } from '../src/documents/paper.ts';
import {
  proposalAllowanceDisclosureFromWording,
  proposalAllowanceDisclosurePaperId,
  proposalPaper,
  proposalPaperFileName,
  proposalPaperIdentity,
  type ProposalPaperDocument,
} from '../src/documents/proposal-paper.ts';
import { isBillingHeld, messageForCode, type AcceptedEstimatePacket, type Draw } from '../src/draws/model.ts';
import { buildDraftPacketPreview } from '../src/draws/packet.ts';
import { estimatePacketDigest, type Packet } from '../src/jobs/packet.ts';
import { idPattern, jobIdField, OperationFailure, readJobOrThrow, type OperationContext, type OperationDefinition } from './catalog.ts';
import { estimateLockState } from './estimate-lock-core.ts';
import type { JobStore } from './job-store-types.ts';
import { renderDrawPaperFile, renderProposalPaperFile } from './paper-render.ts';
import {
  readAcceptedEstimatePacket,
  type AcceptedProposalPaperRecord,
  type DrawsRecord,
  type DrawsStorePort,
  type KeptProposalPaperPort,
  type PaperFontPort,
  type PaperProfilePort,
  type WordingDatabaseView,
} from './runtime-ports.ts';

export type PaperSource = {
  kind: 'estimate' | 'invoice' | 'draw';
  status: 'working' | 'frozen' | 'void';
  jobId?: string;
  drawId?: string;
  invoiceId?: string;
  revision?: number;
  digest?: string;
};

const sourced = <T extends object>(file: T, source: PaperSource): T & { source: PaperSource } => ({ ...file, source });

const acceptedSource = (jobId: string, entry: AcceptedEstimatePacket): PaperSource => ({
  kind: 'estimate',
  status: 'frozen',
  jobId,
  revision: entry.estimateRevision,
  digest: entry.packet.digest,
});

/**
 * Select the exact accepted packet for an explicit packet digest, newest first, optionally pinned to its estimate
 * revision, and verify its fingerprint.
 */
export function acceptedPacketByDigest(
  book: { jobId: string; acceptedPackets?: AcceptedEstimatePacket[] },
  jobId: string,
  packetDigest: string,
  revision: number | undefined,
  paper: 'proposal' | 'contract',
): AcceptedEstimatePacket {
  const matched = book.acceptedPackets?.slice().reverse().find((item) =>
    item.packet?.digest === packetDigest
    && (revision === undefined || item.estimateRevision === revision),
  ) ?? null;
  if (!matched) {
    throw new OperationFailure('paper_not_kept', `No accepted estimate packet with that digest has a kept ${paper} PDF.`, {
      jobId,
      ...(revision !== undefined ? { revision } : {}),
      packetDigest,
    });
  }
  if (
    matched.packet.jobId !== book.jobId
    || matched.packet.revision !== matched.estimateRevision
    || matched.packet.digest !== estimatePacketDigest(matched.packet)
  ) {
    throw new OperationFailure('packet_digest_mismatch', 'The accepted packet no longer matches its fingerprint.', {
      revision: matched.estimateRevision,
    });
  }
  return matched;
}

export type ResolvedPreviewRead =
  | {
      jobId: string;
      revision: number;
      working: boolean;
      accepted: boolean;
      currentAcceptance: boolean;
      frozen: true;
      acceptedEntry: AcceptedEstimatePacket;
      packet: AcceptedEstimatePacket['packet'];
    }
  | {
      jobId: string;
      revision: number;
      working: boolean;
      accepted: boolean;
      currentAcceptance: boolean;
      frozen: false;
      packet: Packet;
    };

export type PaperEstimatePorts = {
  drawsFor: (store: JobStore) => DrawsStorePort;
  keptProposals: KeptProposalPaperPort;
  paperProfile: PaperProfilePort;
  /** Read-only wording lookup used to attach versioned `proposal.allowance_disclosure` without writing `wording.json`. */
  readWording: (store: JobStore, at: string) => WordingDatabaseView;
  fonts: () => PaperFontPort;
  resolvePreviewRead: (
    context: OperationContext,
    input: Record<string, unknown>,
    options: { includeExplicitCurrentWorkingDatedSchedule?: boolean },
  ) => ResolvedPreviewRead;
};

/** Build a working Condensed proposal document using one shared allowance disclosure calculation. */
export function buildWorkingProposalPaper(
  packet: Packet,
  business: Business,
  logo: PaperLogo | undefined,
  date: string,
  wording?: WordingDatabaseView,
): ProposalPaperDocument {
  const allowanceWording = packet.allowances?.length
    ? wording?.papers[proposalAllowanceDisclosurePaperId]
    : undefined;
  const allowanceDisclosure = proposalAllowanceDisclosureFromWording(allowanceWording);
  return proposalPaper({
    packet,
    business,
    logo,
    date,
    mode: 'working',
    ...(allowanceDisclosure ? { allowanceDisclosure } : {}),
  });
}

/** Shared `paper.estimate` operation: reads kept accepted Proposal PDFs or renders working Condensed proposals. */
export function createPaperEstimateOperation(ports: PaperEstimatePorts): OperationDefinition {
  return {
    name: 'paper.estimate',
    tool: 'paper_estimate',
    title: 'Read a proposal PDF',
    description: 'Return the kept Condensed proposal PDF for an accepted estimate revision or render a working Condensed proposal PDF from a saved working revision and current Settings. Default unlocked reads and explicit reads of the current unlocked, unaccepted revision include the live dated Schedule; older working revisions omit live Schedule dates, and earlier acceptances without a kept proposal PDF return paper_not_kept. Pass packetDigest to read the exact kept proposal of one acceptance, including a superseded same-revision reacceptance; an unknown or mismatched digest returns paper_not_kept and never falls back to another acceptance or a working render. Add readOnly: true with packetDigest for a read that writes nothing: a proposal still waiting for its publication is read from its verified stage, and the next ordinary read or startup finishes it.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'job',
    app: 'Preview → Proposal → Download PDF',
    appRoutes: [],
    input: {
      properties: {
        jobId: jobIdField,
        revision: { type: 'integer', minimum: 1, description: 'Saved revision to read. Defaults to the accepted revision while locked or the latest saved working revision while unlocked; passing the current unlocked, unaccepted revision matches the default working read. With packetDigest, the selected acceptance must be of this revision.' },
        packetDigest: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Optional accepted estimate packet SHA-256 digest to select the exact kept proposal of one acceptance, including when the same estimate revision was reaccepted with a different packet.' },
        preview: { type: 'boolean', description: 'Include the Condensed proposal layout source and revision metadata for the app preview.' },
        readOnly: { type: 'boolean', description: 'Only with packetDigest: read the exact kept proposal without finishing a pending publication. A proposal still staged is read from its verified stage and nothing is promoted or rewritten. The app uses this for an earlier-acceptance selection.' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    run(context, input): PaperFile & {
      preview?: ProposalPaperDocument;
      revision?: number;
      packetDigest?: string;
      accepted?: boolean;
      currentAcceptance?: boolean;
    } {
      const { preview, packetDigest: requestedDigest, revision: requestedRevision, readOnly } = input as {
        jobId: string;
        revision?: number;
        packetDigest?: string;
        preview?: boolean;
        readOnly?: boolean;
      };
      if (readOnly && requestedDigest === undefined) {
        throw new OperationFailure('invalid_input', 'readOnly needs packetDigest.', { field: 'readOnly' });
      }
      const draws = ports.drawsFor(context.store);
      const readKept = (jobId: string, entry: AcceptedProposalPaperRecord | null, revision: number, details: Record<string, unknown> = {}) => {
        let kept = entry?.proposalPaper ?? null;
        if (entry && ports.keptProposals.finishProposal) {
          kept = ports.keptProposals.finishProposal(draws, jobId, entry);
        } else if (entry && !entry.proposalPaper && entry.proposalLayout) {
          throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF reference is missing.', {
            jobId,
            revision: entry.estimateRevision,
          });
        }
        if (!kept) {
          throw new OperationFailure('paper_not_kept', 'This accepted estimate has no kept proposal PDF.', { jobId, revision, ...details });
        }
        const read = ports.keptProposals.readProposal(context.store, kept, { readOnly: false });
        return { file: read.file, keptPreview: read.preview };
      };

      if (requestedDigest !== undefined) {
        const jobId = input.jobId as string;
        const job = readJobOrThrow(context.store, jobId);
        const record = draws.read(jobId);
        if (!record) {
          throw new OperationFailure('estimate_not_accepted', 'Accept the estimate before reading a kept proposal PDF.', { jobId });
        }
        const entry = acceptedPacketByDigest(record.book, jobId, requestedDigest, requestedRevision, 'proposal');
        let keptRead: { file: PaperFile; keptPreview: ProposalPaperDocument };
        if (readOnly) {
          if (!entry.proposalPaper && !entry.proposalLayout) {
            throw new OperationFailure('paper_not_kept', 'This accepted estimate has no kept proposal PDF.', {
              jobId,
              revision: entry.estimateRevision,
              packetDigest: requestedDigest,
            });
          }
          if (!entry.proposalPaper) {
            throw new OperationFailure('paper_file_damaged', 'The kept proposal PDF reference is missing.', {
              jobId,
              revision: entry.estimateRevision,
            });
          }
          const stagedOrKept = ports.keptProposals.readProposal(context.store, entry.proposalPaper, { readOnly: true });
          keptRead = { file: stagedOrKept.file, keptPreview: stagedOrKept.preview };
        } else {
          keptRead = readKept(jobId, entry, entry.estimateRevision, { packetDigest: requestedDigest });
        }
        const file = sourced(keptRead.file, acceptedSource(jobId, entry));
        const keptPreview = keptRead.keptPreview;
        if (!preview) return file;
        const lock = estimateLockState(context.store, record, job);
        const latestCurrent = lock.locked && lock.acceptedRevision !== null
          ? readAcceptedEstimatePacket(record.book, lock.acceptedRevision)
          : null;
        return {
          ...file,
          preview: keptPreview,
          revision: entry.estimateRevision,
          packetDigest: entry.packet.digest,
          accepted: true,
          currentAcceptance: lock.locked
            && lock.acceptedRevision === entry.estimateRevision
            && latestCurrent?.packet.digest === entry.packet.digest,
        };
      }

      const resolved = ports.resolvePreviewRead(context, input, { includeExplicitCurrentWorkingDatedSchedule: true });
      if (resolved.frozen || resolved.currentAcceptance || (!resolved.working && resolved.accepted)) {
        const acceptedEntry = resolved.frozen ? resolved.acceptedEntry : null;
        const kept = readKept(resolved.jobId, acceptedEntry, resolved.revision);
        const file = sourced(kept.file, acceptedSource(resolved.jobId, acceptedEntry!));
        const keptPreview = kept.keptPreview;
        return preview
          ? {
              ...file,
              preview: keptPreview,
              revision: resolved.revision,
              accepted: true,
              currentAcceptance: resolved.currentAcceptance,
            }
          : file;
      }

      const { business, logo } = ports.paperProfile(context.store);
      const wording = resolved.packet.allowances?.length
        ? ports.readWording(context.store, context.now())
        : undefined;
      const paper = buildWorkingProposalPaper(resolved.packet, business, logo, context.today(), wording);
      const file = sourced(
        renderProposalPaperFile(paper, proposalPaperFileName(resolved.jobId, paper.preliminary), proposalPaperIdentity(paper), ports.fonts()),
        { kind: 'estimate', status: 'working', jobId: resolved.jobId, revision: resolved.revision },
      );
      return preview
        ? {
            ...file,
            preview: paper,
            revision: resolved.revision,
            accepted: resolved.working ? false : resolved.accepted,
            currentAcceptance: resolved.currentAcceptance,
          }
        : file;
    },
  };
}

export type PaperDrawPorts = {
  drawsFor: (store: JobStore) => Pick<DrawsStorePort, 'read'>;
  paperProfile: PaperProfilePort;
  readWording: (store: JobStore, at: string) => WordingDatabaseView;
  fonts: () => PaperFontPort;
  readIssuedDrawPaper?: (
    context: OperationContext,
    record: DrawsRecord,
    draw: Draw | undefined,
    jobId: string,
    drawId: string,
    invoiceId: string | undefined,
    preview: boolean | undefined,
  ) => DrawPaperFile;
};

/** Shared `paper.draw` operation: renders working draft Draw packets (refusing held books) or reads kept issued Draw PDFs. */
export function createPaperDrawOperation(ports: PaperDrawPorts): OperationDefinition {
  return {
    name: 'paper.draw',
    tool: 'paper_draw',
    title: 'Read a Draw packet PDF',
    description: 'Render a draft or return the kept PDF of an issued Draw. Supply invoiceId for a particular issue, including a void. Old issues return paper_not_kept; drafts on a book with billing held return carried_billing_held.',
    access: 'read',
    revisioned: false,
    idempotent: true,
    destructive: false,
    subject: 'Draw packet',
    app: 'Draws → Packet → Download PDF',
    appRoutes: [],
    input: {
      properties: {
        jobId: jobIdField,
        drawId: { type: 'string', pattern: idPattern, description: 'Draw ID from the job’s Draw book.' },
        invoiceId: { type: 'string', pattern: idPattern, description: 'Optional invoice of this Draw, to select a particular issue.' },
        preview: { type: 'boolean', description: 'Include the frozen preview source for a kept PDF.' },
      },
      required: ['jobId', 'drawId'],
      additionalProperties: false,
    },
    run(context, input): DrawPaperFile {
      const { store, now } = context;
      const { jobId, drawId, invoiceId, preview } = input as { jobId: string; drawId: string; invoiceId?: string; preview?: boolean };
      const record = ports.drawsFor(store).read(jobId);
      if (!record) {
        if (store.readJob(jobId)) throw new OperationFailure('estimate_not_accepted', 'Accept the estimate before making a Draw packet.', { jobId });
        throw new OperationFailure('unknown_job', 'This job could not be found.', { jobId });
      }
      const draw = record.book.draws.find((item) => item.drawId === drawId);
      if (!draw && !invoiceId) throw new OperationFailure('unknown_draw', 'This Draw could not be found.', { jobId, drawId });
      if (invoiceId || draw?.status === 'issued') {
        if (ports.readIssuedDrawPaper) {
          return ports.readIssuedDrawPaper(context, record, draw, jobId, drawId, invoiceId, preview);
        }
        if (invoiceId) {
          throw new OperationFailure('unknown_invoice', 'This invoice does not belong to this Draw.', { jobId, drawId, invoiceId });
        }
        throw new OperationFailure('paper_not_kept', 'This issued Draw has no kept PDF.', { jobId, drawId });
      }
      if (isBillingHeld(record.book)) {
        const code = 'carried_billing_held';
        throw new OperationFailure(code, messageForCode(code), { jobId, drawId });
      }
      if (!record.book.amountsIncludeTax) {
        const code = 'estimate_tax_inclusive_required';
        throw new OperationFailure(code, messageForCode(code), { jobId, drawId });
      }
      const { business, logo } = ports.paperProfile(store);
      const wordings = ports.readWording(store, now()).papers;
      const wording = wordings['draw.authorization'];
      const orderWording = wordings['change_order.authorization'];
      const packet = buildDraftPacketPreview(
        record.book,
        drawId,
        wording && { body: wording.slots.body, sample: wording.sample },
        orderWording && { body: orderWording.slots.body, sample: orderWording.sample },
      );
      const paper = drawPaper(packet, business, logo);
      return sourced(
        renderDrawPaperFile(paper, drawPaperFileName(packet.drawNumber), drawPaperIdentity(paper), ports.fonts(), drawPaperTextMode(paper)),
        {
          kind: 'draw',
          status: 'working',
          jobId,
          drawId,
          revision: record.revision,
        },
      );
    },
  };
}
