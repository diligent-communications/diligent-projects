import { rowToggleKey } from './row-toggle-keys.ts';

/** The host supplies the expanded state and the rows it reveals. */
export function RowToggle({ name, expanded, onToggle }: {
  name: string;
  expanded: boolean;
  onToggle: (expanded: boolean) => void;
}) {
  return (
    <button
      type="button"
      className="row-toggle"
      aria-expanded={expanded}
      onClick={() => onToggle(!expanded)}
      onKeyDown={(event) => {
        const action = rowToggleKey(event.key, expanded);
        if (!action) return;
        event.stopPropagation();
        if (action === 'click') return;
        event.preventDefault();
        if (action === 'open' || action === 'close') onToggle(action === 'open');
        if (action === 'previous' || action === 'next') {
          const row = event.currentTarget.closest('.tabulator-row');
          const adjacent = action === 'previous' ? row?.previousElementSibling : row?.nextElementSibling;
          adjacent?.querySelector<HTMLButtonElement>('.row-toggle')?.focus();
        }
      }}
    >
      <span className="row-toggle-chevron" aria-hidden="true" />
      <span className="row-toggle-name">{name}</span>
    </button>
  );
}
