import { sampleWordingNotice } from '../billing/wording-fields.ts';
import { formatRate, type DrawPricing } from '../draws/model';
import { formatCents } from '../estimate/model';
import { contractorChargeLabel, packetAmountLabels, type Packet } from '../jobs/packet';
import { PacketBusiness } from './ProposalPaper';

// Frozen-packet fields are optional while older pins and acceptances are still readable.
type ContractTerms = {
  pricing: DrawPricing;
  costPlusLines: { lineId: string; label?: string; markupBps: number | null }[];
  contingencyCents: number | null;
};
type ContractPacket = Omit<Packet, 'contract'> & {
  digest?: string;
  contract: (Omit<NonNullable<Packet['contract']>, 'terms'> & { terms?: ContractTerms | null }) | null;
};

function ContractScope({ packet }: { packet: Packet }) {
  const content = packet.schema === 'estimate-packet/v1' || packet.schema === 'estimate-packet/v2' ? packet : null;
  const schedule = content?.schedule;
  const tasks = schedule?.phases.flatMap((phase) => phase.tasks.map((task) => ({ ...task, phase: phase.name }))) ?? [];
  const taskNames = new Map(tasks.map((task) => [task.taskId, task.name]));
  return (
    <section aria-label="Scope">
      <h2>Estimate revision {packet.revision}</h2>
      {!!content?.specifications.length && <section>
        <h3>Specifications</h3>
        {content.specifications.map((row) => <p key={row.id}>{row.text}</p>)}
      </section>}
      {!!packet.lines.length && <section>
        <h3>Pricing</h3>
        <table className="packet-table" data-pricing="">
          <thead>
            <tr><th scope="col">Item</th><th scope="col">Quantity</th><th scope="col">Responsibility</th><th scope="col">Amount</th></tr>
          </thead>
          <tbody>{packet.lines.map((line) => (
            <tr key={line.id}>
              <td data-label="Item">
                <div className="packet-item">
                  {line.name}
                  {line.explanation && <span className="packet-item-note">{line.explanation}</span>}
                </div>
              </td>
              <td data-label="Quantity" data-quantity={line.quantity ?? 'unknown'}>{line.quantity == null ? 'Unknown' : `${line.quantity} ${line.unit}`}</td>
              <td data-label="Responsibility">{line.responsibility ?? 'Contractor'}</td>
              <td data-label="Amount">{formatCents(line.totalCents ?? line.chargeCents)}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>}
      {!!content?.ownerPaid.length && <section>
        <h3>Costs paid directly by the owner</h3>
        <table className="packet-table" data-owner-paid="">
          <thead><tr><th scope="col">Item</th><th scope="col">Known cost</th><th scope="col">Responsibility</th><th scope="col">Contractor charge</th></tr></thead>
          <tbody>{content.ownerPaid.map((row) => (
            <tr key={row.id}>
              <td data-label="Item">{row.text}</td>
              <td data-label="Known cost">{row.costCents === null ? 'Not known yet' : formatCents(row.costCents)}</td>
              <td data-label="Responsibility">{row.responsibility}</td>
              <td data-label="Contractor charge">{formatCents(row.contractorChargeCents)}</td>
            </tr>
          ))}</tbody>
        </table>
        <div className="packet-owner-total">
          <strong>Owner-paid costs, known{content.ownerPaidUnknownCount > 0 ? ` (${content.ownerPaidUnknownCount} not known yet)` : ''}</strong>
          <span>{content.ownerPaidUnknownCount === content.ownerPaid.length ? 'Not known yet'
            : content.ownerPaidKnownCents === null ? 'Outside supported range' : formatCents(content.ownerPaidKnownCents)}</span>
        </div>
      </section>}
      {schedule && tasks.length > 0 && <section>
        <h3>Schedule template</h3>
        <p>{schedule.name}</p>
        <table className="packet-table" data-schedule="">
          <thead><tr><th scope="col">Phase</th><th scope="col">Task</th><th scope="col">Workdays</th><th scope="col">Follows</th></tr></thead>
          <tbody>{tasks.map((task) => (
            <tr key={task.taskId}>
              <td data-label="Phase">{task.phase}</td>
              <td data-label="Task">{task.name}</td>
              <td data-label="Workdays">{task.durationDays}</td>
              <td data-label="Follows">{taskNames.get(task.predecessorId ?? '') ?? '—'}</td>
            </tr>
          ))}</tbody>
        </table>
      </section>}
      {!!content?.plans.length && <section>
        <h3>Marked-up plans</h3>
        {content.plans.map((plan) => <p key={plan.id}>{plan.name}</p>)}
      </section>}
      {!!content?.exclusions.length && <section>
        <h3>Exclusions</h3>
        {content.exclusions.map((row) => (
          <p key={row.id}>{row.text}{row.costCents === null ? '' : ` · Known cost ${formatCents(row.costCents)}, not a contractor charge`}</p>
        ))}
      </section>}
      {packet.incomplete.length > 0 && <section>
        <h3>Incomplete work</h3>
        {packet.incomplete.map((line) => <p key={line.id}>{line.name}. {line.reason}</p>)}
      </section>}
      {!!content?.ownerObligations.length && <section>
        <h3>Owner obligations</h3>
        {content.ownerObligations.map((row) => <p key={row.id}>{row.text}</p>)}
      </section>}
    </section>
  );
}

export function ContractPaper({ packet }: { packet: Packet }) {
  const { contract, digest } = packet as ContractPacket;
  const terms = contract?.terms;
  const wording = contract?.wording.trim();
  const sample = !digest && wording?.startsWith(`${sampleWordingNotice}\n`);
  const signer = [contract?.signerName, contract?.signerTitle].filter(Boolean).join(' · ');
  const amountLabel = packet.incomplete.length ? packetAmountLabels(packet).charge : 'Contract amount';
  return (
    <div data-packet="contract" data-sample-contract={sample ? '' : undefined}>
      <h1>Contract</h1>
      <PacketBusiness business={packet.business} />
      <h2>Parties</h2>
      <dl className="packet-parties">
        <div><dt>Contractor</dt><dd>{packet.business?.name || '—'}</dd></div>
        <div><dt>Owner</dt><dd>{packet.customerName}</dd></div>
        <div><dt>Job site</dt><dd>{packet.siteLabel}</dd></div>
      </dl>
      <section>
        <h2>Price and terms</h2>
        <div className="packet-total">
          <strong>{amountLabel}</strong>
          <strong data-contractor-charge={packet.contractorChargeCents ?? 'unknown'}>{contractorChargeLabel(packet.contractorChargeCents)}</strong>
        </div>
        {terms && <dl className="packet-parties">
          <div><dt>Pricing</dt><dd>{terms.pricing === 'cost_plus' ? 'Cost-Plus' : 'Fixed-Price'}</dd></div>
          {terms.costPlusLines.map((line) => (
            <div key={line.lineId}><dt>Cost-Plus</dt><dd>{line.label ?? packet.lines.find((item) => item.id === line.lineId)?.name ?? line.lineId} · {formatRate(line.markupBps)} markup</dd></div>
          ))}
          <div><dt>Contingency approved</dt><dd>{terms.contingencyCents === null ? 'Not set' : formatCents(terms.contingencyCents)}</dd></div>
        </dl>}
        {packet.schema !== 'estimate-packet/v2' && <p className="packet-tax">Tax not applied</p>}
      </section>
      <ContractScope packet={packet} />
      {wording && <section className={digest ? undefined : 'no-print'}>
        <h2>Terms</h2>
        <p className="contract-wording">{wording}</p>
      </section>}
      <section className="packet-section">
        <h2>Signatures</h2>
        <div className="contract-signatures">
          <div><strong>{packet.customerName}</strong><p>Owner</p><div className="contract-signature-line"><span>Signature</span><span>Date</span></div></div>
          <div><strong>{signer || packet.business?.name || 'Contractor'}</strong><p>{signer || packet.business?.name ? 'Contractor' : ' '}</p>
            <div className="contract-signature-line"><span>Signature</span><span>Date</span></div>
          </div>
        </div>
      </section>
    </div>
  );
}
