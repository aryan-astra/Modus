import { conversationId } from './context-data.js';
import { extractFromDOM } from './export.js';
import { getInspectorSnapshot } from './inspector.js';

// Inactive tabs may never paint a badge. Use the same chat-scoped facts
// as Activity even when the user has hidden all Activity controls.
export function readTranscript() {
  return extractFromDOM(document, getInspectorSnapshot().model);
}

// The worker creates one inactive tab per requested chat. Only extension
// messaging carries the result. Never send transcript text through postMessage.
let readingForExport = false;

function readExportPage(id) {
  readingForExport = true;
  return new Promise(resolve => {
    let quiet, deadline;
    const root = 'main, [role="main"], [role="region"][aria-label="Conversation"]';
    const observer = new MutationObserver(records => {
      if (records.some(({ target, addedNodes }) =>
        (target.parentElement?.closest(root) || target.closest?.(root)) ||
        [...addedNodes].some(n => n.nodeType === 1 && (n.matches(root) || n.querySelector(root))))) schedule();
    });
    function finish(chat) {
      document.removeEventListener('visibilitychange', adopted);
      observer.disconnect();
      clearTimeout(quiet);
      clearTimeout(deadline);
      resolve(chat);
    }
    function adopted() {
      if (!document.hidden) {
        readingForExport = false;
        finish(null);
      }
    }
    document.addEventListener('visibilitychange', adopted);
    function inspect() {
      if (conversationId(location.pathname) !== id) return finish(null);
      if (document.readyState === 'loading' || document.querySelector('[data-testid="stop-button"]')) return schedule();
      const chat = readTranscript();
      if (!chat?.messages.length) return schedule();
      finish(chat);
    }
    function schedule() {
      clearTimeout(quiet);
      quiet = setTimeout(inspect, 900);
    }
    deadline = setTimeout(() => finish(null), 21000);
    observer.observe(document, { subtree: true, childList: true, characterData: true });
    schedule();
  });
}

chrome.runtime.onMessage?.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab || message?.type !== 'modus-read-chat') return false;
  if (!message.id || conversationId(location.pathname) !== message.id || readingForExport) {
    respond(null);
    return false;
  }
  readExportPage(message.id).then(respond, () => respond(null));
  return true;
});

export function loadExportChat(id, path, signal) {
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
      else if (chat?.error === 'closed') reject(new Error('The loading tab closed. Retry to reopen it.'));
      else if (chat?.error === 'activated') reject(new Error('Leave the loading tab in the background and retry.'));
      else reject(new Error('Check your connection and access to the chat, then retry.'));
    });
    port.postMessage({ id, path });
  });
}
