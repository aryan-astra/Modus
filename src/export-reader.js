import { conversationId } from './context-data.js';
import { extractFromDOM, messageSelector, transcriptTurns } from './export.js';
import { getInspectorSnapshot } from './inspector.js';

// Inactive tabs may never paint a badge. Use the same chat-scoped facts
// as Activity even when the user has hidden all Activity controls.
export function readTranscript() {
  const { model, textTurns } = getInspectorSnapshot();
  const chat = extractFromDOM(document, model);
  if (!chat?.messages.length) return null;
  // ChatGPT can mount every prompt before rendering any response bodies.
  const replies = chat.messages.filter(message => message.role === 'assistant').length;
  if (replies < textTurns?.assistant || chat.messages.length - replies < textTurns?.user) return null;
  if (model && !replies && !textTurns) return null;
  return chat;
}

// The worker creates one inactive tab per requested chat. Only extension
// messaging carries the result. Never send transcript text through postMessage.
let readingForExport = false;

// Chrome throttles timers in inactive tabs. The worker asks for progress
// while the page loads. Composer animations must not delay a ready chat.
let lastSample;
function readExportPage(id) {
  if (!id || conversationId(location.pathname) !== id) return null;
  if (!readingForExport) {
    readingForExport = true;
    document.addEventListener('visibilitychange', () => {
      readingForExport = false;
      lastSample = undefined;
    }, { once: true });
  }
  if (document.readyState === 'loading' || document.querySelector('[data-testid="stop-button"]')) {
    lastSample = undefined;
    return { pending: true };
  }
  const turns = transcriptTurns(document);
  const last = turns[turns.length - 1];
  const sample = last && [id, turns.length, last.textContent.length, document.title].join('|');
  const ready = sample && sample === lastSample;
  lastSample = sample;
  if (ready) {
    const chat = readTranscript();
    if (chat?.messages.length) return chat;
  }
  return { pending: true };
}

chrome.runtime.onMessage?.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab || message?.type !== 'modus-read-chat') return false;
  respond(readExportPage(message.id));
  return false;
});

export async function loadExportChat(id, path, signal, retrying) {
  try {
    if (!chrome.runtime.connect) return loadExportFrame(id, path, signal);
    try {
      return await requestExportTab(id, path, signal);
    } catch (error) {
      if (signal.aborted || error.name !== 'TimeoutError') throw error;
      retrying();
      return await requestExportTab(id, path, signal);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error.name !== 'NetworkError') throw error;
    return loadExportFrame(id, path, signal);
  }
}

function requestExportTab(id, path, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const port = chrome.runtime.connect({ name: 'modus-export' });
    const abort = () => {
      port.disconnect();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    port.onDisconnect.addListener(() => {
      signal.removeEventListener('abort', abort);
      reject(new DOMException(chrome.runtime.lastError?.message || 'Export disconnected', 'NetworkError'));
    });
    port.onMessage.addListener(chat => {
      signal.removeEventListener('abort', abort);
      port.disconnect();
      if (chat?.chatId === id && chat.messages?.length) resolve(chat);
      else if (chat?.error === 'unavailable') reject(new DOMException('Export tab unavailable', 'NetworkError'));
      else if (chat?.error === 'timeout') reject(new DOMException('ChatGPT did not finish loading the messages. Try again later.', 'TimeoutError'));
      else if (chat?.error === 'closed') reject(new Error('The loading tab closed. Retry to reopen it.'));
      else if (chat?.error === 'activated') reject(new Error('Leave the loading tab in the background and retry.'));
      else reject(new Error('Check your connection and access to the chat, then retry.'));
    });
    port.postMessage({ id, path });
  });
}

// Embedded browsers may expose runtime.connect without a working tab service.
// Load only the selected same-origin route. Never borrow the parent chat's model.
function loadExportFrame(id, path, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (!/^\/(?:g\/[\w-]+\/)?(?:c|uc)\/[\w:%-]+\/?$/.test(path) || conversationId(path) !== id) {
      throw new Error('Reselect the chat and retry.');
    }
    const frame = document.createElement('iframe');
    frame.inert = true;
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;left:-200vw;top:0;width:100vw;height:100vh;border:0;pointer-events:none;opacity:0';
    let previous;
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
        if (doc.querySelector('[data-testid="stop-button"], main [aria-busy="true"]') ||
            [...doc.querySelectorAll('main [data-virtualized-turn]')].some(turn => !turn.matches(messageSelector) && !turn.querySelector(messageSelector))) {
          previous = null;
          return;
        }
        const chat = extractFromDOM(doc);
        if (!chat?.messages.some(m => m.role === 'assistant')) {
          previous = null;
          return;
        }
        const signature = JSON.stringify(chat.messages);
        if (signature === previous) finish(chat);
        else previous = signature;
      } catch (error) {
        finish(null, error);
      }
    }
    const poll = setInterval(sample, 850);
    const timeout = setTimeout(() => finish(null, new Error('ChatGPT did not load the full transcript. Retry the export.')), 45000);
    signal.addEventListener('abort', abort, { once: true });
    try {
      frame.src = location.origin + path;
      document.body.append(frame);
    } catch (error) { finish(null, error); }
  });
}
