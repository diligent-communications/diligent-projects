const panes = { month: 'numeric', day: 'numeric', year: 'numeric' } as const;
const headers = { weekday: 'short', month: 'short', day: 'numeric' } as const;

/** Date-only values keep their calendar day. Timestamps use the viewer's local day. */
export function displayDate(value: string | null | undefined, form: 'header' | 'short' = 'short'): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const options = form === 'header' ? headers : panes;
  const timeZone = /^\d{4}-\d{2}-\d{2}$/.test(value) ? 'UTC' : undefined;
  return date.toLocaleDateString('en-US', { ...options, timeZone }).replace(',', '');
}
