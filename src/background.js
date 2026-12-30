import { countActive, loadSettings } from './shared/settings.js';

async function updateBadge() {
  const n = countActive(await loadSettings());
  await chrome.action.setBadgeBackgroundColor({ color: '#db2777' });
  await chrome.action.setBadgeTextColor?.({ color: '#ffffff' });
  await chrome.action.setBadgeText({ text: n ? String(n) : '' });
}

// Content scripts are only injected into pages loaded after install, so inject
// into the tabs that are already open. Both scripts guard against running twice.
async function injectIntoOpenTabs() {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file://*/*'] });
  for (const tab of tabs) {
    const target = { tabId: tab.id, allFrames: true };
    try {
      await chrome.scripting.executeScript({ target, files: ['src/content/page.js'], world: 'MAIN' });
      await chrome.scripting.executeScript({ target, files: ['src/content/bridge.js'] });
    } catch {
      // Restricted page (Chrome Web Store, discarded tab, ...): ignore.
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  updateBadge();
  injectIntoOpenTabs();
});
chrome.runtime.onStartup.addListener(updateBadge);
chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === 'local') updateBadge();
});

// The page cannot read the rules of a cross-origin stylesheet, so its media
// queries cannot be rewritten in place. The content script asks for the CSS text
// here instead. Credentials are omitted and only text/css is returned, so a page
// cannot use this to read anything it could not fetch anonymously as a stylesheet.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'fetch-css') return false;
  fetchCss(message.url).then(sendResponse, () => sendResponse(null));
  return true;
});

async function fetchCss(url) {
  const { protocol } = new URL(url);
  if (protocol !== 'http:' && protocol !== 'https:') return null;
  const res = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
  if (!res.ok) return null;
  if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('text/css')) return null;
  return { text: await res.text(), url: res.url };
}
