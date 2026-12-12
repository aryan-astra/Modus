import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as tick } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { DEFAULT_SETTINGS } from '../src/settings.js';
import { availableUpdate, releaseStateKey } from '../src/release-updates.js';

async function openPopup(t, saved, check = async () => null) {
  const html = await readFile(new URL('../popup.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const { document } = window;
  const saves = [];
  globalThis.document = document;
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: '4.0.0' }), sendMessage: check },
    storage: {
      local: { get: async () => saved, set: async change => { saves.push(change); throw Error('write failed'); } },
      sync: { get: async () => ({ dateGroups: false }) },
    },
  };
  t.after(() => { delete globalThis.chrome; delete globalThis.document; });
  await import('../popup.js?case=' + encodeURIComponent(t.name));
  await tick();
  return { window, document, saves };
}

it('loads all eight switches, handles keyboard changes and restores failed saves', async t => {
  const { window, document, saves } = await openPopup(t, { saveTranscripts: 'false', compactSidebar: false });
  assert.equal(document.getElementById('release-notice').hidden, true);
  assert.equal(document.querySelector('#release-notice img'), null);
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

it('mounts Ink bloom once for a cached release and keeps the static fallback for reduced motion', async t => {
  const cached = { tag: 'v4.0.1', verifiedAt: Date.now() };
  const update = availableUpdate(cached, '4.0.0');
  let initial;
  const { document } = await openPopup(t, { [releaseStateKey]: cached }, async () => {
    initial = globalThis.document.querySelector('#release-notice picture');
    return update;
  });
  const card = document.getElementById('release-notice');
  assert.equal(card.hidden, false);
  assert.equal(card.querySelectorAll('picture').length, 1);
  assert.equal(card.querySelector('picture'), initial);
  const source = initial.querySelector('source');
  assert.equal(source.media, '(prefers-reduced-motion: no-preference)');
  assert.equal(source.srcset, 'assets/ink-bloom.webp');
  const still = initial.querySelector('img');
  assert.equal(still.getAttribute('src'), 'assets/ink-bloom.png');
  assert.equal(still.alt, '');
  assert.equal(card.querySelector('#release-version').textContent, 'Modus v4.0.1');
  assert.equal(card.querySelector('a').href, update.url);
  assert.match(document.getElementById('release-announcement').textContent, /4\.0\.1 is ready to download/);
});

it('shows an uncached release only after the background check returns', async t => {
  let resolve;
  const response = new Promise(done => { resolve = done; });
  const { document } = await openPopup(t, {}, () => response);
  const notice = document.getElementById('release-notice');
  assert.equal(notice.hidden, true);
  assert.equal(notice.querySelector('picture'), null);
  resolve(availableUpdate({ tag: 'v4.2.0', verifiedAt: Date.now() }, '4.0.0'));
  await tick();
  assert.equal(notice.hidden, false);
  assert.equal(notice.querySelector('img').width, 44);
  assert.equal(notice.querySelector('#release-version').textContent, 'Modus v4.2.0');
});
