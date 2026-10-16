(async () => {
  const box = document.getElementById('development-config');
  try {
    const response = await fetch('/api/development/config', { cache: 'no-store' });
    if (!response.ok) throw new Error();
    const config = await response.json();
    const list = document.createElement('ul');
    for (const text of [`Launch URL: ${config.launchUrl}`, `Callback URL: ${config.callback}`, `Allowed origin (if LOS requires it): ${config.origin}`, ...config.issues]) {
      const item = document.createElement('li'); item.textContent = text; list.append(item);
    }
    box.replaceChildren(list);
  } catch { box.textContent = 'Development configuration is unavailable. Check the Start App workflow logs.'; }
})();
