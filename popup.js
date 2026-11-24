import { modusIcon } from './src/ui-icons.js';
import { loadSettings } from './src/settings.js';

const status = document.getElementById('settings-status');
const version = document.getElementById('ext-version');
const controls = [...document.querySelectorAll('.toggle-row input')];

function showError(message) {
  status.textContent = message;
  status.hidden = false;
}

async function init() {
  version.textContent = `v${chrome.runtime.getManifest().version}`;
  const settings = await loadSettings();
  for (const control of controls) {
    const row = control.closest('[data-key]');
    const { key, icon } = row.dataset;
    row.insertAdjacentHTML('afterbegin', modusIcon(icon));
    control.checked = Boolean(settings[key]);
    control.disabled = false;
    control.addEventListener('change', async () => {
      const previous = settings[key];
      const next = control.checked;
      control.disabled = true;
      status.hidden = true;
      try {
        await chrome.storage.local.set({ [key]: next });
        settings[key] = next;
      } catch {
        control.checked = previous;
        showError('Could not save this setting.');
      } finally {
        control.disabled = false;
      }
    });
  }
}

init().catch(() => showError('Could not load Modus settings.'));
