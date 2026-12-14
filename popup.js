import { loadSettings } from './src/settings.js';
import { availableUpdate, checkReleaseMessage, releaseStateKey } from './src/release-updates.js';

const groups = {
  activity: [
    ['modelBadge', 'Response model', 'See the model ChatGPT reports.'],
    ['contextBar', 'Context usage', 'See reported tokens in Chat Activity.'],
    ['contextWarning', 'Context warning', 'Alert at 90% when usage and window are reported.'],
  ],
  workspace: [
    ['lagFix', 'Long-chat rendering', 'Defer rendering offscreen turns.'],
    ['compactSidebar', 'Sidebar shortcuts', 'Group tools and tighten chat spacing.'],
    ['bulkActions', 'Chat selection', 'Select chats to export, archive, or delete.'],
    ['dateGroups', 'Group by date', 'Add collapsible groups when ChatGPT reports dates.'],
    ['saveTranscripts', 'Save transcripts', 'Save opened chats locally for export.'],
  ],
};

const status = document.getElementById('settings-status');
const tabList = document.querySelector('.settings-tabs');
const tabs = [...tabList.querySelectorAll('[role="tab"]')];

function selectTab(activeTab) {
  for (const tab of tabs) {
    const selected = tab === activeTab;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
  }
}

for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab));
}

tabList.addEventListener('keydown', event => {
  const index = tabs.indexOf(event.target);
  const last = tabs.length - 1;
  if (index < 0) return;
  let next;
  switch (event.key) {
    case 'ArrowLeft': next = index > 0 ? index - 1 : last; break;
    case 'ArrowRight': next = index < last ? index + 1 : 0; break;
    case 'Home': next = 0; break;
    case 'End': next = last; break;
    default: return;
  }
  event.preventDefault();
  selectTab(tabs[next]);
  tabs[next].focus();
});

function showError(message) {
  status.textContent = message;
  status.hidden = false;
}

function createSetting([key, name, description]) {
  const row = document.createElement('div');
  row.className = 'setting';
  const label = document.createElement('label');
  label.htmlFor = key;
  const heading = document.createElement('span');
  heading.id = key + '-label';
  heading.textContent = name;
  const detail = document.createElement('small');
  detail.id = key + '-description';
  detail.textContent = description;
  label.append(heading, detail);

  const control = document.createElement('input');
  control.type = 'checkbox';
  control.id = key;
  control.setAttribute('role', 'switch');
  control.setAttribute('aria-labelledby', heading.id);
  control.setAttribute('aria-describedby', detail.id);
  control.disabled = true;
  row.append(label, control);
  return { key, row, control };
}

async function init() {
  document.getElementById('ext-version').textContent = `v${chrome.runtime.getManifest().version}`;
  const controls = [];
  for (const [group, definitions] of Object.entries(groups)) {
    const list = document.getElementById(`${group}-settings`);
    for (const definition of definitions) {
      const setting = createSetting(definition);
      controls.push(setting);
      list.append(setting.row);
    }
  }

  const settings = await loadSettings();
  for (const { key, control } of controls) {
    control.checked = settings[key];
    control.disabled = false;
    let pending = null;
    control.addEventListener('change', async () => {
      if (pending !== null) {
        control.checked = pending;
        return;
      }
      pending = control.checked;
      control.setAttribute('aria-disabled', 'true');
      status.hidden = true;
      try {
        await chrome.storage.local.set({ [key]: pending });
        settings[key] = pending;
      } catch {
        control.checked = settings[key];
        showError('Could not save this setting.');
      } finally {
        pending = null;
        control.removeAttribute('aria-disabled');
      }
    });
  }
}

function showReleaseUpdate(update) {
  const notice = document.getElementById('release-notice');
  const announcement = document.getElementById('release-announcement');
  const link = document.getElementById('release-link');
  if (!update) {
    notice.hidden = true;
    link.removeAttribute('href');
    announcement.textContent = '';
    return;
  }
  // Start the one-shot animation only when the notice first appears.
  const art = document.getElementById('release-art');
  if (art) art.replaceWith(art.content);
  const version = 'Modus v' + update.version;
  link.href = update.url;
  document.getElementById('release-version').textContent = version;
  notice.hidden = false;
  const label = version + ' is ready to download';
  if (announcement.textContent !== label) announcement.textContent = label;
}

async function refreshPopupRelease() {
  const { version } = chrome.runtime.getManifest();
  const stored = await chrome.storage.local.get(releaseStateKey).catch(() => ({}));
  showReleaseUpdate(availableUpdate(stored[releaseStateKey], version));
  const update = await chrome.runtime.sendMessage(checkReleaseMessage);
  if (update !== undefined) showReleaseUpdate(update);
}

init().catch(() => showError('Could not load Modus settings.'));
refreshPopupRelease().catch(() => {});
