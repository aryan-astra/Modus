export const DEFAULT_SETTINGS = {
  lagFix: true,
  compactSidebar: true,
  bulkActions: true,
  modelBadge: true,
  contextBar: true,
  contextWarning: false,
  dateGroups: true,
  saveTranscripts: false,
};

export function settingValue(key, value) {
  return typeof value === 'boolean' ? value : DEFAULT_SETTINGS[key];
}

export async function loadSettings() {
  const keys = Object.keys(DEFAULT_SETTINGS);
  const saved = await chrome.storage.local.get(keys);
  const missing = keys.filter(key => !Object.hasOwn(saved, key));
  const old = missing.length ? await chrome.storage.sync.get(missing).catch(() => ({})) : {};
  const values = { ...old, ...saved };
  return Object.fromEntries(keys.map(key => [key, settingValue(key, values[key])]));
}
