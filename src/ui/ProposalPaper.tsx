import { formatCents } from '../estimate/model';
import { contractorChargeLabel, packetAmountLabels, type Packet } from '../jobs/packet';

export function ProposalPaper({ packet }: { packet: Packet }) {
  return (
    <div data-packet="proposal">
      <h1>Proposal</h1>
      <h2>Specifications</h2>
      {packet.specifications.map((text) => <p key={text}>{text}</p>)}
      <h2>Pricing</h2>
      <table className="packet-table">
        <thead>
          <tr><th>Item</th><th>Quantity</th><th>Contractor charge</th></tr>
        </thead>
        <tbody>
          {packet.lines.map((line) => (
            <tr key={line.id} data-line={line.id}>
              <td data-label="Item">
                <div className="packet-item">
                  {line.name}
                  {line.explanation ? <span className="packet-item-note" data-carpet-explanation={line.id === 'carpet' ? '' : undefined}>{line.explanation}</span> : null}
                </div>
              </td>
              <td data-label="Quantity" data-quantity={line.quantity ?? 'unknown'}>{line.quantity == null ? 'Unknown' : `${line.quantity} ${line.unit}`}</td>
              <td data-label="Contractor charge">{formatCents(line.chargeCents)}</td>
            </tr>
          ))}
          <tr>
            <td data-label="Item" colSpan={2}>{packetAmountLabels(packet).subtotal}</td>
            <td data-label="Contractor charge" data-contractor-charge={packet.contractorChargeCents ?? 'unknown'}>{contractorChargeLabel(packet.contractorChargeCents)}</td>
          </tr>
        </tbody>
      </table>
      <section className="packet-section">
        <h2>Outside the contractor subtotal</h2>
        <p data-owner-paid="">
          {packet.ownerPaid.name}. Known cost {formatCents(packet.ownerPaid.knownCostCents)}. Responsibility {packet.ownerPaid.responsibility}. Contractor charge {formatCents(packet.ownerPaid.contractorChargeCents)}. {packet.ownerPaid.obligation}
        </p>
      </section>
      <section className="packet-section">
        <h2>Schedule template</h2>
        <table className="packet-table" data-schedule="">
          <thead>
            <tr><th>Task</th><th>State</th><th>Date</th><th>Depends on</th></tr>
          </thead>
          <tbody>
            {packet.schedule.map((task) => {
              const dependsOn = task.dependsOn ? packet.schedule.find((item) => item.id === task.dependsOn)?.name ?? 'None' : 'None';
              return (
                <tr key={task.id}>
                  <td data-label="Task">{task.name}</td>
                  <td data-label="State">{task.state}</td>
                  <td data-label="Date">{task.date}</td>
                  <td data-label="Depends on">{dependsOn}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
      <section className="packet-section">
        <h2>Plan markup</h2>
        <figure data-markup={packet.markupReference.id}>
          <svg viewBox="0 0 360 160" width="100%" role="img" aria-label="Synthetic plan markup complete">
            <rect className="plan-page" x="8" y="8" width="344" height="144" />
            <rect className="plan-outline" x="40" y="36" width="180" height="90" />
            <text x="48" y="78" fontSize="14">{packet.markupReference.title}</text>
            <text x="48" y="100" fontSize="14">Not a measurement</text>
          </svg>
          <figcaption>{packet.markupReference.note}</figcaption>
        </figure>
      </section>
      <h2>Exclusions and incomplete work</h2>
      <p data-excluded="">
        {packet.excluded.name}. {packet.excluded.reason} Known cost {formatCents(packet.excluded.costCents)} is not a contractor charge.
      </p>
      {packet.incomplete.map((line) => (
        <p key={line.id} data-incomplete={line.id}>{line.name}. {line.reason}</p>
      ))}
    </div>
  );
}
