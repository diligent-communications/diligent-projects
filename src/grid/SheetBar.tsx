import { useRef, type ReactNode } from 'react';

export function SheetBar({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="sheet-bar">
      <div className="sheet-bar-group">{children}</div>
      {right && <div className="sheet-bar-group sheet-bar-right">{right}</div>}
    </div>
  );
}

/** The host owns the text and which rows match. */
export function SheetFilter({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  function clear() {
    onChange('');
    input.current?.focus();
  }
  return (
    <div className="sheet-filter">
      <input
        ref={input}
        type="text"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !value) return;
          event.preventDefault();
          event.stopPropagation();
          clear();
        }}
      />
      {value && <button type="button" aria-label={`Clear ${label}`} className="sheet-filter-clear" onClick={clear}>×</button>}
    </div>
  );
}
