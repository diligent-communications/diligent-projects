import { formatCents } from '../estimate/model';
import { contractorChargeLabel, packetAmountLabels, type Packet } from '../jobs/packet';
import { PacketBusiness } from './ProposalPaper';

export function ContractPaper({ packet }: { packet: Packet }) {
  const content = packet.schema === 'estimate-packet/v1' ? packet : null;
  return (
    <div data-packet="contract">
      <h1>Contract</h1>
      <PacketBusiness business={packet.business} />
      <table className="packet-table">
        <tbody>
          <tr><th>Job</th><td data-label="Job" data-contract-job={packet.jobId}>{packet.jobId}</td></tr>
          <tr><th>Customer</th><td data-label="Customer">{packet.customerName}</td></tr>
          <tr><th>Address</th><td data-label="Address">{packet.siteLabel}</td></tr>
          <tr><th>Estimate revision</th><td data-label="Estimate revision" data-contract-revision={packet.revision}>{packet.revision}</td></tr>
          <tr><th>{packetAmountLabels(packet).charge}</th><td data-label={packetAmountLabels(packet).charge} data-contractor-charge={packet.contractorChargeCents ?? 'unknown'}>{contractorChargeLabel(packet.contractorChargeCents)}</td></tr>
          {content?.ownerPaid.map((row) => (
            <tr key={row.id}><th>Owner-paid cost</th><td data-label="Owner-paid cost">{row.text} · {row.costCents === null ? 'Not known yet' : formatCents(row.costCents)}</td></tr>
          ))}
          {content?.exclusions.map((row) => (
            <tr key={row.id}><th>Excluded work</th><td data-label="Excluded work">{row.text}{row.costCents === null ? '' : ` · Known cost ${formatCents(row.costCents)}, not a contractor charge`}</td></tr>
          ))}
          <tr><th>Incomplete work</th><td data-label="Incomplete work">{packet.incomplete.length === 0 ? 'None' : packet.incomplete.map((line) => `${line.name}. ${line.reason}`).join(' ')}</td></tr>
          <tr><th>Tax</th><td data-label="Tax">Not applied</td></tr>
        </tbody>
      </table>
    </div>
  );
}
