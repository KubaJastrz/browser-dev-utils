// Runs in the page's MAIN world at document_start, in every frame.
//
// Emulates prefers-color-scheme and prefers-reduced-motion without chrome.debugger:
//  - every media query in the page's CSSOM that tests one of these features is
//    rewritten so that it evaluates as if the forced value were the real one;
//  - window.matchMedia() is wrapped the same way, and fires `change` when the override changes;
//  - <picture><source media> attributes are rewritten too;
//  - `color-scheme: light dark` (CSS declarations and <meta name="color-scheme">) is
//    pinned to the forced scheme, because light-dark() and the browser's own UI
//    follow that property instead of a media query.
//
// Rewriting trick: each feature has exactly two values. A test that should be true
// becomes `(feature: <real value>)`, one that should be false becomes
// `(feature: <other value>)`. The rest of the query keeps its structure.
//
// Settings arrive from bridge.js (isolated world) as JSON in a CustomEvent.
(() => {
  const GUARD = Symbol.for('browser-dev-utils:page');
  if (window[GUARD]) return;
  Object.defineProperty(window, GUARD, { value: true });

  const EVT_SETTINGS = 'browser-dev-utils:settings';
  const EVT_REQUEST_SETTINGS = 'browser-dev-utils:request-settings';
  const EVT_CROSS_ORIGIN = 'browser-dev-utils:cross-origin-sheet';
  const ID_ATTR = 'data-bdu-sheet-id';
  const REPLACES_ATTR = 'data-bdu-replaces';
  const SOURCE_ORIG_ATTR = 'data-bdu-original-media';

  const realMatchMedia = window.matchMedia.bind(window);

  const FEATURES = {
    'prefers-color-scheme': { setting: 'colorScheme', values: ['light', 'dark'], probe: '(prefers-color-scheme: dark)' },
    'prefers-reduced-motion': { setting: 'reducedMotion', values: ['no-preference', 'reduce'], probe: '(prefers-reduced-motion: reduce)' },
  };
  const FEATURE_RE = /\(\s*(prefers-color-scheme|prefers-reduced-motion)\s*(?::\s*([a-z-]+)\s*)?\)/gi;
  const HAS_FEATURE = /prefers-(?:color-scheme|reduced-motion)/i;

  const overrides = { colorScheme: 'system', reducedMotion: 'system' };
  // Set once any override has been on. From then on the CSSOM is kept in sync,
  // which also restores the original queries when the overrides are turned off.
  let engaged = false;

  // Real (system) values, kept current.
  const real = {};
  for (const [name, f] of Object.entries(FEATURES)) {
    const mql = realMatchMedia(f.probe);
    real[name] = mql.matches ? f.values[1] : f.values[0];
    mql.addEventListener('change', () => {
      real[name] = mql.matches ? f.values[1] : f.values[0];
      if (engaged) refreshAll();
    });
  }

  function transform(query) {
    return query.replace(FEATURE_RE, (match, rawName, rawValue) => {
      const name = rawName.toLowerCase();
      const f = FEATURES[name];
      const forced = overrides[f.setting];
      if (forced === 'system') return match;
      // Boolean form `(feature)` is true for any value except no-preference.
      const wanted = rawValue === undefined ? forced !== 'no-preference' : rawValue.toLowerCase() === forced;
      const realValue = real[name];
      const otherValue = f.values.find((v) => v !== realValue);
      return `(${name}: ${wanted ? realValue : otherValue})`;
    });
  }

  // ---------------------------------------------------------------- CSSOM

  // MediaList -> { orig, applied }. `applied` is the serialized text we last set,
  // so a change made by the page itself is detected and becomes the new original.
  const mediaState = new WeakMap();

  function applyMedia(list) {
    const current = list.mediaText;
    let state = mediaState.get(list);
    if (!state || current !== state.applied) {
      state = { orig: current, applied: current };
      mediaState.set(list, state);
    }
    if (!HAS_FEATURE.test(state.orig)) return;
    const next = transform(state.orig);
    if (next === state.applied) return;
    list.mediaText = next;
    state.applied = list.mediaText;
  }

  // Rule -> { orig, applied, priority } for `color-scheme` declarations, tracked like mediaState.
  const schemeState = new WeakMap();

  // A page that supports both schemes (`color-scheme: light dark`) gets the one the
  // user's preference picks. Pinning the keyword to the forced value has the same
  // effect, and drives light-dark() and native UI. A single scheme, or `only`, is
  // the page's own choice and is left alone.
  function forceScheme(value) {
    const forced = overrides.colorScheme;
    if (forced === 'system') return value;
    const words = value.toLowerCase().split(/\s+/);
    if (words.includes('only') || !words.includes('light') || !words.includes('dark')) return value;
    return forced;
  }

  function applyColorScheme(rule) {
    const style = rule.style;
    if (!style?.getPropertyValue) return;
    const current = style.getPropertyValue('color-scheme');
    let state = schemeState.get(rule);
    if (!state && !current) return;
    if (!state || current !== state.applied) {
      state = { orig: current, applied: current, priority: style.getPropertyPriority('color-scheme') };
      schemeState.set(rule, state);
    }
    const next = forceScheme(state.orig);
    if (next === state.applied) return;
    if (next) style.setProperty('color-scheme', next, state.priority);
    else style.removeProperty('color-scheme');
    state.applied = style.getPropertyValue('color-scheme');
  }

  function walkRules(rules) {
    for (const rule of rules) {
      if (rule.media) applyMedia(rule.media); // CSSMediaRule, CSSImportRule
      if (rule.style && rule.selectorText !== undefined) applyColorScheme(rule); // CSSStyleRule
      if (rule.styleSheet) processSheet(rule.styleSheet); // CSSImportRule
      if (rule.cssRules) walkRules(rule.cssRules); // grouping rules, nested style rules
    }
  }

  function processSheet(sheet) {
    if (sheet.media) applyMedia(sheet.media); // <link media> / <style media>
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      requestCrossOrigin(sheet);
      return;
    }
    walkRules(rules);
  }

  // Cross-origin sheets: bridge.js fetches the CSS through the service worker and
  // inserts a readable <style> copy after the <link>, then disables the original.
  // Only sheets that mention the features are replaced.
  const requestedSheets = new WeakSet();
  let nextSheetId = 1;

  function requestCrossOrigin(sheet) {
    if (requestedSheets.has(sheet)) return;
    if (overrides.colorScheme === 'system' && overrides.reducedMotion === 'system') return;
    const link = sheet.ownerNode;
    if (!(link instanceof HTMLLinkElement) || !link.isConnected || link.getRootNode() !== document) return;
    requestedSheets.add(sheet);
    if (!link.hasAttribute(ID_ATTR)) link.setAttribute(ID_ATTR, String(nextSheetId++));
    document.dispatchEvent(new CustomEvent(EVT_CROSS_ORIGIN, { detail: link.getAttribute(ID_ATTR) }));
  }

  function processSource(source) {
    if (!source.hasAttribute(SOURCE_ORIG_ATTR)) {
      const media = source.getAttribute('media');
      if (!HAS_FEATURE.test(media)) return;
      source.setAttribute(SOURCE_ORIG_ATTR, media);
    }
    const next = transform(source.getAttribute(SOURCE_ORIG_ATTR));
    if (source.getAttribute('media') !== next) source.setAttribute('media', next);
  }

  // <meta name="color-scheme"> is the page's default for the root element.
  const metaState = new WeakMap(); // meta -> { orig, applied }

  function processMeta(meta) {
    const current = meta.getAttribute('content') ?? '';
    let state = metaState.get(meta);
    if (!state || current !== state.applied) {
      state = { orig: current, applied: current };
      metaState.set(meta, state);
    }
    const next = forceScheme(state.orig);
    if (next === state.applied) return;
    meta.setAttribute('content', next);
    state.applied = next;
  }

  // ---------------------------------------------------------- roots & scans

  // The document plus every shadow root created after we started (open or closed).
  const shadowRoots = new Set(); // WeakRef<ShadowRoot>

  function* liveRoots() {
    yield document;
    for (const ref of shadowRoots) {
      const root = ref.deref();
      if (root) yield root;
      else shadowRoots.delete(ref);
    }
  }

  function scanRoot(root) {
    for (const sheet of root.styleSheets) processSheet(sheet);
    for (const sheet of root.adoptedStyleSheets ?? []) processSheet(sheet);
    for (const source of root.querySelectorAll('picture > source[media]')) processSource(source);
    if (root === document) for (const meta of root.querySelectorAll('meta[name="color-scheme" i]')) processMeta(meta);
  }

  let fullScanQueued = false;
  const dirtySheets = new Set();
  let flushQueued = false;

  function queueFlush() {
    if (flushQueued) return;
    flushQueued = true;
    queueMicrotask(flush);
  }

  function flush() {
    flushQueued = false;
    if (fullScanQueued) {
      fullScanQueued = false;
      dirtySheets.clear();
      for (const root of liveRoots()) scanRoot(root);
    } else {
      for (const sheet of dirtySheets) processSheet(sheet);
      dirtySheets.clear();
    }
  }

  function scheduleFullScan() {
    if (!engaged) return;
    fullScanQueued = true;
    queueFlush();
  }

  function markDirty(sheet) {
    if (!engaged || !sheet) return;
    dirtySheets.add(sheet);
    queueFlush();
  }

  function refreshAll() {
    fullScanQueued = true;
    flush();
    for (const wrapper of liveWrappers) wrapper.sync();
  }

  // New/removed/changed <style>, <link> and <source> elements.
  const isStyleNode = (n) =>
    n.nodeName === 'STYLE' || n.nodeName === 'LINK' || n.nodeName === 'SOURCE' || n.nodeName === 'META';
  const containsStyleNode = (n) =>
    n.nodeType === Node.ELEMENT_NODE && (isStyleNode(n) || n.querySelector('style, link, source, meta') !== null);

  function onRemoved(node) {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const links = node.matches(`[${ID_ATTR}]`) ? [node] : node.querySelectorAll(`[${ID_ATTR}]`);
    for (const link of links) {
      if (link.isConnected) continue;
      document.querySelector(`style[${REPLACES_ATTR}="${link.getAttribute(ID_ATTR)}"]`)?.remove();
    }
  }

  const observer = new MutationObserver((mutations) => {
    let relevant = false;
    for (const m of mutations) {
      if (m.type === 'childList') {
        m.removedNodes.forEach(onRemoved);
        if (m.target.nodeName === 'STYLE') relevant = true;
        else for (const n of m.addedNodes) if (containsStyleNode(n)) relevant = true;
      } else if (m.type === 'characterData') {
        if (m.target.parentNode?.nodeName === 'STYLE') relevant = true;
      } else if (isStyleNode(m.target)) {
        relevant = true;
      }
    }
    if (relevant) scheduleFullScan();
  });
  const observeOptions = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['href', 'media', 'rel', 'disabled', 'name', 'content'],
  };
  // <link> sheets become readable only once loaded.
  const onLoad = (e) => {
    if (e.target?.nodeName === 'LINK') scheduleFullScan();
  };

  observer.observe(document, observeOptions);
  document.addEventListener('load', onLoad, true);

  // ------------------------------------------------------------ API hooks

  function hookMethod(proto, name, getSheet, isAsync = false) {
    const original = proto?.[name];
    if (typeof original !== 'function') return;
    Object.defineProperty(proto, name, {
      configurable: true,
      writable: true,
      value: {
        [name](...args) {
          const result = original.apply(this, args);
          if (isAsync) result.then(() => markDirty(getSheet(this)), () => {});
          else markDirty(getSheet(this));
          return result;
        },
      }[name],
    });
  }

  const self = (s) => s;
  hookMethod(CSSStyleSheet.prototype, 'insertRule', self);
  hookMethod(CSSStyleSheet.prototype, 'addRule', self);
  hookMethod(CSSStyleSheet.prototype, 'replaceSync', self);
  hookMethod(CSSStyleSheet.prototype, 'replace', self, true);
  hookMethod(globalThis.CSSGroupingRule?.prototype, 'insertRule', (rule) => rule.parentStyleSheet);

  for (const proto of [Document.prototype, ShadowRoot.prototype]) {
    const desc = Object.getOwnPropertyDescriptor(proto, 'adoptedStyleSheets');
    if (!desc?.set) continue;
    Object.defineProperty(proto, 'adoptedStyleSheets', {
      ...desc,
      set(value) {
        desc.set.call(this, value);
        scheduleFullScan();
      },
    });
  }

  const originalAttachShadow = Element.prototype.attachShadow;
  Object.defineProperty(Element.prototype, 'attachShadow', {
    configurable: true,
    writable: true,
    value: function attachShadow(init) {
      const root = originalAttachShadow.call(this, init);
      shadowRoots.add(new WeakRef(root));
      observer.observe(root, observeOptions);
      root.addEventListener('load', onLoad, true);
      scheduleFullScan();
      return root;
    },
  });

  // ------------------------------------------------------------ matchMedia

  // Wrappers that have listeners. Real MediaQueryLists with listeners are kept
  // alive by the browser too, so holding these strongly does not add a leak.
  const liveWrappers = new Set();

  function createMediaQueryList(query) {
    const media = realMatchMedia(query).media;
    const mql = Object.create(MediaQueryList.prototype);
    const listeners = new Map(); // listener -> { once }
    let onchange = null;
    let live = false;
    let inner = null;
    let innerQuery = null;
    let last;

    const dispatch = (event) => {
      if (typeof onchange === 'function') onchange.call(mql, event);
      for (const [listener, { once }] of [...listeners]) {
        if (once) listeners.delete(listener);
        if (typeof listener === 'function') listener.call(mql, event);
        else listener?.handleEvent?.(event);
      }
      return true;
    };

    const check = () => {
      const matches = inner.matches;
      if (matches === last) return;
      last = matches;
      dispatch(new MediaQueryListEvent('change', { matches, media }));
    };

    const wrapper = {
      sync() {
        const q = transform(query);
        if (q !== innerQuery) {
          inner?.removeEventListener('change', check);
          inner = realMatchMedia(q);
          innerQuery = q;
          inner.addEventListener('change', check);
        }
        check();
      },
    };

    const goLive = () => {
      if (live) return;
      live = true;
      last = realMatchMedia(transform(query)).matches;
      wrapper.sync();
      liveWrappers.add(wrapper);
    };

    const addEventListener = (type, listener, options) => {
      if (type !== 'change' || !listener) return;
      if (!listeners.has(listener)) listeners.set(listener, { once: typeof options === 'object' && !!options?.once });
      goLive();
    };
    const removeEventListener = (type, listener) => {
      if (type === 'change') listeners.delete(listener);
    };

    Object.defineProperties(mql, {
      media: { get: () => media, enumerable: true, configurable: true },
      matches: {
        get: () => (live ? inner.matches : realMatchMedia(transform(query)).matches),
        enumerable: true,
        configurable: true,
      },
      onchange: {
        get: () => onchange,
        set: (fn) => {
          onchange = typeof fn === 'function' ? fn : null;
          if (onchange) goLive();
        },
        enumerable: true,
        configurable: true,
      },
      addEventListener: { value: addEventListener, configurable: true, writable: true },
      removeEventListener: { value: removeEventListener, configurable: true, writable: true },
      addListener: { value: (fn) => addEventListener('change', fn), configurable: true, writable: true },
      removeListener: { value: (fn) => removeEventListener('change', fn), configurable: true, writable: true },
      dispatchEvent: { value: dispatch, configurable: true, writable: true },
    });
    return mql;
  }

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: function matchMedia(query) {
      if (arguments.length === 0) return realMatchMedia();
      const q = String(query);
      return HAS_FEATURE.test(q) ? createMediaQueryList(q) : realMatchMedia(q);
    },
  });

  // -------------------------------------------------------------- settings

  function applySettings(settings) {
    let changed = false;
    for (const key of Object.keys(overrides)) {
      const value = settings?.[key] ?? 'system';
      if (overrides[key] !== value) {
        overrides[key] = value;
        changed = true;
      }
    }
    if (overrides.colorScheme !== 'system' || overrides.reducedMotion !== 'system') engaged = true;
    if (changed && engaged) refreshAll();
  }

  document.addEventListener(EVT_SETTINGS, (e) => {
    try {
      applySettings(JSON.parse(e.detail));
    } catch {
      // Malformed event: ignore.
    }
  });
  document.dispatchEvent(new CustomEvent(EVT_REQUEST_SETTINGS));
})();
