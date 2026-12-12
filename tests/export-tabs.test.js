import { it } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { exportFromTab } from '../src/export-tabs.js';

function event() {
  const handlers = new Set();
  return {
    addListener: fn => handlers.add(fn),
    removeListener: fn => handlers.delete(fn),
    fire: payload => { for (const fn of handlers) fn(payload); },
    get size() { return handlers.size; },
  };
}

function fixture(t) {
  const created = [], closed = [], replies = [];
  const sender = { id: 'modus', frameId: 0, url: 'https://chatgpt.com/c/a', tab: { id: 5, windowId: 2 } };
  const port = {
    name: 'modus-export', sender, onMessage: event(), onDisconnect: event(),
    postMessage: response => replies.push(response),
    disconnect: () => port.onDisconnect.fire(),
  };
  const tabs = {
    onActivated: event(), onRemoved: event(),
    create: async options => { created.push(options); return {id: 8}; },
    remove: async id => closed.push(id),
    sendMessage: async (id, query, target) => {
      assert.equal(id, 8);
      assert.deepEqual(target, { frameId: 0 });
      assert.equal(query.type, 'modus-read-chat');
      assert.equal(query.id, 'b');
      return { chatId: 'b', messages: [{ role: 'user', text: 'Hello' }] };
    },
  };
  globalThis.chrome = { runtime: { id: 'modus' }, tabs };
  t.after(() => { delete globalThis.chrome; });
  const start = (path = '/g/g-example/c/b') => {
    exportFromTab(port);
    port.onMessage.fire({path, id: 'b'});
  };
  return { created, closed, replies, port, sender, tabs, start };
}

it('opens one selected project chat in the same window and cleans up only its own tab', async t => {
  const { created, closed, replies, start, port, tabs } = fixture(t);
  start();
  port.onMessage.fire({ path: '/c/extra', id: 'extra' });
  await tick();
  assert.deepEqual(created, [{ active: false, windowId: 2, url: 'https://chatgpt.com/g/g-example/c/b' }]);
  assert.equal(replies[0].chatId, 'b');
  assert.deepEqual(closed, [8]);
  assert.equal(tabs.onActivated.size, 0);
  assert.equal(tabs.onRemoved.size, 0);
});

it('never navigates to another origin, invalid chat route, wrong id, or arbitrary page', async t => {
  for (const path of ['//outside.test/c/b', 'https://chatgpt.com/c/b', '/c/a', '/c/%2fb', '/c/b?next=/', '/settings/c/b', '/c/b#test', '/c/..']) {
    const { created, start } = fixture(t);
    start(path);
    await tick();
    assert.deepEqual(created, []);
  }
  for (const senderFields of [{ id: 'other' }, { frameId: 3 }, { url: 'https://example.org/c/a' }]) {
    const { sender, created, start } = fixture(t);
    Object.assign(sender, senderFields);
    start();
    assert.deepEqual(created, []);
  }
});

it('does not deliver an unrelated chat after a redirect', async t => {
  const { tabs, start, replies, closed } = fixture(t);
  tabs.sendMessage = async () => ({chatId: 'wrong', messages: [{text: 'private'}]});
  start();
  await tick();
  assert.equal(replies[0].error, 'unavailable');
  assert.deepEqual(closed, [8]);
});

it('closes a helper on cancellation even when creation is still pending', async t => {
  const { start, port, closed, replies } = fixture(t);
  start();
  port.disconnect();
  await tick();
  assert.deepEqual(closed, [8]);
  assert.deepEqual(replies, []);
});

it('leaves an export tab alone if the user switches to it', async t => {
  const { start, tabs, closed, replies } = fixture(t);
  tabs.sendMessage = async () => {
    tabs.onActivated.fire({tabId: 8});
    return { chatId: 'b', messages: [{ text: 'Ignore' }] };
  };
  start();
  await tick();
  assert.deepEqual(closed, []);
  assert.equal(replies[0].error, 'activated');
});

it('stops immediately when the helper is closed and ignores other tab closures', async t => {
  const { start, tabs, closed, replies } = fixture(t);
  tabs.sendMessage = () => new Promise(() => {});
  start();
  await tick();
  tabs.onRemoved.fire(99);
  assert.deepEqual(replies, []);
  tabs.onRemoved.fire(8);
  assert.deepEqual(replies, [{ error: 'closed' }]);
  assert.deepEqual(closed, []);
  assert.equal(tabs.onRemoved.size, 0);
  assert.equal(tabs.onActivated.size, 0);
});
