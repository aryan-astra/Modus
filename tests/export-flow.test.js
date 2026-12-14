import { it } from 'node:test';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { exportFromTab } from '../src/export-tabs.js';

const content = await readFile(new URL('../content.js', import.meta.url), 'utf8');
const origin = 'https://chatgpt.com';
const event = () => {
  const listeners = new Set();
  return {
    addListener: fn => listeners.add(fn),
    removeListener: fn => listeners.delete(fn),
    fire: (...args) => { for (const fn of listeners) fn(...args); },
  };
};

async function until(find) {
  for (let i = 0; i < 600; i++) {
    const found = find();
    if (found) return found;
    await delay(20);
  }
  assert.fail('Export did not reach the expected state');
}

function observePrint(window, record) {
  const append = window.document.body.append.bind(window.document.body);
  const attach = window.Element.prototype.attachShadow;
  const roots = new WeakMap();
  window.Element.prototype.attachShadow = function(options) {
    const root = attach.call(this, options);
    roots.set(this, root);
    return root;
  };
  window.document.body.append = function(node) {
    append(node);
    const frame = roots.get(node)?.querySelector('iframe[title="Print transcript"]');
    if (!frame) return;
    const view = frame.contentWindow;
    view.print = () => {
      if (!record) return;
      view.dispatchEvent(new view.Event('beforeprint'));
      record(view.document.documentElement.outerHTML);
      view.dispatchEvent(new view.Event('afterprint'));
    };
  };
}

async function exportPage(t, { unavailable = false, delayed = false, format = 'json' } = {}) {
  const created = [], closed = [], downloaded = [], writes = [], logReads = [];
  const pages = new Map();
  const saved = { chatId: 'other', capturedAt: Date.now(), messages: [{ role: 'user', text: 'OLD' }] };
  function page(path, markup) {
    const { window } = new JSDOM(markup, { runScripts: 'outside-only', pretendToBeVisual: true, url: origin + path });
    t.after(() => window.close());
    window.Element.prototype.getClientRects = () => [{}];
    window.matchMedia = () => ({ addEventListener() {} });
    window.HTMLDialogElement.prototype.show = window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.dispatchEvent(new window.Event('close'));
    };
    window.chrome = { runtime: { id: 'modus', onMessage: event() }, storage: {
      local: {
        get: async key => {
          if (typeof key === 'string') { logReads.push(key); return { [key]: saved }; }
          return { modelBadge: false, contextBar: false, contextWarning: false, saveTranscripts: false, compactSidebar: false, dateGroups: false };
        },
        set: async data => writes.push(data),
      },
      sync: { get: async () => ({}) },
      onChanged: event(),
    } };
    window.eval(content.replace('!event.isTrusted || button.disabled', 'button.disabled'));
    return window;
  }
  const window = page('/c/current', `<nav aria-label="Chat history">
    <div><a href="/c/current">Current</a></div><div><a href="/g/g-one/c/other">Other</a></div>
    <div><a href="/c/third">Third</a></div></nav>
    <main><div data-message-role="user">Original page</div></main>`);
  globalThis.chrome = { runtime: { id: 'modus' }, tabs: {
    onActivated: event(), onRemoved: event(),
    create: async options => {
      assert.equal(options.active, false);
      assert.equal(pages.size, 0, 'only one background tab at a time');
      created.push(options.url);
      const id = created.length + 10;
      const helper = page(new URL(options.url).pathname, '<title>Loaded</title><main></main>');
      // Inactive tabs can receive history before a single paint.
      helper.requestAnimationFrame = () => 1;
      pages.set(id, helper);
      return { id };
    },
    remove: async id => { closed.push(id); pages.get(id)?.close(); pages.delete(id); },
    sendMessage: async (id, message) => {
      if (unavailable) return null;
      const helper = pages.get(id);
      const report = (kind, data) => helper.dispatchEvent(new helper.MessageEvent('message', {
        source: helper, origin, data: { source: 'cgpt-modus-net', kind, phase: 'data', id: message.id,
          at: Date.now(), request: 1, revision: 1, data },
      }));
      report('models', { defaultModel: 'account-default', entries: [{ slug: 'actual', title: 'Reported' }] });
      if (message.id === 'other') report('conversation', { model: 'actual', replyId: 'answer', textTurns: { user: 1, assistant: 1 } });
      const result = new Promise(resolve => helper.chrome.runtime.onMessage.fire(message, { id: 'modus' }, resolve));
      if (helper.document.querySelector('[data-message-role]')) return result;
      await delay(50);
      if (pages.has(id)) {
        const main = helper.document.querySelector('main');
        main.innerHTML =
          `<div data-message-role="user">Fresh ${message.id}</div><div data-message-role="assistant">Answer</div>`;
        if (delayed) {
          const answer = main.querySelector('[data-message-role="assistant"]');
          answer.textContent = '';
          helper.setTimeout(() => { answer.textContent = 'Late reply'; }, 2600);
        }
        const composer = main.appendChild(helper.document.createElement('footer'));
        helper.setInterval(() => { composer.textContent = String(Date.now()); }, 120);
      }
      return result;
    },
  } };
  t.after(() => { delete globalThis.chrome; });
  window.chrome.runtime.connect = ({name}) => {
    const reader = { onMessage: event(), onDisconnect: event() };
    const worker = { name, onMessage: event(), onDisconnect: event(),
      sender: { id: 'modus', frameId: 0, tab: { windowId: 2 }, url: window.location.href },
      postMessage: value => reader.onMessage.fire(value) };
    reader.postMessage = value => worker.onMessage.fire(value);
    reader.disconnect = () => worker.onDisconnect.fire();
    exportFromTab(worker);
    return reader;
  };
  window.Blob = Blob;
  window.URL.createObjectURL = blob => { downloaded.push(blob); return 'blob:local'; };
  window.HTMLAnchorElement.prototype.click = () => {};
  const doc = window.document;
  await until(() => doc.querySelectorAll('.cgpt-cb').length === 3);
  const select = (...ids) => {
    for (const id of ids) doc.querySelector(`.cgpt-cb[data-chat-id="${id}"]`).click();
    doc.querySelector('#cgpt-exp-btn').click();
    const sheet = doc.getElementById('cgpt-export-sheet');
    sheet.querySelector('[value=' + format + ']').click();
    sheet.querySelector('[type=submit]').click();
    return sheet;
  };
  return { select, window, created, closed, downloaded, writes, logReads };
}

it('exports two unopened chats plus the current chat in selection order without saving or navigating', async t => {
  const { select, window, created, closed, downloaded, writes, logReads } = await exportPage(t);
  const sheet = select('other', 'current', 'third');
  assert.equal(sheet.querySelector('[value=ctx]'), null);
  assert.equal(sheet.querySelector('[type=submit]').disabled, true);
  await until(() => downloaded.length);
  const { conversations } = JSON.parse(await downloaded[0].text());
  assert.deepEqual(conversations.map(c => c.messages[0].text), ['Fresh other', 'Original page', 'Fresh third']);
  assert.deepEqual(conversations.map(c => c.model), ['Reported', null, null]);
  assert.deepEqual(created, [origin + '/g/g-one/c/other', origin + '/c/third']);
  assert.deepEqual(closed, [11, 12]);
  assert.deepEqual(writes, []);
  assert.deepEqual(logReads, []);
  assert.equal(window.location.pathname, '/c/current');
  assert.equal(sheet.isConnected, false);
});

it('cancels the helper and never downloads partial results', async t => {
  const { select, created, downloaded, closed } = await exportPage(t);
  const sheet = select('other', 'third');
  await until(() => created.length);
  sheet.querySelector('.cgpt-export-close').click();
  await until(() => closed.length);
  assert.equal(created.length, 1);
  assert.equal(downloaded.length, 0);
});

it('requires explicit confirmation before using a saved copy after a failed live read', async t => {
  const { select, window, downloaded } = await exportPage(t, { unavailable: true });
  // An inaccessible chat may redirect to a different conversation. Refuse it.
  const redirect = async () => {
    const frame = await until(() => window.document.querySelector('iframe'));
    frame.contentWindow.history.replaceState({}, '', '/c/wrong');
    frame.contentDocument.open();
    frame.contentDocument.write('<main><div data-message-role="assistant">Wrong chat</div></main>');
    frame.contentDocument.close();
  };
  const sheet = select('other');
  await redirect();
  await until(() => sheet.querySelector('.cgpt-export-error'));
  assert.equal(downloaded.length, 0);
  assert.equal(sheet.querySelector('.cgpt-use-saved').hidden, false);
  sheet.querySelector('.cgpt-use-saved input').click();
  sheet.querySelector('[type=submit]').click();
  await redirect();
  await until(() => downloaded.length);
  const [chat] = JSON.parse(await downloaded[0].text()).conversations;
  assert.equal(chat.source, 'Saved transcript');
  assert.equal(chat.messages[0].text, 'OLD');
});

it('keeps the original project link if the selected row is recycled before export', async t => {
  const { window, select, created, downloaded } = await exportPage(t);
  const doc = window.document;
  doc.querySelector('.cgpt-cb[data-chat-id="other"]').click();
  doc.querySelector('a[href$="/other"]').href = '/c/new';
  await until(() => doc.querySelector('.cgpt-cb[data-chat-id="new"]'));
  select();
  await until(() => downloaded.length);
  assert.deepEqual(created, [origin + '/g/g-one/c/other']);
  assert.equal(JSON.parse(await downloaded[0].text()).conversations[0].chatId, 'other');
});

it('waits for the reported assistant text even after the prompts have settled', async t => {
  const { select, downloaded } = await exportPage(t, { delayed: true });
  select('other');
  await until(() => downloaded.length);
  const [chat] = JSON.parse(await downloaded[0].text()).conversations;
  assert.deepEqual(chat.messages.map(m => m.text), ['Fresh other', 'Late reply']);
});

it('retries only a timed-out chat once without restarting finished chats', async t => {
  const { window, select, created, downloaded } = await exportPage(t);
  const connect = window.chrome.runtime.connect;
  let attempts = 0;
  window.chrome.runtime.connect = options => {
    const port = connect(options);
    const send = port.postMessage;
    port.postMessage = message => {
      if (message.id === 'third' && ++attempts === 1) port.onMessage.fire({ error: 'timeout' });
      else send(message);
    };
    return port;
  };
  const sheet = select('other', 'third');
  await until(() => sheet.textContent.includes('Retrying chat 2 of 2'));
  await until(() => downloaded.length);
  assert.equal(attempts, 2);
  assert.deepEqual(created, [origin + '/g/g-one/c/other', origin + '/c/third']);
  assert.equal(JSON.parse(await downloaded[0].text()).conversations.length, 2);
});

it('stops after a repeat timeout without silently using a backup or downloading a partial file', async t => {
  const { window, select, downloaded } = await exportPage(t);
  const connect = window.chrome.runtime.connect;
  let attempts = 0;
  window.chrome.runtime.connect = options => {
    const port = connect(options);
    port.postMessage = () => { attempts++; port.onMessage.fire({ error: 'timeout' }); };
    return port;
  };
  const sheet = select('other');
  await until(() => sheet.querySelector('.cgpt-export-error'));
  assert.equal(attempts, 2);
  assert.equal(downloaded.length, 0);
  assert.match(sheet.textContent, /did not finish loading/);
});

it('recovers a disconnected export port with sequential, chat-scoped frames', async t => {
  const { select, window, downloaded, logReads } = await exportPage(t);
  const doc = window.document;
  window.chrome.runtime.connect = () => {
    const port = { onDisconnect: event(), onMessage: event(), postMessage: () => port.onDisconnect.fire() };
    return port;
  };
  const sheet = select('other', 'current', 'third');
  for (const path of ['/g/g-one/c/other', '/c/third']) {
    const frame = await until(() => doc.querySelector('iframe[src="' + origin + path + '"]'));
    assert.equal(doc.querySelectorAll('iframe').length, 1);
    const inner = frame.contentDocument;
    inner.open();
    inner.write('<main><section data-virtualized-turn><div data-chatgpt-search-unit-key="1:user"><div data-user-message-bubble>Question</div></div>' +
      '<div data-chatgpt-search-unit-key="2:assistant"><div data-response-body>' + path + '</div></div></section></main>');
    inner.close();
    assert.equal(window.location.pathname, '/c/current');
  }
  await until(() => downloaded.length);
  const { conversations } = JSON.parse(await downloaded[0].text());
  assert.deepEqual(conversations.map(c => c.messages.at(-1).text), ['/g/g-one/c/other','Original page','/c/third']);
  assert.equal(sheet.isConnected, false);
  assert.equal(doc.querySelector('iframe'), null);
  assert.deepEqual(logReads, []);
});

it('removes a pending export frame on cancel without downloading a partial file', async t => {
  const { select, window, downloaded } = await exportPage(t);
  delete window.chrome.runtime.connect;
  const sheet = select('other');
  await until(() => window.document.querySelector('iframe'));
  sheet.querySelector('.cgpt-export-close').click();
  await until(() => !window.document.querySelector('iframe'));
  assert.equal(downloaded.length, 0);
});

for (const format of ['md', 'txt', 'ctx', 'json', 'pdf']) {
  it('exports the current chat from the ' + format + ' control without a helper tab', async t => {
    const { select, window, downloaded, created } = await exportPage(t, { format });
    let printed = false, html;
    observePrint(window, value => { html = value; printed = true; });
    const sheet = select('current');
    await until(() => !sheet.isConnected);
    assert.deepEqual(created, []);
    if (format === 'pdf') {
      await until(() => printed);
      assert.match(html, /Original page/);
      assert.equal(downloaded.length, 0);
    } else {
      assert.equal(downloaded.length, 1);
      assert.match(await downloaded[0].text(), /Original page/);
      assert.equal(downloaded[0].type.split(';')[0], ({ md: 'text/markdown', txt: 'text/plain', ctx: 'text/plain', json: 'application/json' })[format]);
    }
  });
}

it('waits for PDF content and reuses it on a fresh click after user activation expires', async t => {
  const { select, window, created } = await exportPage(t, { format: 'pdf' });
  Object.defineProperty(window.navigator, 'userActivation', { value: { isActive: false } });
  const views = [];
  observePrint(window, html => views.push(html));
  const sheet = select('other');
  await until(() => sheet.textContent.includes('PDF ready'));
  assert.equal(views.length, 0);
  sheet.querySelector('[type=submit]').click();
  await until(() => views.length);
  assert.match(views[0], /Fresh other/);
  assert.equal(created.length, 1);
});

it('assembles overlapping virtual windows once in order, including late previous pages', async t => {
  const { select, window, downloaded } = await exportPage(t, { format: 'txt' });
  delete window.chrome.runtime.connect;
  const sheet = select('other');
  const frame = await until(() => window.document.querySelector('iframe'));
  const doc = frame.contentDocument;
  doc.open();
  doc.write('<main style="overflow-y:auto"></main>');
  doc.close();
  const area = doc.querySelector('main');
  let top = 1600, jumped = false, recovered = false;
  const paint = start => {
    area.innerHTML = Array.from({ length: 3 }, (_, i) => {
      const n = start + i;
      return '<section data-virtualized-turn><div data-chatgpt-search-unit-key="' + n + ':user"><p data-user-message-bubble>Question ' + n +
        '</p></div><div data-chatgpt-search-unit-key="' + n + ':assistant"><p data-response-body>Answer ' + n + '</p></div></section>';
    }).join('');
  };
  Object.defineProperties(area, {
    clientHeight: { value: 1000 }, scrollHeight: { value: 2600 },
    scrollTop: {
      get: () => top,
      set: value => {
        if (!value && !jumped) {
          jumped = true;
          top = 100;
          paint(0);
          return;
        }
        if (jumped && value > top) {
          recovered = true;
          top = 400;
          paint(2);
          return;
        }
        top = value;
        paint(1 + value / 400);
        if (!value) window.setTimeout(() => paint(0), 450);
      },
    },
  });
  paint(5);
  await until(() => sheet.textContent.includes('6 messages'));
  await until(() => downloaded.length);
  const text = await downloaded[0].text();
  assert.equal(recovered, true);
  assert.deepEqual(text.match(/(?:Question|Answer) [0-9]/g), Array.from({ length: 8 }, (_, n) => ['Question ' + n, 'Answer ' + n]).flat());
  assert.equal(window.location.pathname, '/c/current');
  assert.equal(window.document.querySelector('iframe'), null);
});

it('recovers a silent worker and exports a large transcript without clipping either end', async t => {
  const { select, window, downloaded } = await exportPage(t, { format: 'txt' });
  const timeout = window.setTimeout.bind(window);
  window.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 18000 ? 10 : ms, ...args);
  let disconnected = false;
  window.chrome.runtime.connect = () => ({
    onMessage: event(), onDisconnect: event(), postMessage() {}, disconnect() { disconnected = true; },
  });
  select('other');
  const frame = await until(() => window.document.querySelector('iframe'));
  assert.equal(disconnected, true);
  const doc = frame.contentDocument;
  doc.open();
  const turns = Array.from({ length: 500 }, (_, i) =>
    '<div data-message-role="user">Question ' + i + '</div><div data-message-role="assistant">Answer ' + i + ' ' + 'x'.repeat(2048) + '</div>');
  doc.write('<main>' + turns.join('') + '</main>');
  doc.close();
  await until(() => downloaded.length);
  const text = await downloaded[0].text();
  assert.equal(text.match(/\[USER\]/g).length, 500);
  assert.equal(text.match(/\[ASSISTANT\]/g).length, 500);
  assert.ok(text.indexOf('Question 0') >= 0 && text.indexOf('Answer 499') > text.indexOf('Question 0'));
});

it('requires a batch choice and reuses the first page across layout and color changes', async t => {
  const { select, window, created } = await exportPage(t, { format:'pdf' });
  const views = [];
  observePrint(window, html => views.push(html));
  const sheet = select('other','current');
  const form = sheet.querySelector('form');
  assert.equal(form.elements.layout.value, 'digest');
  assert.equal(form.elements.batch.value, '');
  assert.equal(form.checkValidity(), false);
  await until(() => sheet.textContent.includes('First page'));
  assert.equal(views.length, 0);
  sheet.querySelector('[value=folio]').click();
  sheet.querySelector('[name=mono]').click();
  sheet.querySelector('[value=combined]').click();
  sheet.querySelector('[type=submit]').click();
  await until(() => views.length);
  assert.equal(created.length, 1);
  assert.match(views[0], /class="folio mono"/);
  assert.match(views[0], /Original page[\s\S]*Fresh other/);
  assert.equal(views[0].match(/<article>/g).length, 2);
});

it('opens a separate print view for each chat only after the corresponding click', async t => {
  const { select, window, created } = await exportPage(t, { format:'pdf' });
  const views = [];
  observePrint(window, html => views.push(html));
  const sheet = select('third','current');
  sheet.querySelector('[value=blueprint]').click();
  sheet.querySelector('[value=separate]').click();
  const submit = sheet.querySelector('[type=submit]');
  submit.click();
  await until(() => sheet.textContent.includes('First page / Chat 2'));
  assert.equal(views.length, 1);
  assert.match(views[0], /Original page/);
  assert.doesNotMatch(views[0], /Fresh third/);
  submit.click();
  await until(() => !sheet.isConnected);
  assert.equal(views.length, 2);
  assert.match(views[1], /class="blueprint"/);
  assert.match(views[1], /Fresh third/);
  assert.doesNotMatch(views[1], /Original page/);
  assert.equal(created.length, 1);
});

it('aborts the preview when switching to another format and clears PDF requirements', async t => {
  const { select, created, closed, downloaded } = await exportPage(t, { format:'pdf' });
  const sheet = select('third','other');
  await until(() => created.length);
  sheet.querySelector('[value=txt]').click();
  await until(() => closed.length);
  assert.equal(sheet.querySelector('.cgpt-pdf').hidden, true);
  assert.equal(sheet.querySelector('form').checkValidity(), true);
  assert.equal(downloaded.length, 0);
});

it('loads the full sidebar batch before submit while keeping the first preview in place', async t => {
  const { select, window, created, closed } = await exportPage(t, { format:'pdf' });
  const views = [];
  observePrint(window, html => views.push(html));
  const sheet = select('third','other','current');
  await until(() => sheet.textContent.includes('First page / Chat 1'));
  await until(() => created.length === 1);
  sheet.querySelector('[value=blueprint]').click();
  sheet.querySelector('[name=mono]').click();
  await until(() => closed.length === 2);
  assert.deepEqual(created, [origin + '/g/g-one/c/other', origin + '/c/third']);
  assert.equal(views.length, 0);
  assert.equal(sheet.querySelector('.cgpt-pdf-caption').textContent, 'First page / Chat 1');
  sheet.querySelector('[value=combined]').click();
  sheet.querySelector('[type=submit]').click();
  await until(() => views.length);
  assert.match(views[0], /Original page[\s\S]*Fresh other[\s\S]*Fresh third/);
  assert.equal(created.length, 2);
});

it('cancels the active PDF reader and never starts a queued chat after closing', async t => {
  const { select, created, closed } = await exportPage(t, { format:'pdf' });
  const sheet = select('current','other','third');
  await until(() => created.length);
  sheet.querySelector('.cgpt-export-close').click();
  await until(() => closed.length);
  await delay(80);
  assert.equal(created.length, 1);
});

it('previews the head of an unopened chat while its last reply is still pending', async t => {
  const { select, window, created, closed } = await exportPage(t, { format:'pdf', delayed:true });
  const views = [], previews = [];
  Object.defineProperty(window.HTMLIFrameElement.prototype, 'srcdoc', {
    set(html) { previews.push({ frame:this, html }); },
  });
  observePrint(window, html => views.push(html));
  const sheet = select('third','other');
  await until(() => previews.length);
  assert.equal(closed.length, 0);
  assert.match(previews[0].html, /Fresh other/);
  assert.doesNotMatch(previews[0].html, /Late reply|Fresh third/);
  assert.match(previews[0].html, /Counting messages/);
  await until(() => closed.length === 2);
  assert.equal(created.length, 2);
  assert.ok(previews.every(p => p.frame === previews[0].frame && !p.html.includes('Fresh third')));
  assert.match(previews.at(-1).html, /Late reply/);
  sheet.querySelector('[value=combined]').click();
  sheet.querySelector('[type=submit]').click();
  await until(() => views.length);
  assert.match(views[0], /Fresh other[\s\S]*Late reply[\s\S]*Fresh third/);
  assert.doesNotMatch(views[0], /Counting messages/);
});

it('reads virtualized windows on the active page once and restores the viewport', async t => {
  const { window, select, downloaded, created } = await exportPage(t);
  const area = window.document.querySelector('main');
  area.style.overflowY = 'auto';
  let top = 800;
  function paint() {
    area.innerHTML = [0, 1, 2].map(i => {
      const n = i + top / 800;
      return '<section data-virtualized-turn><div data-chatgpt-search-unit-key="' + n + ':user">' +
        '<span data-message-author-role="user" data-user-message-bubble>Turn ' + n + '</span></div></section>';
    }).join('');
  }
  Object.defineProperties(area, {
    clientHeight: { value: 1000 }, scrollHeight: { value: 2600 },
    scrollTop: { get: () => top, set: value => { top = Math.min(value, 1600); paint(); } },
  });
  paint();
  // The observer sees only the current batch, even though older turns exist.
  window.dispatchEvent(new window.MessageEvent('message', {
    source: window, origin, data: { source:'cgpt-modus-net', kind:'conversation', phase:'data',
      id:'current', at:Date.now(), request:1, revision:1, data:{ textTurns:{ user:3, assistant:0 } } },
  }));
  select('current');
  await until(() => downloaded.length);
  assert.equal(top, 800);
  assert.deepEqual(created, []);
  assert.deepEqual(JSON.parse(await downloaded[0].text()).conversations[0].messages.map(m => m.text),
    ['Turn 0', 'Turn 1', 'Turn 2', 'Turn 3', 'Turn 4']);
});

it('keeps a streaming chat in place and explains when to retry', async t => {
  const { window, select, downloaded, created } = await exportPage(t);
  window.document.querySelector('main').innerHTML += '<button data-testid="stop-button"></button>';
  const sheet = select('current');
  await until(() => sheet.querySelector('.cgpt-export-error'));
  assert.match(sheet.textContent, /reply to finish/);
  assert.deepEqual(created, []);
  assert.deepEqual(downloaded, []);
});

it('offers retry, direct save and copy from the same prepared file', async t => {
  const { select, window, created, downloaded } = await exportPage(t, { format:'txt' });
  let saved, copied, closed;
  window.showSaveFilePicker = async () => ({ createWritable: async () => ({
    write: blob => { saved = blob; }, close: () => { closed = true; }
  }) });
  window.navigator.clipboard = { writeText: text => { copied = text; } };
  select('current');
  const box = await until(() => window.document.querySelector('.cgpt-file-ready[open]'));
  const [retry, save, copy, done] = box.querySelectorAll('button');
  window.document.querySelector('main').textContent = 'Changed page';
  retry.click();
  save.click();
  copy.click();
  await until(() => closed && copied);
  assert.equal(downloaded[1], downloaded[0]);
  assert.equal(saved, downloaded[0]);
  assert.equal(copied, await saved.text());
  assert.deepEqual(created, []);
  done.click();
  await until(() => !box.isConnected);
});

it('offers a printable full report if the host silently ignores print', async t => {
  const { select, window, created, downloaded } = await exportPage(t, { format:'pdf' });
  window.open = () => assert.fail('unexpected popup');
  observePrint(window, null);
  select('current');
  await until(() => downloaded.length);
  assert.deepEqual(created, []);
  assert.match(downloaded[0].type, /^text\/html/);
  assert.match(await downloaded[0].text(), /Original page/);
  assert.match(window.document.querySelector('.cgpt-file-ready').textContent, /Open the HTML/);
});

it('can save the entire printable layout without calling print', async t => {
  const { select, window, created, downloaded } = await exportPage(t, { format:'pdf' });
  const sheet = select('other','current');
  sheet.querySelector('[value=combined]').click();
  sheet.querySelector('[value=folio]').click();
  sheet.querySelector('.cgpt-print-file').click();
  await until(() => downloaded.length);
  assert.equal(created.length, 1);
  assert.match(downloaded[0].type, /^text\/html/);
  const html = await downloaded[0].text();
  assert.match(html, /class="folio"/);
  assert.match(html, /Original page[\s\S]*Fresh other/);
  assert.ok(window.document.querySelector('.cgpt-file-ready[open]'));
});

it('updates a prefix as an overlapping reply fills in, without relying on a virtualization attribute', async t => {
  const { window, select, downloaded, created } = await exportPage(t, { format:'txt' });
  const area = window.document.querySelector('main');
  area.style.overflowY = 'auto';
  let top = 800;
  const paint = () => {
    area.innerHTML = (top ? '' : '<div data-message-id="a" data-message-role="user">Opening</div>') +
      '<div data-chatgpt-search-unit-key="b:assistant"><div data-response-body><span class="markdown">Prefix</span></div>' +
      (top ? '' : '<div data-response-body>Rest of the reply</div>') + '</div>' +
      (top ? '<div data-message-id="c" data-message-role="user">Ending</div>' : '');
  };
  Object.defineProperties(area, {
    clientHeight: { value: 1000 }, scrollHeight: { value: 1800 },
    scrollTop: { get: () => top, set: value => { top = Math.min(value, 800); paint(); } },
  });
  paint();
  select('current');
  await until(() => downloaded.length);
  const text = await downloaded[0].text();
  assert.match(text, /Opening[\s\S]*Prefix\n\nRest of the reply[\s\S]*Ending/);
  assert.equal(text.match(/Prefix/g).length, 1);
  assert.deepEqual(created, []);
});
