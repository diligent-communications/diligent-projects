/**
 * The Draw packet: the line-by-line page behind a progress Draw. Every figure comes from the packet builder, so the
 * page adds up: lines, Contingency and contract. Its own module so the Draws screen and the Billing invoice face can
 * both print it without importing each other.
 *
 * `supporting` prints it under a Draw invoice: one heading ("Progress Draw N, supporting packet") and no wording that
 * implies a payment balance, because the invoice above it carries the charge.
 */
import { checkedAdd, checkedSum, drawChargeLabels, drawTaxLabel, formatMoney, formatRate, type FinalBilling } from './model.ts';
import { operativeContractLabel, ownerContractLabel, workingDrawAllocationLabel } from './owner-items.ts';
import { approvedContingencyText, formatVariance, packetChangeOrderLabel, packetIssueDateText, remainingContingencyText, type DrawPacketView } from './packet.ts';

function BillingHeadings({ final }: { final: boolean }) {
  return final ? <>
    <th scope="col" className="draws-num">Total billed</th>
    <th scope="col" className="draws-num">Variance</th>
  </> : <th scope="col" className="draws-num">Remaining</th>;
}

function CloseoutCells({ approved, prior, current }: { approved: number; prior: number; current: number }) {
  const billed = checkedAdd(prior, current);
  return <>
    <td className="draws-num" data-label="Total billed">{formatMoney(billed)}</td>
    <td className="draws-num" data-label="Variance">{formatVariance(billed - approved)}</td>
  </>;
}

function CloseoutRows({ total, funded = true }: { total: FinalBilling; funded?: boolean }) {
  return <>
    <div><dt>Total billed</dt><dd>{formatMoney(total.billedCents)}</dd></div>
    <div className="is-total"><dt>Variance</dt><dd>{funded ? formatVariance(total.varianceCents) : '—'}</dd></div>
  </>;
}

export function DrawPacket({ packet, preview = false, supporting = false }: { packet: DrawPacketView; preview?: boolean; supporting?: boolean }) {
  const { totals, contingency } = packet;
  const adjusted = packet.schema === 'draw-packet/v2' ? packet.ownerAdjustments : undefined;
  const final = packet.final ? totals.final : undefined;
  const inclusive = packet.amountsIncludeTax === true;
  const costPlus = packet.schema === 'draw-packet/v2' ? packet.costPlus ?? [] : [];
  const costs = packet.schema === 'draw-packet/v2' ? packet.costs ?? [] : [];
  const contractPriorCents = (totals.priorBilledCents ?? totals.priorBilledBeforeTaxCents ?? 0) - (totals.costPlus?.priorCents ?? 0);
  const contractCurrentCents = ((inclusive ? totals.customerChargeCents : totals.subtotalCents) ?? 0) - (totals.costPlus?.currentCents ?? 0);
  const contractRemainingCents = totals.balanceCents ?? totals.balanceBeforeTaxCents;
  const pricingLabel = packet.schema === 'draw-packet/v2' && packet.pricing === 'cost_plus' ? ' · Cost-Plus' : '';
  const changeOrderCurrent = final && packet.schema === 'draw-packet/v2'
    ? checkedSum(packet.changeOrders.map((order) => order.currentCents)) : 0;
  return (
    <article className={`draw-packet${preview ? ' is-preview' : ''}`} data-digest={packet.digest ?? undefined}>
      {preview ? (
        <p className="packet-preview-badge" role="note">
          {final ? 'Draft preview' : 'Draft preview — not yet issued. Nothing here is final until the Draw is issued.'}
        </p>
      ) : null}
      <header className="draw-packet-head">
        <div>
          {final ? (
            <h2>Final Draw {packet.drawNumber}{pricingLabel}</h2>
          ) : supporting ? (
            <h2>Progress Draw {packet.drawNumber}, supporting packet{pricingLabel}</h2>
          ) : (
            <>
              <p className="draws-eyebrow">Progress Draw {packet.drawNumber}</p>
              <h2>{packet.invoiceNumber ? `Invoice ${packet.invoiceNumber}` : `Draw ${packet.drawNumber}`}{pricingLabel}</h2>
            </>
          )}
          <p className="draws-meta">
            {packet.customerLabel} · {packet.jobLabel}
          </p>
        </div>
        <p className="draws-meta">{packetIssueDateText(packet)}</p>
      </header>

      <section className="packet-contract" aria-label="Contract summary">
        <h3>Contract summary</h3>
        <dl className="draw-totals">
          {adjusted && <>
            <div><dt>{ownerContractLabel(adjusted.basis)}</dt><dd>{formatMoney(adjusted.signedCents)}</dd></div>
            <div><dt>{operativeContractLabel}</dt><dd>{formatMoney(adjusted.operativeCents)}</dd></div>
          </>}
          <div>
            <dt>{adjusted ? 'Fixed-price Draw lines' : 'Fixed-price contract'}</dt>
            <dd>{formatMoney(totals.fixedPrice.approvedCents)}</dd>
          </div>
          {packet.schema === 'draw-packet/v2' && packet.changeOrders.length > 0 ? (
            <div>
              <dt>Approved change orders</dt>
              <dd>{formatMoney(checkedSum(packet.changeOrders.map((order) => order.approvedCents)))}</dd>
            </div>
          ) : null}
          <div>
            <dt>{contingency.label} approved</dt>
            <dd>{approvedContingencyText(packet)}</dd>
          </div>
          <div className="is-total">
            <dt>{adjusted ? workingDrawAllocationLabel : 'Contract total'}</dt>
            <dd data-contract-cents={totals.contractCents}>{formatMoney(totals.contractCents)}</dd>
          </div>
          <div>
            <dt>{costPlus.length > 0 ? 'Billed on earlier Draws, contract work' : inclusive ? 'Billed on earlier Draws' : 'Billed on earlier Draws (before tax)'}</dt>
            <dd>{formatMoney(contractPriorCents)}</dd>
          </div>
          <div>
            <dt>{costPlus.length > 0 ? 'This Draw, contract work' : inclusive ? 'This Draw' : 'This Draw (before tax)'}</dt>
            <dd>{formatMoney(contractCurrentCents)}</dd>
          </div>
          {final ? <CloseoutRows total={final.contract} /> : <>
            <div>
              <dt>{costPlus.length > 0 ? 'Billed to date, contract work' : inclusive ? 'Billed to date' : 'Billed to date (before tax)'}</dt>
              <dd>{formatMoney(checkedAdd(contractPriorCents, contractCurrentCents))}</dd>
            </div>
            <div className="is-total">
              <dt>{inclusive ? 'Contract left to bill' : supporting ? 'Contract left to bill before tax' : 'Contract balance before tax'}</dt>
              <dd data-balance-cents={contractRemainingCents}>{formatMoney(contractRemainingCents ?? null)}</dd>
            </div>
          </>}
          {final && costPlus.length > 0 ? <>
            <div><dt>Overall approved and estimated</dt><dd>{formatMoney(final.overall.approvedCents)}</dd></div>
            <div><dt>Overall total billed</dt><dd>{formatMoney(final.overall.billedCents)}</dd></div>
            <div className="is-total"><dt>Overall variance</dt><dd>{formatVariance(final.overall.varianceCents)}</dd></div>
          </> : null}
        </dl>
      </section>

      {packet.groups.length > 0 || costPlus.length === 0 ? <div className="draws-table-wrap">
        {final ? <h3>Fixed-price work</h3> : null}
        <table className="draws-table packet-lines" aria-label={final ? 'Fixed-price work' : undefined}>
          {final ? null : <caption>Draw {packet.drawNumber} fixed-price lines</caption>}
          <thead>
            <tr>
              <th scope="col" className="col-item">Item</th>
              <th scope="col" className="draws-num">Approved</th>
              <th scope="col" className="draws-num">Prior</th>
              <th scope="col" className="draws-num">This Draw</th>
              <BillingHeadings final={!!final} />
            </tr>
          </thead>
          {packet.groups.map((group) => (
            <tbody key={group.categoryId}>
              <tr className="draws-category-row">
                <th scope="colgroup" colSpan={final ? 6 : 5}>
                  {group.heading}
                </th>
              </tr>
              {group.lines.map((line) => (
                <tr key={line.lineId} className="draws-line-row" data-line-id={line.lineId}>
                  <th scope="row" className="col-item" data-label="Item">
                    {line.label}
                    {line.note ? <div className="draws-meta packet-line-note">{line.note}</div> : null}
                  </th>
                  <td className="draws-num" data-label="Approved">{formatMoney(line.approvedCents)}</td>
                  <td className="draws-num" data-label="Prior">{formatMoney(line.priorCents)}</td>
                  <td className="draws-num" data-label="This Draw">{formatMoney(line.currentCents)}</td>
                  {final ? <CloseoutCells approved={line.approvedCents} prior={line.priorCents} current={line.currentCents} />
                    : <td className="draws-num" data-label="Remaining">{formatMoney(line.remainingCents)}</td>}
                </tr>
              ))}
            </tbody>
          ))}
          <tfoot>
            <tr className="draws-line-row is-total">
              <th scope="row" className="col-item" data-label="Item">
                Fixed-price total
              </th>
              <td className="draws-num" data-label="Approved">{formatMoney(totals.fixedPrice.approvedCents)}</td>
              <td className="draws-num" data-label="Prior">{formatMoney(totals.fixedPrice.priorCents)}</td>
              <td className="draws-num" data-label="This Draw">{formatMoney(totals.fixedPrice.currentCents)}</td>
              {final ? <CloseoutCells approved={totals.fixedPrice.approvedCents} prior={totals.fixedPrice.priorCents} current={totals.fixedPrice.currentCents} />
                : <td className="draws-num" data-label="Remaining">{formatMoney(totals.fixedPrice.remainingCents)}</td>}
            </tr>
          </tfoot>
        </table>
      </div> : null}

      {costPlus.length > 0 ? (
        <section className="draws-table-wrap">
          <h3>Cost-Plus work</h3>
          <table className="draws-table packet-lines" aria-label="Cost-Plus work">
            <thead>
              <tr>
                <th scope="col" className="col-item">Item</th>
                <th scope="col" className="draws-num">Estimate</th>
                {final ? null : <>
                  <th scope="col" className="draws-num">Cost to date</th>
                  <th scope="col" className="draws-num">Markup</th>
                </>}
                <th scope="col" className="draws-num">Prior</th>
                <th scope="col" className="draws-num">This Draw</th>
                {final ? <BillingHeadings final /> : null}
              </tr>
            </thead>
            <tbody>
              {costPlus.map((line) => (
                <tr key={line.lineId} className="draws-line-row" data-line-id={line.lineId}>
                  <th scope="row" className="col-item" data-label="Item">
                    {line.label}
                    {line.note ? <div className="draws-meta packet-line-note">{line.note}</div> : null}
                  </th>
                  <td className="draws-num" data-label="Estimate">{formatMoney(line.estimateCents)}</td>
                  {final ? null : <>
                    <td className="draws-num" data-label="Cost to date">{formatMoney(line.costToDateCents)}</td>
                    <td className="draws-num" data-label="Markup">{formatRate(line.markupBps)}</td>
                  </>}
                  <td className="draws-num" data-label="Prior">{formatMoney(line.priorCents)}</td>
                  <td className="draws-num" data-label="This Draw">{formatMoney(line.currentCents)}</td>
                  {final ? <CloseoutCells approved={line.estimateCents} prior={line.priorCents} current={line.currentCents} /> : null}
                </tr>
              ))}
            </tbody>
            {final && totals.costPlus ? (
              <tfoot><tr className="draws-line-row is-total">
                <th scope="row" className="col-item" data-label="Item">Cost-Plus total</th>
                <td className="draws-num" data-label="Estimate">{formatMoney(totals.costPlus.estimateCents)}</td>
                <td className="draws-num" data-label="Prior">{formatMoney(totals.costPlus.priorCents)}</td>
                <td className="draws-num" data-label="This Draw">{formatMoney(totals.costPlus.currentCents)}</td>
                <CloseoutCells approved={totals.costPlus.estimateCents} prior={totals.costPlus.priorCents} current={totals.costPlus.currentCents} />
              </tr></tfoot>
            ) : null}
          </table>
        </section>
      ) : null}

      {costs.length > 0 ? (
        <section className="draws-table-wrap">
          <h3>Cost-Plus costs</h3>
          <table className="draws-table packet-lines" aria-label="Cost-Plus costs">
            <thead>
              <tr>
                <th scope="col" className="col-item">Description</th>
                <th scope="col">Vendor</th>
                <th scope="col">Bill number</th>
                <th scope="col" className="draws-num">Amount</th>
              </tr>
            </thead>
            {costPlus.map((line) => {
              const lineCosts = costs.filter((cost) => cost.lineId === line.lineId);
              if (lineCosts.length === 0) return null;
              return (
                <tbody key={line.lineId}>
                  <tr className="draws-category-row"><th scope="rowgroup" colSpan={4}>{line.label}</th></tr>
                  {lineCosts.map((cost) => (
                    <tr key={cost.source === 'vendor_bill' ? `bill-${cost.billId}` : 'manual'} className="draws-line-row">
                      <th scope="row" className="col-item" data-label="Description">{cost.description || '—'}</th>
                      <td data-label="Vendor">{cost.source === 'vendor_bill' ? cost.vendorLabel : '—'}</td>
                      <td data-label="Bill number">{cost.source === 'vendor_bill' ? cost.billNumber : '—'}</td>
                      <td className="draws-num" data-label="Amount">{formatMoney(cost.amountCents)}</td>
                    </tr>
                  ))}
                </tbody>
              );
            })}
          </table>
        </section>
      ) : null}

      {packet.schema === 'draw-packet/v2' && packet.changeOrders.length > 0 ? (
        <div className="draws-table-wrap">
          {final ? <h3>Change orders</h3> : null}
          <table className="draws-table packet-lines" aria-label={final ? 'Change orders' : undefined}>
            {final ? null : <caption>Change orders</caption>}
            <thead>
              <tr>
                <th scope="col" className="col-item">Item</th>
                <th scope="col" className="draws-num">Approved</th>
                <th scope="col" className="draws-num">Prior</th>
                <th scope="col" className="draws-num">This Draw</th>
                <BillingHeadings final={!!final} />
              </tr>
            </thead>
            <tbody>
              {packet.changeOrders.map((order) => (
                <tr key={order.changeOrderId} className="draws-line-row" data-line-id={order.changeOrderId}>
                  <th scope="row" className="col-item" data-label="Item">
                    {packetChangeOrderLabel(order)}
                    {order.note ? <div className="draws-meta packet-line-note">{order.note}</div> : null}
                    {order.note ? null : <br />}
                    <span className="draws-meta">{order.approvedBy} · {order.approvedOn}</span>
                  </th>
                  <td className="draws-num" data-label="Approved">{formatMoney(order.approvedCents)}</td>
                  <td className="draws-num" data-label="Prior">{formatMoney(order.priorCents)}</td>
                  <td className="draws-num" data-label="This Draw">{formatMoney(order.currentCents)}</td>
                  {final ? <CloseoutCells approved={order.approvedCents} prior={order.priorCents} current={order.currentCents} />
                    : <td className="draws-num" data-label="Remaining">{formatMoney(order.remainingCents)}</td>}
                </tr>
              ))}
            </tbody>
            {final ? (
              <tfoot><tr className="draws-line-row is-total">
                <th scope="row" className="col-item" data-label="Item">Change orders total</th>
                <td className="draws-num" data-label="Approved">{formatMoney(final['change-orders'].approvedCents)}</td>
                <td className="draws-num" data-label="Prior">{formatMoney(final['change-orders'].billedCents - changeOrderCurrent)}</td>
                <td className="draws-num" data-label="This Draw">{formatMoney(changeOrderCurrent)}</td>
                <td className="draws-num" data-label="Total billed">{formatMoney(final['change-orders'].billedCents)}</td>
                <td className="draws-num" data-label="Variance">{formatVariance(final['change-orders'].varianceCents)}</td>
              </tr></tfoot>
            ) : null}
          </table>
        </div>
      ) : null}

      <section className="packet-contingency" aria-label={contingency.label}>
        <h3>{contingency.label}</h3>
        {contingency.rows.length === 0 ? (
          <p className="draws-meta">No {contingency.label} charges on this Draw.</p>
        ) : (
          <ul className="contingency-rows">
            {contingency.rows.map((row) => (
              <li key={row.rowId}>
                <span className="contingency-desc">{row.description}</span>
                <span className="draws-meta">
                  {row.attributedLabel ? `For ${row.attributedLabel}` : ''}
                  {row.costCode ? `${row.attributedLabel ? ' · ' : ''}Cost code ${row.costCode}` : ''}
                </span>
                <span className="draws-num">{formatMoney(row.amountCents)}</span>
              </li>
            ))}
          </ul>
        )}
        <dl className="draw-totals">
          <div>
            <dt>Approved</dt>
            <dd>{approvedContingencyText(packet)}</dd>
          </div>
          <div>
            <dt>Billed on earlier Draws</dt>
            <dd>{formatMoney(contingency.priorIssuedCents)}</dd>
          </div>
          <div>
            <dt>This Draw</dt>
            <dd>{formatMoney(contingency.currentCents)}</dd>
          </div>
          {final ? <CloseoutRows total={final.contingency} funded={packet.poolFunded !== false} /> : <div className="is-total">
            <dt>Remaining after this Draw</dt>
            <dd>{remainingContingencyText(packet)}</dd>
          </div>}
        </dl>
      </section>

      <dl className="draw-totals packet-due">
        {packet.schema === 'draw-packet/v2' ? packet.charges.map((charge) => (
          <div key={charge.kind}>
            <dt>{charge.kind === 'contingency' ? contingency.label : drawChargeLabels[charge.kind]}</dt>
            <dd>{formatMoney(charge.amountCents)}</dd>
          </div>
        )) : (
          <>
            <div>
              <dt>Fixed-price lines this Draw</dt>
              <dd>{formatMoney(totals.fixedPriceCurrentCents)}</dd>
            </div>
            <div>
              <dt>{contingency.label} this Draw</dt>
              <dd>{formatMoney(totals.contingencyCurrentCents)}</dd>
            </div>
          </>
        )}
        {inclusive ? null : <>
          <div>
            <dt>Before tax</dt>
            <dd>{formatMoney(totals.subtotalCents)}</dd>
          </div>
          <div>
            <dt>{drawTaxLabel(packet.taxRateBps, totals.taxableCents)}</dt>
            <dd>{totals.taxCents == null ? 'Not chosen' : formatMoney(totals.taxCents)}</dd>
          </div>
        </>}
        <div className="is-total">
          <dt>{supporting || packet.schema === 'draw-packet/v2' ? 'This Draw' : 'Amount due this Draw'}</dt>
          <dd>{totals.customerChargeCents == null ? 'Not ready' : formatMoney(totals.customerChargeCents)}</dd>
        </div>
      </dl>
      {packet.digest ? <p className="packet-digest">Packet fingerprint {packet.digest.slice(0, 16)}</p> : null}
    </article>
  );
}
