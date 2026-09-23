// ===========================================================================
// ChatGPT Enhanced - Selector Compatibility Layer
// Centralizes all ChatGPT DOM selectors with multi-strategy fallbacks.
// When ChatGPT changes its DOM, only this file needs updating.
// ===========================================================================

/**
 * Each entry is an array of selector strategies tried in order.
 * Strategies include:
 *   - CSS selectors (aria-label, data-testid, structural)
 *   - Structural patterns (tag + attribute combos)
 *   - Text-based matching (for elements without stable attributes)
 */
const SELECTORS = {
  // Sidebar conversation links
  sidebarLink: [
    'a[href^="/c/"]',
    'nav a[href^="/c/"]',
    'aside a[href^="/c/"]',
    '[role="complementary"] a[href^="/c/"]',
    '[role="navigation"] a[href^="/c/"]',
  ],

  // Message blocks in the conversation
  msgBlock: [
    'div[data-message-author-role]',
    '[data-message-author-role="user"], [data-message-author-role="assistant"]',
    'article[data-testid]',
    'main [data-message-author-role]',
    'div[class*="messageGroup"]',
    'div[class*="message-group"]',
  ],

  // Model selector button
  modelBtn: [
    'button[aria-label*="current model"]',
    'button[aria-label*="model"]',
    'button[aria-haspopup="menu"][id^="radix"]',
    'button[class*="__composer-pill"][aria-haspopup="menu"]',
    'button[class*="model-switcher"]',
    'header button[aria-haspopup="menu"]',
    'button[aria-expanded][aria-haspopup="menu"]',
  ],

  // Header / banner area
  banner: [
    'header',
    '[role="banner"]',
    'main > header',
    'div[class*="header"]',
  ],

  // Prompt textarea / composer
  composer: [
    '#prompt-textarea',
    'textarea#prompt-textarea',
    'div[contenteditable="true"][aria-label]',
    'div[contenteditable="true"]',
    'textarea[aria-label*="message"]',
    'textarea[aria-label*="prompt"]',
  ],

  // Send button
  sendBtn: [
    '[data-testid="send-button"]',
    'button[data-testid="send-button"]',
    'button[aria-label="Send"]',
    'button[aria-label="Send message"]',
    'button[class*="send"]',
  ],

  // Sidebar tool links
  sidebarTools: [
    'a[href="/images"]',
    'a[href="/apps"]',
    'a[href="/projects"]',
    'a[href="/search"]',
    'a[href="/codex"]',
    'a[href*="/images"]',
    'a[href*="/apps"]',
  ],

  // Conversation title (current chat)
  convoTitle: [
    'h1',
    '[data-testid="conversation-title"]',
    'header h1',
    'h2[class*="title"]',
  ],
};

/**
 * Try multiple selectors and return the first matching element.
 */
export function queryFirst(key, root = document) {
  const sels = SELECTORS[key] || [];
  for (const sel of sels) {
    try {
      const el = root.querySelector(sel);
      if (el) return el;
    } catch {}
  }
  return null;
}

/**
 * Try multiple selectors and return the first non-empty NodeList.
 */
export function queryAll(key, root = document) {
  const sels = SELECTORS[key] || [];
  for (const sel of sels) {
    try {
      const nodes = root.querySelectorAll(sel);
      if (nodes.length) return nodes;
    } catch {}
  }
  // Fallback: ':not(*)' is a valid selector that matches nothing, so this
  // returns a real (empty) NodeList instead of throwing like '' would.
  return root.querySelectorAll(':not(*)');
}

/**
 * Check if a node matches any of the selector strategies for a key.
 */
export function nodeMatches(node, key) {
  if (!node || node.nodeType !== 1) return false;
  const sels = SELECTORS[key] || [];
  for (const sel of sels) {
    try {
      if (node.matches(sel)) return true;
      if (node.querySelector(sel)) return true;
    } catch {}
  }
  return false;
}

/**
 * Extract conversation ID from an href.
 */
export function extractId(href) {
  const m = href?.match(/\/c\/([^/?#]+)/);
  return m ? m[1] : null;
}

/**
 * Find element by visible text content using TreeWalker (efficient).
 */
export function findByText(text, root = document) {
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: n => n.textContent.trim() === text ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
  });
  const tn = tw.nextNode();
  return tn ? tn.parentElement : null;
}

/**
 * Find element by href attribute.
 */
export function findByHref(href, root = document) {
  return root.querySelector(`a[href="${href}"]`) || null;
}
