// Points the hero button at the right download for the visitor's system.
(() => {
  const ua = navigator.userAgent;
  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  // Phones and tablets keep the Windows default; Android also reports "Linux".
  let os = 'windows';
  if (/android|iphone|ipad/i.test(ua)) os = 'windows';
  else if (/mac/i.test(platform) || /Macintosh|Mac OS X/.test(ua)) os = 'mac';
  else if (/linux/i.test(platform) || /Linux|X11|CrOS/.test(ua)) os = 'linux';

  // Hero button
  let downloads = {};
  try {
    downloads = JSON.parse(document.getElementById('release-data').textContent) || {};
  } catch {
    downloads = {};
  }
  const hero = document.getElementById('hero-download');
  const choice = downloads[os];
  if (choice) {
    hero.href = choice.url;
    document.getElementById('hero-label').textContent = choice.label;
    document.getElementById('hero-meta').textContent = choice.meta;
  } else if (os === 'mac') {
    hero.href = '#download';
    document.getElementById('hero-label').textContent = 'See downloads';
    document.getElementById('hero-meta').textContent = 'Not yet available for macOS';
  }

})();

// Light and dark theme. Follows the system until the visitor picks one.
(() => {
  const root = document.documentElement;
  const button = document.getElementById('theme-toggle');
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const current = () => root.dataset.theme || (system.matches ? 'dark' : 'light');
  const sync = () => {
    const next = current() === 'dark' ? 'light' : 'dark';
    button.setAttribute('aria-label', `Switch to ${next} theme`);
    button.title = `Switch to ${next} theme`;
  };
  button.hidden = false;
  sync();
  system.addEventListener('change', sync);
  button.addEventListener('click', () => {
    root.dataset.theme = current() === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('theme', root.dataset.theme); } catch {}
    sync();
  });
})();
