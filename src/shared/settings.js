// Settings schema shared by the popup and the service worker.
// src/content/bridge.js keeps its own copy of DEFAULTS because content scripts cannot import modules.

export const DEFAULTS = Object.freeze({
  /** 'system' | 'light' | 'dark' */
  colorScheme: 'system',
  /** 'system' | 'reduce' | 'no-preference' */
  reducedMotion: 'system',
  /** 'none' | 'protanopia' | 'deuteranopia' */
  colorVision: 'none',
  /** boolean */
  grayscale: false,
});

export async function loadSettings() {
  return chrome.storage.local.get(DEFAULTS);
}

export function saveSettings(patch) {
  return chrome.storage.local.set(patch);
}

export function countActive(settings) {
  let n = 0;
  if (settings.colorScheme !== DEFAULTS.colorScheme) n++;
  if (settings.reducedMotion !== DEFAULTS.reducedMotion) n++;
  if (settings.colorVision !== DEFAULTS.colorVision) n++;
  if (settings.grayscale !== DEFAULTS.grayscale) n++;
  return n;
}
