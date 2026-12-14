import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const read = file => readFile(new URL('../' + file, import.meta.url), 'utf8');
const sniffer = await read('net-sniffer.js');
const content = await read('content.js');
const manifest = JSON.parse(await read('manifest.json'));

function fakePage(path) {
  const dom = new JSDOM(`<!DOCTYPE html><body>
    <nav aria-label="Chat history"><ul>
      <li><button>New chat</button></li><li><button>Images</button></li>
      <li><button aria-haspopup="menu">More</button></li>
      <li><a href="/c/test-chat">Example</a></li>
    </ul></nav><main></main>`, {
    url: 'https://chatgpt.com' + path, runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const { window } = dom;
  window.Element.prototype.getClientRects = () => [{}];
  if (!window.HTMLDialogElement.prototype.showModal) {
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.dispatchEvent(new window.Event('close'));
    };
  }
  const events = [];
  const listeners = [];
  window.addEventListener('message', event => events.push(event.data));
  window.postMessage = (data, origin) => queueMicrotask(() => {
    assert.equal(origin, window.location.origin);
    window.dispatchEvent(new window.MessageEvent('message', { data, origin, source: window }));
  });
  window.chrome = { runtime: { id: 'test' }, storage: {
    local: { get: async () => ({ lagFix: false }), set: async () => {} },
    sync: { get: async () => ({}) },
    onChanged: { addListener: listener => listeners.push(listener) },
  } };
  window.matchMedia = () => ({ addEventListener() {} });
  window.TextDecoder = TextDecoder;
  return { dom, window, events, listeners };
}

async function waitFor(find) {
  for (let tries = 0; tries < 100; tries++) {
    const result = find();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Expected browser state was not reached');
}

function jsonResponse(path, body) {
  const response = new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  Object.defineProperty(response, 'url', { value: 'https://chatgpt.com' + path });
  return response;
}

it('ships passive MAIN-world and isolated scripts without header access', async () => {
  assert.deepEqual(manifest.permissions, ['storage', 'alarms']);
  assert.equal(manifest.host_permissions, undefined);
  assert.ok(manifest.content_scripts.every(spec => spec.run_at === 'document_start'));
  assert.ok(manifest.content_scripts.some(spec => spec.world === 'MAIN' && spec.js.includes('net-sniffer.js')));
  assert.doesNotMatch(content, /\bfetch\s*\(|\bXMLHttpRequest\b/);
  assert.doesNotMatch(await read('background.js'), /chrome\.webRequest/);
});

it('replays early metadata, keeps conversations independent and applies local settings', async t => {
  const { dom, window, listeners, events } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const path = '/backend-api/conversations/test-chat';
  const response = jsonResponse(path, {
    conversation_id: 'test-chat', current_node: 'r', messages: [{
      id: 'r', author: { role: 'assistant' }, content: { parts: ['private reply'] },
      metadata: { model_slug: 'observed-reply', usage: { input_tokens: 1240 } },
    }],
  });
  const original = Promise.resolve(response);
  let calls = 0;
  window.fetch = () => { calls++; return original; };
  window.eval(sniffer);
  assert.equal(window.fetch(path), original);
  assert.equal(await response.clone().json().then(data => data.current_node), 'r');
  await waitFor(() => events.find(event => event.kind === 'conversation'));
  assert.ok(events.every(event => !JSON.stringify(event).includes('private reply')));
  window.eval(content);
  const badge = await waitFor(() => window.document.getElementById('cgpt-activity-button'));
  assert.equal(badge.textContent.trim(), 'observed-reply');
  badge.click();
  assert.match(window.document.getElementById('cgpt-ctx-popover').textContent, /1,240/);
  await waitFor(() => window.document.querySelector('#cgpt-icon-grid button'));
  assert.equal(window.document.querySelectorAll('#cgpt-icon-grid button').length, 1);
  assert.equal(window.document.querySelector('button[aria-haspopup="menu"]').textContent, 'More');
  window.history.pushState(null, '', '/c/unknown');
  window.dispatchEvent(new window.PopStateEvent('popstate'));
  assert.equal(badge.getAttribute('aria-label'), 'Chat activity');
  assert.equal(window.document.getElementById('cgpt-ctx-popover').hidden, true);
  listeners[0]({ modelBadge: { newValue: false } }, 'local');
  assert.equal(badge.hidden, false);
  listeners[0]({ contextBar: { newValue: false } }, 'local');
  assert.equal(window.document.getElementById('cgpt-activity-button'), null);
  assert.equal(calls, 1);
});

it('observes SSE metadata across chunk boundaries while leaving the page stream readable', async t => {
  const { dom, window, events } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const chunks = [
    'data: {"conversation_id":"test-chat","message":{"id":"r","author":{"role":"assistant"},"metadata":{"model_slug":"stream-mo',
    'del"}}}\r\n\r',
    '\ndata: {"p":"/message/metadata/usage","o":"add","v":{"input_tokens":45}}\n\ndata: [DONE]\n\n',
  ];
  const streamed = new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  Object.defineProperty(streamed, 'url', { value: 'https://chatgpt.com/backend-api/f/conversation' });
  window.fetch = async () => streamed;
  window.eval(sniffer);
  assert.equal(await (await window.fetch('/backend-api/f/conversation', { method: 'POST' })).text(), chunks.join(''));
  const observed = await waitFor(() => events.find(event => event.data?.used === 45));
  assert.equal(observed.data.model, 'stream-model');
  assert.equal(observed.id, 'test-chat');
  assert.equal(events[0].phase, 'start');
});

it('reads native XHR JSON without publishing request headers or memory text', async t => {
  const { dom, window, events } = fakePage('/');
  t.after(() => dom.window.close());
  class ExampleRequest extends window.EventTarget {
    open(method, url) { this.responseURL = new URL(url, window.location.origin).href; }
    send() {
      this.status = 200;
      this.response = { memory_enabled: true, memories: [{ content: 'private memory' }] };
      this.dispatchEvent(new window.Event('loadend'));
    }
  }
  window.XMLHttpRequest = ExampleRequest;
  window.eval(sniffer);
  const request = new window.XMLHttpRequest();
  request.open('GET', '/backend-api/memories');
  request.responseType = 'json';
  request.send();
  const event = await waitFor(() => events.find(event => event.kind === 'memory'));
  assert.deepEqual({ ...event.data }, { enabled: true, count: 1 });
  assert.equal(request.response.memories[0].content, 'private memory');
});

it('archives a selected sidebar row through its own native menu', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const link = document.querySelector('a[href="/c/test-chat"]');
  const row = link.parentElement;
  const trigger = document.createElement('button');
  trigger.id = 'native-menu-trigger';
  trigger.setAttribute('aria-label', 'Chat actions');
  trigger.addEventListener('click', () => {
    const menu = document.createElement('div');
    menu.id = 'native-menu-items';
    const item = document.createElement('button');
    item.textContent = 'Archive';
    item.addEventListener('click', () => { row.remove(); menu.remove(); });
    menu.append(item);
    document.body.append(menu);
  });
  row.append(trigger);
  window.eval(content);
  const checkbox = await waitFor(() => row.querySelector('input.cgpt-cb'));
  assert.equal(checkbox.getAttribute('aria-label'), 'Select Example');
  assert.equal(link.contains(checkbox), false);
  checkbox.click();
  const archive = await waitFor(() => [...document.querySelectorAll('#cgpt-action-bar button')].find(button => button.textContent === 'Archive'));
  archive.click();
  await waitFor(() => !row.isConnected && !document.querySelector('#cgpt-action-bar'));
});

it('keeps Activity clear of the centered Chat and Work tabs on a new chat', async t => {
  const { dom, window } = fakePage('/');
  t.after(() => dom.window.close());
  const { document } = window;
  Object.defineProperties(window, { innerWidth: { value: 1280 }, innerHeight: { value: 800 } });
  document.body.insertAdjacentHTML('afterbegin', `<header>
    <nav role="tablist"><a role="tab" href="/">Chat</a><button role="tab">Work</button></nav>
    <button aria-label="Temporary chat">Temporary chat</button>
  </header>`);
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  let tabWidth = 250;
  const tabs = document.querySelector('[role="tablist"]');
  const native = document.querySelector('[aria-label="Temporary chat"]');
  document.querySelector('main').getBoundingClientRect = () => rect(260, 0, 1020, 800);
  document.querySelector('header').getBoundingClientRect = () => rect(260, 0, 1020, 58);
  tabs.getBoundingClientRect = () => rect(700, 8, tabWidth, 40);
  tabs.firstElementChild.getBoundingClientRect = () => rect(700, 8, tabWidth / 2, 40);
  tabs.lastElementChild.getBoundingClientRect = () => rect(700 + tabWidth / 2, 8, tabWidth / 2, 40);
  native.getBoundingClientRect = () => rect(1190, 8, 82, 40);
  const getRect = window.Element.prototype.getBoundingClientRect;
  window.Element.prototype.getBoundingClientRect = function () {
    return this.id === 'cgpt-activity-button' ? rect(0, 0, 124, 36) : getRect.call(this);
  };
  window.eval(content);
  const inspector = await waitFor(() => document.getElementById('cgpt-top-inspector'));
  const left = () => Number.parseFloat(inspector.style.getPropertyValue('--cgpt-toolbar-left'));
  assert.ok(left() >= tabs.getBoundingClientRect().right && left() + 124 <= native.getBoundingClientRect().left);
  tabWidth = 440;
  window.dispatchEvent(new window.Event('resize'));
  await waitFor(() => left() + 124 < tabs.getBoundingClientRect().left);
  assert.ok(left() >= 260);
  tabs.getBoundingClientRect = () => rect(260, 8, 930, 40);
  window.dispatchEvent(new window.Event('resize'));
  await waitFor(() => Number.parseFloat(inspector.style.getPropertyValue('--cgpt-toolbar-top')) >= 48);
});

it('adds selection to Pinned, Projects and Recents alongside a separate history landmark', async t => {
  const { dom, window, listeners } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  document.body.innerHTML = `<nav aria-label="Sidebar"><button>New chat</button></nav>
    <aside data-sidebar="workspace">
      <section aria-label="Pinned"><div><a href="https://chatgpt.com/c/test-chat">Pinned example</a></div></section>
      <section aria-label="Projects"><div><a href="/g/g-p-one/c/project-chat">Project chat</a></div></section>
      <nav aria-label="Chat history"><div><a href="/c/test-chat">Recent example</a></div></nav>
    </aside>
    <main><a href="/c/reference">Link in chat</a></main>`;
  window.eval(content);
  await waitFor(() => document.querySelector('nav[aria-label="Chat history"] .cgpt-cb'));
  const aside = document.querySelector('aside');
  assert.equal(aside.querySelectorAll('.cgpt-cb').length, 3);
  assert.equal(document.querySelector('main .cgpt-cb'), null);
  aside.querySelector('.cgpt-cb').click();
  assert.deepEqual([...aside.querySelectorAll('.cgpt-cb')].map(input => input.checked), [true, false, true]);
  const recents = aside.querySelector('nav');
  recents.replaceChildren();
  recents.insertAdjacentHTML('afterbegin', '<div><a href="/c/test-chat">Recent example</a></div>');
  await waitFor(() => recents.querySelector('.cgpt-cb')?.checked);
  const row = aside.querySelector('section:nth-child(2) > div');
  row.insertAdjacentHTML('afterend', '<div><a href="/c/loaded-later">Later chat</a></div>');
  await waitFor(() => aside.querySelector('[data-chat-id="loaded-later"]'));
  const fullscreen = document.createElement('div');
  aside.before(fullscreen);
  fullscreen.append(aside);
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: fullscreen });
  document.dispatchEvent(new window.Event('fullscreenchange'));
  await waitFor(() => fullscreen.querySelector('#cgpt-action-bar'));
  assert.ok(fullscreen.querySelector('#cgpt-top-inspector'));
  const later = aside.querySelector('a[href="/c/loaded-later"]');
  later.href = '/images';
  await waitFor(() => !aside.querySelector('[data-chat-id="loaded-later"]'));
  listeners[0]({ bulkActions: { newValue: false } }, 'local');
  assert.equal(aside.querySelector('.cgpt-cb'), null);
});


it('keeps sidebar shortcuts when a separate navigation rail finishes loading', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  document.body.innerHTML = `<nav id="rail"></nav>
    <aside data-desktop-sidebar>
      <nav><a href="/">New chat</a><a href="/search">Search</a></nav>
      <nav id="tools"><a href="/images">Images</a><a href="/library">Library</a><a href="/plugins">Plugins</a></nav>
      <nav><a href="/c/test-chat">Saved</a></nav>
    </aside><main></main>`;
  window.eval(content);
  const grid = await waitFor(() => document.querySelector('#tools #cgpt-icon-grid'));
  document.getElementById('rail').innerHTML = '<a href="/">New chat</a><a href="/search">Search</a>';
  await new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
  assert.equal(document.getElementById('cgpt-icon-grid'), grid);
  assert.deepEqual([...grid.querySelectorAll('button')].map(button => button.title), ['Images', 'Library', 'Plugins']);
  assert.equal(document.querySelectorAll('#tools [data-cgpt-grid-hidden]').length, 3);
});

it('uses visible Free sidebar tools without relying on New chat attributes', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  document.body.innerHTML = `<aside>
    <nav aria-label="Show sidebar" aria-hidden="true"><button>Library</button></nav>
    <nav role="navigation" aria-label="Chat history">
      <a data-sidebar-destination data-sidebar-cycle-item href="/images">Images</a>
      <button>Library</button><a href="/plugins">Plugins</a>
      <a href="/c/test-chat">Chat</a>
    </nav>
  </aside><div data-sidebar="details"><button>Settings</button></div><main></main>`;
  window.eval(content);
  const grid = await waitFor(() => document.querySelector('#cgpt-icon-grid'));
  const history = document.querySelector('[aria-label="Chat history"]');
  assert.equal(grid.parentElement, history);
  assert.deepEqual([...grid.querySelectorAll('button')].map(button => button.title), ['Images', 'Library', 'Plugins']);
  assert.equal(history.querySelectorAll('[data-cgpt-grid-hidden]').length, 3);
  assert.equal(document.querySelector('[aria-label="Show sidebar"] [data-cgpt-grid-hidden]'), null);
});

it('keeps the account-specific Explore menu reachable from the top shortcuts', async t => {
  const { dom, window, listeners } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const native = document.querySelector('button[aria-haspopup="menu"]');
  native.textContent = 'Explore';
  const reveal = () => {
    native.setAttribute('aria-expanded', 'true');
    native.setAttribute('aria-controls', 'native-explore');
  };
  native.addEventListener('keydown', event => { if (event.key === 'Enter') reveal(); });
  window.eval(content);
  const proxy = await waitFor(() => document.querySelector('#cgpt-icon-grid button[aria-haspopup="menu"]'));
  assert.equal(proxy.getAttribute('aria-label'), 'Explore');
  proxy.click();
  await waitFor(() => proxy.getAttribute('aria-controls') === 'native-explore');
  listeners[0]({ compactSidebar: { newValue: false } }, 'local');
  assert.equal(native.hasAttribute('aria-hidden'), false);
  assert.equal(document.getElementById('cgpt-icon-grid'), null);
});


it('saves the inline title through the native rename dialog on Enter and blur', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const header = document.createElement('header');
  header.innerHTML = '<div class="conversation-title-inline">Old title</div><button aria-label="Chat actions" id="native-trigger">More</button>';
  document.body.prepend(header);
  let saves = 0;
  header.querySelector('button').onclick = () => {
    const menu = document.createElement('div');
    menu.id = 'native-actions';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-labelledby', 'native-trigger');
    menu.innerHTML = '<div role="menuitem"><div data-menu-row-content="true"><span>Rename</span><span aria-hidden="true">R</span></div></div>';
    document.body.append(menu);
    menu.querySelector('[role="menuitem"]').onclick = () => {
      menu.remove();
      const dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      dialog.innerHTML = '<input aria-label="Chat title"><button disabled>Save</button>';
      document.body.append(dialog);
      const input = dialog.querySelector('input');
      const save = dialog.querySelector('button');
      input.oninput = () => { save.disabled = !input.value.trim(); };
      save.onclick = () => {
        saves++;
        header.firstElementChild.firstChild.nodeValue = input.value;
        dialog.remove();
      };
    };
  };
  window.eval(content);
  const rename = await waitFor(() => header.querySelector('.cgpt-title-rename'));
  rename.click();
  let input = await waitFor(() => header.querySelector('.cgpt-title-input'));
  input.value = 'First change';
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  await waitFor(() => saves === 1);
  assert.equal(header.firstElementChild.textContent, 'First change');
  await waitFor(() => !rename.hasAttribute('aria-busy'));
  rename.click();
  input = await waitFor(() => header.querySelector('.cgpt-title-input'));
  input.value = 'Second change';
  input.dispatchEvent(new window.FocusEvent('blur'));
  await waitFor(() => saves === 2);
  assert.equal(header.firstElementChild.textContent, 'Second change');
  await waitFor(() => !rename.hasAttribute('aria-busy'));
  rename.click();
  input = await waitFor(() => header.querySelector('.cgpt-title-input'));
  input.value = 'Cancelled';
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(header.querySelector('.cgpt-title-input'), null);
  assert.equal(saves, 2);
});

it('keeps an active fallback rename field and its draft across layout changes', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  document.body.insertAdjacentHTML('afterbegin', '<header><h1>Example</h1><button aria-label="Chat actions">More</button></header>');
  window.eval(content);
  const pencil = await waitFor(() => document.querySelector('.cgpt-title-rename'));
  pencil.click();
  const draft = document.querySelector('.cgpt-title-input');
  draft.value = 'Unsaved changes';
  window.dispatchEvent(new window.Event('resize'));
  await new Promise(resolve => window.requestAnimationFrame(resolve));
  assert.equal(document.querySelector('.cgpt-title-input'), draft);
  assert.equal(document.activeElement, draft);
  assert.equal(draft.value, 'Unsaved changes');
  draft.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(document.activeElement, pencil);
});

it('puts date headings outside native chat rows and collapses the row and its actions', async t => {
  const { dom, window, listeners } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const link = document.querySelector('a[href="/c/test-chat"]');
  const row = link.parentElement;
  row.innerHTML = '<div><a href="/c/test-chat">Example</a></div><div><button aria-label="Chat actions">More</button></div>';
  window.eval(content);
  await waitFor(() => document.getElementById('cgpt-activity-button'));
  listeners[0]({ bulkActions: { newValue: false } }, 'local');
  window.postMessage({ source: 'cgpt-modus-net', kind: 'conversations', phase: 'data', request: 1, revision: 1, at: Date.now(),
    data: [{ id: 'test-chat', time: new Date().toISOString() }] }, window.location.origin);
  const group = await waitFor(() => document.querySelector('[data-cgpt-dg-hdr]'));
  assert.equal(group.nextElementSibling, row);
  group.querySelector('button').click();
  assert.equal(row.classList.contains('cgpt-dg-hidden'), true);
  assert.equal(group.querySelector('button').getAttribute('aria-expanded'), 'false');
  listeners[0]({ dateGroups: { newValue: false } }, 'local');
  assert.equal(document.querySelector('[data-cgpt-dg-hdr]'), null);
  assert.equal(row.classList.contains('cgpt-dg-hidden'), false);
});

it('groups each sidebar section independently and never hides a shared project container', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const nav = document.querySelector('nav');
  nav.innerHTML = `<section><div><a href="/c/pin">Pinned</a></div></section>
    <ul><li id="project"><h3>Project</h3>
      <div><a href="/c/project">Project chat</a></div>
      <div><a href="/c/undated">Unknown date</a></div>
    </li></ul>`;
  window.eval(content);
  await waitFor(() => document.querySelector('.cgpt-cb'));
  window.postMessage({ source: 'cgpt-modus-net', kind: 'conversations', phase: 'data', request: 1,
    revision: 1, at: Date.now(), data: ['pin', 'project'].map(id => ({ id, time: Date.now() })) }, window.location.origin);
  await waitFor(() => nav.querySelector('[data-cgpt-dg-hdr]'));
  const headings = nav.querySelectorAll('[data-cgpt-dg-hdr="Today"] button');
  assert.equal(headings.length, 2);
  headings[1].click();
  assert.ok(nav.querySelector('a[href="/c/project"]').closest('.cgpt-dg-hidden'));
  assert.equal(nav.querySelector('a[href="/c/pin"]').closest('.cgpt-dg-hidden'), null);
  assert.equal(nav.querySelector('a[href="/c/undated"]').closest('.cgpt-dg-hidden'), null);
  assert.equal(headings[0].getAttribute('aria-expanded'), 'true');
  headings[1].click();
  assert.equal(nav.querySelector('.cgpt-dg-hidden'), null);
});

it('skips collapsed chats during Shift selection and resets an anchor recycled for a different chat', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const nav = document.querySelector('nav');
  nav.innerHTML = ['one', 'two', 'three'].map(id => `<div><a href="/c/${id}">${id}</a></div>`).join('');
  window.eval(content);
  await waitFor(() => nav.querySelector('.cgpt-cb'));
  const [first, middle, last] = nav.querySelectorAll('.cgpt-cb');
  first.click();
  middle.getClientRects = () => [];
  last.dispatchEvent(new window.MouseEvent('click', { bubbles: true, shiftKey: true }));
  assert.deepEqual([first.checked, middle.checked, last.checked], [true, false, true]);
  middle.getClientRects = () => [{}];
  nav.querySelector('a[href="/c/three"]').href = '/c/four';
  await waitFor(() => last.dataset.chatId === 'four');
  middle.dispatchEvent(new window.MouseEvent('click', { bubbles: true, shiftKey: true }));
  assert.deepEqual([first.checked, middle.checked, last.checked], [true, true, false]);
});

it('applies rendering containment only to older turns in non-virtualized chats', async t => {
  const { dom, window, listeners } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const transcript = document.querySelector('main');
  transcript.innerHTML = '<div data-message-author-role="assistant">Legacy turn</div>'.repeat(30);
  window.eval(content);
  await waitFor(() => document.getElementById('cgpt-activity-button'));
  listeners[0]({ lagFix: { newValue: true } }, 'local');
  assert.equal(transcript.querySelectorAll('[data-cgpt-lite-turn]').length, 18);
  listeners[0]({ lagFix: { newValue: false } }, 'local');
  assert.equal(transcript.querySelectorAll('[data-cgpt-lite-turn]').length, 0);
  transcript.firstElementChild.dataset.virtualizedTurn = '';
  listeners[0]({ lagFix: { newValue: true } }, 'local');
  assert.equal(transcript.querySelectorAll('[data-cgpt-lite-turn]').length, 0);
  delete transcript.firstElementChild.dataset.virtualizedTurn;
  await waitFor(() => transcript.querySelectorAll('[data-cgpt-lite-turn]').length === 18);
  transcript.dataset.virtualizedTurn = '';
  await waitFor(() => !transcript.querySelector('[data-cgpt-lite-turn]'));
  delete transcript.dataset.virtualizedTurn;
  await waitFor(() => transcript.querySelectorAll('[data-cgpt-lite-turn]').length === 18);
});

it('aborts an archive if the native trigger is reassigned while its menu opens', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const row = document.querySelector('a[href="/c/test-chat"]').parentElement;
  row.insertAdjacentHTML('beforeend', '<button aria-label="Chat actions" aria-controls="recycled-menu">More</button>');
  row.insertAdjacentHTML('afterend', '<li><a href="/c/other">Other</a></li>');
  const trigger = row.querySelector('button');
  let archived = false;
  trigger.onclick = () => {
    row.nextElementSibling.append(trigger);
    document.body.insertAdjacentHTML('beforeend', '<div id="recycled-menu" role="menu"><button>Archive</button></div>');
    document.querySelector('#recycled-menu button').onclick = () => { archived = true; };
  };
  window.eval(content);
  (await waitFor(() => row.querySelector('.cgpt-cb'))).click();
  [...document.querySelectorAll('#cgpt-action-bar button')].find(button => button.textContent === 'Archive').click();
  await waitFor(() => archived || document.querySelector('.cgpt-bulk-modal')?.textContent.includes('0 of 1'));
  assert.equal(archived, false);
  assert.equal(row.querySelector('.cgpt-cb').checked, true);
});

it('confirms Delete chat while preserving attached files', t => exerciseDelete(t, false));
it('stops if ChatGPT replaces the file checkbox with another checked control', t => exerciseDelete(t, true));

async function exerciseDelete(t, replaceCheckbox) {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const row = document.querySelector('a[href="/c/test-chat"]').parentElement;
  row.insertAdjacentHTML('beforeend', '<button aria-label="Chat actions" aria-haspopup="menu" aria-expanded="false" id="row-options">More</button>');
  const trigger = row.querySelector('button');
  let deleted = false;
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    setTimeout(() => {
      trigger.setAttribute('aria-expanded', 'true');
      document.body.insertAdjacentHTML('beforeend', '<div role="menu" aria-labelledby="row-options"><div role="menuitem">Delete</div></div>');
      document.querySelector('[role="menuitem"]').onclick = () => {
        document.querySelector('[role="menu"]').remove();
        trigger.setAttribute('aria-expanded', 'false');
        document.body.insertAdjacentHTML('beforeend', '<div role="alertdialog" aria-label="Delete chat?"><label><input type="checkbox" checked>Also delete files uploaded or created in this chat</label><button>Cancel</button><button>Delete chat</button></div>');
        const dialog = document.querySelector('[role="alertdialog"]');
        if (replaceCheckbox) {
          const box = dialog.querySelector('input');
          box.onchange = () => { box.outerHTML = '<input type="checkbox" checked>'; };
        }
        dialog.lastElementChild.onclick = () => {
          assert.equal(dialog.querySelector('input').checked, false);
          deleted = true;
          dialog.remove();
          row.remove();
        };
      };
    }, 20);
  });
  window.eval(content);
  (await waitFor(() => row.querySelector('.cgpt-cb'))).click();
  [...document.querySelectorAll('#cgpt-action-bar button')].find(button => button.textContent === 'Delete').click();
  const sheet = await waitFor(() => document.querySelector('dialog.cgpt-bulk-modal[open]'));
  assert.ok(sheet.classList.contains('cgpt-glass'));
  assert.equal(sheet.querySelector('button[autofocus]').textContent, 'Cancel');
  [...sheet.querySelectorAll('button')].find(button => button.textContent === 'Delete').click();
  if (replaceCheckbox) {
    await waitFor(() => document.querySelector('.cgpt-bulk-modal')?.textContent.includes('0 of 1'));
    assert.equal(deleted, false);
    assert.equal(row.querySelector('.cgpt-cb').checked, true);
  } else await waitFor(() => deleted && !document.getElementById('cgpt-action-bar'));
}

it('keeps a chat selected after an archive replaces its row without removing the chat', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const row = document.querySelector('a[href="/c/test-chat"]').parentElement;
  row.insertAdjacentHTML('beforeend', '<button aria-label="Chat actions" aria-controls="owned-menu">More</button>');
  row.querySelector('button').onclick = () => {
    document.body.insertAdjacentHTML('beforeend', '<div role="menu" id="owned-menu"><button role="menuitem">Archive</button></div>');
    const menu = document.querySelector('#owned-menu');
    menu.firstElementChild.onclick = () => {
      row.outerHTML = '<li><a href="/c/test-chat">Example</a></li>';
      menu.remove();
    };
  };
  window.eval(content);
  (await waitFor(() => row.querySelector('.cgpt-cb'))).click();
  [...document.querySelectorAll('#cgpt-action-bar button')].find(button => button.textContent === 'Archive').click();
  await waitFor(() => !row.isConnected);
  assert.ok(document.querySelector('#cgpt-action-bar'));
  await waitFor(() => document.querySelector('.cgpt-cb')?.checked);
  assert.ok(document.querySelector('#cgpt-action-bar'));
});

it('does not present the preceding reply as the latest after a new turn fails', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  window.eval(content);
  const badge = await waitFor(() => document.getElementById('cgpt-activity-button'));
  const observe = (kind, phase, request, data) => window.postMessage({
    source: 'cgpt-modus-net', kind, phase, request, revision: request, id: 'test-chat', at: Date.now(), data
  }, window.location.origin);
  observe('conversation', 'data', 1, { model: 'previous-model', used: 100 });
  await waitFor(() => badge.dataset.responseModel === 'previous-model');
  observe('turn', 'error', 2, null);
  await waitFor(() => !badge.dataset.responseModel);
});

it('publishes XHR stream metadata before loadend without replaying partial frames', async t => {
  const { dom, window, events } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  class StreamRequest extends window.EventTarget {
    open(method, url) { this.responseURL = new URL(url, window.location.origin).href; }
    getResponseHeader() { return 'text/event-stream'; }
    send() { this.status = 200; this.readyState = 3; }
    progress(text) {
      this.responseText = text;
      this.dispatchEvent(new window.Event('progress'));
    }
  }
  window.XMLHttpRequest = StreamRequest;
  window.eval(sniffer);
  const request = new window.XMLHttpRequest();
  request.open('POST', '/backend-api/f/conversation');
  request.send();
  const frame = 'data: {"conversation_id":"test-chat","message":{"id":"r","author":{"role":"assistant"},"metadata":{"model_slug":"xhr-live"}}}';
  request.progress(frame);
  assert.ok(!events.some(event => event.data?.model));
  request.progress(frame + '\n\n');
  await waitFor(() => events.find(event => event.data?.model === 'xhr-live'));
  assert.equal(events.some(event => event.kind === 'turn' && event.phase === 'end'), false);
  request.dispatchEvent(new window.Event('loadend'));
  await waitFor(() => events.find(event => event.kind === 'turn' && event.phase === 'end'));
});


it('uses the shared glass surface for chat selection and export and restores focus', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  window.eval(content);
  (await waitFor(() => document.querySelector('.cgpt-cb'))).click();
  const bar = await waitFor(() => document.getElementById('cgpt-action-bar'));
  const activity = document.getElementById('cgpt-ctx-popover');
  assert.ok(bar.classList.contains('cgpt-glass') && activity.classList.contains('cgpt-glass'));
  const button = bar.querySelector('#cgpt-exp-btn');
  button.focus();
  button.click();
  const sheet = document.getElementById('cgpt-export-sheet');
  assert.ok(sheet.open && sheet.classList.contains('cgpt-glass'));
  assert.equal(document.activeElement.value, 'md');
  sheet.querySelector('.cgpt-export-close').click();
  assert.equal(sheet.isConnected, false);
  assert.equal(document.activeElement, button);
});


it('shows a warning-only panel and alerts only at 90% of reported context', async t => {
  const { dom, window, listeners } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  window.eval(content);
  const badge = await waitFor(() => document.getElementById('cgpt-activity-button'));
  listeners[0]({ contextWarning: { newValue: true }, contextBar: { newValue: false }, modelBadge: { newValue: false } }, 'local');
  assert.equal(badge.hidden, false);
  badge.click();
  const panel = document.getElementById('cgpt-ctx-popover');
  const toast = document.getElementById('cgpt-ctx-warn');
  assert.match(panel.textContent, /Warning needs both input tokens and a context window/);
  assert.equal(toast.hidden, true);

  let revision = 0;
  const observe = (request, used, total) => window.postMessage({
    source: 'cgpt-modus-net', kind: 'turn', phase: 'data', request, revision: ++revision, id: 'test-chat',
    at: Date.now(), data: { used, total }
  }, window.location.origin);
  observe(1, 899, 1000);
  await waitFor(() => panel.textContent.includes('Usage is below 90%'));
  assert.equal(toast.hidden, true);
  observe(1, 900, 1000);
  await waitFor(() => panel.textContent.includes('at least 90% used'));
  assert.equal(toast.hidden, false);
  toast.querySelector('button').click();
  const originalStatus = panel.querySelector('.cgpt-warning-status');
  observe(1, 925, 1000);
  await waitFor(() => !originalStatus.isConnected);
  assert.equal(toast.hidden, true);
  observe(2, 950, 1000);
  await waitFor(() => !toast.hidden);
});

it('shows temporary replies on their ID-less page and reads metadata after stream completion', async t => {
  const { dom, window } = fakePage('/?temporary-chat=true');
  t.after(() => dom.window.close());
  const { document } = window;
  const frames = [
    { conversation_id: 'server-temp', message: {
      id: 'reply-temp', author: { role: 'assistant' }, metadata: { model_slug: 'temporary-model' }
    } },
    { type: 'message_stream_complete' },
    { type: 'conversation_detail_metadata', default_model_slug: 'requested-model',
      limits_progress: [{ feature_name: 'deep_research', remaining: 4 }] },
  ];
  const streamed = new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
  const path = '/backend-api/f/conversation';
  Object.defineProperty(streamed, 'url', { value: 'https://chatgpt.com' + path });
  window.fetch = async () => streamed;
  window.eval(sniffer);
  window.eval(content);
  const badge = await waitFor(() => document.getElementById('cgpt-activity-button'));
  await window.fetch(path, { method: 'POST' });
  await waitFor(() => badge.dataset.responseModel === 'temporary-model');
  badge.click();
  const panel = document.getElementById('cgpt-ctx-popover');
  await waitFor(() => panel.textContent.includes('4 left'));
  assert.match(panel.textContent, /ChatGPT did not report token counts/);
  assert.match(panel.textContent, /requested-model/);
  assert.equal(panel.querySelector('#cgpt-activity-export'), null);

  const navigate = path => {
    window.history.pushState(null, '', path);
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  };
  navigate('/');
  assert.equal(badge.dataset.responseModel, undefined);
  navigate('/?temporary-chat=true');
  assert.equal(badge.dataset.responseModel, undefined);
});


it('uses a saved chat date until the sidebar list provides its own', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const path = '/backend-api/conversations/test-chat';
  window.fetch = async url => url === path ? jsonResponse(url, {
    conversation_id: 'test-chat', current_node: 'r', update_time: new Date().toISOString(),
    messages: [{ id: 'r', author: { role: 'assistant' } }],
  }) : jsonResponse(url, { items: [{ id: 'test-chat', update_time: '2010-01-01T00:00:00Z' }] });
  window.eval(sniffer);
  window.eval(content);
  await window.fetch(path);
  await waitFor(() => document.querySelector('[data-cgpt-dg-hdr="Today"]'));
  await window.fetch('/backend-api/conversations');
  await waitFor(() => document.querySelector('[data-cgpt-dg-hdr="Older"]'));
  await window.fetch(path);
  assert.equal(document.querySelector('[data-cgpt-dg-hdr="Today"]'), null);
});

it('groups reported seconds, milliseconds and ISO timestamps by local calendar day', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  const { document } = window;
  const dates = [0, 1, 6, 29, 30].map((days, index) => {
    const date = new Date();
    date.setHours(12, 0, 0, 0);
    date.setDate(date.getDate() - days);
    return { id: 'test-' + index, time: index === 0 ? date.toISOString() : date.getTime() / (index % 2 ? 1000 : 1) };
  });
  document.querySelector('nav').innerHTML = dates.map(({ id }) => `<div><a href="/c/${id}">Chat</a></div>`).join('');
  window.eval(content);
  window.postMessage({ source: 'cgpt-modus-net', kind: 'conversations', phase: 'data', request: 1,
    revision: 1, at: Date.now(), data: dates }, window.location.origin);
  const headings = () => [...document.querySelectorAll('[data-cgpt-dg-hdr]')].map(el => el.dataset.cgptDgHdr);
  await waitFor(() => headings().length);
  assert.deepEqual(headings(), ['Today', 'Yesterday', 'Last 7 days', 'Last 30 days', 'Older']);
});

it('does not restore withdrawn usage from an earlier history response for the same reply', async t => {
  const { dom, window } = fakePage('/c/test-chat');
  t.after(() => dom.window.close());
  window.eval(content);
  const badge = await waitFor(() => window.document.getElementById('cgpt-activity-button'));
  badge.click();
  const panel = window.document.getElementById('cgpt-ctx-popover');
  const observe = (kind, request, used) => window.postMessage({
    source: 'cgpt-modus-net', kind, phase: 'end', request, revision: request, id: 'test-chat',
    at: Date.now(), data: { replyId: 'r', model: 'current', used, total: 100 }
  }, window.location.origin);
  observe('conversation', 1, 95);
  await waitFor(() => panel.textContent.includes('95 input'));
  observe('turn', 2, null);
  await waitFor(() => panel.textContent.includes('Input tokens not reported'));
  assert.doesNotMatch(panel.textContent, /95 input/);
});

it('groups nested native chat rows across spacers and collapses the whole date range', async t => {
  const { dom, window } = fakePage('/');
  t.after(() => dom.window.close());
  const nav = window.document.querySelector('nav');
  const data = [12,13,14,15,55,56].map((age,i) => ({ id: 'chat'+i, time: Date.now()-age*86400000 }));
  nav.innerHTML = '<ol>'+data.map(({id}) => '<div role="listitem"><div><div><a href="/c/'+id+'">Chat</a><button aria-label="Chat actions">...</button></div></div></div>').join('<div role="presentation"></div>')+'</ol>';
  window.eval(content);
  await waitFor(() => nav.querySelector('.cgpt-cb'));
  window.postMessage({ source:'cgpt-modus-net', kind:'conversations', phase:'data', request:1, revision:1, at:Date.now(), data }, window.location.origin);
  await waitFor(() => nav.querySelector('.cgpt-dg-hdr'));
  const headings = [...nav.querySelectorAll('ol > * > .cgpt-dg-hdr')];
  assert.deepEqual(headings.map(h=>h.textContent), ['Last 30 days','Older']);
  headings[0].click();
  assert.equal(nav.querySelectorAll('ol > [role=listitem].cgpt-dg-hidden').length,4);
  headings[0].click();
  assert.equal(nav.querySelectorAll('.cgpt-dg-hidden').length,0);
});

it('compacts Pro tools including split Space rows and keeps the native menu and pinned chats separate', async t => {
  const { dom, window, listeners } = fakePage('/');
  t.after(() => dom.window.close());
  const { document } = window;
  document.body.innerHTML = '<nav aria-label="Chat history"><button>New chat</button><ul>' +
    '<li><button>Dot</button></li><div role="listitem"><a href="/spaces">Space</a><button>Create in Space</button></div>' +
    '<li><a href="/plugins">Plugins</a></li><li><button>Notion</button></li>' +
    '<li><button data-sidebar-destination><svg></svg>Canvas</button></li>' +
    '<li><button aria-haspopup="menu"><svg></svg>More</button></li></ul>' +
    '<h2>Pinned</h2><a href="/c/example">Dot</a><button aria-haspopup="menu"><svg></svg>More</button></nav><main></main>';
  const native = document.querySelector('[aria-haspopup]');
  native.onclick = () => native.setAttribute('aria-expanded', 'true');
  window.eval(content);
  const grid = await waitFor(() => document.querySelector('#cgpt-icon-grid'));
  assert.deepEqual([...grid.children].map(b => b.title), ['Dot','Space','Create in Space','Plugins','Notion','Canvas','More']);
  assert.equal(grid.querySelectorAll('svg').length, 7);
  grid.lastChild.click();
  await waitFor(() => grid.lastChild.getAttribute('aria-expanded') === 'true');
  assert.equal(document.querySelector('h2 ~ [data-cgpt-grid-hidden]'), null);
  listeners[0]({ compactSidebar: { newValue: false } }, 'local');
  assert.equal(document.querySelector('[data-cgpt-explore-source], [data-cgpt-grid-hidden]'), null);
});

it('keeps the standalone Pro Space action in the strip across sidebar updates', async t => {
  const { dom, window, listeners } = fakePage('/');
  t.after(() => dom.window.close());
  const { document } = window;
  document.body.innerHTML = '<nav aria-label="Chat history"><button>New chat</button><a href="/plugins">Plugins</a>' +
    '<div id="space"><div><a href="/spaces">Space</a></div><button aria-label="Create in Space">+</button></div>' +
    '<h2>Pinned</h2><a href="/c/a">Sample</a></nav><main></main>';
  const row = document.getElementById('space');
  const nav = row.closest('nav');
  let calls = 0;
  row.querySelector('button').onclick = () => calls++;
  window.eval(content);
  const grid = await waitFor(() => document.querySelector('#cgpt-icon-grid'));
  assert.deepEqual([...grid.children].map(b => b.title), ['Plugins','Space','Create in Space']);
  assert.equal(row.dataset.cgptGridHidden, '1');
  assert.equal(nav.dataset.modusCompact, '1');
  grid.lastChild.click();
  assert.equal(calls, 1);
  row.after(document.createElement('div'));
  await new Promise(resolve => window.requestAnimationFrame(resolve));
  assert.equal(document.querySelector('#cgpt-icon-grid'), grid);
  listeners[0]({ compactSidebar: { newValue: false } }, 'local');
  assert.equal(row.hasAttribute('data-cgpt-grid-hidden'), false);
  assert.equal(nav.hasAttribute('data-modus-compact'), false);
});
