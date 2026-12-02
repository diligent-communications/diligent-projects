(() => {
  const key = 'diligent.theme.v1';
  const root = document.documentElement;
  try {
    if (new URLSearchParams(location.search).get('theme') === 'default') {
      localStorage.removeItem(key);
      return;
    }
    const copy = JSON.parse(localStorage.getItem(key));
    if (copy?.schema !== 1 || typeof copy.theme !== 'string' ||
      !['system', 'light', 'dark'].includes(copy.mode)) return;

    const { mode } = copy;
    if (mode !== 'system') root.setAttribute('data-mode', mode);
    const form = mode === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : mode;
    const values = copy[form];
    if (!values || typeof values !== 'object' || Array.isArray(values)) return;
    for (const [name, colour] of Object.entries(values)) {
      if (/^[a-z-]+$/.test(name) && typeof colour === 'string' && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(colour)) {
        root.style.setProperty('--theme-' + name, colour);
      }
    }
  } catch {
    // Storage may be blocked or contain an unreadable copy.
  }
})();
