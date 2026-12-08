// Runs before first paint (blocking, in <head>) so the saved light/dark choice never flashes the wrong theme.
try {
  const mode = localStorage.getItem('tgfwd-theme');
  if (mode === 'light' || mode === 'dark') document.documentElement.dataset.theme = mode;
} catch {
  /* storage blocked: follow the system setting */
}
