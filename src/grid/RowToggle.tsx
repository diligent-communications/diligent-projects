import { rowToggleKey } from './row-toggle-keys.ts';

/** The host supplies the expanded state and the rows it reveals. */
export function RowToggle({ name, expanded, onToggle, fixedOpen }: {
  name: string;
  expanded: boolean;
  onToggle: (expanded: boolean) => void;
  fixedOpen?: boolean;
}) {
  return (
    <button
      type="button"
      className="row-toggle"
      aria-expanded={expanded}
      aria-disabled={fixedOpen || undefined}
      onClick={() => { if (!fixedOpen) onToggle(!expanded); }}
      onKeyDown={(event) => {
        const action = rowToggleKey(event.key, expanded);
        if (!action) return;
        event.stopPropagation();
        if (action === 'click') return;
        event.preventDefault();
        if (!fixedOpen && (action === 'open' || action === 'close')) onToggle(action === 'open');
        if (action === 'previous' || action === 'next') {
          const row = event.currentTarget.closest('.tabulator-row');
          const sibling = action === 'previous' ? 'previousElementSibling' : 'nextElementSibling';
          for (let adjacent = row?.[sibling]; adjacent; adjacent = adjacent[sibling]) {
            const toggle = adjacent.querySelector<HTMLButtonElement>('.row-toggle');
            if (toggle) {
              toggle.focus();
              break;
            }
          }
        }
      }}
    >
      <span className="row-toggle-chevron" aria-hidden="true" />
      <span className="row-toggle-name">{name}</span>
    </button>
  );
}
