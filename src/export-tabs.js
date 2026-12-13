// Only the exporting tab receives the transcript. No credentials, page
// messages, history endpoints or persistent storage are involved.
function selectedChat(sender, { path, id } = {}) {
  if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.windowId)) return;
  const { origin } = new URL(sender.url);
  if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(origin)) return;
  if (typeof path !== 'string' || typeof id !== 'string' || !/^[\w:-]{1,128}$/.test(id)) return;
  const match = path.match(/^\/(?:g\/[\w-]+\/)?(?:c|uc)\/([\w:%-]+)\/?$/);
  if (!match || decodeURIComponent(match[1]) !== id) return;
  return origin + path;
}

export function exportFromTab(port) {
  if (port.name !== 'modus-export') return;
  let tabId, timer, done = false;
  const activated = info => {
    if (info.tabId !== tabId) return;
    tabId = undefined; // The user took over this tab. Never close it.
    finish({ error: 'activated' });
  };
  function removed(id) {
    if (id !== tabId) return;
    tabId = undefined;
    finish({ error: 'closed' });
  }
  function closeTab() {
    if (tabId != null) chrome.tabs.remove(tabId).catch(() => {});
    tabId = undefined;
  }
  function finish(result) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    chrome.tabs.onActivated.removeListener(activated);
    chrome.tabs.onRemoved.removeListener(removed);
    closeTab();
    if (result) {
      try { port.postMessage(result); } catch { port.disconnect(); }
    }
  }
  port.onDisconnect.addListener(() => finish());

  async function start(message) {
    port.onMessage.removeListener(start);
    try {
      const url = selectedChat(port.sender, message);
      if (!url) return finish({ error: 'unavailable' });
      chrome.tabs.onActivated.addListener(activated);
      chrome.tabs.onRemoved.addListener(removed);
      let count = 0;
      const watchdog = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish({ error: count ? 'incomplete' : 'timeout' }), 15000);
      };
      watchdog();
      const tab = await chrome.tabs.create({ active: false, windowId: port.sender.tab.windowId, url });
      tabId = tab.id;
      if (tab.active) return activated({ tabId });
      if (done) return closeTab();

      // The content script starts on document_start. The first send may
      // arrive before the new tab has committed its ChatGPT document.
      const query = { type: 'modus-read-chat', id: message.id, markdown: message.markdown !== false, preview: message.preview === true };
      while (!done) {
        let chat;
        try {
          chat = await chrome.tabs.sendMessage(tabId, query, { frameId: 0 });
        } catch {
          await new Promise(resolve => setTimeout(resolve, 250));
          continue;
        }
        if (chat?.pending) {
          if (done) return;
          const preview = query.preview && chat.preview?.chatId === message.id ? chat.preview : undefined;
          if (chat.count > count || preview) {
            count = chat.count;
            watchdog();
            port.postMessage({ pending: true, count, preview });
          }
          await new Promise(resolve => setTimeout(resolve, 180));
          continue;
        }
        if (chat?.chatId !== message.id || !chat.messages?.length) return finish({ error: 'unavailable' });
        return finish(chat);
      }
    } catch {
      finish({ error: 'unavailable' });
    }
  }
  port.onMessage.addListener(start);
}
