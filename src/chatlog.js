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
  const prose = el.querySelector('.markdown, [class*="prose"], [class*="markdown"], [data-submit-message-animation-target], [data-message-content]') ||
                el;
  const source = prose || el;
  return (source.innerText || source.textContent || '').trim();
}

/**
 * Process a single message element. Returns a log entry or null.
 */
function _processMessage(el, chatId) {
  const role = el.getAttribute('data-message-author-role') || el.getAttribute('data-message-role');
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
export function getLog(chatId) {
  const log = _loadLog();
  return log[chatId] || [];
}

/**
 * Get all logged conversations (metadata only).
 */
export function getAllConversations() {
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
export function scanAndLog(chatId) {
  if (!chatId) return;
  const log = _loadLog();
  if (!log[chatId]) log[chatId] = [];

  const existingMap = new Map();
  log[chatId].forEach(m => existingMap.set(m.id, m));

  const msgEls = document.querySelectorAll('[data-message-author-role="user"], [data-message-author-role="assistant"], [data-message-role="user"], [data-message-role="assistant"]');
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
export function clearLog(chatId) {
  const log = _loadLog();
  delete log[chatId];
  _logDirty = true;
  _scheduleSave();
}

/**
 * Export log as a structured format suitable for export.
 */
export function exportLog(chatId) {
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
export function clearAllLogs() {
  _logCache = {};
  _logDirty = true;
  try { localStorage.removeItem(STORAGE_KEY); } catch {}
}
