// Light / dark theme, chosen in the Settings panel. The saved choice lives in localStorage under
// "fts-theme", shared with the homepage (same origin); index.html applies it before first paint.
// Without a saved choice the OS preference decides (handled in style.css).
const root = document.documentElement;
const dark = matchMedia('(prefers-color-scheme: dark)');
const current = () => root.dataset.theme || (dark.matches ? 'dark' : 'light');

function sync() {
  const theme = current();
  for (const btn of document.querySelectorAll('[data-theme-set]')) {
    btn.setAttribute('aria-checked', String(btn.dataset.themeSet === theme));
  }
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    meta.setAttribute('content', theme === 'dark' ? '#030403' : '#f1f1ee');
  }
}

for (const btn of document.querySelectorAll('[data-theme-set]')) {
  btn.addEventListener('click', () => {
    root.dataset.theme = btn.dataset.themeSet;
    try { localStorage.setItem('fts-theme', root.dataset.theme); } catch (e) { /* private mode */ }
    sync();
  });
}
dark.addEventListener('change', sync);
sync();
