// Theme preference: "auto" (follow the OS), "light" or "dark". Loaded in <head> so the
// theme is applied before first paint.
const KEY = 'theme';
const ORDER = ['auto', 'light', 'dark'];
const LABEL = { auto: 'Theme: auto', light: 'Theme: light', dark: 'Theme: dark' };

function load() {
  try {
    const v = localStorage.getItem(KEY);
    return ORDER.includes(v) ? v : 'auto';
  } catch { return 'auto'; }
}

function apply(mode) {
  const root = document.documentElement;
  if (mode === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', mode);
}

let mode = load();
apply(mode);

document.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  const sync = () => {
    btn.textContent = LABEL[mode];
    btn.setAttribute('aria-label', `${LABEL[mode]}. Click to change.`);
  };
  sync();
  btn.addEventListener('click', () => {
    mode = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
    apply(mode);
    try { localStorage.setItem(KEY, mode); } catch { /* no storage */ }
    sync();
  });
});
