/** A button handles Enter and Space with its native click. Directional keys belong to the toggle. */
export function rowToggleKey(key: string, expanded: boolean) {
  switch (key) {
    case 'Enter':
    case ' ': return 'click';
    case 'ArrowRight': return expanded ? 'stay' : 'open';
    case 'ArrowLeft': return expanded ? 'close' : 'stay';
    case 'ArrowUp': return 'previous';
    case 'ArrowDown': return 'next';
    default: return null;
  }
}
