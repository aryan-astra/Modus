import { conversationId } from './context-data.js';
import { extractFromDOM, transcriptTurns } from './export.js';
import { getInspectorSnapshot } from './inspector.js';

function completeText(messages, expected) {
  if (!expected) return true;
  const replies = messages.filter(m => m.role === 'assistant').length;
  return replies >= expected.assistant && messages.length - replies >= expected.user;
}

function scrollArea(node) {
  for (let el = node?.parentElement; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight + 2 && el.clientHeight &&
        /auto|scroll|overlay/.test(el.ownerDocument.defaultView.getComputedStyle(el).overflowY)) return el;
  }
  const root = node?.ownerDocument.scrollingElement;
  return root?.clientHeight && root.scrollHeight > root.clientHeight + 2 ? root : null;
}

// A history response may describe only the newest page. Its counts are
// lower bounds, never proof that a rotating viewport is the whole chat.
function transcriptArea(doc) {
  const first = transcriptTurns(doc)[0];
  return scrollArea(first?.closest('[data-virtualized-turn]') || first);
}

function rotating(doc) {
  const first = transcriptTurns(doc)[0];
  return first?.closest('[data-virtualized-turn]') || first?.closest('[data-chatgpt-search-unit-key], [data-message-id]');
}
export function readTranscript(markdown = true) {
  const { model, textTurns, olderPages } = getInspectorSnapshot();
  if (olderPages || (rotating(document) && transcriptArea(document)) || document.querySelector('[data-testid="stop-button"]')) return null;
  const chat = extractFromDOM(document, model, { markdown });
  if (!chat?.messages.length || !completeText(chat.messages, textTurns)) return null;
  if (model && !textTurns && !chat.messages.some(m => m.role === 'assistant')) return null;
  return chat;
}

// ChatGPT unmounts off-screen turns. Start at the newest window and move
// toward the beginning, retaining only text and keys, never detached DOM.
// Only a bounded opening excerpt travels with progress. It is never a
// completed export, and the final message count is unknown until settled.
function openingPage(chat, messages) {
  return { chatId: chat.chatId, title: chat.title, model: chat.model, provisional: true,
    messages: messages.slice(0, 16).map(m => ({ role:m.role, text:(m.markdown || m.text).slice(0, 12000) })) };
}

export function mountedOpening(id) {
  if (conversationId(location.pathname) !== id || (rotating(document) && transcriptArea(document)) || document.querySelector('[data-testid="stop-button"]')) return;
  const facts = getInspectorSnapshot();
  if (facts.olderPages || transcriptTurns(document).length <= 16) return;
  const chat = extractFromDOM(document, facts.model, { limit:16 });
  if (chat?.messages.length) return openingPage(chat, chat.messages);
}

function createReader(id, markdown, preview, local = false) {
  const cache = new Map();
  const reverse = [];
  let started = false, previous, settledAt, topSince;
  return (doc, facts = {}) => {
    const pending = { pending: true, count: cache.size };
    if (doc.readyState === 'loading' || doc.querySelector('[data-testid="stop-button"], main [aria-busy="true"]')) {
      previous = topSince = null;
      return pending;
    }
    const turns = transcriptTurns(doc);
    if (!turns.length) { previous = topSince = null; return pending; }
    const first = turns[0], last = turns[turns.length - 1];
    const virtual = rotating(doc);
    const area = (virtual || facts.olderPages || started) && scrollArea(virtual || first);
    if (preview && !area && !facts.olderPages) {
      const opening = extractFromDOM(doc, facts.model, { limit:16 });
      if (opening?.chatId === id && opening.messages.length) {
        pending.preview = openingPage(opening, opening.messages);
        preview = false;
      }
    }
    if (!started && area && area.scrollHeight - area.scrollTop - area.clientHeight > 3) {
      area.scrollTop = area.scrollHeight;
      previous = null;
      return pending;
    }
    const now = Date.now();
    const sample = [area?.scrollTop, area?.scrollHeight, ...Array.from(turns, node =>
      (node.getAttribute('data-chatgpt-search-unit-key') || node.getAttribute('data-message-id')) + ':' + node.textContent.length)].join('|');
    if (previous !== sample) {
      previous = sample;
      settledAt = now;
      topSince = null;
      return pending;
    }
    if (now - settledAt < (local ? 40 : started ? 100 : 350)) return pending;
    const keys = [];
    const chat = extractFromDOM(doc, facts.model, { keys, markdown, cache });
    if (chat?.chatId !== id || !chat.messages.length) return pending;
    if (!area && !started) {
      if (facts.olderPages || !completeText(chat.messages, facts.textTurns)) return pending;
      if ((facts.model || doc !== document) && !facts.textTurns && !chat.messages.some(m => m.role === 'assistant')) return pending;
      return chat;
    }
    if (!area || keys.some(key => !key) || keys.length !== turns.length) return pending;
    // A late page insertion can move the viewport into an older, very tall
    // turn. Find the boundary with the known window before accepting text.
    if (started && !keys.some(key => cache.has(key))) {
      const tail = last.closest('[data-virtualized-turn]') || last;
      const bottom = tail.getBoundingClientRect().bottom - area.getBoundingClientRect().top;
      area.scrollTop += Math.max(area.clientHeight * .45, bottom - area.clientHeight * .55);
      topSince = null;
      return pending;
    }
    if (!started && facts.textTurns?.assistant && !chat.messages.some(m => m.role === 'assistant')) return pending;
    started = true;
    for (let i = keys.length - 1; i >= 0; i--) {
      if (!cache.has(keys[i])) reverse.push(keys[i]);
      cache.set(keys[i], chat.messages[i]);
    }
    pending.count = cache.size;
    if (area.scrollTop > 2) {
      const offset = (virtual || first).getBoundingClientRect().top - area.getBoundingClientRect().top;
      area.scrollTop = Math.max(0, area.scrollTop - Math.max(area.clientHeight * .8, -offset + 1));
      topSince = null;
      return pending;
    }
    // Reaching the top can trigger ChatGPT's previous-page load.
    topSince ??= now;
    const ordered = reverse.slice().reverse().map(key => cache.get(key));
    if (!completeText(ordered, facts.textTurns)) return pending;
    if (facts.olderPages && facts.textTurns && reverse.length <= facts.textTurns.user + facts.textTurns.assistant) return pending;
    if (now - topSince < 1800) {
      if (preview) {
        pending.preview = openingPage(chat, ordered);
        preview = false;
      }
      return pending;
    }
    return { ...chat, messages: ordered, messageCount: ordered.length };
  };
}

// The export dialog makes the underlying chat inert. Walk its mounted
// windows locally, restoring the viewport even on cancellation or failure.
async function readOpenChat(id, signal, markdown, progress, onPage) {
  const area = transcriptArea(document);
  const position = area?.scrollTop;
  const atEnd = area && area.scrollHeight - area.clientHeight - position <= 3;
  const read = createReader(id, markdown, Boolean(onPage), true);
  let count = 0, changed = Date.now();
  try {
    while (conversationId(location.pathname) === id) {
      signal.throwIfAborted();
      if (document.querySelector('[data-testid="stop-button"]')) throw new Error('Wait for the reply to finish before exporting.');
      const result = read(document, getInspectorSnapshot());
      if (!result.pending) return result;
      if (result.preview) onPage?.(result.preview);
      if (result.count > count) {
        progress(count = result.count);
        changed = Date.now();
      }
      if (Date.now() - changed > (area ? 4500 : 1500)) break;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    return null;
  } finally {
    if (area?.isConnected && conversationId(location.pathname) === id) {
      area.scrollTop = atEnd ? area.scrollHeight : position;
    }
  }
}

let readingForExport = false;
let pageReader;
function readExportPage(id, markdown, preview) {
  if (!id || conversationId(location.pathname) !== id) return null;
  if (!readingForExport) {
    readingForExport = true;
    pageReader = createReader(id, markdown, preview);
    document.addEventListener('visibilitychange', () => {
      readingForExport = false;
      pageReader = undefined;
    }, { once: true });
  }
  return pageReader(document, getInspectorSnapshot());
}

chrome.runtime.onMessage?.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab || message?.type !== 'modus-read-chat') return false;
  respond(readExportPage(message.id, message.markdown, message.preview));
  return false;
});

export async function loadExportChat(id, path, signal, retrying, markdown = true, progress = () => {}, onPage) {
  try {
    if (conversationId(location.pathname) === id) {
      const chat = await readOpenChat(id, signal, markdown, progress, onPage);
      signal.throwIfAborted();
      if (chat) return chat;
      retrying();
      return loadExportFrame(id, path, signal, markdown, progress, onPage);
    }
    if (!chrome.runtime.connect) return loadExportFrame(id, path, signal, markdown, progress, onPage);
    try {
      return await requestExportTab(id, path, signal, markdown, progress, onPage);
    } catch (error) {
      if (signal.aborted || error.name !== 'TimeoutError') throw error;
      retrying();
      return await requestExportTab(id, path, signal, markdown, progress, onPage);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error.name !== 'NetworkError') throw error;
    return loadExportFrame(id, path, signal, markdown, progress, onPage);
  }
}

function requestExportTab(id, path, signal, markdown, progress, onPage) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const port = chrome.runtime.connect({ name: 'modus-export' });
    // If the service worker is suspended, its own timeout may never fire.
    let timer, done = false;
    function stop() {
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      port.disconnect();
    }
    function watchdog() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stop();
        reject(new DOMException('Export worker stopped responding', 'NetworkError'));
      }, 18000);
    }
    const abort = () => {
      stop();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    port.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message;
      if (done) return;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(new DOMException(reason || 'Export disconnected', 'NetworkError'));
    });
    port.onMessage.addListener(chat => {
      if (done) return;
      if (chat?.pending) {
        watchdog();
        if (chat.preview?.chatId === id) onPage?.(chat.preview);
        if (chat.count) progress(chat.count);
        return;
      }
      stop();
      if (chat?.chatId === id && chat.messages?.length) resolve(chat);
      else if (chat?.error === 'incomplete') reject(new DOMException('Chat stopped rendering in the background', 'NetworkError'));
      else if (chat?.error === 'unavailable') reject(new DOMException('Export tab unavailable', 'NetworkError'));
      else if (chat?.error === 'timeout') reject(new DOMException('ChatGPT did not finish loading the messages. Try again later.', 'TimeoutError'));
      else if (chat?.error === 'closed') reject(new Error('The loading tab closed. Retry to reopen it.'));
      else if (chat?.error === 'activated') reject(new Error('Leave the loading tab in the background and retry.'));
      else reject(new Error('Check your connection and access to the chat, then retry.'));
    });
    watchdog();
    try { port.postMessage({ id, path, markdown, preview: Boolean(onPage) }); }
    catch {
      stop();
      reject(new DOMException('Export disconnected', 'NetworkError'));
    }
  });
}

// Embedded browsers may expose runtime.connect without a working tab service.
// Load only the selected same-origin route. Never borrow the parent chat's model.
function loadExportFrame(id, path, signal, markdown, progress, onPage) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (!/^\/(?:g\/[\w-]+\/)?(?:c|uc)\/[\w:%-]+\/?$/.test(path) || conversationId(path) !== id) {
      throw new Error('Reselect the chat and retry.');
    }
    const frame = document.createElement('iframe');
    frame.inert = true;
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;border:0;pointer-events:none;opacity:0';
    const read = createReader(id, markdown, Boolean(onPage));
    let count = 0, timeout;
    const abort = () => finish(null, signal.reason);
    function finish(chat, error) {
      clearInterval(poll);
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      frame.remove();
      if (error) reject(error);
      else resolve(chat);
    }
    function sample() {
      try {
        const doc = frame.contentDocument;
        if (!doc || doc.URL === 'about:blank' || doc.readyState === 'loading') return;
        if (doc.location.origin !== location.origin || conversationId(doc.location.pathname) !== id) {
          return finish(null, new Error('ChatGPT did not open the selected chat.'));
        }
        const result = read(doc);
        if (!result.pending) return finish(result);
        if (result.preview?.chatId === id) onPage?.(result.preview);
        if (result.count > count) {
          progress(count = result.count);
          watchdog();
        }
      } catch (error) {
        finish(null, error);
      }
    }
    const poll = setInterval(sample, 180);
    function watchdog() {
      clearTimeout(timeout);
      timeout = setTimeout(() => finish(null, new Error('ChatGPT stopped loading earlier messages. No partial file was created.')), 15000);
    }
    watchdog();
    signal.addEventListener('abort', abort, { once: true });
    try {
      frame.src = location.origin + path;
      document.body.append(frame);
    } catch (error) { finish(null, error); }
  });
}
