<img src="assets/icon.svg" width="64" height="64" alt="">

# browser-dev-utils

A Chrome extension that controls how pages render. Click the toolbar icon to open the panel:

- **Color scheme**: force `prefers-color-scheme` to light or dark.
- **Motion**: force `prefers-reduced-motion` to `reduce` or `no-preference`.
- **Color vision**: simulate protanopia or deuteranopia (red-green color blindness).
- **Grayscale**: render pages in grayscale.

Settings apply to all tabs and are kept across reloads and browser restarts. The toolbar badge shows how many overrides are on.

## Install

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder.

There is no build step. After you edit a file, click the reload button on the extension card.

## How it works

| Part | File | Job |
| --- | --- | --- |
| Popup | `src/popup/` | Writes settings to `chrome.storage.local`. |
| Page script (MAIN world) | `src/content/page.js` | Emulates the media features. |
| Bridge (isolated world) | `src/content/bridge.js` | Sends settings to the page script, applies filters, replaces cross-origin stylesheets. |
| Service worker | `src/background.js` | Sets the badge, fetches cross-origin CSS, injects into tabs that are open at install. |

**Media feature emulation.** The extension does not use `chrome.debugger`, because it shows a "started debugging this browser" bar. Instead, the page script rewrites every media query that tests `prefers-color-scheme` or `prefers-reduced-motion`. Each feature has two values, so a test that must be true becomes `(feature: <real value>)` and a test that must be false becomes `(feature: <other value>)`. The rewrite covers:

- `@media` and `@import` rules, including nested rules, and `<link media>` / `<style media>`.
- Rules added at runtime with `insertRule`, `replace` and `replaceSync` (CSS-in-JS).
- Shadow roots (open and closed) and `adoptedStyleSheets`.
- `<picture><source media>`.
- `window.matchMedia()`, including `change` events when an override changes.

**`color-scheme`.** Sites that use `color-scheme: light dark` with `light-dark()` (MDN, for example) follow the browser's real preference, not a media query. For the color scheme override, the page script rewrites each `color-scheme` declaration that lists both `light` and `dark` (and `<meta name="color-scheme">`) to the forced value. Declarations for a single scheme, or with `only`, are the page's own choice and stay as they are. Turning the override off restores the original values.

The page script cannot read cross-origin stylesheets. The service worker fetches them without credentials (`text/css` only), and the bridge inserts a readable copy after the `<link>`. This happens only for sheets that contain the features.

**Color vision and grayscale.** These use a CSS `filter` on `<html>`, in the top frame only. Color vision uses an SVG `feColorMatrix` with the Machado et al. (2009) matrices, which DevTools also uses.

## Limitations

- Settings load asynchronously, so a script that reads `matchMedia` very early can see the real value first. It then gets a `change` event.
- `color-scheme` set in an inline `style` attribute is not rewritten.
- Declarative shadow DOM (`<template shadowrootmode>`) and cross-origin stylesheets inside shadow roots are not rewritten.
- The extension cannot run on `chrome://` pages or the Chrome Web Store.
