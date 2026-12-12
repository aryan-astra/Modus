import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';

const sniffer = await readFile(new URL('../net-sniffer.js', import.meta.url), 'utf8');
const content = await readFile(new URL('../content.js', import.meta.url), 'utf8');
const origin = 'https://chatgpt.com';
const message = { id: 'reply', author: { role: 'assistant' }, metadata: { model_slug: 'actual' }, content: { parts: ['private'] } };

function page(t, route = '/c/chat') {
  const { window } = new JSDOM('<main></main>', { url: origin + route, runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  const events = [];
  window.postMessage = (data, target) => {
    assert.equal(target, origin);
    events.push(data);
    window.dispatchEvent(new window.MessageEvent('message', { data, source: window, origin }));
  };
  window.TextDecoder = TextDecoder;
  window.matchMedia = () => ({ addEventListener() {} });
  window.chrome = { runtime: { id: 'test' }, storage: {
    local: { get: async () => ({ lagFix: false }) }, sync: { get: async () => ({}) }, onChanged: { addListener() {} },
  } };
  return { window, events };
}

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    const result = check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Missing expected Activity update');
}

it('keeps wrapped JSON from a moved chat route without reading unrelated response bodies', async t => {
  const { window, events } = page(t);
  const path = '/backend-anon/v2/chat/replies';
  let unrelatedClones = 0;
  window.fetch = async url => {
    const response = new Response(JSON.stringify({ conversation_id: 'chat', data: { message } }), {
      headers: { 'Content-Type': 'application/json' },
    });
    Object.defineProperty(response, 'url', { value: origin + url });
    if (url !== path) response.clone = () => { unrelatedClones++; throw new Error('unexpected clone'); };
    return response;
  };
  window.eval(sniffer);
  await window.fetch('/backend-api/billing');
  await window.fetch('/backend-api/v2/auth/session');
  const original = await window.fetch(path, { method: 'POST' });
  assert.equal((await original.json()).data.message.content.parts[0], 'private');
  const observed = await waitFor(() => events.find(event => event.kind === 'turn' && event.phase === 'end'));
  assert.equal(observed.id, 'chat');
  assert.equal(observed.data.model, 'actual');
  assert.equal(unrelatedClones, 0);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

it('ends interrupted fetch and XHR turns under the server ID learned during streaming', async t => {
  const { window, events } = page(t, '/');
  const path = '/backend-api/f/conversation';
  const frame = 'data: ' + JSON.stringify({ conversation_id: 'saved', message }) + '\n\n';
  let fail;
  window.fetch = async () => {
    const response = new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(frame));
      fail = () => controller.error(new Error('interrupted'));
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
    Object.defineProperty(response, 'url', { value: origin + path });
    return response;
  };
  class ExampleXHR extends window.EventTarget {
    open() { this.responseURL = origin + path; }
    getResponseHeader() { return 'text/event-stream'; }
    send() {
      this.status = 200;
      this.responseText = frame;
      this.dispatchEvent(new window.Event('progress'));
      this.status = 0;
      this.responseURL = '';
      this.dispatchEvent(new window.Event('loadend'));
    }
  }
  window.XMLHttpRequest = ExampleXHR;
  window.eval(sniffer);
  const response = await window.fetch(path, { method: 'POST' });
  await waitFor(() => events.find(event => event.data?.model === 'actual'));
  fail();
  await assert.rejects(response.text(), /interrupted/);
  await waitFor(() => events.some(event => event.phase === 'error'));
  const xhr = new window.XMLHttpRequest();
  xhr.open('POST', path);
  xhr.send();
  const errors = events.filter(event => event.phase === 'error');
  assert.deepEqual(errors.map(event => event.id), ['saved', 'saved']);
  assert.ok(errors.every(event => event.data === null));
});

it('projects only the plan from optimized account XHR and retires oversized XHR turns', t => {
  const { window, events } = page(t);
  class ExampleXHR extends window.EventTarget {
    open(method, url) { this.responseURL = origin + url; }
    getResponseHeader() { return 'application/json'; }
    send() {
      this.status = 200;
      this.response = { account: { plan_type: 'free' }, account_user: { name: 'private' }, features: ['private'] };
      this.responseText = ' '.repeat(16 * 1024 * 1024 + 1);
      this.dispatchEvent(new window.Event('loadend'));
    }
  }
  window.XMLHttpRequest = ExampleXHR;
  window.eval(sniffer);
  const xhr = new window.XMLHttpRequest();
  xhr.open('GET', '/backend-api/accounts/optimized/check');
  xhr.responseType = 'json';
  xhr.send();
  assert.deepEqual({ ...events.find(event => event.kind === 'account').data }, { plan: 'free' });
  assert.doesNotMatch(JSON.stringify(events), /private/);
  xhr.open('POST', '/backend-api/f/conversation');
  xhr.responseType = 'text';
  xhr.send();
  assert.deepEqual(events.filter(event => event.kind === 'turn').map(event => event.phase), ['start', 'error']);
});

it('discards the completed stream when a later saved branch reports a different reply without timestamps', async t => {
  const { window } = page(t);
  window.eval(content);
  const badge = await waitFor(() => window.document.getElementById('cgpt-activity-button'));
  badge.click();
  const panel = window.document.getElementById('cgpt-ctx-popover');
  const publish = (kind, sequence, data) => window.postMessage({
    source: 'cgpt-modus-net', kind, id: 'chat', phase: 'end', request: sequence, revision: sequence,
    startedAt: sequence * 100, at: sequence * 100 + 50, data,
  }, origin);
  publish('turn', 1, { replyId: 'a', model: 'previous', used: 99, total: 100, requested: 'previous-default' });
  await waitFor(() => panel.textContent.includes('99 input'));
  publish('conversation', 2, { replyId: 'b', model: 'current', requested: 'new-default' });
  await waitFor(() => badge.dataset.responseModel === 'current');
  assert.match(panel.textContent, /new-default/);
  assert.doesNotMatch(panel.textContent, /previous|99 input|100 window/);
});

it('removes a pending turn from its original chat once the server identifies a different branch', async t => {
  const { window } = page(t);
  window.eval(content);
  const badge = await waitFor(() => window.document.getElementById('cgpt-activity-button'));
  badge.click();
  const panel = window.document.getElementById('cgpt-ctx-popover');
  const event = { source: 'cgpt-modus-net', kind: 'turn', originId: 'chat', request: 1, at: Date.now() };
  window.postMessage({ ...event, phase: 'start', id: 'chat', revision: 1, data: null }, origin);
  await waitFor(() => panel.textContent.includes('Reading reply'));
  window.postMessage({ ...event, phase: 'end', id: 'branch', revision: 2, data: { replyId: 'b', model: 'other' } }, origin);
  await waitFor(() => panel.textContent.includes('Waiting for a reply'));
  assert.equal(badge.dataset.responseModel, undefined);
  window.history.pushState(null, '', '/c/branch');
  window.dispatchEvent(new window.PopStateEvent('popstate'));
  await waitFor(() => badge.dataset.responseModel === 'other');
});
