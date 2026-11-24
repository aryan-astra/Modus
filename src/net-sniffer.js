import { SNIFF_SOURCE, conversationId, observedEndpoint, projectResponse, createTurnReader } from './context-data.js';

if (!window.__modusNetworkObserver) {
  window.__modusNetworkObserver = true;
  observePageTraffic();
}

function observePageTraffic() {
  const origin = location.origin;
  const maxJsonBytes = 16 * 1024 * 1024;
  const maxFrameChars = 1024 * 1024;
  const recent = new Map();
  let sequence = 0;
  let revision = 0;

  function emit(request, phase, data, id = request.endpoint.id ?? request.chat) {
    const event = {
      source: SNIFF_SOURCE, kind: request.endpoint.kind, id, phase, data,
      request: request.sequence, revision: ++revision, at: Date.now(),
    };
    const key = event.kind === 'turn' ? `turn:${event.request}` : `${event.kind}:${id ?? ''}`;
    const prior = recent.get(key);
    if (!prior || event.request >= prior.request) {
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
    const request = { endpoint, sequence: ++sequence, chat: conversationId(location.pathname) };
    if (endpoint.kind === 'turn') emit(request, 'start', null);
    return request;
  }

  function publishJson(request, json) {
    if (request.endpoint.kind === 'turn') {
      const turn = createTurnReader()(json);
      if (turn?.id || turn?.facts) emit(request, 'data', turn.facts, turn.id ?? request.chat);
      return;
    }
    const data = projectResponse(request.endpoint, json);
    if (data) emit(request, 'data', data);
  }

  async function readJson(response, request) {
    const declaredSize = Number(response.headers.get('content-length'));
    if (!response.body || declaredSize > maxJsonBytes) return;
    const reader = response.clone().body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let json = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxJsonBytes) return;
        json += decoder.decode(value, { stream: true });
      }
      publishJson(request, JSON.parse(json + decoder.decode()));
    } finally {
      // A clone is one branch of a tee. Cancellation can wait for the page's
      // branch to finish, so leave the page's response lifetime independent.
      reader.cancel().catch(() => {});
    }
  }

  async function readEventStream(response, request) {
    if (!response.body) return;
    const reader = response.clone().body.getReader();
    const decoder = new TextDecoder();
    const readTurn = createTurnReader();
    let buffer = '';
    let skipping = false;

    function flushFrame(frame) {
      const json = frame.split(/\r\n|\r|\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (!json || json === '[DONE]') return;
      try {
        const turn = readTurn(JSON.parse(json));
        if (turn?.id || turn?.facts) emit(request, 'data', turn.facts, turn.id ?? request.chat);
      } catch { /* other event formats carry no recognized facts */ }
    }

    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const frames = buffer.split(/\r?\n\r?\n|\r\r/);
        buffer = frames.pop();
        for (const frame of frames) {
          if (!skipping && frame.length <= maxFrameChars) flushFrame(frame);
          skipping = false;
        }
        if (done) {
          if (!skipping && buffer.length <= maxFrameChars) flushFrame(buffer);
          break;
        }
        if (buffer.length > maxFrameChars) {
          buffer = buffer.slice(-3);
          skipping = true;
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  function observeResponse(response, request) {
    const actual = observedEndpoint(response.url, request.method, origin);
    if (!response.ok || actual?.kind !== request.endpoint.kind || actual.id !== request.endpoint.id) return;
    const type = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (type.includes('text/event-stream') && actual.kind === 'turn') return readEventStream(response, request);
    if (type.includes('json')) return readJson(response, request);
  }

  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (...args) {
      const result = Reflect.apply(originalFetch, this, args);
      try {
        const [input, options] = args;
        const method = String(options?.method ?? input?.method ?? 'GET').toUpperCase();
        const endpoint = observedEndpoint(input?.url ?? input, method, origin);
        if (endpoint) {
          const request = { ...begin(endpoint), method };
          result.then(response => observeResponse(response, request)).catch(() => {});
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
      const endpoint = observedEndpoint(args[1], method, origin);
      requests.set(this, { method, endpoint });
      return result;
    };
    prototype.send = function (...args) {
      const target = requests.get(this);
      if (!target?.endpoint) return Reflect.apply(send, this, args);
      const request = begin(target.endpoint);
      this.addEventListener('loadend', () => {
        try {
          if (this.status < 200 || this.status >= 300) return;
          const actual = observedEndpoint(this.responseURL, target.method, origin);
          if (actual?.kind !== target.endpoint.kind || actual.id !== target.endpoint.id) return;
          if (this.responseType === 'json') publishJson(request, this.response);
          else if (!this.responseType || this.responseType === 'text') {
            const body = this.responseText;
            if (body.length > maxJsonBytes) return;
            if (this.getResponseHeader('content-type')?.includes('text/event-stream') && actual.kind === 'turn') {
              const readTurn = createTurnReader();
              for (const line of body.split(/\r?\n/)) {
                if (!line.startsWith('data:') || line.length > maxFrameChars) continue;
                try {
                  const turn = readTurn(JSON.parse(line.slice(5)));
                  if (turn?.id || turn?.facts) emit(request, 'data', turn.facts, turn.id ?? request.chat);
                } catch { /* non-JSON event */ }
              }
            } else publishJson(request, JSON.parse(body));
          }
        } catch { /* no readable response */ }
      }, { once: true });
      return Reflect.apply(send, this, args);
    };
  }
}
