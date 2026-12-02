import { useId } from 'react';
import { formatCents, formatMarkup } from '../estimate/model';
import { contractorChargeLabel, packetAmountLabels, type Packet } from '../jobs/packet';

const scheduleDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const scheduleStatus = { done: 'Done', confirmed: 'Confirmed', tentative: 'Tentative' } as const;

function ScheduleDate({ date }: { date: string }) {
  return <time dateTime={date}>{scheduleDate.format(new Date(date))}</time>;
}

function DatedSchedule({ phases }: { phases: NonNullable<Packet['datedSchedule']> }) {
  const scheduleId = useId();
  const statusId = `${scheduleId}-status`;
  const taskId = `${scheduleId}-task`;
  const startId = `${scheduleId}-start`;
  const finishId = `${scheduleId}-finish`;
  return (
    <section>
      <h2>Schedule</h2>
      <table className="packet-table" data-schedule="dated" role="table" aria-label="Schedule">
        <thead role="rowgroup">
          <tr role="row">
            <th role="columnheader" scope="col" id={statusId}>Status</th>
            <th role="columnheader" scope="col" id={taskId}>Task</th>
            <th role="columnheader" scope="col" id={startId}>Start</th>
            <th role="columnheader" scope="col" id={finishId}>Finish</th>
          </tr>
        </thead>
        {phases.map(({ phaseId, name, tasks }) => {
          const phaseHeaderId = `${scheduleId}-phase-${phaseId}`;
          const first = tasks[0]!;
          const range = tasks.reduce((span, task) => ({
            start: task.start < span.start ? task.start : span.start,
            finish: task.finish > span.finish ? task.finish : span.finish,
          }), { start: first.start, finish: first.finish });
          return (
            <tbody key={phaseId} role="rowgroup">
              <tr className="packet-schedule-phase" role="row">
                <th role="rowheader" scope="rowgroup" colSpan={2} id={phaseHeaderId}>{name}</th>
                <td role="cell" colSpan={2} headers={phaseHeaderId}><ScheduleDate date={range.start} /> – <ScheduleDate date={range.finish} /></td>
              </tr>
              {tasks.map((task) => (
                <tr key={task.taskId} role="row">
                  <td role="cell" data-label="Status" headers={`${phaseHeaderId} ${statusId}`}>
                    {task.status === 'done' ? <strong>{scheduleStatus.done}</strong> : scheduleStatus[task.status]}
                  </td>
                  <td role="cell" data-label="Task" headers={`${phaseHeaderId} ${taskId}`}>{task.name}</td>
                  <td role="cell" data-label="Start" headers={`${phaseHeaderId} ${startId}`}>
                    <span className="packet-schedule-date-label" aria-hidden="true">Start </span><ScheduleDate date={task.start} />
                  </td>
                  <td role="cell" data-label="Finish" headers={`${phaseHeaderId} ${finishId}`}>
                    <span className="packet-schedule-date-label" aria-hidden="true">Finish </span><ScheduleDate date={task.finish} />
                  </td>
                </tr>
              ))}
            </tbody>
          );
        })}
      </table>
    </section>
  );
}

export function PacketBusiness({ business }: { business: Packet['business'] }) {
  if (!business) return null;
  return (
    <div className="packet-business">
      {business.name && <strong>{business.name}</strong>}
      {business.address && <div>{business.address}</div>}
      {(business.phone || business.email) && <div>{[business.phone, business.email].filter(Boolean).join(' · ')}</div>}
      {business.website?.trim() ? <div>{business.website}</div> : null}
    </div>
  );
}

export function ProposalPaper({ packet }: { packet: Packet }) {
  // Earlier pins can still be opened offline. Their pricing and incomplete lines are usable.
  const content = packet.schema === 'estimate-packet/v1' || packet.schema === 'estimate-packet/v2' ? packet : null;
  const historicalTax = packet.schema === 'estimate-packet/v1' ? packet.tax : undefined;
  const historicalRate = packet.taxRateBps;
  const partial = historicalTax?.partial ? ' (partial)' : '';
  const datedSchedule = content?.datedSchedule?.filter(({ tasks }) => tasks.length > 0);
  const schedule = content?.schedule;
  const predecessorNames = new Map(schedule?.phases.flatMap((phase) => phase.tasks.map((task) => [task.taskId, task.name] as const)));
  const itemSpecifications = content?.categories?.flatMap(({ categoryId, name, items }) => {
    const specified = items.filter((item) => item.specification);
    return specified.length ? [{ categoryId, name, items: specified }] : [];
  }) ?? [];
  return (
    <div data-packet="proposal">
      <h1>Proposal</h1>
      <PacketBusiness business={packet.business} />
      <dl className="packet-parties">
        <div><dt>Customer</dt><dd>{packet.customerName}</dd></div>
        <div><dt>Site</dt><dd>{packet.siteLabel}</dd></div>
        <div><dt>Estimate revision</dt><dd>{packet.revision}</dd></div>
      </dl>
      {content?.overview ? <section>
        <h2>Overview</h2>
        <p className="proposal-detail-text">{content.overview}</p>
      </section> : null}
      {content && (content.specifications.length > 0 || itemSpecifications.length > 0) && (
        <section>
          <h2>Specifications</h2>
          {content.specifications.map((row) => <p key={row.id}>{row.text}</p>)}
          {itemSpecifications.map(({ categoryId, name, items }) => <div key={categoryId} className="proposal-item-specifications">
            <h3>{name}</h3>
            {items.map(({ itemId, name: itemName, specification }) => <div key={itemId}>
              <h4>{itemName}</h4>
              <p className="proposal-detail-text">{specification}</p>
            </div>)}
          </div>)}
        </section>
      )}
      <section>
        <h2>Pricing</h2>
        {packet.lines.length > 0 && (
          <table className="packet-table" data-pricing="">
            <thead>
              <tr><th scope="col">Item</th><th scope="col">Quantity</th><th scope="col">Responsibility</th><th scope="col">Amount</th></tr>
            </thead>
            <tbody>
              {packet.lines.map((line) => (
                <tr key={line.id} data-line={line.id}>
                  <td data-label="Item">
                    <div className="packet-item">
                      {line.name}
                      {line.explanation && <span className="packet-item-note">{line.explanation}</span>}
                    </div>
                  </td>
                  <td data-label="Quantity" data-quantity={line.quantity ?? 'unknown'}>{line.group ? '—' : line.quantity == null ? 'Unknown' : `${line.quantity} ${line.unit}`}</td>
                  <td data-label="Responsibility">{line.responsibility ?? 'Contractor'}</td>
                  <td data-label="Amount">{formatCents(line.totalCents ?? line.chargeCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="packet-total">
          <strong>{packetAmountLabels(packet).charge}</strong>
          <strong data-contractor-charge={packet.contractorChargeCents ?? 'unknown'}>{contractorChargeLabel(packet.contractorChargeCents)}</strong>
        </div>
        {historicalTax && historicalRate != null && <>
          <div className="packet-total" data-proposal-tax="tax">
            <strong>Tax {formatMarkup(historicalRate)} on {formatCents(historicalTax.taxableCents)}{partial}</strong>
            <strong>{formatCents(historicalTax.taxCents)}</strong>
          </div>
          <div className="packet-total" data-proposal-tax="total-with-tax">
            <strong>Total with tax{partial}</strong><strong>{formatCents(historicalTax.totalWithTaxCents)}</strong>
          </div>
        </>}
        {packet.schema !== 'estimate-packet/v2' && packet.digest && !historicalTax && <p className="packet-tax">Tax not applied</p>}
      </section>
      {content && content.ownerPaid.length > 0 && (
        <section>
          <h2>Costs paid directly by the owner</h2>
          <table className="packet-table" data-owner-paid="">
            <thead>
              <tr><th scope="col">Item</th><th scope="col">Known cost</th><th scope="col">Responsibility</th><th scope="col">Contractor charge</th></tr>
            </thead>
            <tbody>
              {content.ownerPaid.map((row) => (
                <tr key={row.id}>
                  <td data-label="Item">{row.text}</td>
                  <td data-label="Known cost">{row.costCents === null ? 'Not known yet' : formatCents(row.costCents)}</td>
                  <td data-label="Responsibility">{row.responsibility}</td>
                  <td data-label="Contractor charge">{formatCents(row.contractorChargeCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="packet-owner-total">
            <strong>Owner-paid costs, known{content.ownerPaidUnknownCount > 0 ? ` (${content.ownerPaidUnknownCount} not known yet)` : ''}</strong>
            <span>{content.ownerPaidUnknownCount === content.ownerPaid.length ? 'Not known yet'
              : content.ownerPaidKnownCents === null ? 'Outside supported range' : formatCents(content.ownerPaidKnownCents)}</span>
          </div>
        </section>
      )}
      {datedSchedule?.length ? <DatedSchedule phases={datedSchedule} /> : schedule && schedule.phases.some((phase) => phase.tasks.length > 0) && (
        <section>
          <h2>Schedule template</h2>
          <p>{schedule.name}</p>
          <table className="packet-table" data-schedule="">
            <thead>
              <tr><th scope="col">Phase</th><th scope="col">Task</th><th scope="col">Workdays</th><th scope="col">Follows</th></tr>
            </thead>
            <tbody>
              {schedule.phases.flatMap((phase) => phase.tasks.map((task) => (
                <tr key={task.taskId}>
                  <td data-label="Phase">{phase.name}</td>
                  <td data-label="Task">{task.name}</td>
                  <td data-label="Workdays">{task.durationDays}</td>
                  <td data-label="Follows">{predecessorNames.get(task.predecessorId ?? '') ?? '—'}</td>
                </tr>
              )))}
            </tbody>
          </table>
        </section>
      )}
      {content && content.plans.length > 0 && (
        <section>
          <h2>Marked-up plans</h2>
          {content.plans.map((plan) => <p key={plan.id}>{plan.name}</p>)}
        </section>
      )}
      {content && content.exclusions.length > 0 && (
        <section>
          <h2>Exclusions</h2>
          {content.exclusions.map((row) => (
            <p key={row.id} data-excluded="">
              {row.text}{row.costCents === null ? '' : ` · Known cost ${formatCents(row.costCents)}, not a contractor charge`}
            </p>
          ))}
        </section>
      )}
      {packet.incomplete.length > 0 && (
        <section>
          <h2>Incomplete work</h2>
          {packet.incomplete.map((line) => <p key={line.id} data-incomplete={line.id}>{line.name}. {line.reason}</p>)}
        </section>
      )}
      {content && content.ownerObligations.length > 0 && (
        <section>
          <h2>Owner obligations</h2>
          {content.ownerObligations.map((row) => <p key={row.id}>{row.text}</p>)}
        </section>
      )}
    </div>
  );
}
