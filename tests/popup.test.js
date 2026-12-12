import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as tick } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { DEFAULT_SETTINGS } from '../src/settings.js';

it('loads all eight switches, handles keyboard changes and restores failed saves', async t => {
  const html = await readFile(new URL('../popup.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const { document } = window;
  const saved = { saveTranscripts: 'false', compactSidebar: false };
  const saves = [];
  globalThis.document = document;
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: '4.0.0' }), sendMessage: async () => null },
    storage: {
      local: { get: async () => saved, set: async change => { saves.push(change); throw Error('write failed'); } },
      sync: { get: async () => ({ dateGroups: false }) },
    },
  };
  t.after(() => { delete globalThis.chrome; delete globalThis.document; });
  await import('../popup.js');
  await tick();
  const controls = [...document.querySelectorAll('[role="switch"]')];
  assert.deepEqual(Object.fromEntries(controls.map(el => [el.id, el.checked])), {
    ...DEFAULT_SETTINGS, compactSidebar: false, dateGroups: false, saveTranscripts: false,
  });
  document.getElementById('activity-tab').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.equal(document.activeElement.id, 'workspace-tab');
  const toggle = document.getElementById('dateGroups');
  toggle.click();
  toggle.click();
  await tick();
  assert.deepEqual(saves, [{ dateGroups: true }]);
  assert.equal(toggle.checked, false);
  assert.equal(document.getElementById('settings-status').hidden, false);
});
