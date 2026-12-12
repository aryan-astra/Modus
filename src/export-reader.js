import { conversationId } from './context-data.js';
import { extractFromDOM, transcriptTurns } from './export.js';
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
    return await requestExportTab(id, path, signal);
  } catch (error) {
    if (error.name !== 'TimeoutError' || signal.aborted) throw error;
    // Chrome can stall a background navigation. Retry only that page, once.
    retrying();
    return requestExportTab(id, path, signal);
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
      reject(new Error('The export connection closed. Reload ChatGPT and try again.'));
    });
    port.onMessage.addListener(chat => {
      signal.removeEventListener('abort', abort);
      port.disconnect();
      if (chat?.chatId === id && chat.messages?.length) resolve(chat);
      else if (chat?.error === 'timeout') reject(new DOMException('ChatGPT did not finish loading the messages. Try again later.', 'TimeoutError'));
      else if (chat?.error === 'closed') reject(new Error('The loading tab closed. Retry to reopen it.'));
      else if (chat?.error === 'activated') reject(new Error('Leave the loading tab in the background and retry.'));
      else reject(new Error('Check your connection and access to the chat, then retry.'));
    });
    port.postMessage({ id, path });
  });
}
