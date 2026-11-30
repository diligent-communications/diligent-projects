import { useState } from 'react';
import { formatCents } from '../estimate/model';
import { contractorChargeLabel, packetAmountLabels, type Packet } from '../jobs/packet';

export function PacketPreview({ packet, status }: { packet: Packet; status: string }) {
  const [view, setView] = useState<'proposal' | 'contract'>('proposal');
  const amounts = packetAmountLabels(packet);

  return (
    <section className="packet" data-preview-revision={packet.revision}>
      <div className="packet-toolbar">
        <p className="save-status" data-preview-status="" role="status">{status}</p>
        <div className="job-actions packet-actions" role="group" aria-label="Preview">
          <button type="button" aria-pressed={view === 'proposal'} onClick={() => setView('proposal')}>Proposal</button>
          <button type="button" aria-pressed={view === 'contract'} onClick={() => setView('contract')}>Contract</button>
          <button type="button" onClick={() => window.print()}>Print</button>
        </div>
      </div>
      <article className="packet-sheet" data-page="letter" data-packet-view={view}>
        {/* The header row repeats on every printed page so a separated page still names the job and saved revision. */}
        <table className="packet-frame" role="presentation">
          <thead className="packet-running-head" aria-hidden="true">
            <tr><td data-print-identity="">Job {packet.jobId}. Saved revision {packet.revision}.</td></tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <p className="packet-identity" data-packet-job={packet.jobId} data-packet-revision={packet.revision}>
                  Job {packet.jobId}. Saved revision {packet.revision}.
                </p>
                <p className="draft-meta" data-slice-limits="">
                  The excluded item, owner-paid permit, and schedule in this preview are sample placeholders. They are not saved on the estimate.
                </p>
                <p className="draft-meta">
                  {packet.customerName}. {packet.siteLabel}. {amounts.charge} {contractorChargeLabel(packet.contractorChargeCents)}. Tax not applied.
                </p>
                {view === 'proposal' ? <Proposal packet={packet} /> : <Contract packet={packet} />}
              </td>
            </tr>
          </tbody>
        </table>
      </article>
    </section>
  );
}

function Proposal({ packet }: { packet: Packet }) {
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
            <rect x="8" y="8" width="344" height="144" fill="#fff" stroke="#1c1917" />
            <rect x="40" y="36" width="180" height="90" fill="none" stroke="#1c1917" />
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

function Contract({ packet }: { packet: Packet }) {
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
