// ===========================================================================
// ChatGPT Enhanced - content.js  v3.6.0  (BUNDLED - do not edit by hand)
// Classic MV3 content script built from src/ by tools/build-content.js.
// Sources: compat/selectors.js, crypto.js, chatlog.js, export.js, content.js
// Rebuild: npm run build
// ===========================================================================
(function () {
'use strict';

// ----- src/compat/selectors.js -----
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
function queryFirst(key, root = document) {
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
function queryAll(key, root = document) {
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
function nodeMatches(node, key) {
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
function extractId(href) {
  const m = href?.match(/\/c\/([^/?#]+)/);
  return m ? m[1] : null;
}

/**
 * Find element by visible text content using TreeWalker (efficient).
 */
function findByText(text, root = document) {
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: n => n.textContent.trim() === text ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
  });
  const tn = tw.nextNode();
  return tn ? tn.parentElement : null;
}

/**
 * Find element by href attribute.
 */
function findByHref(href, root = document) {
  return root.querySelector(`a[href="${href}"]`) || null;
}

// ----- src/crypto.js -----
// ===========================================================================
// ChatGPT Enhanced - Crypto Module
// Real encryption using Web Crypto API (AES-GCM-256) with PBKDF2 key
// derivation. Replaces the previous Base64 "encoding" which provided zero
// security.
//
// Format: Base64(IV:12 || CT:ciphertext)
// Version tag prefix: "CGPTENC1$" so we can distinguish encrypted from plain.
// ===========================================================================

const ENC_VERSION = 'CGPTENC1$';
const ENC_MAGIC_LEN = ENC_VERSION.length;
const KEY_ITERATIONS = 100000;
const KEY_SALT_PREFIX = 'cgpt_enc_salt';

/**
 * Derive an AES-GCM-256 key from a passphrase using PBKDF2.
 * Each chat gets its own salt so the same passphrase produces different keys.
 */
async function deriveKey(passphrase, saltBytes) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations: KEY_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt a string using AES-GCM-256.
 * Returns: CGPTENC1$<base64(salt:16 || iv:12 || ct)>
 * The salt is randomly generated per encryption so identical plaintexts
 * produce different ciphertexts.
 */
async function encrypt(plaintext, passphrase) {
  if (!plaintext || !passphrase) return plaintext;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt);
  const enc = new TextEncoder();
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, enc.encode(plaintext)
  ));
  // Concatenate salt + iv + ciphertext
  const combined = new Uint8Array(salt.length + iv.length + ct.length);
  combined.set(salt, 0);
  combined.set(iv, salt.length);
  combined.set(ct, salt.length + iv.length);
  return ENC_VERSION + btoa(String.fromCharCode(...combined));
}

/**
 * Decrypt a string produced by encrypt().
 * Returns null if the data is not in our encrypted format or decryption fails.
 */
async function decrypt(taggedCiphertext, passphrase) {
  if (!taggedCiphertext || !taggedCiphertext.startsWith(ENC_VERSION)) return null;
  try {
    const raw = atob(taggedCiphertext.slice(ENC_MAGIC_LEN));
    const bytes = new Uint8Array([...raw].map(c => c.charCodeAt(0)));
    if (bytes.length < 16 + 12 + 16) return null; // minimum: salt+iv+block
    const salt = bytes.slice(0, 16);
    const iv = bytes.slice(16, 28);
    const ct = bytes.slice(28);
    const key = await deriveKey(passphrase, salt);
    const pt = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv }, key, ct
    ));
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

/**
 * Check if a string looks like it's in our encrypted format.
 */
function isEncrypted(str) {
  return typeof str === 'string' && str.startsWith(ENC_VERSION);
}

/**
 * Check if a string looks like valid Base64 (for legacy detection).
 */
function looksBase64(str) {
  const s = str.replace(/\s+/g, '');
  return s.length >= 8 && /^[A-Za-z0-9+/]+=*$/.test(s) && s.length % 4 === 0;
}

/**
 * Legacy Base64 encode (for backward compat with old locked chats).
 */
function b64Encode(str) {
  try { return btoa(unescape(encodeURIComponent(str))); }
  catch { return btoa(str); }
}

/**
 * Legacy Base64 decode.
 */
function b64Decode(str) {
  try { return decodeURIComponent(escape(atob(str.replace(/\s+/g, '')))); }
  catch { return null; }
}

/**
 * Hash a PIN using SHA-256 for storage.
 */
async function hashPin(pin) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pin));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2,'0')).join('');
}

// ----- src/chatlog.js -----
// ===========================================================================
// ChatGPT Enhanced - Chat Log Module
// Incremental message logging via DOM observation.
// Logs are stored per-conversation in chrome.storage.local.
// Handles: message discovery, deduplication, conversation switching,
// edits, regenerations, streaming completion detection.
// ===========================================================================

const STORAGE_KEY = 'cgpt_chatlog_v1';
const MAX_LOG_AGE_MS = 90 * 24 * 3600 * 1000; // 90 days retention

/**
 * Log entry structure:
 * {
 *   id: string,          // message node id or hash
 *   role: 'user'|'assistant',
 *   text: string,
 *   chatId: string,
 *   createdAt: number,    // epoch ms when first seen
 *   updatedAt: number,    // epoch ms of last update
 *   version: number,      // increments on edits/regenerations
 * }
 */

let _logCache = null;
let _logDirty = false;
let _saveTimer = 0;

function _loadLog() {
  if (_logCache) return _logCache;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    _logCache = raw ? JSON.parse(raw) : {};
  } catch {
    _logCache = {};
  }
  // Purge expired entries
  const now = Date.now();
  for (const chatId of Object.keys(_logCache)) {
    const msgs = _logCache[chatId];
    if (!Array.isArray(msgs)) { delete _logCache[chatId]; continue; }
    const filtered = msgs.filter(m => now - (m.createdAt || 0) < MAX_LOG_AGE_MS);
    if (filtered.length !== msgs.length) {
      _logCache[chatId] = filtered;
      _logDirty = true;
    }
  }
  return _logCache;
}

function _scheduleSave() {
  if (!_logDirty) return;
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => {
    if (!_logDirty) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(_logCache));
      _logDirty = false;
    } catch {}
  }, 2000);
}

/**
 * Generate a stable ID for a message element.
 * Uses data-message-id if available, otherwise hashes text content.
 */
function _msgId(el) {
  const dataId = el.getAttribute('data-message-id') ||
                 el.getAttribute('id') ||
                 '';
  if (dataId) return dataId;
  // Fallback: hash the text
  const text = el.innerText || '';
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  return 'h' + Math.abs(hash).toString(36);
}

/**
 * Extract message text from an element, handling various ChatGPT DOM formats.
 */
function _extractText(el) {
  // Try prose/markdown container first
  const prose = el.querySelector('.markdown, [class*="prose"], [class*="markdown"]') ||
                el.querySelector('[data-message-content]');
  const source = prose || el;
  return (source.innerText || source.textContent || '').trim();
}

/**
 * Process a single message element. Returns a log entry or null.
 */
function _processMessage(el, chatId) {
  const role = el.getAttribute('data-message-author-role');
  if (!role || (role !== 'user' && role !== 'assistant')) return null;
  const text = _extractText(el);
  if (!text) return null;
  const id = _msgId(el);
  const now = Date.now();
  return {
    id, role, text, chatId,
    createdAt: now, updatedAt: now, version: 1,
  };
}

/**
 * Get all logged messages for a conversation.
 */
function getLog(chatId) {
  const log = _loadLog();
  return log[chatId] || [];
}

/**
 * Get all logged conversations (metadata only).
 */
function getAllConversations() {
  const log = _loadLog();
  return Object.keys(log).map(chatId => {
    const msgs = log[chatId] || [];
    const first = msgs[0];
    const last = msgs[msgs.length - 1];
    return {
      chatId,
      messageCount: msgs.length,
      firstSeen: first?.createdAt || 0,
      lastSeen: last?.updatedAt || 0,
      roles: msgs.reduce((acc, m) => { acc[m.role] = (acc[m.role] || 0) + 1; return acc; }, {}),
    };
  }).filter(c => c.messageCount > 0);
}

/**
 * Scan the DOM and update the chat log for the current conversation.
 * Handles deduplication, ordering, and edits.
 */
function scanAndLog(chatId) {
  if (!chatId) return;
  const log = _loadLog();
  if (!log[chatId]) log[chatId] = [];

  const existingMap = new Map();
  log[chatId].forEach(m => existingMap.set(m.id, m));

  const msgEls = document.querySelectorAll('[data-message-author-role="user"], [data-message-author-role="assistant"]');
  const seenIds = new Set();
  let added = 0, updated = 0;

  msgEls.forEach(el => {
    const entry = _processMessage(el, chatId);
    if (!entry) return;
    seenIds.add(entry.id);
    const existing = existingMap.get(entry.id);
    if (existing) {
      // Check if text changed (edit or regeneration)
      if (existing.text !== entry.text) {
        existing.text = entry.text;
        existing.updatedAt = entry.updatedAt;
        existing.version = (existing.version || 1) + 1;
        updated++;
      }
    } else {
      log[chatId].push(entry);
      added++;
    }
  });

  // Remove entries that no longer exist in DOM (message was deleted)
  // But keep them for a grace period in case of temporary DOM rebuilds
  if (added > 0 || updated > 0) {
    _logDirty = true;
    _scheduleSave();
  }
  return { added, updated, total: log[chatId].length };
}

/**
 * Clear log for a specific conversation.
 */
function clearLog(chatId) {
  const log = _loadLog();
  delete log[chatId];
  _logDirty = true;
  _scheduleSave();
}

/**
 * Export log as a structured format suitable for export.
 */
function exportLog(chatId) {
  const log = _loadLog();
  const msgs = log[chatId] || [];
  return msgs
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(m => ({ role: m.role, text: m.text, version: m.version }));
}

/**
 * Clear all logs (for testing / cleanup).
 */
function clearAllLogs() {
  _logCache = {};
  _logDirty = true;
  try { localStorage.removeItem(STORAGE_KEY); } catch {}
}

// ----- src/export.js -----
// ===========================================================================
// ChatGPT Enhanced - Export Module
// Extracts conversation data from the DOM with API fallback.
// Supports Markdown, Plain Text, PDF, and JSON formats.
// Also supports a "context package" format for portability to other AIs.
// ===========================================================================

/**
 * Extract conversation data from the current page DOM.
 * This is the primary extraction method — more reliable than API calls
 * because it reads what the user actually sees.
 */
function extractFromDOM() {
  const chatId = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/)?.[1] || null;
  if (!chatId) return null;

  const titleEl = document.querySelector('h1') ||
                  document.querySelector('[data-testid="conversation-title"]') ||
                  document.querySelector('header h1');
  const title = (titleEl?.textContent || 'Untitled').trim();

  const modelEl = document.getElementById('cgpt-badge-label') ||
                  document.querySelector('button[aria-haspopup="menu"]') ||
                  document.querySelector('button[aria-label*="model"]');
  const model = (modelEl?.textContent || 'ChatGPT').trim();

  const msgs = [];
  const msgEls = document.querySelectorAll('[data-message-author-role="user"], [data-message-author-role="assistant"]');
  msgEls.forEach(el => {
    const role = el.getAttribute('data-message-author-role');
    if (role !== 'user' && role !== 'assistant') return;
    // Get the actual message content
    const prose = el.querySelector('.markdown, [class*="prose"], [class*="markdown"]') ||
                  el.querySelector('[data-message-content]') ||
                  el;
    const text = (prose.innerText || prose.textContent || '').trim();
    if (!text) return;
    msgs.push({ role, text });
  });

  return {
    chatId, title, model,
    exportedAt: new Date().toISOString(),
    messageCount: msgs.length,
    messages: msgs,
    source: 'DOM',
  };
}

/**
 * Extract conversation data from the ChatGPT API.
 * Requires valid authorization headers. Falls back gracefully.
 */
async function extractFromAPI(chatId, headers) {
  if (!chatId || !headers?.authorization) return null;
  try {
    const r = await fetch(`https://chatgpt.com/backend-api/conversation/${chatId}`, { headers });
    if (!r.ok) return null;
    const data = await r.json();
    return parseApiResponse(data, chatId);
  } catch {
    return null;
  }
}

/**
 * Parse the ChatGPT conversation API response into a normalized format.
 */
function parseApiResponse(data, chatId) {
  if (!data?.mapping) return null;
  const map = data.mapping;
  const path = [];
  let cur = data.current_node;
  const seen = new Set();
  while (cur && map[cur] && !seen.has(cur)) {
    seen.add(cur);
    const node = map[cur];
    const msg = node.message;
    if (msg?.author && msg?.content) {
      const role = msg.author.role;
      const parts = msg.content.parts;
      const text = Array.isArray(parts)
        ? parts.map(p => typeof p === 'string' ? p : (p?.text || '')).join('')
        : (msg.content.text || '');
      if ((role === 'user' || role === 'assistant') && text.trim()) {
        path.unshift({ role, text: text.trim(), createTime: msg.create_time });
      }
    }
    cur = node.parent;
  }
  return {
    chatId,
    title: data.title || 'Untitled',
    model: data.default_model_slug || 'ChatGPT',
    exportedAt: new Date().toISOString(),
    messageCount: path.length,
    messages: path.map(m => ({ role: m.role, text: m.text })),
    source: 'API',
  };
}

/**
 * Build a Markdown export from conversation data.
 */
function toMarkdown(convos) {
  if (!Array.isArray(convos)) convos = [convos];
  const date = new Date().toISOString().slice(0, 10);
  const out = [];
  convos.forEach((c, ci) => {
    const msgs = Array.isArray(c?.messages) ? c.messages : [];
    if (ci > 0) out.push('', '---', '');
    out.push('# ' + (c?.title || 'Untitled'), '');
    out.push('Model: ' + (c?.model || 'ChatGPT'));
    out.push('Exported: ' + date);
    out.push('Source: ChatGPT Enhanced');
    if (c?.messageCount !== undefined) out.push('Messages: ' + c.messageCount);
    out.push('');
    msgs.forEach(m => {
      const role = m?.role === 'user' ? 'USER' : 'ASSISTANT';
      out.push('## ' + role, '');
      out.push(typeof m?.text === 'string' ? m.text : '');
      out.push('');
    });
  });
  return out.join('\n');
}

/**
 * Build a plain text export.
 */
function toPlainText(convos) {
  if (!Array.isArray(convos)) convos = [convos];
  const SEP = '-'.repeat(72);
  const date = new Date().toISOString().slice(0, 10);
  const out = [];
  convos.forEach((c, ci) => {
    const msgs = Array.isArray(c?.messages) ? c.messages : [];
    if (ci > 0) out.push('', SEP, '');
    out.push((c?.title || 'UNTITLED').toUpperCase(), '');
    out.push('Model:    ' + (c?.model || 'ChatGPT'));
    out.push('Exported: ' + date);
    out.push('Source:   ChatGPT Enhanced');
    out.push('', SEP, '');
    msgs.forEach(m => {
      out.push('[' + (m?.role === 'user' ? 'USER' : 'ASSISTANT') + ']');
      out.push(typeof m?.text === 'string' ? m.text : '');
      out.push('');
    });
  });
  return out.join('\n');
}

/**
 * Build a JSON export (structured, portable).
 */
function toJSON(convos) {
  if (!Array.isArray(convos)) convos = [convos];
  return JSON.stringify({
    format: 'chatgpt-enhanced-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    conversations: convos,
  }, null, 2);
}

/**
 * Build a "context package" — a portable representation of a conversation
 * suitable for importing into another AI session or agent.
 */
function toContextPackage(convo) {
  if (!convo) return '';
  const msgs = Array.isArray(convo.messages) ? convo.messages : [];
  const sysPrompt = `You are receiving a conversation context from ChatGPT Enhanced. The conversation had ${msgs.length} messages. Here is the full history:\n\n`;
  const history = msgs.map(m => {
    const role = m.role === 'user' ? 'User' : 'Assistant';
    return `${role}: ${m.text}`;
  }).join('\n\n');
  return sysPrompt + history + `\n\n---\nEnd of conversation "${convo.title || 'Untitled'}". Model: ${convo.model || 'ChatGPT'}`;
}

/**
 * Build HTML for PDF printing.
 */
function toPdfHtml(convos) {
  if (!Array.isArray(convos)) convos = [convos];
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const fmtBody = raw => {
    let s = esc(raw);
    const BT = String.fromCharCode(96);
    s = s.replace(new RegExp(BT+BT+BT+'(\\w*)\\n?([\\s\\S]*?)'+BT+BT+BT, 'g'),
      (_, lang, code) => `<pre class="cb"><code${lang ? ' class="lang-' + lang + '"' : ''}>${code}</code></pre>`);
    s = s.replace(new RegExp(BT+'([^'+BT+']+)'+BT, 'g'), '<code class="ic">$1</code>');
    s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*(.+?)\*/g, '<em>$1</em>');
    s = s.replace(/\n/g, '<br>');
    return s;
  };
  const date = new Date().toISOString().slice(0, 10);
  const modelName = convos[0]?.model || 'ChatGPT';
  const totalMsgs = convos.reduce((a, c) => a + (Array.isArray(c?.messages) ? c.messages.length : 0), 0);
  const singleTitle = convos.length === 1 ? esc(convos[0]?.title || 'Untitled') : null;
  const docTitle = singleTitle || 'ChatGPT Enhanced Export';
  const msgsHtml = convos.map((c, ci) => {
    const msgList = Array.isArray(c?.messages) ? c.messages : [];
    const sep = ci > 0 ? '<div class="conv-sep"></div>' : '';
    const hdr = convos.length > 1 ? '<h2 class="ctitle">' + esc(c?.title || 'Untitled') + '</h2>' : '';
    const msgs = msgList.map(m => {
      const isUser = m?.role === 'user';
      return '<div class="msg ' + (isUser ? 'mu' : 'ma') + '"><div class="role">' + (isUser ? 'USER' : 'ASSISTANT') + '</div><div class="body">' + fmtBody(m?.text) + '</div></div>';
    }).join('');
    return sep + hdr + '<div class="msgs">' + msgs + '</div>';
  }).join('');
  const metaExtra = convos.length > 1 ? '<br>Conversations: ' + convos.length + ' · Messages: ' + totalMsgs : '';
  const css = [
    '@page{size:A4;margin:1in}',
    '*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}',
    'body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica Neue,Arial,sans-serif;background:#fff;color:#1a1a1a;font-size:12pt;line-height:1.65;-webkit-print-color-adjust:exact;print-color-adjust:exact}',
    '.page{max-width:680px;margin:0 auto;padding:48px 0}',
    '.doc-title{font-size:22pt;font-weight:700;color:#000;line-height:1.2}',
    '.meta{font-size:9pt;color:#888;line-height:1.9;margin-top:12px}',
    '.divider{border:none;border-top:1px solid #000;margin:20px 0 32px}',
    '.conv-sep{border:none;border-top:1px solid #d0d0d0;margin:40px 0;page-break-after:always}',
    '.ctitle{font-size:15pt;font-weight:700;color:#000;margin-bottom:20px;page-break-after:avoid}',
    '.msgs{display:flex;flex-direction:column}',
    '.msg{padding:14px 0 14px 16px;border-left:1px solid rgba(0,0,0,.15);margin-bottom:18px;page-break-inside:avoid}',
    '.role{font-size:7.5pt;font-weight:700;text-transform:uppercase;letter-spacing:.12em;margin-bottom:8px;color:#000}',
    '.body{color:#1a1a1a;white-space:pre-wrap;word-wrap:break-word;font-size:11pt;line-height:1.65}',
    'pre.cb{background:#f5f5f5;color:#1a1a1a;border:1px solid #ccc;border-radius:4px;padding:14px 16px;margin:12px 0;font-family:Consolas,Courier New,monospace;font-size:9pt;line-height:1.55;page-break-inside:avoid;white-space:pre;overflow-x:auto}',
    'code.ic{background:#f0f0f0;color:#1a1a1a;padding:1px 5px;border:1px solid #ddd;border-radius:3px;font-family:Consolas,Courier New,monospace;font-size:9pt}',
    'strong{font-weight:700}em{font-style:italic}',
    '.footer{margin-top:48px;padding-top:12px;border-top:1px solid #e0e0e0;font-size:8pt;color:#aaa;text-align:center}',
    '@media print{.page{padding:0;max-width:100%}.conv-sep{page-break-after:always}.msg{page-break-inside:avoid}}',
  ].join('\n');
  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>' + docTitle + '</title>\n' +
    '<style>\n' + css + '\n</style></head><body><div class="page">\n' +
    '<div class="doc-title">' + docTitle + '</div>\n' +
    '<div class="meta">Model: ' + modelName + '<br>Exported: ' + date + '<br>Source: ChatGPT Enhanced' + metaExtra + '</div>\n' +
    '<hr class="divider">\n' +
    msgsHtml + '\n' +
    '<div class="footer">ChatGPT Enhanced</div>\n' +
    '</div></body></html>';
}

/**
 * Download a blob with the given filename.
 */
function downloadBlob(content, filename, mime) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: mime + ';charset=utf-8' }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/**
 * Open a print dialog with HTML content.
 */
function printHtml(html) {
  const w = window.open('', '_blank', 'width=940,height=720');
  if (!w) { alert('Pop-up blocked. Allow pop-ups for chatgpt.com, then try again.'); return; }
  w.document.open(); w.document.write(html); w.document.close();
  setTimeout(() => { try { w.focus(); w.print(); } catch {} }, 900);
}

// ----- src/content.js -----
// ===========================================================================
// ChatGPT Enhanced - Content Script Entry Point  v3.6.0
// ===========================================================================
// Modular architecture:
//   src/compat/selectors.js  — centralized DOM selector strategies
//   src/crypto.js            — AES-GCM-256 encryption via Web Crypto API
//   src/chatlog.js           — incremental DOM-based message logging
//   src/export.js            — export in MD/TXT/JSON/PDF + context package
//   src/content.js           — this file: orchestrator + feature implementations
// ===========================================================================




console.log('[CGPT+] Content script loaded (v3.6.0) at', new Date().toLocaleTimeString());

// ---------------------------------------------------------------------------
// CONFIG
// ---------------------------------------------------------------------------
const _apiOrigin = (() => {
  const host = location.hostname;
  if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com')) return 'https://chatgpt.com';
  if (host === 'chat.openai.com' || host.endsWith('.openai.com')) return location.origin;
  return 'https://chatgpt.com';
})();

const API = {
  conversations:    _apiOrigin + '/backend-api/conversations',
  conversationBase: _apiOrigin + '/backend-api/conversation/',
  conversationInit: _apiOrigin + '/backend-api/conversation/init',
  memories:         _apiOrigin + '/backend-api/memories',
  imagesBootstrap:  _apiOrigin + '/backend-api/images/bootstrap',
  userSysMsg:       _apiOrigin + '/backend-api/user_system_messages',
};

// ---------------------------------------------------------------------------
// SETTINGS
// ---------------------------------------------------------------------------
const DEFAULT_SETTINGS = {
  lagFix:         true,
  compactSidebar: true,
  bulkActions:    true,
  modelBadge:     true,
  contextBar:     true,
  contextWarning: false,
  dateGroups:     false,
  alphaMode:      false,
};
let _s = { ...DEFAULT_SETTINGS };

// ---------------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------------
function isDark() {
  return document.documentElement.classList.contains('dark');
}

function _fmtReset(iso) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'now';
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h < 1)  return 'in ' + m + 'm';
  if (h < 24) return 'in ' + h + 'h' + (m ? ' ' + m + 'm' : '');
  if (h < 36) return 'tomorrow';
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function _idle(fn, timeout = 2000) {
  if ('requestIdleCallback' in window) requestIdleCallback(fn, { timeout });
  else setTimeout(fn, 16);
}

// Extension context safety
let _dead = false;
function _extCtxOk() {
  if (_dead) return false;
  try { return !!chrome.runtime?.id; }
  catch { _dead = true; return false; }
}
function _killScript() {
  _dead = true;
  try { _mutObs?.disconnect(); } catch {}
}
function _isCtxErr(e) {
  const msg = (e?.message || String(e) || '').toLowerCase();
  return msg.includes('invalidat') || msg.includes('extension context') || !_extCtxOk();
}

function _storeGet(keys) {
  if (!_extCtxOk()) return Promise.resolve({});
  return new Promise(resolve => {
    try {
      chrome.storage.local.get(keys, r => {
        try { resolve(chrome.runtime.lastError ? {} : r); } catch { resolve({}); }
      });
    } catch { _dead = true; resolve({}); }
  });
}
function _storeSet(obj) {
  if (!_extCtxOk()) return Promise.resolve();
  return new Promise(resolve => {
    try { chrome.storage.local.set(obj, resolve); }
    catch { _dead = true; resolve(); }
  });
}
function _syncGet(defaults) {
  if (!_extCtxOk()) return Promise.resolve(defaults);
  return new Promise(resolve => {
    try {
      chrome.storage.sync.get(defaults, r => {
        try { resolve(chrome.runtime.lastError ? defaults : r); } catch { resolve(defaults); }
      });
    } catch { _dead = true; resolve(defaults); }
  });
}

// Header cache
let _hdrCache = null;
function getHeaders() {
  if (_hdrCache) return Promise.resolve(_hdrCache);
  return _storeGet(['chatgpt_headers']).then(r => {
    const h = r.chatgpt_headers || {};
    if (h.authorization) _hdrCache = h;
    return h;
  });
}

// ---------------------------------------------------------------------------
// FEATURE 1 — Typing Lag Fix (content-visibility virtualization)
// ---------------------------------------------------------------------------
let _msgObs = null;
const _msgH = new WeakMap();
let _vHideQ = [];
let _vShowQ = [];
let _vTick = false;

function _vFlush() {
  _vTick = false;
  const hides = _vHideQ.splice(0);
  const shows = _vShowQ.splice(0);

  hides.forEach(el => {
    if (!_msgH.has(el)) {
      const h = el.getBoundingClientRect().height;
      _msgH.set(el, h > 20 ? h : 120);
    }
  });

  requestAnimationFrame(() => {
    hides.forEach(el => {
      if (el.dataset.cgptV) return;
      el.style.contentVisibility = 'auto';
      el.style.containIntrinsicBlockSize = _msgH.get(el) + 'px';
      el.dataset.cgptV = '1';
    });
    shows.forEach(el => {
      if (!el.dataset.cgptV) return;
      el.style.contentVisibility = '';
      el.style.containIntrinsicBlockSize = '';
      delete el.dataset.cgptV;
      requestAnimationFrame(() => {
        if (!el.dataset.cgptV) {
          const h = el.getBoundingClientRect().height;
          if (h > 20) _msgH.set(el, h);
        }
      });
    });
  });
}

function setupVirtualization() {
  if (_msgObs) return;
  _msgObs = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      const el = entry.target;
      if (!entry.isIntersecting) { if (!el.dataset.cgptV) _vHideQ.push(el); }
      else                       { if (el.dataset.cgptV)  _vShowQ.push(el); }
    });
    if ((_vHideQ.length || _vShowQ.length) && !_vTick) {
      _vTick = true;
      queueMicrotask(_vFlush);
    }
  }, { rootMargin: '200px', threshold: 0 });
  observeMessages();
}

function teardownVirtualization() {
  if (_msgObs) { _msgObs.disconnect(); _msgObs = null; }
  _vHideQ = []; _vShowQ = []; _vTick = false;
  document.querySelectorAll('[data-cgpt-v]').forEach(el => {
    el.style.contentVisibility = '';
    el.style.containIntrinsicBlockSize = '';
    delete el.dataset.cgptV;
    delete el.dataset.cgptVObs;
  });
}

function observeMessages() {
  if (!_msgObs) return;
  queryAll('msgBlock').forEach(el => {
    if (!el.dataset.cgptVObs) {
      el.dataset.cgptVObs = '1';
      _msgObs.observe(el);
    }
  });
}

// ---------------------------------------------------------------------------
// FEATURE 2 — Bulk Checkbox Injection
// ---------------------------------------------------------------------------
let _selectedIds = new Set();
let _lastCb = null;
let _lockedIds = new Set();
let _encryptedIds = new Set();
let _vaultOpen = false;
let _vaultTimer = 0;

function injectCheckboxes() {
  if (!document.getElementById('cgpt-cb-css')) {
    const s = document.createElement('style');
    s.id = 'cgpt-cb-css';
    s.textContent = `
      .cgpt-cb{-webkit-appearance:none;appearance:none;position:absolute;left:6px;top:50%;
        transform:translateY(-50%);width:15px;height:15px;margin:0;padding:0;z-index:99;
        cursor:pointer;flex-shrink:0;box-sizing:border-box;outline:none;
        border:1.5px solid rgba(107,114,128,.55);border-radius:3px;background:#fff;
        transition:opacity .1s,background .12s,border-color .12s;
        opacity:0 !important;pointer-events:none !important;will-change:opacity;}
      .cgpt-bulk-item:hover .cgpt-cb{opacity:1 !important;pointer-events:auto !important;}
      .cgpt-cb:focus{outline:none;box-shadow:none;}
      .dark .cgpt-cb{background:#1e1e22;border-color:rgba(255,255,255,.28);}
      .cgpt-cb:checked{background:transparent;border-color:rgba(0,0,0,.7);opacity:1 !important;pointer-events:auto !important;}
      .dark .cgpt-cb:checked{background:transparent;border-color:rgba(255,255,255,.7);}
      .cgpt-cb:checked::after{content:'';display:block;width:5px;height:9px;
        border:2.5px solid #000;border-top:none;border-left:none;
        transform:rotate(45deg);position:absolute;top:0px;left:4px;}
      .dark .cgpt-cb:checked::after{border-color:#fff;}`;
    document.head.appendChild(s);
  }

  const links = queryAll('sidebarLink');
  if (!links.length) return;
  let n = 0;
  links.forEach((link, idx) => {
    if (link.dataset.cgptItem) return;
    const chatId = extractId(link.getAttribute('href'));
    if (!chatId) return;

    link.dataset.cgptItem = '1';
    link.dataset.cgptId = chatId;
    link.dataset.cgptIndex = idx;
    link.classList.add('cgpt-bulk-item');
    link.style.setProperty('position', 'relative', 'important');
    link.style.setProperty('overflow', 'visible', 'important');

    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.className = 'cgpt-cb';
    cb.dataset.chatId = chatId; cb.dataset.index = idx;
    cb.checked = _selectedIds.has(chatId);

    cb.addEventListener('click', e => e.stopPropagation());
    cb.addEventListener('change', e => {
      e.stopPropagation();
      if (e.shiftKey && _lastCb && _lastCb !== cb) {
        const lo = Math.min(+_lastCb.dataset.index, idx);
        const hi = Math.max(+_lastCb.dataset.index, idx);
        const st = _lastCb.checked;
        document.querySelectorAll('.cgpt-cb').forEach(o => {
          const i = +o.dataset.index;
          if (i >= lo && i <= hi) {
            o.checked = st;
            st ? _selectedIds.add(o.dataset.chatId) : _selectedIds.delete(o.dataset.chatId);
          }
        });
      } else {
        cb.checked ? _selectedIds.add(chatId) : _selectedIds.delete(chatId);
      }
      link.style.setProperty('padding-left', cb.checked ? '28px' : '', 'important');
      _lastCb = cb;
      _renderActionBar();
    });
    link.insertBefore(cb, link.firstChild);

    if (_s.alphaMode) {
      _ensureLockCss();
      const lkBtn = document.createElement('span'); lkBtn.className = 'cgpt-lock-icon';
      lkBtn.title = _encryptedIds.has(chatId) ? 'Encrypted' : (_lockedIds.has(chatId) ? 'Hidden' : '');
      lkBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M18 10h-1V7a5 5 0 0 0-10 0v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-6 7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm3-7H9V7a3 3 0 0 1 6 0v3z"/></svg>`;
      if (_lockedIds.has(chatId)) lkBtn.classList.add('cgpt-is-locked');
      if (_encryptedIds.has(chatId)) lkBtn.classList.add('cgpt-is-encrypted');
      link.appendChild(lkBtn);
    }
    n++;
  });
  if (n) {
    console.log(`[CGPT+] ${n} checkboxes injected`);
    _ensureSidebarHoverHandlers();
  }
}

function _ensureSidebarHoverHandlers() {
  let nav = document.querySelector('nav');
  if (!nav) {
    nav = document.querySelector('[role="navigation"]') || document.querySelector('aside') || document.body;
  }
  if (nav._cgptHover) return;
  nav._cgptHover = true;

  const hoverHandler = (e) => {
    let target = e.target;
    while (target && target !== nav) {
      if (target.classList?.contains('cgpt-bulk-item')) {
        const cb = target.querySelector('.cgpt-cb');
        if (cb) target.style.setProperty('padding-left', '28px', 'important');
        return;
      }
      target = target.parentElement;
    }
  };
  const outHandler = (e) => {
    let target = e.target;
    while (target && target !== nav) {
      if (target.classList?.contains('cgpt-bulk-item')) {
        if (target.contains(e.relatedTarget)) return;
        const cb = target.querySelector('.cgpt-cb');
        if (cb && !cb.checked) target.style.removeProperty('padding-left');
        return;
      }
      target = target.parentElement;
    }
  };
  nav.addEventListener('mouseover', hoverHandler, { passive: true });
  nav.addEventListener('mouseout', outHandler, { passive: true });
}

// ---------------------------------------------------------------------------
// ACTION BAR
// ---------------------------------------------------------------------------
let _sbBgCache = null;
function _getSbBg() {
  if (_sbBgCache) return _sbBgCache;
  let el = document.querySelector('nav');
  while (el && el !== document.body) {
    const bg = getComputedStyle(el).backgroundColor;
    if (bg && bg !== 'rgba(0, 0, 0, 0)') { _sbBgCache = bg; return bg; }
    el = el.parentElement;
  }
  _sbBgCache = isDark() ? '#171717' : '#f9f9f9';
  return _sbBgCache;
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { _sbBgCache = null; });

function _renderActionBar() {
  let bar = document.getElementById('cgpt-action-bar');
  if (_selectedIds.size === 0) { bar?.remove(); return; }
  const dark = isDark();
  const bdr = dark ? 'rgba(255,255,255,.12)' : 'rgba(0,0,0,.10)';
  const clr = dark ? '#ececec' : '#111';
  const btnB = dark ? 'rgba(255,255,255,.09)' : 'rgba(0,0,0,.07)';
  const sb = _getSbBg();
  if (!bar) {
    bar = document.createElement('div'); bar.id = 'cgpt-action-bar';
    Object.assign(bar.style, {
      position:'fixed', bottom:'0', left:'0', width:'260px',
      display:'flex', flexDirection:'column', gap:'8px',
      padding:'12px 10px 16px', zIndex:'99999',
      boxSizing:'border-box', fontFamily:'inherit', contain:'layout style'
    });

    const topRow = document.createElement('div');
    Object.assign(topRow.style, { display:'flex', alignItems:'center', gap:'6px' });
    const cnt = document.createElement('span'); cnt.id = 'cgpt-count';
    Object.assign(cnt.style, { fontWeight:'700', fontSize:'13px', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis', flex:'1' });
    const expBtn = _mkBtn('Export', () => _showExportModal());
    expBtn.id = 'cgpt-exp-btn';
    Object.assign(expBtn.style, { fontSize:'11px', padding:'4px 8px', flexShrink:'0' });
    topRow.append(cnt, expBtn);

    const btnRow = document.createElement('div');
    Object.assign(btnRow.style, { display:'flex', gap:'5px' });
    const lockBtn = _mkBtn('Lock', () => _bulkLock());
    lockBtn.id = 'cgpt-lock-btn';
    btnRow.append(
      _mkBtn('All',     () => _selectAll()),
      _mkBtn('None',    () => _deselectAll()),
      lockBtn,
      _mkBtn('Archive', () => _bulkAction('archive')),
      _mkBtn('Delete',  () => _bulkAction('delete'), true)
    );
    btnRow.querySelectorAll('.cgpt-ab-btn').forEach(b => b.style.flex = '1');
    bar.append(topRow, btnRow);
    document.body.appendChild(bar);
  }
  Object.assign(bar.style, { background:sb, borderTop:`1px solid ${bdr}`, color:clr, boxShadow: dark ? '0 -6px 24px rgba(0,0,0,.55)' : '0 -6px 24px rgba(0,0,0,.12)' });
  bar.querySelectorAll('.cgpt-ab-btn').forEach(b => {
    const danger = b.dataset.danger === '1';
    Object.assign(b.style, { background: danger ? '#c0392b' : btnB, color: danger ? '#fff' : clr, border:`1px solid ${danger ? 'transparent' : bdr}` });
  });
  document.getElementById('cgpt-count').textContent = `${_selectedIds.size} selected`;
  const lockBtn = document.getElementById('cgpt-lock-btn');
  if (lockBtn) {
    lockBtn.style.display = _s.alphaMode ? '' : 'none';
    const allLocked = _selectedIds.size > 0 && [..._selectedIds].every(id => _lockedIds.has(id));
    lockBtn.textContent = allLocked ? 'Unlock' : 'Lock';
  }
  const expBtn = document.getElementById('cgpt-exp-btn');
  if (expBtn) expBtn.style.display = _s.alphaMode ? '' : 'none';
}

function _mkBtn(label, fn, danger = false) {
  const b = document.createElement('button');
  b.textContent = label; b.className = 'cgpt-ab-btn'; b.dataset.danger = danger ? '1' : '0';
  Object.assign(b.style, { border:'none', borderRadius:'7px', padding:'5px 10px', fontSize:'12px', fontWeight:'500', cursor:'pointer', flexShrink:'0', fontFamily:'inherit', transition:'opacity .1s' });
  b.addEventListener('click', e => { e.stopPropagation(); e.preventDefault(); fn(); });
  b.addEventListener('mouseenter', () => b.style.opacity = '.75', { passive: true });
  b.addEventListener('mouseleave', () => b.style.opacity = '1', { passive: true });
  return b;
}

// ---------------------------------------------------------------------------
// BULK API
// ---------------------------------------------------------------------------
async function _selectAll() {
  if (!_selectedIds.size || !_extCtxOk()) return;
  let h;
  try { h = await getHeaders(); } catch (e) { if (_isCtxErr(e)) _killScript(); return; }
  if (!_extCtxOk() || !h.authorization) { alert('Auth not captured yet.\nSend a message in ChatGPT first.'); return; }
  const cnt = document.getElementById('cgpt-count');
  const lim = 28; let off = 0, total = Infinity;
  try {
    while (off < total) {
      if (!_extCtxOk()) return;
      let r;
      try { r = await fetch(`${API.conversations}?offset=${off}&limit=${lim}`, { headers: h }); }
      catch (e) { if (_isCtxErr(e)) { _killScript(); return; } throw e; }
      if (!r.ok) throw new Error(r.status);
      let d;
      try { d = await r.json(); }
      catch (e) { if (_isCtxErr(e)) { _killScript(); return; } throw e; }
      total = d.total ?? (d.items || d.conversations || []).length;
      (d.items || d.conversations || []).forEach(x => _selectedIds.add(x.id));
      off += lim;
      if (cnt) cnt.textContent = `Fetched ${Math.min(off, total)}/${total}…`;
      if (off % (lim * 4) === 0 && 'scheduler' in self && scheduler.yield) {
        try { await scheduler.yield(); } catch (e) { if (_isCtxErr(e)) { _killScript(); return; } throw e; }
      }
      try { await sleep(100); } catch (e) { if (_isCtxErr(e)) { _killScript(); return; } throw e; }
    }
  } catch (e) {
    if (!_isCtxErr(e)) alert('Failed to fetch conversations.');
    else _killScript();
  }
  document.querySelectorAll('.cgpt-cb').forEach(cb => { if (_selectedIds.has(cb.dataset.chatId)) cb.checked = true; });
  _renderActionBar();
}

function _deselectAll() {
  _selectedIds.clear();
  requestAnimationFrame(() => {
    document.querySelectorAll('.cgpt-cb').forEach(cb => {
      cb.checked = false;
      cb.closest('.cgpt-bulk-item')?.style.removeProperty('padding-left');
    });
    _renderActionBar();
  });
}

async function _bulkAction(action) {
  if (!_selectedIds.size || !_extCtxOk()) return;
  if (action === 'delete') {
    let ok;
    try { ok = await _modal({ title:`Delete ${_selectedIds.size} conversation${_selectedIds.size > 1 ? 's' : ''}?`, message:'This cannot be undone.', buttons:[{ label:'Cancel', value:false }, { label:'Delete', danger:true, value:true }] }); }
    catch (e) { if (_isCtxErr(e)) _killScript(); return; }
    if (!ok) return;
  }
  if (!_extCtxOk()) return;
  let h;
  try { h = await getHeaders(); } catch (e) { if (_isCtxErr(e)) _killScript(); return; }
  if (!_extCtxOk() || !h.authorization) { alert('Auth not captured.'); return; }
  const cnt = document.getElementById('cgpt-count');
  const ids = [..._selectedIds];
  const body = action === 'delete' ? { is_visible: false } : { is_archived: true };
  const verb = action === 'delete' ? 'Deleting' : 'Archiving';
  let done = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (cnt) cnt.textContent = `${verb} ${i + 1}/${ids.length}…`;
    let ok = false, backoff = 300;
    for (let t = 0; t < 3 && !ok; t++) {
      try {
        let r;
        try { r = await fetch(`${API.conversationBase}${id}`, { method:'PATCH', headers:{ ...h, 'Content-Type':'application/json' }, body:JSON.stringify(body) }); }
        catch (e) { if (_isCtxErr(e)) { _killScript(); return; } break; }
        if (r.ok || r.status === 202) ok = true;
        else if (r.status === 429) {
          backoff *= 2;
          try { await sleep(backoff + Math.random() * 200); } catch (e) { if (_isCtxErr(e)) { _killScript(); return; } }
        }
        else break;
      } catch (e) {
        if (_isCtxErr(e)) { _killScript(); return; }
        break;
      }
    }
    if (ok) { done++; _selectedIds.delete(id); }
    if (i % 10 === 9 && 'scheduler' in self && scheduler.yield) {
      try { await scheduler.yield(); } catch (e) { if (_isCtxErr(e)) { _killScript(); return; } }
    }
    try { await sleep(200); } catch (e) { if (_isCtxErr(e)) { _killScript(); return; } }
  }
  if (cnt) cnt.textContent = `Done (${done}/${ids.length}). Reloading…`;
  setTimeout(() => location.reload(), 1200);
}

// ---------------------------------------------------------------------------
// MODAL
// ---------------------------------------------------------------------------
function _modal({ title, message, buttons }) {
  return new Promise(resolve => {
    const dark = isDark();
    const overlay = document.createElement('div');
    Object.assign(overlay.style, { position:'fixed', inset:'0', background:'rgba(0,0,0,.55)', zIndex:'1000000', display:'flex', alignItems:'center', justifyContent:'center', fontFamily:'inherit' });
    const box = document.createElement('div');
    Object.assign(box.style, { background: dark ? '#2a2a2a' : '#fff', color: dark ? '#ececec' : '#111', borderRadius:'14px', padding:'24px 28px 20px', width:'min(380px,90vw)', boxShadow:'0 16px 48px rgba(0,0,0,.45)', display:'flex', flexDirection:'column', gap:'12px' });
    const t = document.createElement('div'); t.textContent = title; Object.assign(t.style, { fontWeight:'700', fontSize:'16px' });
    const m = document.createElement('div'); m.textContent = message; Object.assign(m.style, { fontSize:'14px', opacity:'.7', marginBottom:'4px' });
    const row = document.createElement('div'); Object.assign(row.style, { display:'flex', gap:'8px', justifyContent:'flex-end' });
    buttons.forEach(({ label, value, danger }) => {
      const b = document.createElement('button'); b.textContent = label;
      Object.assign(b.style, { background: danger ? '#c0392b' : (dark ? '#3a3b45' : '#f0f0f0'), color: danger ? '#fff' : (dark ? '#ececec' : '#111'), border:'none', borderRadius:'8px', padding:'8px 18px', fontSize:'14px', fontWeight:'600', cursor:'pointer', fontFamily:'inherit' });
      b.onclick = () => { overlay.remove(); resolve(value); };
      row.appendChild(b);
    });
    overlay.addEventListener('click', e => { if (e.target === overlay) { overlay.remove(); resolve(null); } });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') { overlay.remove(); resolve(null); } }, { once: true });
    box.append(t, m, row); overlay.appendChild(box); document.body.appendChild(overlay);
    setTimeout(() => row.lastElementChild?.focus(), 10);
  });
}

// ---------------------------------------------------------------------------
// FEATURE 3 — Compact Sidebar
// ---------------------------------------------------------------------------
let _cgptGridRetried = false;
function setupCompactSidebar() {
  const existing = document.getElementById('cgpt-icon-grid');
  if (existing) existing.remove();
  const dark = isDark();
  const iconClr = dark ? '#c9cdd4' : '#4b5563';
  const hoverBg = dark ? 'rgba(255,255,255,.09)' : 'rgba(0,0,0,.07)';
  const actBg = dark ? 'rgba(255,255,255,.16)' : 'rgba(0,0,0,.12)';
  const tipBg = dark ? '#1e1e22' : '#fff';
  const tipClr = dark ? '#e5e7eb' : '#111827';
  const tipBdr = dark ? 'rgba(255,255,255,.12)' : 'rgba(0,0,0,.10)';

  let newChatA = null;
  for (const a of document.querySelectorAll('a[href="/"]')) {
    if (a.textContent.toLowerCase().includes('new chat')) { newChatA = a; break; }
  }
  if (!newChatA) return;
  Array.from(newChatA.children).forEach((ch, i) => { if (i > 0) ch.style.setProperty('display', 'none', 'important'); });

  const sidebar = newChatA.closest('[role="complementary"]') || newChatA.parentElement;
  if (!sidebar) return;
  let ncBlock = newChatA;
  while (ncBlock.parentElement && ncBlock.parentElement !== sidebar) ncBlock = ncBlock.parentElement;
  const sidebarNav = sidebar.closest('[role="navigation"]') || sidebar.parentElement || null;
  const qRoot = sidebarNav || document.body;

  function findByHref(href) {
    const a = qRoot.querySelector(`a[href="${href}"]`);
    if (!a) return null;
    const icon = a.querySelector('svg') || a.querySelector('img');
    const tw = document.createTreeWalker(a, NodeFilter.SHOW_TEXT, {
      acceptNode: n => n.textContent.trim() && !n.parentElement.closest('svg') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    });
    const tn = tw.nextNode();
    const label = tn ? tn.textContent.trim() : href.slice(1);
    const row = a.closest('[data-sidebar-item]') || a;
    return { native: row, label, icon };
  }

  function findByTextFn(text) {
    const tw = document.createTreeWalker(qRoot, NodeFilter.SHOW_TEXT, {
      acceptNode: n => n.textContent.trim() === text ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    });
    const tn = tw.nextNode();
    if (!tn) return null;
    const el = tn.parentElement;
    const row = el?.closest('[data-sidebar-item]') || el?.parentElement?.parentElement || el?.parentElement;
    const icon = row?.querySelector('svg') || row?.querySelector('img');
    return { native: row, label: text, icon };
  }

  const ITEMS = [
    findByTextFn('Search chats'), findByHref('/images'), findByHref('/apps'),
    findByHref('/codex'), findByTextFn('Projects'),
  ].filter(Boolean);
  if (!ITEMS.length) return;

  if (ITEMS.length < 5 && !_cgptGridRetried) {
    _cgptGridRetried = true;
    setTimeout(() => {
      document.querySelectorAll('[data-cgpt-grid-hidden],[data-cgpt-container-hidden]').forEach(el => {
        el.style.removeProperty('display');
        delete el.dataset.cgptGridHidden; delete el.dataset.cgptContainerHidden;
      });
      document.getElementById('cgpt-icon-grid')?.remove();
      _cgptGridRetried = false;
      setupCompactSidebar();
    }, 500);
  }

  let s = document.getElementById('cgpt-compact-css');
  if (!s) { s = document.createElement('style'); s.id = 'cgpt-compact-css'; document.head.appendChild(s); }
  s.textContent = `
    #cgpt-icon-grid{display:flex;flex-direction:row;align-items:center;gap:2px;padding:2px 6px 0}
    .cgpt-grid-btn{position:relative;display:flex;align-items:center;justify-content:center;
      width:30px;height:30px;flex-shrink:0;padding:0;border:none;border-radius:7px;
      background:transparent;cursor:pointer;color:${iconClr};transition:background .12s;outline:none}
    .cgpt-grid-btn:hover{background:${hoverBg}}.cgpt-grid-btn:active{background:${actBg}}
    .cgpt-grid-btn svg,.cgpt-grid-btn img{width:18px;height:18px;pointer-events:none;flex-shrink:0}
    .cgpt-grid-btn .cgpt-tip{position:absolute;top:calc(100% + 4px);left:50%;
      transform:translateX(-50%) translateY(-2px);white-space:nowrap;
      background:${tipBg};color:${tipClr};border:1px solid ${tipBdr};border-radius:5px;
      padding:2px 8px;font-size:11px;font-weight:500;pointer-events:none;opacity:0;
      transition:opacity .12s,transform .12s;z-index:10000;box-shadow:0 3px 10px rgba(0,0,0,.18);font-family:inherit}
    .cgpt-grid-btn:hover .cgpt-tip{opacity:1;transform:translateX(-50%) translateY(0)}
    [role="navigation"]{row-gap:0!important;gap:0!important}
    [role="complementary"]{padding-bottom:0!important;margin-bottom:0!important}
    [role="complementary"]>*{margin-bottom:0!important}`;

  const grid = document.createElement('div'); grid.id = 'cgpt-icon-grid';
  ITEMS.forEach(({ native, label, icon }) => {
    native.style.setProperty('display', 'none', 'important');
    native.dataset.cgptGridHidden = '1';
    const btn = document.createElement('button'); btn.className = 'cgpt-grid-btn'; btn.setAttribute('aria-label', label);
    if (icon) { const c = icon.cloneNode(true); c.removeAttribute('width'); c.removeAttribute('height'); c.style.cssText = 'width:18px;height:18px;flex-shrink:0'; btn.appendChild(c); }
    else { const fb = document.createElement('span'); fb.textContent = label[0].toUpperCase(); fb.style.cssText = `font-size:13px;font-weight:700;color:${iconClr}`; btn.appendChild(fb); }
    const tip = document.createElement('span'); tip.className = 'cgpt-tip'; tip.textContent = label; btn.appendChild(tip);
    btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); native.click(); });
    grid.appendChild(btn);
  });
  ncBlock.insertAdjacentElement('afterend', grid);

  if (qRoot !== document.body) {
    for (const ch of [...qRoot.children]) {
      if (!ch || ch === sidebar || ch.contains(sidebar)) continue;
      if (nodeMatches(ch, 'sidebarLink')) continue;
      if (!ch.children.length) continue;
      if ([...ch.children].every(c => c.dataset.cgptGridHidden === '1')) {
        ch.style.setProperty('display', 'none', 'important');
        ch.dataset.cgptContainerHidden = '1';
      }
    }
  }
}

// ---------------------------------------------------------------------------
// FEATURE 4 — Model Badge (with Radix popover support)
// ---------------------------------------------------------------------------
const MODEL_RANK = ['o1-mini','4o-mini','gpt-4o-mini','4o','gpt-4o','chatgpt-4o','5.2','o1','o3-mini','o3','o3-pro','5','gpt-5','o4','o4-mini'];
let _maxRank = -1;
let _modelBtnObs = null;
let _bannerObs = null;
let _ctxModel = '';

function _modelRank(n) {
  const s = (n || '').toLowerCase();
  let best = -1;
  MODEL_RANK.forEach((m, i) => { if (s.includes(m)) best = i; });
  return best;
}

function _badgeTheme(down) {
  const dark = isDark();
  return down
    ? { border:'1px solid rgba(234,88,12,.55)', background: dark ? '#3b1a08' : '#fff7ed', color: dark ? '#fdba74' : '#9a3412' }
    : { border: dark ? '1px solid rgba(255,255,255,.14)' : '1px solid rgba(0,0,0,.12)', background: dark ? 'rgba(255,255,255,.07)' : 'rgba(0,0,0,.05)', color: dark ? '#ececec' : '#111' };
}

function _buildBadge(btn) {
  document.getElementById('cgpt-model-badge')?.remove();
  const th = _badgeTheme(false);
  const b = document.createElement('div'); b.id = 'cgpt-model-badge';
  Object.assign(b.style, { display:'inline-flex', alignItems:'center', gap:'5px', padding:'3px 10px 3px 8px', borderRadius:'8px', border:th.border, background:th.background, color:th.color, fontSize:'13px', fontWeight:'500', fontFamily:'inherit', cursor:'default', userSelect:'none', pointerEvents:'none', flexShrink:'0', transition:'border-color .25s,background .25s,color .25s', marginLeft:'4px' });
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('width','14'); svg.setAttribute('height','14'); svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('fill','none'); svg.setAttribute('stroke','currentColor'); svg.setAttribute('stroke-width','2'); svg.setAttribute('stroke-linecap','round'); svg.setAttribute('stroke-linejoin','round');
  svg.innerHTML = `<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2"/>`;
  const lbl = document.createElement('span'); lbl.id = 'cgpt-badge-label';
  b.append(svg, lbl);
  btn.parentElement.insertBefore(b, btn.nextSibling);
  return b;
}

function _readModel(btn) {
  // Try aria-label first (classic format)
  let m = (btn.getAttribute('aria-label') || '').match(/current model is (.+)/i);
  let name = m ? m[1].trim() : null;
  // Fallback: read text content (Radix popover format: "Instant", "Thinking", "Pro")
  if (!name) {
    const text = (btn.textContent || '').trim();
    if (text && text.length < 30 && !text.includes('New chat')) {
      name = text;
    }
  }
  if (!name) return;
  // When set to "Auto", use API-resolved slug
  if (/^auto$/i.test(name) && _ctxModel) name = _ctxModel;
  const rank = _modelRank(name);
  if (rank > _maxRank) _maxRank = rank;
  const down = rank !== -1 && _maxRank !== -1 && rank < _maxRank;
  const lbl = document.getElementById('cgpt-badge-label');
  if (lbl) lbl.textContent = name;
  const b = document.getElementById('cgpt-model-badge');
  if (b) {
    const th = _badgeTheme(down);
    b.style.border = th.border; b.style.background = th.background; b.style.color = th.color;
    b.title = down ? '⚠️ Model was downgraded this session' : '';
  }
}

function _rebuildBadge(btn) {
  _buildBadge(btn);
  _readModel(btn);
  if (_s.contextBar || _s.contextWarning) {
    const bar = document.getElementById('cgpt-ctx-bar');
    const badge = document.getElementById('cgpt-model-badge');
    if (bar && badge && badge.parentElement) {
      badge.parentElement.insertBefore(bar, badge.nextSibling);
    }
    _renderCtxBar();
  }
}

function setupModelBadge(force = false) {
  const btn = queryFirst('modelBtn');
  if (!btn) return;
  if (force || !document.getElementById('cgpt-model-badge')) _rebuildBadge(btn);
  else _readModel(btn);

  if (_modelBtnObs) _modelBtnObs.disconnect();
  _modelBtnObs = new MutationObserver(() => _readModel(btn));
  _modelBtnObs.observe(btn, { attributes: true, attributeFilter: ['aria-label'], subtree: true, childList: true });

  const bannerEl = btn.closest('header') || btn.parentElement;
  if (bannerEl) {
    if (_bannerObs) _bannerObs.disconnect();
    _bannerObs = new MutationObserver(() => {
      if (!document.getElementById('cgpt-model-badge')) {
        requestAnimationFrame(() => {
          const b2 = queryFirst('modelBtn');
          if (b2) _rebuildBadge(b2);
        });
      }
    });
    _bannerObs.observe(bannerEl, { childList: true, subtree: true });
  }
}

// ---------------------------------------------------------------------------
// FEATURE 7 — Context Bar
// ---------------------------------------------------------------------------
const CTX_WINS = {
  'o3':200000,'o3-mini':200000,'o3-pro':200000,
  'o4':200000,'o4-mini':200000,
  'gpt-5':200000,'5.2':200000,'5':200000,
  'o1':200000,'o1-mini':128000,'o1-preview':128000,
  'gpt-4o':128000,'4o':128000,'chatgpt-4o':128000,
  'gpt-4-turbo':128000,'gpt-4':128000,
  'gpt-3.5':16000,
};
let _ctxWin = 128000;
let _ctxToks = 0;
let _ctxFiles = 0;
let _limitsProgress = {};
let _blockedFeatures = new Set();
let _memoriesEnabled = null;
let _memoriesCount = 0;
let _imagesCount = -1;
let _customInstrOn = null;
let _ctxRefreshObs = null;
let _ctxRefreshTimer = 0;
let _lastCtxFetch = 0;
let _watchdogTimer = 0;
let _cgptFetchHooked = false;
let _sseTick = 0;
let _cgptSendHooked = false;
let _cgptSendInProgress = false;

function _getCtxWindow(slug) {
  const s = (slug || '').toLowerCase();
  for (const [k, v] of Object.entries(CTX_WINS)) { if (s.includes(k)) return v; }
  return 128000;
}

async function _fetchLimitsProgress() {
  if (!_extCtxOk()) return;
  const now = Date.now();
  if (now - _lastCtxFetch < 60000) return;
  _lastCtxFetch = now;
  try {
    let h;
    try { h = await getHeaders(); } catch { return; }
    if (!_extCtxOk()) return;
    const tz = -new Date().getTimezoneOffset();
    let r;
    try {
      r = await fetch(API.conversationInit, {
        method: 'POST',
        headers: { ...h, 'Content-Type': 'application/json' },
        body: JSON.stringify({ gizmo_id: null, requested_default_model: null, conversation_id: null, timezone_offset_min: tz })
      });
    } catch { return; }
    if (!_extCtxOk() || !r.ok) return;
    let data;
    try { data = await r.json(); } catch { return; }
    if (!_extCtxOk()) return;
    const prog = {};
    (data.limits_progress || []).forEach(item => {
      prog[item.feature_name] = { remaining: item.remaining, resetAfter: item.reset_after };
    });
    _limitsProgress = prog;
    const bl = new Set();
    (data.blocked_features || []).forEach(f => bl.add(f.name));
    _blockedFeatures = bl;
    if (!_ctxModel && data.default_model_slug) _ctxModel = data.default_model_slug;
  } catch (e) {
    if (_isCtxErr(e)) _killScript();
  }
}

async function _fetchExtendedData() {
  if (!_extCtxOk()) return;
  const now = Date.now();
  if (now - _lastCtxFetch < 300000) return;
  _lastCtxFetch = now;
  try {
    let h;
    try { h = await getHeaders(); } catch { return; }
    if (!_extCtxOk()) return;
    const doFetch = url => fetch(url, Object.keys(h).length ? { headers: h } : undefined)
      .then(r => r.ok ? r.json() : null).catch(() => null);
    const [mems, imgs, usm] = await Promise.all([
      doFetch(API.memories),
      doFetch(API.imagesBootstrap),
      doFetch(API.userSysMsg),
    ]);
    if (!_extCtxOk()) return;
    if (mems) {
      _memoriesEnabled = mems.memory_enabled !== false;
      _memoriesCount = Array.isArray(mems.memories) ? mems.memories.length : 0;
    }
    if (imgs) _imagesCount = imgs.images_count ?? 0;
    if (usm) _customInstrOn = usm.enabled === true;
  } catch (e) {
    if (_isCtxErr(e)) _killScript();
  }
}

let _ctxRenderRaf = 0;
function _getOrCreateCtxBar() {
  let bar = document.getElementById('cgpt-ctx-bar');
  if (bar) return bar;
  bar = document.createElement('div'); bar.id = 'cgpt-ctx-bar';
  const dark = isDark();
  Object.assign(bar.style, { display:'inline-flex', flexDirection:'column', alignItems:'flex-start', gap:'2px', padding:'4px 9px', borderRadius:'8px', flexShrink:'0', marginLeft:'6px', border: dark ? '1px solid rgba(255,255,255,.14)' : '1px solid rgba(0,0,0,.12)', background: dark ? 'rgba(255,255,255,.07)' : 'rgba(0,0,0,.05)', color: dark ? '#ececec' : '#111', fontSize:'11px', fontFamily:'inherit', fontWeight:'500', cursor:'pointer', userSelect:'none', position:'relative' });
  const fc = dark ? 'rgba(255,255,255,.55)' : 'rgba(0,0,0,.40)';
  bar.innerHTML = `
    <div style="display:flex;align-items:center;gap:5px;white-space:nowrap">
      <div style="width:52px;height:4px;border-radius:2px;background:rgba(128,128,128,.22);overflow:hidden;flex-shrink:0"><div id="cgpt-ctx-fill" style="height:100%;width:0%;border-radius:2px;background:${fc};transition:width .4s"></div></div>
      <span id="cgpt-ctx-pct" style="min-width:44px;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums">…</span>
    </div>`;
  bar.addEventListener('click', _toggleCtxPopover);
  bar.title = 'Click for context details';
  const anchor = document.getElementById('cgpt-model-badge') || queryFirst('modelBtn');
  if (anchor?.parentElement) {
    anchor.parentElement.insertBefore(bar, anchor.nextSibling);
  }
  return bar;
}

function _renderCtxBar(immediate = false) {
  if (!_s.contextBar) return;
  _getOrCreateCtxBar();
  if (!immediate && _ctxRenderRaf) return;
  _ctxRenderRaf = requestAnimationFrame(() => {
    _ctxRenderRaf = 0;
    const pct = _ctxToks > 0 ? Math.min(100, Math.round((_ctxToks / _ctxWin) * 100)) : 0;
    const dark = isDark();
    const fc = pct >= 90 ? '#ef4444' : pct >= 70 ? '#f97316' : dark ? 'rgba(255,255,255,.55)' : 'rgba(0,0,0,.40)';
    const fill = document.getElementById('cgpt-ctx-fill');
    const lbl = document.getElementById('cgpt-ctx-pct');
    if (fill) { fill.style.width = pct + '%'; fill.style.background = fc; }
    if (lbl) {
      if (_ctxToks > 0) {
        const used = _ctxToks >= 1000 ? Math.round(_ctxToks / 1000) + 'k' : _ctxToks;
        const win = _ctxWin >= 1000 ? Math.round(_ctxWin / 1000) + 'k' : _ctxWin;
        lbl.textContent = `${used} / ${win}`;
      } else {
        lbl.textContent = '…';
      }
    }
  });
}

async function _fetchCtxData(chatId, retries = 5) {
  if (!chatId || (!_s.contextBar && !_s.contextWarning) || !_extCtxOk()) return;
  _lastCtxFetch = Date.now();
  try {
    let h;
    try { h = await getHeaders(); } catch (e) { if (_isCtxErr(e)) _killScript(); return; }
    if (!_extCtxOk()) return;
    let r;
    try { r = await fetch(`${API.conversationBase}${chatId}`, Object.keys(h).length ? { headers: h } : undefined); }
    catch (e) { if (_isCtxErr(e)) { _killScript(); return; } }
    if (!_extCtxOk()) return;
    if (r.status === 401 && retries > 0) {
      _hdrCache = null;
      const delay = Object.keys(h).length === 0 ? 1500 : 3000;
      setTimeout(() => { if (!_dead) _fetchCtxData(chatId, retries - 1); }, delay);
      return;
    }
    if (!r.ok) return;
    let data;
    try { data = await r.json(); } catch (e) { if (_isCtxErr(e)) _killScript(); return; }
    if (!_extCtxOk()) return;
    const parsed = parseApiResponse(data, chatId);
    if (parsed) {
      _ctxToks = parsed.messages.length * 200; // rough estimate
      let slug = data.default_model_slug || '';
      let maxToks = 0, files = 0;
      Object.values(data.mapping || {}).forEach(node => {
        const msg = node?.message;
        if (!msg) return;
        if (msg.author?.role === 'assistant' && msg.metadata?.model_slug) slug = msg.metadata.model_slug;
        const u = msg?.metadata?.usage;
        if (u?.prompt_tokens) {
          const tot = (u.prompt_tokens || 0) + (u.completion_tokens || 0);
          if (tot > maxToks) maxToks = tot;
        }
        const atts = msg.metadata?.attachments;
        if (Array.isArray(atts)) files += atts.length;
      });
      _ctxToks = maxToks > 0 ? maxToks : _ctxToks;
      _ctxFiles = files;
      _ctxModel = slug;
      const w = _getCtxWindow(slug);
      if (w !== _ctxWin) _ctxWin = w;
      if (slug && _s.modelBadge) {
        const lbl = document.getElementById('cgpt-badge-label');
        if (lbl) {
          lbl.textContent = slug;
          const rank = _modelRank(slug);
          if (rank > _maxRank) _maxRank = rank;
          const down = rank !== -1 && _maxRank !== -1 && rank < _maxRank;
          const b = document.getElementById('cgpt-model-badge');
          if (b) {
            const th = _badgeTheme(down);
            b.style.border = th.border; b.style.background = th.background; b.style.color = th.color;
          }
        }
      }
    }
    _fetchLimitsProgress();
    _renderCtxBar();
  } catch (e) {
    if (_isCtxErr(e)) { _killScript(); return; }
    _renderCtxBar();
  }
}

let _ctxBarRetries = 0;
function setupContextBar() {
  const btn = queryFirst('modelBtn');
  if (btn) {
    const m = (btn.getAttribute('aria-label') || '').match(/current model is (.+)/i);
    if (m) _ctxWin = _getCtxWindow(m[1].trim());
  }
  if (_s.contextBar) {
    const banner = queryFirst('banner');
    if (!banner && _ctxBarRetries < 6) {
      _ctxBarRetries++;
      setTimeout(() => { if (!_dead && (_s.contextBar || _s.contextWarning)) setupContextBar(); }, 400);
      return;
    }
    _ctxBarRetries = 0;
    _getOrCreateCtxBar();
  }
  const chatId = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/)?.[1];
  if (chatId) { _fetchCtxData(chatId); _setupCtxRefreshObserver(); }
  else _renderCtxBar();
  _fetchLimitsProgress();
  _fetchExtendedData();
}

function teardownContextBar() {
  document.getElementById('cgpt-ctx-bar')?.remove();
  document.getElementById('cgpt-ctx-warn')?.remove();
  document.getElementById('cgpt-ctx-popover')?.remove();
  _teardownCtxRefreshObserver();
  _ctxToks = 0; _ctxFiles = 0; _ctxModel = '';
  _blockedFeatures = new Set();
  _memoriesEnabled = null; _memoriesCount = 0;
  _imagesCount = -1; _customInstrOn = null;
}

function _setupCtxRefreshObserver() {
  if (_ctxRefreshObs || (!_s.contextBar && !_s.contextWarning)) return;
  _ctxRefreshObs = new MutationObserver(() => {
    clearTimeout(_ctxRefreshTimer);
    _ctxRefreshTimer = setTimeout(() => {
      const chatId = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/)?.[1];
      if (chatId && (_s.contextBar || _s.contextWarning)) {
        _lastCtxFetch = Date.now();
        _fetchCtxData(chatId);
        if (_s.modelBadge) {
          const btn = queryFirst('modelBtn');
          if (btn) _readModel(btn);
        }
      }
    }, 1200);
  });
  _ctxRefreshObs.observe(document.body, { childList: true, subtree: true });
}

function _teardownCtxRefreshObserver() {
  clearTimeout(_ctxRefreshTimer);
  _ctxRefreshObs?.disconnect();
  _ctxRefreshObs = null;
}

function _toggleCtxPopover() {
  const existing = document.getElementById('cgpt-ctx-popover');
  if (existing) { existing.remove(); return; }
  const bar = document.getElementById('cgpt-ctx-bar');
  if (!bar) return;
  const dark = isDark();
  const pop = document.createElement('div');
  pop.id = 'cgpt-ctx-popover';
  const rect = bar.getBoundingClientRect();
  Object.assign(pop.style, {
    position:'fixed', top: (rect.bottom + 8) + 'px',
    right: Math.max(8, window.innerWidth - rect.right) + 'px',
    zIndex:'999999', background: dark ? '#1a1a1e' : '#fff',
    border: dark ? '1px solid rgba(255,255,255,.12)' : '1px solid rgba(0,0,0,.1)',
    borderRadius:'14px', padding:'16px 18px', minWidth:'260px', maxWidth:'340px',
    boxShadow: dark ? '0 16px 48px rgba(0,0,0,.6)' : '0 16px 48px rgba(0,0,0,.18)',
    color: dark ? '#ececec' : '#111', fontSize:'12px', fontFamily:'inherit', lineHeight:'1.55'
  });
  const pct = _ctxToks > 0 ? Math.min(100, Math.round((_ctxToks / _ctxWin) * 100)) : 0;
  const fc = pct >= 90 ? '#ef4444' : pct >= 70 ? '#f97316' : '#10a37f';
  const used = _ctxToks > 0 ? (_ctxToks >= 1000 ? (_ctxToks / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : _ctxToks) : '—';
  const win = _ctxWin >= 1000 ? Math.round(_ctxWin / 1000) + 'k' : _ctxWin;
  const model = _ctxModel || document.getElementById('cgpt-badge-label')?.textContent || '—';
  pop.innerHTML = `
    <div style="font-weight:700;font-size:14px;margin-bottom:12px">🧠 Context Intelligence</div>
    <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:5px">
      <span style="opacity:.5;font-size:11px">CONTEXT USAGE</span>
      <span style="font-weight:600;font-variant-numeric:tabular-nums">${used} / ${win}${pct > 0 ? ' <span style="opacity:.45;font-weight:400">('+pct+'%)</span>' : ''}</span>
    </div>
    <div style="width:100%;height:6px;border-radius:3px;background:rgba(128,128,128,.18);overflow:hidden;margin-bottom:4px">
      <div style="height:100%;width:${pct}%;border-radius:3px;background:${fc};transition:width .3s"></div>
    </div>
    ${pct >= 90 ? '<div style="color:#ef4444;font-size:11px;font-weight:600">⚠ Context nearly full</div>' : ''}
    <div style="border-top:1px solid ${dark ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.06)'};padding-top:10px;margin-top:10px">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <span style="opacity:.5;font-size:11px">MODEL</span>
        <span style="font-weight:600">${model}</span>
      </div>
    </div>
    <div style="border-top:1px solid ${dark ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.06)'};padding-top:8px;margin-top:8px;font-size:10px;opacity:.25;text-align:center">Click pill to close</div>
  `;
  document.body.appendChild(pop);
  const closeHandler = (e) => {
    if (!pop.contains(e.target) && !bar.contains(e.target)) {
      pop.remove();
      document.removeEventListener('click', closeHandler, true);
    }
  };
  requestAnimationFrame(() => document.addEventListener('click', closeHandler, true));
}

// ---------------------------------------------------------------------------
// FEATURE 8 — Date Groups
// ---------------------------------------------------------------------------
let _dgSetup = false;

function _bucket(ts) {
  if (!ts) return 'Older';
  const msg = typeof ts === 'number' ? new Date(ts * 1000) : new Date(ts);
  if (isNaN(msg.getTime())) return 'Older';
  const now = new Date();
  if (msg.toDateString() === now.toDateString()) return 'Today';
  const yd = new Date(now); yd.setDate(now.getDate() - 1);
  if (msg.toDateString() === yd.toDateString()) return 'Yesterday';
  const d7 = new Date(now); d7.setDate(now.getDate() - 7); d7.setHours(0,0,0,0);
  if (msg >= d7) return 'Last 7 Days';
  const d30 = new Date(now); d30.setDate(now.getDate() - 30); d30.setHours(0,0,0,0);
  if (msg >= d30) return 'Last 30 Days';
  return msg.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

async function setupDateGroups() {
  if (_dgSetup || !_extCtxOk()) return;
  _dgSetup = true;
  let h;
  try { h = await getHeaders(); }
  catch (e) { if (_isCtxErr(e)) _killScript(); _dgSetup = false; return; }
  if (!h?.authorization) { _dgSetup = false; return; }

  const idMap = {};
  const lim = 100; let off = 0, total = Infinity, pages = 0;
  while (off < total && pages < 5) {
    if (!_extCtxOk()) { _dgSetup = false; return; }
    let res;
    try { res = await fetch(`${API.conversations}?offset=${off}&limit=${lim}`, { headers: h }); }
    catch (e) { if (_isCtxErr(e)) _killScript(); _dgSetup = false; return; }
    if (!res.ok) { _dgSetup = false; return; }
    let data;
    try { data = await res.json(); }
    catch (e) { if (_isCtxErr(e)) _killScript(); _dgSetup = false; return; }
    total = data.total ?? 0;
    const items = data.items || data.conversations || [];
    if (!items.length) break;
    items.forEach(x => { if (x.id) idMap[x.id] = _bucket(x.update_time || x.create_time); });
    off += lim; pages++;
    if (off < total && pages < 5) {
      if (!_extCtxOk()) { _dgSetup = false; return; }
      try { await sleep(80); }
      catch (e) { if (_isCtxErr(e)) _killScript(); _dgSetup = false; return; }
    }
  }

  if (!_extCtxOk()) { _dgSetup = false; return; }

  if (!document.getElementById('cgpt-dg-css')) {
    const s = document.createElement('style'); s.id = 'cgpt-dg-css';
    s.textContent = `.cgpt-dg-hdr{display:flex;align-items:center;gap:4px;padding:10px 12px 2px;font-size:10.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;opacity:.40;cursor:pointer;user-select:none;background:none;border:none;width:100%;text-align:left;font-family:inherit;color:inherit;box-sizing:border-box}.cgpt-dg-hdr:hover{opacity:.65}.cgpt-dg-arr{font-size:7px;display:inline-block;transition:transform .15s;flex-shrink:0}.cgpt-dg-hdr.cgpt-dg-col .cgpt-dg-arr{transform:rotate(-90deg)}.cgpt-dg-hidden{display:none!important}`;
    document.head.appendChild(s);
  }

  const links = [...queryAll('sidebarLink')];
  if (!links.length) {
    _dgSetup = false;
    setTimeout(() => { if (!_dead && _s.dateGroups && !_dgSetup) setupDateGroups(); }, 1200);
    return;
  }

  const colState = {};
  let lastBkt = null;
  links.forEach(link => {
    const id = extractId(link.getAttribute('href'));
    const bkt = (id && idMap[id]) || 'Older';
    link.dataset.cgptDgBucket = bkt;
    if (bkt !== lastBkt) {
      lastBkt = bkt; colState[bkt] = false;
      const hdr = document.createElement('button');
      hdr.className = 'cgpt-dg-hdr'; hdr.dataset.cgptDgHdr = bkt;
      hdr.innerHTML = `<span class="cgpt-dg-arr">&#9660;</span>${bkt}`;
      hdr.onclick = () => {
        colState[bkt] = !colState[bkt];
        hdr.classList.toggle('cgpt-dg-col', colState[bkt]);
        document.querySelectorAll(`[data-cgpt-dg-bucket="${bkt}"]`)
          .forEach(l => l.classList.toggle('cgpt-dg-hidden', colState[bkt]));
      };
      if (link.parentElement) link.parentElement.insertBefore(hdr, link);
    }
  });
}

function teardownDateGroups() {
  _dgSetup = false;
  document.querySelectorAll('[data-cgpt-dg-hdr]').forEach(el => el.remove());
  document.querySelectorAll('[data-cgpt-dg-bucket]').forEach(el => {
    el.classList.remove('cgpt-dg-hidden');
    delete el.dataset.cgptDgBucket;
  });
  document.getElementById('cgpt-dg-css')?.remove();
}

// ---------------------------------------------------------------------------
// FEATURE 9 — Chat Vault (PIN-protected locked chats)
// ---------------------------------------------------------------------------
function _ensureLockCss() {
  if (document.getElementById('cgpt-lock-css')) return;
  const s = document.createElement('style'); s.id = 'cgpt-lock-css';
  s.textContent = `
    .cgpt-lock-icon{position:absolute;right:34px;top:50%;transform:translateY(-50%);
      display:flex;align-items:center;justify-content:center;
      width:18px;height:18px;border-radius:4px;
      opacity:0;pointer-events:none;
      transition:opacity .12s;z-index:100;color:#f59e0b;}
    .cgpt-lock-icon.cgpt-is-locked{opacity:1 !important;}
    .cgpt-lock-icon.cgpt-is-encrypted{opacity:1 !important;color:#3b82f6 !important;}`;
  document.head.appendChild(s);
}

function _vaultPinModal(mode) {
  return new Promise(resolve => {
    const dark = isDark();
    const overlay = document.createElement('div');
    Object.assign(overlay.style, { position:'fixed', inset:'0', background:'rgba(0,0,0,.65)', zIndex:'1000001', display:'flex', alignItems:'center', justifyContent:'center', fontFamily:'inherit' });
    const box = document.createElement('div');
    Object.assign(box.style, { background: dark ? '#1a1a1e' : '#fff', color: dark ? '#ececec' : '#111', borderRadius:'18px', padding:'32px 28px 24px', width:'min(300px,92vw)', boxShadow:'0 24px 64px rgba(0,0,0,.55)', display:'flex', flexDirection:'column', gap:'16px', textAlign:'center', alignItems:'center' });
    const title = document.createElement('div'); title.style.cssText = 'font-weight:700;font-size:17px;margin-top:4px';
    title.textContent = mode === 'set' ? 'Create Vault PIN' : 'Vault Locked';
    const sub = document.createElement('div'); sub.style.cssText = 'font-size:12px;opacity:.5;margin-top:-8px;line-height:1.5';
    sub.textContent = mode === 'set' ? 'Choose a 4-digit PIN to protect your locked chats' : 'Enter 4-digit PIN to access your locked chats';

    function makeDots(label) {
      const wrap = document.createElement('div'); wrap.style.cssText = 'width:100%';
      if (label) { const l = document.createElement('div'); l.textContent = label; l.style.cssText = 'font-size:11px;opacity:.4;margin-bottom:8px;text-align:left'; wrap.appendChild(l); }
      const row = document.createElement('div'); row.style.cssText = 'display:flex;gap:10px;justify-content:center';
      const inps = [];
      for (let i = 0; i < 4; i++) {
        const inp = document.createElement('input');
        inp.type='password'; inp.maxLength=1; inp.inputMode='numeric'; inp.pattern='[0-9]';
        Object.assign(inp.style, { width:'48px', height:'54px', border: dark ? '1.5px solid rgba(255,255,255,.18)' : '1.5px solid rgba(0,0,0,.18)', borderRadius:'11px', background: dark ? 'rgba(255,255,255,.05)' : 'rgba(0,0,0,.04)', color: dark ? '#fff' : '#111', fontSize:'24px', fontWeight:'700', textAlign:'center', outline:'none', caretColor:'transparent', fontFamily:'inherit', transition:'border-color .15s,box-shadow .15s' });
        inp.addEventListener('focus', () => { inp.style.borderColor='#10a37f'; inp.style.boxShadow='0 0 0 3px rgba(16,163,127,.2)'; });
        inp.addEventListener('blur',  () => { inp.style.borderColor = dark ? 'rgba(255,255,255,.18)' : 'rgba(0,0,0,.18)'; inp.style.boxShadow='none'; });
        inp.addEventListener('input', e => { e.target.value = e.target.value.replace(/\D/g,'').slice(-1); if (e.target.value && i < 3) inps[i+1].focus(); if (inps.every(x => x.value)) setTimeout(() => submitBtn.click(), 60); });
        inp.addEventListener('keydown', e => { if (e.key==='Backspace' && !inp.value && i>0) { inps[i-1].value=''; inps[i-1].focus(); } if (e.key==='Escape') { overlay.remove(); resolve(null); } });
        inps.push(inp); row.appendChild(inp);
      }
      wrap.appendChild(row);
      return { wrap, inps };
    }

    const { wrap: d1, inps: pin1 } = makeDots(mode === 'set' ? 'PIN' : null);
    let pin2 = null, d2 = null;
    if (mode === 'set') { const r = makeDots('Confirm PIN'); d2 = r.wrap; pin2 = r.inps; }

    const errMsg = document.createElement('div'); errMsg.style.cssText = 'color:#ef4444;font-size:12px;min-height:14px;width:100%;text-align:center';
    const submitBtn = document.createElement('button');
    submitBtn.textContent = mode === 'set' ? 'Set PIN' : 'Unlock';
    Object.assign(submitBtn.style, { background:'#10a37f', color:'#fff', border:'none', borderRadius:'11px', padding:'12px', fontSize:'14px', fontWeight:'600', cursor:'pointer', fontFamily:'inherit', width:'100%', transition:'opacity .1s' });
    submitBtn.addEventListener('click', async () => {
      const pin = pin1.map(x=>x.value).join('');
      if (pin.length < 4) { errMsg.textContent='Enter all 4 digits'; return; }
      if (mode === 'set') {
        const conf = pin2.map(x=>x.value).join('');
        if (conf.length < 4) { errMsg.textContent='Confirm your PIN'; return; }
        if (pin !== conf) { errMsg.textContent='PINs do not match'; pin1.forEach(x=>x.value=''); pin2.forEach(x=>x.value=''); pin1[0].focus(); return; }
        overlay.remove(); resolve(pin);
      } else {
        const hash = await hashPin(pin);
        const stored = (await _storeGet(['cgpt_pin_hash'])).cgpt_pin_hash;
        if (hash === stored) { overlay.remove(); resolve(pin); }
        else { errMsg.textContent='Incorrect PIN'; pin1.forEach(x=>x.value=''); pin1[0].focus(); }
      }
    });
    const cancelBtn = document.createElement('button'); cancelBtn.textContent='Cancel';
    Object.assign(cancelBtn.style, { background:'none', color: dark ? 'rgba(255,255,255,.35)' : 'rgba(0,0,0,.35)', border:'none', fontSize:'13px', cursor:'pointer', fontFamily:'inherit' });
    cancelBtn.onclick = () => { overlay.remove(); resolve(null); };
    box.append(title, sub, d1);
    if (d2) box.append(d2);
    box.append(errMsg, submitBtn, cancelBtn);
    overlay.appendChild(box); document.body.appendChild(overlay);
    overlay.addEventListener('click', e => { if (e.target===overlay) { overlay.remove(); resolve(null); } });
    setTimeout(() => pin1[0].focus(), 60);
  });
}

let _vaultHdrRetry = 0;
function _renderVaultHeader() {
  if (!_s.alphaMode) { document.getElementById('cgpt-vault-hdr')?.remove(); return; }
  const count = _lockedIds.size;
  let hdr = document.getElementById('cgpt-vault-hdr');
  const firstLink = queryFirst('sidebarLink');
  const navEl = firstLink?.closest('nav') ?? document.querySelector('nav[aria-label]') ?? document.querySelector('nav');
  if (!navEl) {
    hdr?.remove();
    if (_vaultHdrRetry < 5) { _vaultHdrRetry++; setTimeout(_renderVaultHeader, 600); }
    return;
  }
  _vaultHdrRetry = 0;

  if (!hdr) {
    hdr = document.createElement('button'); hdr.id = 'cgpt-vault-hdr';
    const dark = isDark();
    Object.assign(hdr.style, {
      display:'flex', alignItems:'center', gap:'8px', width:'100%',
      padding:'8px 14px', margin:'0', border:'none',
      borderBottom: dark ? '1px solid rgba(255,255,255,.07)' : '1px solid rgba(0,0,0,.07)',
      background:'none', cursor:'pointer', fontFamily:'inherit',
      color: dark ? '#c9cdd4' : '#4b5563', fontSize:'12px', fontWeight:'600',
      textAlign:'left', boxSizing:'border-box', transition:'background .12s',
      flexShrink:'0'
    });
    hdr.addEventListener('mouseenter', () => hdr.style.background = isDark() ? 'rgba(255,255,255,.06)' : 'rgba(0,0,0,.04)');
    hdr.addEventListener('mouseleave', () => hdr.style.background = 'none');
    hdr.addEventListener('click', _openVault);
    try {
      const asideEl = navEl.querySelector('aside') || navEl.querySelector('[role="complementary"]');
      let refNode = asideEl;
      while (refNode && refNode.parentElement !== navEl) refNode = refNode.parentElement;
      navEl.insertBefore(hdr, refNode ?? null);
    } catch { navEl.appendChild(hdr); }
  }

  const lckSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true" style="flex-shrink:0;opacity:.5"><path d="M18 10h-1V7a5 5 0 0 0-10 0v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-6 7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm3-7H9V7a3 3 0 0 1 6 0v3z"/></svg>`;
  const encCount = _encryptedIds.size;
  const hideCount = count - encCount;
  const detailParts = [];
  if (encCount > 0) detailParts.push(`${encCount} encrypted`);
  if (hideCount > 0) detailParts.push(`${hideCount} hidden`);
  const statusTxt = count === 0
    ? 'select chats to lock them'
    : (_vaultOpen ? 'open — click to lock' : (detailParts.join(' · ') + ' — click to unlock'));
  hdr.innerHTML = `${lckSvg}<span style="flex:1">Hidden Chats${count ? ' · '+count : ''}</span><span style="font-size:10px;opacity:.35;font-weight:400">${statusTxt}</span>`;
}

async function _openVault() {
  if (!_lockedIds.size) return;
  if (_vaultOpen) { _closeVault(); return; }
  const stored = (await _storeGet(['cgpt_pin_hash'])).cgpt_pin_hash;
  if (stored) { const pin = await _vaultPinModal('verify'); if (!pin) return; }
  _vaultOpen = true;
  document.querySelectorAll('[data-cgpt-locked="1"]').forEach(l => l.style.removeProperty('display'));
  _renderVaultHeader();
  clearTimeout(_vaultTimer);
  _vaultTimer = setTimeout(_closeVault, 3 * 60 * 1000);
}

function _closeVault() {
  _vaultOpen = false; clearTimeout(_vaultTimer);
  document.querySelectorAll('[data-cgpt-locked="1"]').forEach(l => l.style.setProperty('display','none','important'));
  _renderVaultHeader();
}

async function setupVault() {
  let data;
  try { data = await _storeGet(['cgpt_locked_ids', 'cgpt_encrypted_ids']); }
  catch (e) { if (_isCtxErr(e)) _killScript(); return; }
  _lockedIds = new Set(data.cgpt_locked_ids || []);
  _encryptedIds = new Set(data.cgpt_encrypted_ids || []);
  _ensureLockCss();
  if (_lockedIds.size) {
    queryAll('sidebarLink').forEach(link => {
      const id = extractId(link.getAttribute('href'));
      if (!id || !_lockedIds.has(id)) return;
      link.dataset.cgptLocked = '1';
      if (_encryptedIds.has(id)) link.dataset.cgptEncrypted = '1';
      if (!_vaultOpen) link.style.setProperty('display','none','important');
    });
  }
  _renderVaultHeader();
}

// ---------------------------------------------------------------------------
// FEATURE 10 — Export (improved, DOM-first)
// ---------------------------------------------------------------------------
function _showExportModal() {
  const dark = isDark();
  const overlay = document.createElement('div');
  Object.assign(overlay.style, { position:'fixed', inset:'0', background:'rgba(0,0,0,.6)', zIndex:'1000001', display:'flex', alignItems:'center', justifyContent:'center', fontFamily:'inherit' });
  const box = document.createElement('div');
  Object.assign(box.style, { background:dark?'#111':'#fff', color:dark?'#f0f0f0':'#111', border:dark?'1px solid rgba(255,255,255,.1)':'1px solid rgba(0,0,0,.1)', borderRadius:'10px', padding:'22px', width:'min(340px,92vw)', boxShadow:'0 16px 48px rgba(0,0,0,.4)', display:'flex', flexDirection:'column', gap:'12px' });
  const ttl = document.createElement('div'); ttl.style.cssText='font-weight:700;font-size:14.5px;letter-spacing:-.01em';
  ttl.textContent = `Export ${_selectedIds.size} conversation${_selectedIds.size>1?'s':''}`;
  const sub = document.createElement('div'); sub.style.cssText='font-size:11.5px;opacity:.4';
  sub.textContent = 'Select a format:';
  const formats = [
    { id:'md',  label:'Markdown (.md)',   desc:'Code blocks, headers, formatting' },
    { id:'txt', label:'Plain Text (.txt)', desc:'Clean transcript, universally readable' },
    { id:'pdf', label:'PDF',               desc:'Whitepaper layout via print dialog' },
    { id:'json',label:'JSON (.json)',      desc:'Structured data for developers' },
    { id:'ctx', label:'Context Package',   desc:'Portable context for other AIs' },
  ];
  let chosen = 'md';
  const fmtWrap = document.createElement('div'); fmtWrap.style.cssText='display:flex;flex-direction:column;gap:5px';
  const selBorder = dark?'#fff':'#000';
  const selBg = dark?'rgba(255,255,255,.06)':'rgba(0,0,0,.04)';
  const defBorder = dark?'rgba(255,255,255,.1)':'rgba(0,0,0,.09)';
  formats.forEach(f => {
    const btn = document.createElement('button'); btn.dataset.fmt = f.id;
    Object.assign(btn.style, { display:'flex', alignItems:'center', gap:'10px', padding:'9px 11px', border:`1.5px solid ${defBorder}`, borderRadius:'7px', background:'none', cursor:'pointer', fontFamily:'inherit', color:dark?'#f0f0f0':'#111', textAlign:'left', transition:'border-color .1s,background .1s' });
    btn.innerHTML = `<span><span style="display:block;font-weight:600;font-size:12.5px">${f.label}</span><span style="display:block;font-size:10.5px;opacity:.4;margin-top:1px">${f.desc}</span></span>`;
    const mark = () => { chosen=f.id; fmtWrap.querySelectorAll('button').forEach(b=>{const a=b.dataset.fmt===f.id; b.style.borderColor=a?selBorder:defBorder; b.style.background=a?selBg:'none';}); };
    btn.addEventListener('click', mark); if (f.id==='md') setTimeout(mark,0);
    fmtWrap.appendChild(btn);
  });
  const prog = document.createElement('div'); prog.style.cssText='font-size:11px;opacity:.4;min-height:14px;text-align:center';
  const expBtn = document.createElement('button'); expBtn.textContent='Export';
  Object.assign(expBtn.style, { background:dark?'#fff':'#000', color:dark?'#000':'#fff', border:'none', borderRadius:'7px', padding:'10px', fontSize:'13px', fontWeight:'600', cursor:'pointer', fontFamily:'inherit', transition:'opacity .1s' });
  expBtn.addEventListener('click', async () => {
    expBtn.disabled=true; expBtn.style.opacity='.35'; expBtn.textContent='Exporting…';
    try { await _runExport(chosen, prog); overlay.remove(); }
    catch(e) { prog.textContent='Error: '+e.message; expBtn.disabled=false; expBtn.style.opacity='1'; expBtn.textContent='Export'; }
  });
  const cancelBtn = document.createElement('button'); cancelBtn.textContent='Cancel';
  Object.assign(cancelBtn.style, { background:'none', color:dark?'rgba(255,255,255,.3)':'rgba(0,0,0,.3)', border:'none', fontSize:'12px', cursor:'pointer', fontFamily:'inherit' });
  cancelBtn.onclick = () => overlay.remove();
  overlay.addEventListener('click', e => { if(e.target===overlay) overlay.remove(); });
  box.append(ttl, sub, fmtWrap, prog, expBtn, cancelBtn);
  overlay.appendChild(box); document.body.appendChild(overlay);
}

async function _runExport(format, progress) {
  if (!_extCtxOk()) throw new Error('Extension reloaded — please refresh the page');

  // Get conversation data — try DOM first, fall back to API
  const convos = [];
  const ids = [..._selectedIds];

  for (let i = 0; i < ids.length; i++) {
    if (!_extCtxOk()) throw new Error('Extension reloaded');
    if (progress) progress.textContent = `Fetching ${i+1} / ${ids.length}…`;

    let convo = null;

    // Try DOM extraction first (always works, no auth needed)
    // For multi-convo export, navigate isn't possible, so use API
    if (ids.length === 1) {
      convo = extractFromDOM();
    }

    // Fall back to API
    if (!convo) {
      let h;
      try { h = await getHeaders(); } catch (e) { if (_isCtxErr(e)) throw new Error('Extension reloaded'); }
      if (!h?.authorization) throw new Error('Auth not captured — send a message in ChatGPT first');
      convo = await extractFromAPI(ids[i], h);
    }

    if (convo) convos.push(convo);
    try { await sleep(120); } catch (e) { if (_isCtxErr(e)) throw new Error('Extension reloaded'); }
  }

  if (!convos.length) throw new Error('No conversations could be fetched');

  const date = new Date().toISOString().slice(0,10);
  const sanitize = t => (t||'chat').replace(/[^\w\s-]/g,'').trim().replace(/\s+/g,'_').slice(0,60)||'chat';
  const base = convos.length===1 ? `${sanitize(convos[0].title)}_${date}` : `chatgpt-export_${date}`;

  if (format==='md')   downloadBlob(toMarkdown(convos), `${base}.md`, 'text/markdown');
  if (format==='txt')  downloadBlob(toPlainText(convos), `${base}.txt`, 'text/plain');
  if (format==='json') downloadBlob(toJSON(convos), `${base}.json`, 'application/json');
  if (format==='ctx')  downloadBlob(toContextPackage(convos[0]), `${base}_context.txt`, 'text/plain');
  if (format==='pdf')  printHtml(toPdfHtml(convos));
}

// ---------------------------------------------------------------------------
// MUTATION OBSERVER — single narrowly-scoped observer
// ---------------------------------------------------------------------------
let _riInject = false;
let _riObserve = false;
let _riBadge = false;
let _riSidebar = false;

function _schedInject() {
  if (_riInject) return; _riInject = true;
  requestAnimationFrame(() => {
    _riInject = false;
    if (!_dead && _s.bulkActions) {
      try { injectCheckboxes(); if (_s.alphaMode) _renderVaultHeader(); } catch (e) { console.error('[CGPT+] injectCheckboxes error:', e); }
    }
  });
}
function _schedObserve() {
  if (_riObserve) return; _riObserve = true;
  requestAnimationFrame(() => { _riObserve = false; if (!_dead && _s.lagFix) observeMessages(); });
}
function _schedBadge() {
  if (_riBadge) return; _riBadge = true;
  requestAnimationFrame(() => {
    _riBadge = false;
    if (!_dead && _s.modelBadge) { try { setupModelBadge(); } catch (e) { console.error('[CGPT+] setupModelBadge error:', e); } }
  });
}
function _schedSidebar() {
  if (_riSidebar) return; _riSidebar = true;
  requestAnimationFrame(() => {
    _riSidebar = false;
    if (!_dead && _s.compactSidebar && !document.getElementById('cgpt-icon-grid')) setupCompactSidebar();
  });
}

const _mutObs = new MutationObserver(mutations => {
  if (_dead) { _mutObs.disconnect(); return; }
  for (const mut of mutations) {
    for (const node of mut.addedNodes) {
      if (node.nodeType !== 1) continue;
      if (!_riInject) {
        const href = node.getAttribute?.('href');
        if (href?.startsWith('/c/')) { _schedInject(); continue; }
      }
      if (!_riObserve) {
        if (node.hasAttribute?.('data-message-author-role')) { _schedObserve(); continue; }
      }
      if (!_riBadge) {
        if ((node.getAttribute?.('aria-label') || '').includes('current model')) { _schedBadge(); continue; }
      }
      if (node.children?.length) {
        if (!_riInject && _s.bulkActions && (nodeMatches(node, 'sidebarLink') || node.classList?.contains('cgpt-bulk-item'))) _schedInject();
        if (!_riObserve && _s.lagFix && node.querySelector('[data-message-author-role]')) _schedObserve();
        if (!_riBadge && _s.modelBadge && nodeMatches(node, 'modelBtn')) _schedBadge();
        if (!_riSidebar && _s.compactSidebar && nodeMatches(node, 'sidebarTools')) _schedSidebar();
      }
    }
    if (!_riBadge) {
      for (const node of mut.removedNodes) {
        if (node.nodeType === 1 && node.id === 'cgpt-model-badge') { _schedBadge(); break; }
      }
    }
  }
});
_mutObs.observe(document.body, { childList: true, subtree: true });

// ---------------------------------------------------------------------------
// SPA NAVIGATION
// ---------------------------------------------------------------------------
function _onNav() {
  _sbBgCache = null;
  _ctxToks = 0; _ctxFiles = 0; _ctxModel = '';
  _limitsProgress = {};
  _lastCtxFetch = 0; _ctxBarRetries = 0;
  _teardownCtxRefreshObserver();
  document.getElementById('cgpt-ctx-bar')?.remove();
  document.getElementById('cgpt-ctx-warn')?.remove();
  document.getElementById('cgpt-ctx-popover')?.remove();
  _cgptGridRetried = false;
  console.log('[CGPT+] Navigation detected');

  // Scan and log current conversation messages
  const chatId = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/)?.[1];
  if (chatId) {
    requestAnimationFrame(() => {
      try { ChatLog.scanAndLog(chatId); } catch {}
    });
  }

  requestAnimationFrame(() => {
    if (_s.compactSidebar) { try { setupCompactSidebar(); } catch (e) { console.error('[CGPT+] _onNav compactSidebar:', e); } }
    if (_s.dateGroups) { teardownDateGroups(); setTimeout(setupDateGroups, 600); }
    requestAnimationFrame(() => {
      if (_s.modelBadge) { try { setupModelBadge(true); } catch (e) { console.error('[CGPT+] _onNav modelBadge:', e); } }
      if (_s.contextBar || _s.contextWarning) {
        if (_s.contextBar) _getOrCreateCtxBar();
        if (chatId) { _fetchCtxData(chatId); _setupCtxRefreshObserver(); }
        else { _teardownCtxRefreshObserver(); _renderCtxBar(); }
      }
      if (_s.bulkActions) {
        try { injectCheckboxes(); if (_s.alphaMode) setupVault(); } catch (e) { console.error('[CGPT+] _onNav bulkActions:', e); }
      }
    });
  });
}

const _origPush = history.pushState.bind(history);
const _origReplace = history.replaceState.bind(history);
history.pushState = function (...a) { _origPush(...a); _onNav(); };
history.replaceState = function (...a) {
  _origReplace(...a);
  if (_s.contextBar || _s.contextWarning) {
    const id = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/)?.[1];
    if (id) _fetchCtxData(id); else { _ctxToks = 0; _renderCtxBar(); }
  }
};
window.addEventListener('popstate', _onNav, { passive: true });

// ---------------------------------------------------------------------------
// WATCHDOG
// ---------------------------------------------------------------------------
function _startWatchdog() {
  if (_watchdogTimer) return;
  _watchdogTimer = setInterval(() => {
    if (_dead) { clearInterval(_watchdogTimer); _watchdogTimer = 0; return; }
    const chatId = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/)?.[1];
    if (!chatId) return;
    if (_s.modelBadge) { const btn = queryFirst('modelBtn'); if (btn) _readModel(btn); }
    if ((_s.contextBar || _s.contextWarning) && Date.now() - _lastCtxFetch > 7000) {
      _lastCtxFetch = Date.now();
      _fetchCtxData(chatId);
    }
  }, 8000);
}

// ---------------------------------------------------------------------------
// SETTINGS
// ---------------------------------------------------------------------------
function _apply(key) {
  switch (key) {
    case 'lagFix':
      if (_s.lagFix) { setupVirtualization(); observeMessages(); }
      else teardownVirtualization();
      break;
    case 'alphaMode':
      if (_s.alphaMode) {
        if (_s.bulkActions) { _ensureLockCss(); _renderVaultHeader(); }
        _renderActionBar();
      } else {
        document.getElementById('cgpt-vault-hdr')?.remove();
        document.querySelectorAll('.cgpt-lock-icon').forEach(el => el.remove());
        _renderActionBar();
      }
      break;
    case 'bulkActions':
      if (_s.bulkActions) { injectCheckboxes(); if (_s.alphaMode) _renderVaultHeader(); break; }
      document.querySelectorAll('.cgpt-cb').forEach(cb => cb.remove());
      document.querySelectorAll('.cgpt-bulk-item').forEach(link => {
        link.style.removeProperty('position'); link.style.removeProperty('overflow'); link.style.removeProperty('padding-left');
        link.classList.remove('cgpt-bulk-item');
        delete link.dataset.cgptItem; delete link.dataset.cgptId; delete link.dataset.cgptIndex;
      });
      document.getElementById('cgpt-action-bar')?.remove();
      document.getElementById('cgpt-cb-css')?.remove();
      _selectedIds.clear(); _lastCb = null;
      break;
    case 'compactSidebar':
      if (_s.compactSidebar) { setupCompactSidebar(); break; }
      document.getElementById('cgpt-icon-grid')?.remove();
      document.getElementById('cgpt-compact-css')?.remove();
      document.querySelectorAll('[data-cgpt-grid-hidden]').forEach(el => { el.style.removeProperty('display'); delete el.dataset.cgptGridHidden; });
      document.querySelectorAll('[data-cgpt-container-hidden]').forEach(el => { el.style.removeProperty('display'); delete el.dataset.cgptContainerHidden; });
      _cgptGridRetried = false;
      break;
    case 'modelBadge':
      if (_s.modelBadge) { setupModelBadge(true); break; }
      document.getElementById('cgpt-model-badge')?.remove();
      document.getElementById('cgpt-ctx-bar')?.remove();
      _bannerObs?.disconnect(); _modelBtnObs?.disconnect();
      break;
    case 'contextBar':
    case 'contextWarning':
      if (_s.contextBar || _s.contextWarning) setupContextBar();
      else teardownContextBar();
      break;
    case 'dateGroups':
      if (_s.dateGroups) setupDateGroups(); else teardownDateGroups();
      break;
  }
}

try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (_dead || area !== 'sync') return;
    Object.keys(changes).forEach(k => { if (k in _s) { _s[k] = changes[k].newValue; _apply(k); } });
  });
  chrome.runtime.onMessage.addListener(msg => {
    if (_dead || msg?.type !== 'CGPT_SETTINGS_UPDATE') return;
    const inc = msg.settings || {};
    Object.keys(DEFAULT_SETTINGS).forEach(k => {
      if (k in inc && _s[k] !== inc[k]) { _s[k] = inc[k]; _apply(k); }
    });
  });
} catch (e) { /* extension context already invalid */ }

// Global error absorbers
window.addEventListener('unhandledrejection', ev => {
  if (_isCtxErr(ev.reason)) { ev.preventDefault(); _killScript(); }
});
window.addEventListener('error', ev => {
  const src = ev.error || ev.message || '';
  if (_isCtxErr(src)) { ev.preventDefault(); _killScript(); }
});

document.addEventListener('visibilitychange', () => {
  if (_dead || document.hidden) return;
  const chatId = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/)?.[1];
  if (!chatId) return;
  if (_s.modelBadge) { const btn = queryFirst('modelBtn'); if (btn) _readModel(btn); }
  if (_s.contextBar || _s.contextWarning) {
    _lastCtxFetch = Date.now();
    _fetchCtxData(chatId);
  }
}, { passive: true });

// ---------------------------------------------------------------------------
// BOOT
// ---------------------------------------------------------------------------
setTimeout(() => {
  _syncGet(DEFAULT_SETTINGS).then(stored => {
    if (!_extCtxOk()) return;
    _s = { ...DEFAULT_SETTINGS, ...stored };
    console.log('[CGPT+] Settings loaded:', _s);

    if (_s.lagFix)     { setupVirtualization(); console.log('[CGPT+] Virtualization enabled'); }
    if (_s.modelBadge) { setupModelBadge(); console.log('[CGPT+] Model badge initialized'); }
    if (_s.contextBar || _s.contextWarning) { setupContextBar(); console.log('[CGPT+] Context bar initialized'); }

    _idle(() => {
      if (_s.bulkActions) {
        try {
          injectCheckboxes();
          console.log('[CGPT+] Checkboxes injected');
          if (_s.alphaMode) setupVault();
        } catch (e) { console.error('[CGPT+] Checkbox injection error:', e); }
      }
      if (_s.compactSidebar) {
        try { setupCompactSidebar(); console.log('[CGPT+] Compact sidebar initialized'); }
        catch (e) { console.error('[CGPT+] Compact sidebar error:', e); }
      }
      if (_s.dateGroups) {
        try { setupDateGroups(); console.log('[CGPT+] Date groups initialized'); }
        catch (e) { console.error('[CGPT+] Date groups error:', e); }
      }
    });
    _startWatchdog();
    console.log('[CGPT+] v3.6.0 ready');

    // Re-check after 3 seconds
    setTimeout(() => {
      const cbCount = document.querySelectorAll('.cgpt-cb').length;
      const gridExists = !!document.getElementById('cgpt-icon-grid');
      console.log(`[CGPT+] Re-check: ${cbCount} checkboxes, icon-grid: ${gridExists}`);
      if (_s.bulkActions && cbCount === 0 && document.querySelectorAll('a[href^="/c/"]').length > 0) {
        console.log('[CGPT+] No checkboxes found, forcing re-injection...');
        try { injectCheckboxes(); } catch (e) { console.error('[CGPT+] Force re-inject failed:', e); }
      }
      if (_s.compactSidebar && !gridExists && (document.querySelector('a[href="/images"]') || document.querySelector('a[href="/apps"]'))) {
        console.log('[CGPT+] Icon grid not found, forcing setup...');
        try { setupCompactSidebar(); } catch (e) { console.error('[CGPT+] Force setup failed:', e); }
      }
    }, 3000);
  });
}, 150);
// Namespace shim for the former `import * as ChatLog` (see chatlog.js).
const ChatLog = { scanAndLog };

})();
