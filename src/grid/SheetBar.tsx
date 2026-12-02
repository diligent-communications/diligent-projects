import { useId, useRef, type ReactNode } from 'react';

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

export function SheetChoices({ narrow, children }: { narrow: boolean; children: ReactNode }) {
  const id = useId();
  if (!narrow) return <>{children}</>;
  return <>
    <button type="button" className="button" aria-label="More sheet controls" popoverTarget={id}>More</button>
    <div id={id} popover="auto" className="sheet-choices-menu" role="group" aria-label="Sheet controls">
      {children}
    </div>
  </>;
}

export function SheetChoice<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: readonly T[];
  onChange: (value: T) => void;
}) {
  return <label className="sheet-choice">
    <span>{label}:</span>
    <select value={value} onChange={(event) => {
      const next = options.find((option) => option === event.currentTarget.value);
      if (next !== undefined) onChange(next);
    }}>
      {options.map((option) => <option key={option}>{option}</option>)}
    </select>
  </label>;
}

export function SheetCount({ shown, total, noun }: { shown: number; total: number; noun: string }) {
  return <span className="sheet-bar-status" role="status">{shown < total ? `${shown} of ${total} ${noun}` : null}</span>;
}
