export const themeKey = 'diligent.theme.v1';
export const themeModes = Object.freeze(['system', 'light', 'dark']);
export const defaultChoice = Object.freeze({ mode: 'system', theme: 'github' });
export const deviceScheme = '(prefers-color-scheme: dark)';

function validValues(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return [];
  return Object.entries(values).filter(([name, colour]) =>
    /^[a-z-]+$/.test(name) && typeof colour === 'string' && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(colour));
}

export function readTheme(storage) {
  try {
    const copy = JSON.parse(storage.getItem(themeKey));
    if (copy?.schema !== 1 || typeof copy.theme !== 'string' || !themeModes.includes(copy.mode)) return null;
    const { schema, mode, theme } = copy;
    return {
      schema, mode, theme,
      ...(copy.light === undefined ? {} : { light: Object.fromEntries(validValues(copy.light)) }),
      ...(copy.dark === undefined ? {} : { dark: Object.fromEntries(validValues(copy.dark)) }),
    };
  } catch {
    return null;
  }
}

export function writeTheme(storage, choice) {
  try {
    storage.setItem(themeKey, JSON.stringify({ ...choice, schema: 1 }));
  } catch {
    // The installed choice still works for the current visit.
  }
}

export function themeForm(mode, device) {
  return mode === 'system' ? (device.matches ? 'dark' : 'light') : mode;
}

export function applyMode(document, mode) {
  const root = document.documentElement;
  if (mode === 'system') root.removeAttribute('data-mode');
  else root.setAttribute('data-mode', mode);
}

export function applyValues(document, values) {
  const { style } = document.documentElement;
  for (let i = style.length - 1; i >= 0; i--) {
    const property = style.item(i);
    if (property.startsWith('--theme-')) style.removeProperty(property);
  }
  for (const [name, colour] of validValues(values)) style.setProperty('--theme-' + name, colour);
}

export function watchDevice(device, update) {
  device.addEventListener('change', update);
  return () => device.removeEventListener('change', update);
}
