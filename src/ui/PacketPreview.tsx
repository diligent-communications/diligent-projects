import { useState } from 'react';
import { formatCents } from '../estimate/model';
import type { Packet } from '../jobs/packet';

function money(cents: number) {
  return `${formatCents(cents)} (${cents} cents)`;
}

export function PacketPreview({ packet, status }: { packet: Packet; status: string }) {
  const [view, setView] = useState<'proposal' | 'contract'>('proposal');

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
        <p className="draft-meta">
          Customer {packet.customerName}. Job {packet.jobId}. {packet.siteLabel}. Estimate revision {packet.revision}. Contractor proposed charge {money(packet.contractorChargeCents)}. Tax not applied. This preview is frozen at this revision.
        </p>
        {view === 'proposal' ? <Proposal packet={packet} /> : <Contract packet={packet} />}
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
          <tr><th>Line</th><th>Item</th><th>Quantity</th><th>Cost</th><th>Contractor charge</th></tr>
        </thead>
        <tbody>
          {packet.lines.map((line) => (
            <tr key={line.id} data-line={line.id}>
              <td>{line.id}</td>
              <td>{line.name}{line.explanation ? <><br /><span data-carpet-explanation={line.id === 'carpet' ? '' : undefined}>{line.explanation}</span></> : null}</td>
              <td data-quantity={line.quantity}>{line.quantity} {line.unit}</td>
              <td>{money(line.costCents)}</td>
              <td>{money(line.chargeCents)}</td>
            </tr>
          ))}
          <tr>
            <td colSpan={4}>Contractor subtotal</td>
            <td data-contractor-charge={packet.contractorChargeCents}>{money(packet.contractorChargeCents)}</td>
          </tr>
        </tbody>
      </table>
      <h2>Outside the contractor subtotal</h2>
      <p data-owner-paid="">
        {packet.ownerPaid.id} {packet.ownerPaid.name}. Known cost {money(packet.ownerPaid.knownCostCents)}. Responsibility {packet.ownerPaid.responsibility}. Contractor charge {money(packet.ownerPaid.contractorChargeCents)}. {packet.ownerPaid.obligation}
      </p>
      <h2>Schedule template</h2>
      <table className="packet-table" data-schedule="">
        <thead>
          <tr><th>Task</th><th>State</th><th>Date</th><th>Depends on</th></tr>
        </thead>
        <tbody>
          {packet.schedule.map((task) => (
            <tr key={task.id}>
              <td>{task.id} {task.name}</td>
              <td>{task.state}</td>
              <td>{task.date}</td>
              <td>{task.dependsOn ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>Plan markup</h2>
      <figure data-markup={packet.markupReference.id}>
        <svg viewBox="0 0 360 160" width="100%" role="img" aria-label="Synthetic plan markup complete">
          <rect x="8" y="8" width="344" height="144" fill="#fff" stroke="#1c1917" />
          <rect x="40" y="36" width="180" height="90" fill="none" stroke="#1c1917" />
          <text x="48" y="28" fontSize="14">{packet.markupReference.id}</text>
          <text x="48" y="78" fontSize="14">{packet.markupReference.title}</text>
          <text x="48" y="100" fontSize="14">Not a measurement</text>
        </svg>
        <figcaption>
          {packet.markupReference.note}
          {packet.markupReference.documentName ? ` Attached source on this job: ${packet.markupReference.documentName}.` : ''}
        </figcaption>
      </figure>
      <h2>Exclusions and owner obligations</h2>
      <p data-excluded="">
        {packet.excluded.id} {packet.excluded.name}. {packet.excluded.reason} Cost recorded on the line and not charged: {money(packet.excluded.costCents)}.
      </p>
      {packet.incomplete.map((line) => (
        <p key={line.id} data-incomplete={line.id}>{line.id} {line.name}. {line.reason}</p>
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
          <tr><th>Customer</th><td>{packet.customerName}</td></tr>
          <tr><th>Job</th><td>{packet.jobId}</td></tr>
          <tr><th>Address</th><td>{packet.siteLabel}</td></tr>
          <tr><th>Estimate revision</th><td data-contract-revision={packet.revision}>{packet.revision}</td></tr>
          <tr><th>Contractor proposed charge</th><td data-contractor-charge={packet.contractorChargeCents}>{money(packet.contractorChargeCents)}</td></tr>
          <tr><th>Owner-paid cost</th><td>{packet.ownerPaid.name}, {money(packet.ownerPaid.knownCostCents)}, responsibility {packet.ownerPaid.responsibility}, contractor charge {money(packet.ownerPaid.contractorChargeCents)}</td></tr>
          <tr><th>Tax</th><td>Not applied</td></tr>
        </tbody>
      </table>
    </div>
  );
}
