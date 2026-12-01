import { contractorChargeLabel, packetAmountLabels, type Packet } from '../jobs/packet';
import { ProposalPaper } from './ProposalPaper';
import { ContractPaper } from './ContractPaper';

export type PacketView = 'proposal' | 'contract';

/**
 * The estimate packet as paper: the proposal or the contract for one saved revision. Its choices (Proposal, Contract,
 * Print) are the header line's actions, so the page is the paper alone.
 */
export function PacketPreview({ packet, view, estimateStatus }: { packet: Packet; view: PacketView; estimateStatus?: string }) {
  const amounts = packetAmountLabels(packet);

  return (
    <section className="packet" data-preview-revision={packet.revision}>
      <article className="packet-sheet" data-page="letter" data-packet-view={view}>
        {/* The header row repeats on every printed page so a separated page still names the job and saved revision. */}
        <table className="packet-frame" role="presentation">
          <thead className="packet-running-head" aria-hidden="true">
            <tr><td data-print-identity="">Job {packet.jobId}. Saved revision {packet.revision}.{estimateStatus ? ` ${estimateStatus}.` : ''}</td></tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <p className="packet-identity" data-packet-job={packet.jobId} data-packet-revision={packet.revision}>
                  Job {packet.jobId}. Saved revision {packet.revision}.{estimateStatus ? ` ${estimateStatus}.` : ''}
                </p>
                <p className="draft-meta" data-slice-limits="">
                  The excluded item, owner-paid permit, and schedule in this preview are sample placeholders. They are not saved on the estimate.
                </p>
                <p className="draft-meta">
                  {packet.customerName}. {packet.siteLabel}. {amounts.charge} {contractorChargeLabel(packet.contractorChargeCents)}. Tax not applied.
                </p>
                {view === 'proposal' ? <ProposalPaper packet={packet} /> : <ContractPaper packet={packet} />}
              </td>
            </tr>
          </tbody>
        </table>
      </article>
    </section>
  );
}
