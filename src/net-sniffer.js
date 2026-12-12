import { SNIFF_SOURCE, observedChatKey, observedEndpoint, identifyResponse, projectResponse, createTurnReader } from './context-data.js';

if (!window.__modusNetworkObserver) {
  window.__modusNetworkObserver = true;
  observePageTraffic();
}

function observePageTraffic() {
  const origin = location.origin;
  const maxJsonBytes = 16 * 1024 * 1024;
  const maxUnknownBytes = 512 * 1024;
  const maxFrameChars = 1024 * 1024;
  const recent = new Map();
  let sequence = 0;
  let revision = 0;
  let trafficCount = 0;
  let trafficTimer = 0;
  let latestTraffic;

  function emit(request, phase, data, id = request.endpoint.id ?? null) {
    const event = {
      source: SNIFF_SOURCE, kind: request.endpoint.kind, id, phase, data,
      request: request.sequence, revision: ++revision, at: Date.now(),
      startedAt: request.startedAt, originId: request.chat,
    };
    const key = event.kind === 'turn' ? `turn:${event.request}` : `${event.kind}:${id ?? ''}`;
    const prior = recent.get(key);
    if (!prior || event.kind === 'traffic' || event.request >= prior.request) {
      recent.delete(key);
      recent.set(key, event);
      if (recent.size > 40) recent.delete(recent.keys().next().value);
    }
    window.postMessage(event, origin);
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== origin || event.data?.source !== SNIFF_SOURCE || event.data?.phase !== 'ready') return;
    for (const item of recent.values()) window.postMessage(item, origin);
  });

  function begin(endpoint) {
    const request = { endpoint, sequence: ++sequence, startedAt: Date.now(), chat: observedChatKey(location.pathname, location.search) };
    if (endpoint?.kind === 'turn') emit(request, 'start', null, request.chat);
    return request;
  }

  function recordTraffic(request) {
    trafficCount++;
    latestTraffic = request;
    if (trafficTimer) return;
    trafficTimer = window.setTimeout(() => {
      trafficTimer = 0;
      emit({ ...latestTraffic, endpoint: { kind: 'traffic' } }, 'data', { count: trafficCount });
    }, 100);
  }

  function publishJson(request, json) {
    if (request.endpoint.kind === 'turn' || request.endpoint.kind === 'unclassified' && (json?.message || json?.data?.message)) {
      const turn = createTurnReader()(json);
      if (request.endpoint.kind === 'turn' || turn?.id && turn.facts?.replyId) {
        emit({ ...request, endpoint: { kind: 'turn' } }, 'end', turn?.facts ?? null, turn?.id ?? request.chat);
        return;
      }
    }
    const matched = identifyResponse(request.endpoint, json);
    if (!matched) return;
    const data = projectResponse(matched.endpoint, matched.data);
    if (data) emit({ ...request, endpoint: matched.endpoint }, 'data', data);
  }

  function createFramePublisher(request) {
    const readTurn = createTurnReader();
    let current = null;
    const expected = request.endpoint.kind === 'turn';
    const turnRequest = expected ? request : { ...request, endpoint: { kind: 'turn' } };

    let buffer = '';
    let skipping = false;
    let announced = expected;
    let closed = false;

    function accept(frame) {
      const json = frame.split(/\r\n|\r|\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (!json) return;
      if (json === '[DONE]') { close(); return; }
      try {
        const event = readTurn(JSON.parse(json));
        if (!event) return;
        current = event;
        announced ||= Boolean(event.id && event.facts?.replyId);
        if (announced) emit(turnRequest, event.finished ? 'end' : 'data', event.facts, event.id ?? request.chat);
      } catch { /* skip malformed event frames */ }
    }

    function close() {
      if (closed) return;
      closed = true;
      if (announced && !current?.finished) emit(turnRequest, 'end', current?.facts ?? null, current?.id ?? request.chat);
    }

    return {
      fail() {
        if (!closed && announced && !current?.finished) emit(turnRequest, 'error', null, current?.id ?? request.chat);
        closed = true;
      },
      feed(chunk, done = false) {
        if (closed) return;
        buffer += chunk;
        const frames = buffer.split(/\r?\n\r?\n|\r\r(?!\n)/);
        buffer = frames.pop();
        for (const frame of frames) {
          if (!skipping && !closed && frame.length <= maxFrameChars) accept(frame);
          skipping = false;
        }
        if (done) {
          if (!skipping && !closed && buffer.length <= maxFrameChars) accept(buffer);
          close();
        } else if (buffer.length > maxFrameChars) {
          buffer = buffer.slice(-3);
          skipping = true;
        }
      },
    };
  }

  async function readJson(response, request) {
    const declaredSize = Number(response.headers.get('content-length'));
    const limit = request.endpoint.kind === 'unclassified' ? maxUnknownBytes : maxJsonBytes;
    if (!response.body || declaredSize > limit) { missedTurn(request); return; }
    const reader = response.clone().body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    const chunks = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) { missedTurn(request); return; }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      // Let ChatGPT process the history first. Defer the extra parse when
      // loading a long chat so it competes less with layout and input.
      if (request.endpoint.kind === 'conversation' && size > 256 * 1024 && 'requestIdleCallback' in window) {
        window.requestIdleCallback(() => {
          try { publishJson(request, JSON.parse(chunks.join(''))); } catch { /* unreadable history */ }
        }, { timeout: 1500 });
      } else publishJson(request, JSON.parse(chunks.join('')));
    } finally {
      // A clone is one branch of a tee. Cancellation can wait for the page's
      // branch to finish, so leave the page's response lifetime independent.
      reader.cancel().catch(() => {});
    }
  }

  async function readEventStream(response, request) {
    if (!response.body) { missedTurn(request); return; }
    const reader = response.clone().body.getReader();
    const decoder = new TextDecoder();
    const publisher = createFramePublisher(request);
    try {
      while (true) {
        const { done, value } = await reader.read();
        publisher.feed(decoder.decode(value, { stream: !done }), done);
        if (done) break;
      }
    } catch {
      // The stream may already have identified a new saved chat. Retire
      // that request even when it began on the ID-less new-chat page.
      publisher.fail();
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  function missedTurn(request) {
    if (request.endpoint?.kind === 'turn') emit(request, 'error', null, request.chat);
  }

  function responseEndpoint(request, url) {
    if (!request.endpoint || !['GET', 'POST'].includes(request.method)) return null;
    const actual = observedEndpoint(url, request.method, origin);
    if (!actual || request.endpoint.id && actual.id !== request.endpoint.id) return null;
    return request.endpoint.kind === 'turn' && actual.kind === 'unclassified' ? request.endpoint : actual;
  }

  async function observeResponse(response, request) {
    if (sameOrigin(response.url)) recordTraffic(request);
    const actual = responseEndpoint(request, response.url);
    if (!actual || !response.ok) { missedTurn(request); return; }
    const type = response.headers.get('content-type')?.toLowerCase() ?? '';
    const matched = { ...request, endpoint: actual };
    if (type.includes('text/event-stream')) await readEventStream(response, matched);
    else if (type.includes('json')) await readJson(response, matched);
    else missedTurn(request);
  }

  function sameOrigin(url) {
    if (!url) return false;
    try { return new URL(url, origin).origin === origin; }
    catch { return false; }
  }

  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (...args) {
      const result = Reflect.apply(originalFetch, this, args);
      try {
        const [input, options] = args;
        const method = String(options?.method ?? input?.method ?? 'GET').toUpperCase();
        const url = input?.url ?? input;
        if (sameOrigin(url)) {
          const request = { ...begin(observedEndpoint(url, method, origin)), method };
          result.then(response => observeResponse(response, request)).catch(() => missedTurn(request));
        }
      } catch { /* observation does not affect the page's request */ }
      return result;
    };
  }

  const prototype = window.XMLHttpRequest?.prototype;
  if (prototype) {
    const requests = new WeakMap();
    const open = prototype.open;
    const send = prototype.send;
    prototype.open = function (...args) {
      const result = Reflect.apply(open, this, args);
      const method = String(args[0]).toUpperCase();
      requests.delete(this);
      if (sameOrigin(args[1])) requests.set(this, { method, endpoint: observedEndpoint(args[1], method, origin) });
      return result;
    };
    prototype.send = function (...args) {
      const target = requests.get(this);
      if (!target) return Reflect.apply(send, this, args);
      const request = begin(target.endpoint);
      let publisher;
      let offset = 0;
      const textResponse = () => !this.responseType || this.responseType === 'text';
      const isStream = () => textResponse() && this.getResponseHeader?.('content-type')?.toLowerCase().includes('text/event-stream');
      const matchedResponse = () => {
        if (this.status < 200 || this.status >= 300) return null;
        const endpoint = responseEndpoint(target, this.responseURL);
        return endpoint ? { ...request, endpoint } : null;
      };
      const fail = () => publisher ? publisher.fail() : missedTurn(request);
      const stream = (matched, done) => {
        publisher ??= createFramePublisher(matched);
        const text = this.responseText;
        const delta = text.slice(offset);
        offset = text.length;
        publisher.feed(delta, done);
      };
      const progress = () => {
        try {
          const matched = matchedResponse();
          if (matched && isStream()) stream(matched, false);
        } catch { /* no readable stream yet */ }
      };
      const finish = () => {
        this.removeEventListener('progress', progress);
        try {
          if (sameOrigin(this.responseURL)) recordTraffic(request);
          const matched = matchedResponse();
          if (!matched) { fail(); return; }
          if (this.responseType === 'json') publishJson(matched, this.response);
          else if (isStream()) stream(matched, true);
          else if (textResponse() && this.getResponseHeader?.('content-type')?.toLowerCase().includes('json')) {
            const body = this.responseText;
            const limit = matched.endpoint.kind === 'unclassified' ? maxUnknownBytes : maxJsonBytes;
            if (body.length <= limit) publishJson(matched, JSON.parse(body));
            else fail();
          } else fail();
        } catch { fail(); }
      };
      if (target.endpoint) this.addEventListener('progress', progress);
      this.addEventListener('loadend', finish, { once: true });
      try {
        return Reflect.apply(send, this, args);
      } catch (error) {
        this.removeEventListener('progress', progress);
        this.removeEventListener('loadend', finish);
        missedTurn(request);
        throw error;
      }
    };
  }
}
