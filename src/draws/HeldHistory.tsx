import type { ArchivedFigure, DrawBook } from './model.ts';
import { sheetMoney } from './DrawHelperPanel.tsx';
import { heldHistoryView } from './sheet-figures.ts';

function Figures({ title, figures }: { title: string; figures: readonly ArchivedFigure[] }) {
  if (figures.length === 0) return null;
  return <div>
    <dt>{title}</dt>
    {figures.map((figure, index) => <dd key={`${figure.sourceRef}-${index}`}>{figure.label} <strong className="money">{sheetMoney(figure.cents)}</strong></dd>)}
  </div>;
}

/**
 * A job carried with its billing held: the source's figures as history, kept apart by standing, and the submitted
 * Draws as billed to date. Nothing here is a contract total, a balance or money available to bill.
 */
export function HeldHistoryFacts({ book }: { book: DrawBook }) {
  const held = heldHistoryView(book);
  if (!held) return null;
  return <section className="draws-held-history no-print" aria-label="Held billing history">
    <p className="is-banner alert-strip is-attention" role="note">
      Billing is held until a contract and funding basis is approved. These figures are history from earlier records, not a balance to bill.
    </p>
    <dl>
      <div>
        <dt>Billed to date (submitted, not payments)</dt>
        <dd><strong className="money">{sheetMoney(held.billedToDateCents)}</strong></dd>
      </div>
      <Figures title="Archived, as recorded" figures={held.archived} />
      <Figures title="Approved in the earlier records" figures={held.approved} />
      <Figures title="Pending, not authorized" figures={held.pending} />
    </dl>
    <p className="draws-meta">{held.computedLimits}</p>
  </section>;
}
