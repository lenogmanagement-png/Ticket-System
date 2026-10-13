// Ticketing-only browser preference, applied before CSS to avoid a theme flash.
(() => {
  const key = 'ticketing-theme';
  let current = 'light';
  try { current = localStorage.getItem(key) === 'dark' ? 'dark' : 'light'; } catch { /* Storage is optional. */ }
  function apply(theme) {
    current = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = current;
    document.querySelectorAll('[data-theme-toggle]').forEach(button => {
      const target = current === 'dark' ? 'Light Theme' : 'Dark Theme';
      button.setAttribute('aria-label', `Switch to ${target}`);
      button.setAttribute('aria-pressed', String(current === 'dark'));
      button.title = `Switch to ${target}`;
      const label = button.querySelector('.theme-label');
      if (label) label.textContent = target;
    });
  }
  function bind(root = document) {
    root.querySelectorAll('[data-theme-toggle]').forEach(button => {
      if (button.dataset.themeBound) return;
      button.dataset.themeBound = 'true';
      button.addEventListener('click', () => {
        apply(current === 'dark' ? 'light' : 'dark');
        try { localStorage.setItem(key, current); } catch { /* Keep the current page usable. */ }
      });
    });
    apply(current);
  }
  apply(current);
  document.addEventListener('DOMContentLoaded', () => bind());
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
  window.TicketingTheme = { bind };
})();
