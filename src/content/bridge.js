// Runs in the extension's isolated world at document_start, in every frame.
//  - Reads settings from chrome.storage and forwards them to page.js (MAIN world).
//  - Applies the color vision / grayscale filter on the top frame's <html>.
//  - Replaces cross-origin stylesheets that page.js cannot read with a readable copy.
//
// DOM changes that need inline <style> are made here, not in page.js, because the
// isolated world is not subject to the page's Content-Security-Policy.
(() => {
  const GUARD = Symbol.for('browser-dev-utils:bridge');
  // After an extension reload the old bridge is orphaned; replace it.
  if (globalThis[GUARD]?.()) return;

  const DEFAULTS = { colorScheme: 'system', reducedMotion: 'system', colorVision: 'none', grayscale: false };
  const EVT_SETTINGS = 'browser-dev-utils:settings';
  const EVT_REQUEST_SETTINGS = 'browser-dev-utils:request-settings';
  const EVT_CROSS_ORIGIN = 'browser-dev-utils:cross-origin-sheet';
  const ID_ATTR = 'data-bdu-sheet-id';
  const REPLACES_ATTR = 'data-bdu-replaces';
  const FILTER_STYLE_ID = 'browser-dev-utils-filter-style';
  const FILTER_SVG_ID = 'browser-dev-utils-filter-svg';
  const HAS_FEATURE = /prefers-(?:color-scheme|reduced-motion)|color-scheme\s*:/i;

  // Machado, Oliveira & Fernandes (2009), severity 1.0. These matrices are for
  // linear RGB, which is feColorMatrix's default color-interpolation-filters.
  const CVD_MATRICES = {
    protanopia: [
      [0.152286, 1.052583, -0.204868],
      [0.114503, 0.786281, 0.099216],
      [-0.003882, -0.048116, 1.051998],
    ],
    deuteranopia: [
      [0.367322, 0.860646, -0.227968],
      [0.280085, 0.672501, 0.047413],
      [-0.01182, 0.04294, 0.968881],
    ],
  };

  const isTop = window === window.top;
  let settings = null;

  const alive = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };
  Object.defineProperty(globalThis, GUARD, { value: alive, configurable: true });

  function pushToPage() {
    if (settings) document.dispatchEvent(new CustomEvent(EVT_SETTINGS, { detail: JSON.stringify(settings) }));
  }

  function update() {
    pushToPage();
    if (isTop) applyFilters();
  }

  chrome.storage.local.get(DEFAULTS).then((stored) => {
    settings = stored;
    update();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !settings) return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key in DEFAULTS) settings[key] = newValue ?? DEFAULTS[key];
    }
    update();
  });

  document.addEventListener(EVT_REQUEST_SETTINGS, pushToPage);

  // --------------------------------------------------------------- filters

  function ensureFilterSvg() {
    if (document.getElementById(FILTER_SVG_ID)) return;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.id = FILTER_SVG_ID;
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    for (const [name, m] of Object.entries(CVD_MATRICES)) {
      const filter = document.createElementNS(NS, 'filter');
      filter.id = `browser-dev-utils-${name}`;
      const matrix = document.createElementNS(NS, 'feColorMatrix');
      matrix.setAttribute('type', 'matrix');
      matrix.setAttribute('values', [...m.map((row) => [...row, 0, 0]), [0, 0, 0, 1, 0]].flat().join(' '));
      filter.append(matrix);
      svg.append(filter);
    }
    document.documentElement.append(svg);
  }

  function applyFilters() {
    const parts = [];
    if (settings.colorVision in CVD_MATRICES) parts.push(`url("#browser-dev-utils-${settings.colorVision}")`);
    if (settings.grayscale) parts.push('grayscale(1)');

    let style = document.getElementById(FILTER_STYLE_ID);
    if (!parts.length) {
      style?.remove();
      document.getElementById(FILTER_SVG_ID)?.remove();
      return;
    }
    ensureFilterSvg();
    if (!style) {
      style = document.createElement('style');
      style.id = FILTER_STYLE_ID;
      document.documentElement.append(style);
    }
    style.textContent =
      `#${FILTER_SVG_ID} { position: absolute !important; width: 0 !important; height: 0 !important; }\n` +
      `html { filter: ${parts.join(' ')} !important; }`;
  }

  // ---------------------------------------------------- cross-origin sheets

  function absolutizeUrls(css, base) {
    const abs = (u) => {
      if (/^(?:data:|#)/i.test(u)) return u;
      try {
        return new URL(u, base).href;
      } catch {
        return u;
      }
    };
    return css
      .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]*))\s*\)/gi, (_m, dq, sq, bare) =>
        `url(${JSON.stringify(abs(dq ?? sq ?? bare))})`,
      )
      .replace(/@import\s+(?:"([^"]*)"|'([^']*)')/gi, (_m, dq, sq) => `@import ${JSON.stringify(abs(dq ?? sq))}`);
  }

  document.addEventListener(EVT_CROSS_ORIGIN, async (e) => {
    const id = String(e.detail);
    const link = document.querySelector(`link[${ID_ATTR}="${CSS.escape(id)}"]`);
    // Only stylesheets the page really loaded.
    if (!link?.sheet || !/\bstylesheet\b/i.test(link.rel) || !link.href) return;
    const sheet = link.sheet;

    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: 'fetch-css', url: link.href });
    } catch {
      return;
    }
    if (!res || !HAS_FEATURE.test(res.text) || link.sheet !== sheet || !link.isConnected) return;

    document.querySelector(`style[${REPLACES_ATTR}="${CSS.escape(id)}"]`)?.remove();
    const style = document.createElement('style');
    style.setAttribute(REPLACES_ATTR, id);
    if (link.media) style.media = link.media;
    style.textContent = absolutizeUrls(res.text, res.url);
    link.after(style);
    sheet.disabled = true;
  });
})();
