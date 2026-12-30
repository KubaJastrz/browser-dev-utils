import { DEFAULTS, loadSettings, saveSettings } from '../shared/settings.js';

const form = document.getElementById('settings');

function render(settings) {
  for (const [key, value] of Object.entries(settings)) {
    const field = form.elements[key];
    if (!field) continue;
    if (typeof value === 'boolean') field.checked = value;
    else field.value = value;
  }
}

form.addEventListener('change', (e) => {
  const { name, type, checked, value } = e.target;
  if (!(name in DEFAULTS)) return;
  saveSettings({ [name]: type === 'checkbox' ? checked : value });
});

document.getElementById('reset').addEventListener('click', () => {
  saveSettings({ ...DEFAULTS });
  render(DEFAULTS);
});

chrome.storage.onChanged.addListener(async (_changes, area) => {
  if (area === 'local') render(await loadSettings());
});

render(await loadSettings());
