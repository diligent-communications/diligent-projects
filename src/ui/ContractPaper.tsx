import { formatCents } from '../estimate/model';
import { contractorChargeLabel, packetAmountLabels, type Packet } from '../jobs/packet';

export function ContractPaper({ packet }: { packet: Packet }) {
  return (
    <div data-packet="contract">
      <h1>Contract</h1>
      <p>{packet.contractNote}</p>
      <table className="packet-table">
        <tbody>
          <tr><th>Job</th><td data-label="Job" data-contract-job={packet.jobId}>{packet.jobId}</td></tr>
          <tr><th>Customer</th><td data-label="Customer">{packet.customerName}</td></tr>
          <tr><th>Address</th><td data-label="Address">{packet.siteLabel}</td></tr>
          <tr><th>Estimate revision</th><td data-label="Estimate revision" data-contract-revision={packet.revision}>{packet.revision}</td></tr>
          <tr><th>{packetAmountLabels(packet).charge}</th><td data-label={packetAmountLabels(packet).charge} data-contractor-charge={packet.contractorChargeCents ?? 'unknown'}>{contractorChargeLabel(packet.contractorChargeCents)}</td></tr>
          <tr><th>Owner-paid cost</th><td data-label="Owner-paid cost">{packet.ownerPaid.name}, {formatCents(packet.ownerPaid.knownCostCents)}, responsibility {packet.ownerPaid.responsibility}, contractor charge {formatCents(packet.ownerPaid.contractorChargeCents)}</td></tr>
          <tr><th>Excluded work</th><td data-label="Excluded work">{packet.excluded.name}. {packet.excluded.reason}</td></tr>
          <tr><th>Incomplete work</th><td data-label="Incomplete work">{packet.incomplete.length === 0 ? 'None' : packet.incomplete.map((line) => `${line.name}. ${line.reason}`).join(' ')}</td></tr>
          <tr><th>Tax</th><td data-label="Tax">Not applied</td></tr>
        </tbody>
      </table>
    </div>
  );
}
