// ===========================================================================
// ChatGPT Enhanced - Content Script Entry Point
// ===========================================================================
// Modular architecture:
//   src/compat/selectors.js  — centralized DOM selector strategies
//   src/crypto.js            — AES-GCM-256 encryption via Web Crypto API
//   src/chatlog.js           — incremental DOM-based message logging
//   src/export.js            — export in MD/TXT/JSON/PDF + context package
//   src/content.js           — this file: orchestrator + feature implementations
// ===========================================================================

import { queryAll, extractId, findSidebarRoot } from './compat/selectors.js';
import { encrypt, decrypt, isEncrypted, b64Decode, hashPin } from './crypto.js';
import { conversationId } from './context-data.js';
import { renderInspector, positionInspector, closeInspectorDetails, conversationDates } from './inspector.js';
import { DEFAULT_SETTINGS, loadSettings } from './settings.js';
import { scanAndLog, clearLog, exportLog } from './chatlog.js';
import {
  extractFromDOM,
  toMarkdown, toPlainText, toJSON, toContextPackage, toPdfHtml,
  downloadBlob, printHtml,
} from './export.js';

// ---------------------------------------------------------------------------
// SETTINGS
// ---------------------------------------------------------------------------
let _s = { ...DEFAULT_SETTINGS };

// ---------------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------------
function isDark() {
  return document.documentElement.classList.contains('dark');
}

function _chatIdFromPath() {
  return conversationId(location.pathname);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Extension context safety
let _dead = false;
let _uiReady = false;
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

async function _storeGet(keys) {
  if (!_extCtxOk()) return {};
  return chrome.storage.local.get(keys);
}

async function _storeSet(values) {
  if (!_extCtxOk()) throw new Error('Extension context invalidated');
  await chrome.storage.local.set(values);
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
  const observer = _msgObs;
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
    if (!observer || observer !== _msgObs) return;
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
  document.querySelectorAll('[data-cgpt-v], [data-cgpt-v-obs]').forEach(el => {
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
let _vaultPassphrase = '';
let _vaultRecords = new Map();
let _vaultLoadPromise = null;
let _vaultSavePromise = Promise.resolve();
let _vaultDecryptObserver = null;
let _vaultScanTimer = 0;
const VAULT_TRANSCRIPT_KEY = 'cgpt_vault_transcripts_v1';
const ID_ALIAS_KEY = 'cgpt_id_aliases';
const PENDING_ID_KEY = 'cgpt_pending_conversation';
let _idAliases = new Map();
let _idAliasesLoadPromise = null;

function _loadIdAliases() {
  if (_idAliasesLoadPromise) return _idAliasesLoadPromise;
  _idAliasesLoadPromise = _storeGet([ID_ALIAS_KEY]).then(data => {
    _idAliases = new Map(Object.entries(data[ID_ALIAS_KEY] || {}));
    return _idAliases;
  });
  return _idAliasesLoadPromise;
}

function _resolveChatId(id) {
  let current = id;
  const seen = new Set();
  while (current && _idAliases.has(current) && !seen.has(current)) {
    seen.add(current);
    current = _idAliases.get(current);
  }
  return current;
}

function _rememberPendingId() {
  const id = _chatIdFromPath();
  if (!id?.startsWith('WEB:')) return;
  const link = [...queryAll('sidebarLink', _getHistoryNav() ?? document)]
    .find(el => extractId(el.getAttribute('href')) === id);
  const title = (link?.innerText || document.title || '').trim().slice(0, 160);
  _storeSet({ [PENDING_ID_KEY]: { id, title, at: Date.now() } }).catch(() => {});
}

function _reconcilePendingId() {
  const currentId = _chatIdFromPath();
  if (!currentId || currentId.startsWith('WEB:')) {
    _rememberPendingId();
    return;
  }
  _storeGet([PENDING_ID_KEY]).then(data => {
    const pending = data[PENDING_ID_KEY];
    if (!pending?.id || pending.id === currentId || _resolveChatId(pending.id) === currentId || Date.now() - (pending.at || 0) > 300000) return;
    const normalize = value => (value || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const pendingTitle = normalize(pending.title);
    const expected = (!pendingTitle || pendingTitle === 'chatgpt' || pendingTitle.startsWith('chatgpt ')) ? normalize(document.title) : pendingTitle;
    const candidates = [...document.querySelectorAll('a[href^="/c/"],a[href^="/uc/"]')]
      .map(link => ({ id: extractId(link.getAttribute('href')), text: normalize(link.innerText) }))
      .filter(item => item.id);
    const match = candidates.find(item => item.id === currentId && (!expected || item.text === expected || item.text.includes(expected) || expected.includes(item.text)));
    if (!match) return;
    _migrateChatId(pending.id, currentId);
    return _storeSet({ [PENDING_ID_KEY]: null });
  }).catch(() => {});
}

function _migrateChatId(oldId, newId) {
  if (!oldId || !newId || oldId === newId) return;
  _idAliases.set(oldId, newId);
  for (const set of [_selectedIds, _lockedIds, _encryptedIds]) {
    if (set.delete(oldId)) set.add(newId);
  }
  if (_vaultRecords.has(oldId)) {
    if (!_vaultRecords.has(newId)) _vaultRecords.set(newId, _vaultRecords.get(oldId));
    _vaultRecords.delete(oldId);
  }
  _storeGet(['cgpt_locked_ids', 'cgpt_encrypted_ids', VAULT_TRANSCRIPT_KEY, ID_ALIAS_KEY]).then(async data => {
    const aliases = { ...(data[ID_ALIAS_KEY] || {}), [oldId]: newId };
    const locked = new Set(data.cgpt_locked_ids || []);
    const encrypted = new Set(data.cgpt_encrypted_ids || []);
    if (locked.delete(oldId)) locked.add(newId);
    if (encrypted.delete(oldId)) encrypted.add(newId);
    const records = data[VAULT_TRANSCRIPT_KEY] || {};
    if (records[oldId]) {
      if (!records[newId]) records[newId] = records[oldId];
      delete records[oldId];
    }
    await _storeSet({ cgpt_locked_ids: [...locked], cgpt_encrypted_ids: [...encrypted], [ID_ALIAS_KEY]: aliases, [VAULT_TRANSCRIPT_KEY]: records });
  }).catch(() => {});
}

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
      .cgpt-bulk-item:hover .cgpt-cb,.cgpt-cb:focus-visible{opacity:1 !important;pointer-events:auto !important;}
      .cgpt-cb:focus-visible{outline:2px solid #59a9f9;outline-offset:2px;}
      .dark .cgpt-cb{background:#1e1e22;border-color:rgba(255,255,255,.28);}
      .cgpt-cb:checked{background:transparent;border-color:rgba(0,0,0,.7);opacity:1 !important;pointer-events:auto !important;}
      .dark .cgpt-cb:checked{background:transparent;border-color:rgba(255,255,255,.7);}
      .cgpt-cb:checked::after{content:'';display:block;width:5px;height:9px;
        border:2.5px solid #000;border-top:none;border-left:none;
        transform:rotate(45deg);position:absolute;top:0px;left:4px;}
      .dark .cgpt-cb:checked::after{border-color:#fff;}`;
    document.head.appendChild(s);
  }

  const links = queryAll('sidebarLink', _getHistoryNav() ?? document);
  if (!links.length) return;
  links.forEach((link, idx) => {
    const rawChatId = extractId(link.getAttribute('href'));
    if (!rawChatId) return;
    const chatId = _resolveChatId(rawChatId) || rawChatId;
    const previousId = link.dataset.cgptId;
    if (link.dataset.cgptItem && previousId === chatId) {
      const checkbox = link.querySelector('.cgpt-cb');
      if (checkbox) checkbox.dataset.index = idx;
      return;
    }
    _trackPathAlias(previousId, chatId);
    if (link.dataset.cgptItem) {
      link.dataset.cgptId = chatId;
      const existingCb = link.querySelector('.cgpt-cb');
      if (existingCb) {
        existingCb.dataset.chatId = chatId;
        existingCb.dataset.index = idx;
        existingCb.checked = _selectedIds.has(chatId);
      }
      const existingIcon = link.querySelector('.cgpt-lock-icon');
      if (existingIcon) {
        existingIcon.classList.toggle('cgpt-is-locked', _lockedIds.has(chatId));
        existingIcon.classList.toggle('cgpt-is-encrypted', _encryptedIds.has(chatId));
        existingIcon.title = _encryptedIds.has(chatId) ? 'Encrypted' : (_lockedIds.has(chatId) ? 'Hidden' : '');
      }
      link.style.setProperty('display', _s.alphaMode && _lockedIds.has(chatId) && !_vaultOpen ? 'none' : '', 'important');
      return;
    }

    link.dataset.cgptItem = '1';
    link.dataset.cgptId = chatId;
    link.dataset.cgptIndex = idx;
    link.classList.add('cgpt-bulk-item');
    link.style.setProperty('position', 'relative', 'important');
    link.style.setProperty('overflow', 'visible', 'important');

    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.className = 'cgpt-cb';
    cb.setAttribute('aria-label', 'Select chat');
    cb.dataset.chatId = chatId; cb.dataset.index = idx;
    cb.checked = _selectedIds.has(chatId);

    let shiftSelection = false;
    cb.addEventListener('click', e => { e.stopPropagation(); shiftSelection = e.shiftKey; });
    cb.addEventListener('change', e => {
      e.stopPropagation();
      const currentChatId = cb.dataset.chatId || chatId;
      if (shiftSelection && _lastCb?.isConnected && _lastCb !== cb) {
        const lo = Math.min(+_lastCb.dataset.index, +cb.dataset.index);
        const hi = Math.max(+_lastCb.dataset.index, +cb.dataset.index);
        const st = _lastCb.checked;
        document.querySelectorAll('.cgpt-cb').forEach(o => {
          const i = +o.dataset.index;
          if (i >= lo && i <= hi) {
            o.checked = st;
            o.closest('.cgpt-bulk-item')?.style.setProperty('padding-left', st ? '28px' : '', 'important');
            st ? _selectedIds.add(o.dataset.chatId) : _selectedIds.delete(o.dataset.chatId);
          }
        });
      } else {
        cb.checked ? _selectedIds.add(currentChatId) : _selectedIds.delete(currentChatId);
      }
      link.style.setProperty('padding-left', cb.checked ? '28px' : '', 'important');
      _lastCb = cb;
      _renderActionBar();
    });
    link.insertBefore(cb, link.firstChild);

    if (_s.alphaMode && _lockedIds.has(chatId)) {
      link.dataset.cgptLocked = '1';
      if (_encryptedIds.has(chatId)) link.dataset.cgptEncrypted = '1';
      if (!_vaultOpen) link.style.setProperty('display', 'none', 'important');
    }
    if (_s.alphaMode) {
      _ensureLockCss();
      const lkBtn = document.createElement('span'); lkBtn.className = 'cgpt-lock-icon';
      lkBtn.title = _encryptedIds.has(chatId) ? 'Encrypted' : (_lockedIds.has(chatId) ? 'Hidden' : '');
      lkBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M18 10h-1V7a5 5 0 0 0-10 0v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-6 7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm3-7H9V7a3 3 0 0 1 6 0v3z"/></svg>`;
      if (_lockedIds.has(chatId)) lkBtn.classList.add('cgpt-is-locked');
      if (_encryptedIds.has(chatId)) lkBtn.classList.add('cgpt-is-encrypted');
      link.appendChild(lkBtn);
    }
  });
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
    Object.assign(btnRow.style, { display:'flex', gap:'5px', flexWrap:'wrap' });
    const lockBtn = _mkBtn('Lock', () => _bulkLock().catch(error => console.error('[Modus] Vault update failed:', error.message)));
    lockBtn.id = 'cgpt-lock-btn';
    btnRow.append(
      _mkBtn('All shown', () => _selectAll()),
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
  const count = document.getElementById('cgpt-count');
  if (!_bulkRunning) count.textContent = `${_selectedIds.size} selected`;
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
  b.type = 'button'; b.textContent = label; b.className = 'cgpt-ab-btn'; b.dataset.danger = danger ? '1' : '0';
  Object.assign(b.style, { border:'none', borderRadius:'7px', padding:'5px 6px', fontSize:'12px', fontWeight:'500', cursor:'pointer', flexShrink:'0', fontFamily:'inherit', transition:'opacity .1s' });
  b.addEventListener('click', e => { e.stopPropagation(); e.preventDefault(); fn(); });
  b.addEventListener('mouseenter', () => b.style.opacity = '.75', { passive: true });
  b.addEventListener('mouseleave', () => b.style.opacity = '1', { passive: true });
  return b;
}

// Bulk actions use the native controls for chats already visible in the sidebar.
let _bulkRunning = false;

function _selectAll() {
  document.querySelectorAll('.cgpt-cb').forEach(cb => {
    if (!cb.getClientRects().length) return;
    cb.checked = true;
    _selectedIds.add(cb.dataset.chatId);
    cb.closest('.cgpt-bulk-item')?.style.setProperty('padding-left', '28px', 'important');
  });
  _renderActionBar();
}

function _deselectAll() {
  _selectedIds.clear();
  _lastCb = null;
  document.querySelectorAll('.cgpt-cb').forEach(cb => {
    cb.checked = false;
    cb.closest('.cgpt-bulk-item')?.style.removeProperty('padding-left');
  });
  _renderActionBar();
}

function _nativeControl(root, selector, label) {
  return [...root.querySelectorAll(selector)].find(element => {
    const name = element.getAttribute('aria-label') || element.textContent;
    return name?.trim().toLowerCase() === label && element.getClientRects().length;
  });
}

async function _waitForControl(find, timeout = 2500) {
  const until = Date.now() + timeout;
  while (_extCtxOk() && Date.now() < until) {
    const result = find();
    if (result) return result;
    await sleep(50);
  }
  return null;
}

function _findChatActions(link) {
  for (let row = link; row && (row === link || row.querySelectorAll('a[data-cgpt-id]').length === 1); row = row.parentElement) {
    const trigger = row.querySelector('button[aria-label="Chat actions"], button[data-testid="history-item-options"], button[data-testid*="conversation-options"]');
    if (trigger) return trigger;
  }
  return null;
}

async function _applyNativeAction(link, action) {
  const trigger = _findChatActions(link);
  if (!trigger || !trigger.getClientRects().length || trigger.getAttribute('aria-expanded') === 'true') return false;
  const id = trigger.getAttribute('aria-controls') || trigger.id.replace(/-trigger$/, '-items');
  const menuAction = () => {
    const menu = id ? document.getElementById(id) : null;
    const root = menu || (trigger.getAttribute('aria-expanded') === 'true'
      ? document.querySelector('[role="menu"][aria-label="Chat actions"]') : null);
    if (!root) return null;
    return _nativeControl(root, '[role="menuitem"], button, a', action);
  };
  if (menuAction()) return false;
  trigger.click();
  if (!menuAction() && trigger.getAttribute('aria-expanded') !== 'true') {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }
  const item = await _waitForControl(menuAction);
  if (!item) return false;
  item.click();
  if (action === 'delete') {
    const confirm = await _waitForControl(() =>
      _nativeControl(document, '[role="dialog"] button, [role="alertdialog"] button, dialog[open] button', 'delete'));
    if (!confirm) return false;
    confirm.click();
  }
  return Boolean(await _waitForControl(() => !link.isConnected, 4000));
}

async function _bulkAction(action) {
  if (!_selectedIds.size || !_extCtxOk() || _bulkRunning) return;
  _bulkRunning = true;
  const ids = [..._selectedIds];
  try {
    if (action === 'delete') {
      const ok = await _modal({
        title: `Delete ${ids.length} conversation${ids.length === 1 ? '' : 's'}?`,
        message: 'ChatGPT permanently deletes these conversations.',
        buttons: [{ label: 'Cancel', value: false }, { label: 'Delete', danger: true, value: true }],
      });
      if (!ok) return;
    }
    let done = 0;
    for (const [index, id] of ids.entries()) {
      const count = document.getElementById('cgpt-count');
      if (count) count.textContent = `${action === 'delete' ? 'Deleting' : 'Archiving'} ${index + 1}/${ids.length}…`;
      const link = _findChatLink(id);
      if (!link || !await _applyNativeAction(link, action)) break;
      _selectedIds.delete(id);
      done++;
    }
    if (done < ids.length) {
      await _modal({
        title: `${done} of ${ids.length} chats ${action === 'delete' ? 'deleted' : 'archived'}`,
        message: 'Check the remaining chats in the sidebar before trying again.',
        buttons: [{ label: 'Close', value: true }],
      });
    }
  } finally {
    _bulkRunning = false;
    _renderActionBar();
  }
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
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', title);
    box.setAttribute('aria-modal', 'true');
    Object.assign(box.style, { background: dark ? '#2a2a2a' : '#fff', color: dark ? '#ececec' : '#111', borderRadius:'14px', padding:'24px 28px 20px', width:'min(380px,90vw)', boxShadow:'0 16px 48px rgba(0,0,0,.45)', display:'flex', flexDirection:'column', gap:'12px' });
    const t = document.createElement('div'); t.textContent = title; Object.assign(t.style, { fontWeight:'700', fontSize:'16px' });
    const m = document.createElement('div'); m.textContent = message; Object.assign(m.style, { fontSize:'14px', opacity:'.7', marginBottom:'4px' });
    const row = document.createElement('div'); Object.assign(row.style, { display:'flex', gap:'8px', justifyContent:'flex-end' });
    const previousFocus = document.activeElement;
    const close = value => {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      previousFocus?.focus();
      resolve(value);
    };
    const onKey = event => {
      if (event.key === 'Escape') close(null);
    };
    buttons.forEach(({ label, value, danger }) => {
      const b = document.createElement('button'); b.textContent = label;
      Object.assign(b.style, { background: danger ? '#c0392b' : (dark ? '#3a3b45' : '#f0f0f0'), color: danger ? '#fff' : (dark ? '#ececec' : '#111'), border:'none', borderRadius:'8px', padding:'8px 18px', fontSize:'14px', fontWeight:'600', cursor:'pointer', fontFamily:'inherit' });
      b.onclick = () => close(value);
      row.appendChild(b);
    });
    overlay.addEventListener('click', e => { if (e.target === overlay) close(null); });
    document.addEventListener('keydown', onKey);
    box.append(t, m, row); overlay.appendChild(box); document.body.appendChild(overlay);
    setTimeout(() => row.firstElementChild?.focus(), 10);
  });
}

// ---------------------------------------------------------------------------
// FEATURE 3 — Compact Sidebar
// ---------------------------------------------------------------------------
const compactItems = new Set(['images', 'plugins', 'apps', 'codex', 'deep_research', 'library', 'scheduled']);
let compactSources = [];

function _getHistoryNav() {
  return document.querySelector('[aria-label="Chat history"]') || findSidebarRoot();
}

function _findNewChatElement(nav = _getHistoryNav()) {
  return [...(nav?.querySelectorAll('a, button') || [])].find(element =>
    element.matches('[data-testid="create-new-chat-button"], [data-octane-navigation-item="new_chat"]') ||
    (element.getAttribute('aria-label') || element.textContent).trim().toLowerCase() === 'new chat');
}

function _sidebarRow(element) {
  return element.closest('li') || element;
}

function _clearCompactSidebar() {
  document.getElementById('cgpt-icon-grid')?.remove();
  compactSources.forEach(({ row }) => delete row.dataset.cgptGridHidden);
  compactSources = [];
}

function setupCompactSidebar() {
  const nav = _getHistoryNav();
  if (!nav) return;
  const sources = [];
  const seen = new Set();
  for (const native of nav.querySelectorAll('a, button')) {
    if (native.closest('#cgpt-icon-grid') || (native.hasAttribute('aria-haspopup') && native.getAttribute('aria-haspopup') !== 'false')) continue;
    const href = native.getAttribute('href') || '';
    const label = (native.getAttribute('aria-label') || native.textContent).trim();
    const name = native.getAttribute('data-octane-navigation-item') || href.match(/^\/([a-z_]+)(?:[/?#]|$)/)?.[1] || label.toLowerCase();
    if (!compactItems.has(name) || seen.has(name)) continue;
    const row = _sidebarRow(native);
    if (row !== native && row.querySelectorAll('a, button').length !== 1) continue;
    if (!native.getClientRects().length && row.dataset.cgptGridHidden !== '1') continue;
    seen.add(name);
    sources.push({ native, row, label: label || name.replaceAll('_', ' ') });
  }

  const grid = document.getElementById('cgpt-icon-grid');
  if (grid?.isConnected && sources.length === compactSources.length &&
      sources.every(({ native }, index) => native === compactSources[index].native)) return;
  _clearCompactSidebar();
  const first = sources[0]?.row;
  if (!first) return;

  // Keep the control in the sidebar's scroll flow. If the source is a list
  // item, the replacement belongs in that same list.
  const group = document.createElement(first.matches('li') ? 'li' : 'div');
  group.id = 'cgpt-icon-grid';
  group.setAttribute('aria-label', 'ChatGPT shortcuts');
  for (const { native, label } of sources) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cgpt-grid-btn';
    button.setAttribute('aria-label', label);
    button.title = label;
    const icon = native.querySelector('svg, img');
    if (icon) {
      const copy = icon.cloneNode(true);
      copy.removeAttribute('id');
      copy.setAttribute('aria-hidden', 'true');
      button.append(copy);
    } else button.textContent = label[0]?.toUpperCase();
    button.addEventListener('click', () => { if (native.isConnected) native.click(); });
    group.append(button);
  }
  first.before(group);
  for (const { row } of sources) row.dataset.cgptGridHidden = '1';
  compactSources = sources;
}

// ---------------------------------------------------------------------------
// FEATURE 8 — Date Groups
// ---------------------------------------------------------------------------
let dateGroupsScheduled = false;
const collapsedDates = new Set();

function _bucket(value) {
  const created = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  if (Number.isNaN(created.getTime())) return null;
  const today = new Date();
  const start = offset => new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
  if (created >= start(0)) return 'Today';
  if (created >= start(1)) return 'Yesterday';
  if (created >= start(6)) return 'Last 7 days';
  if (created >= start(29)) return 'Last 30 days';
  return 'Older';
}

function _scheduleDateGroups() {
  if (dateGroupsScheduled) return;
  dateGroupsScheduled = true;
  requestAnimationFrame(() => {
    dateGroupsScheduled = false;
    if (_s.dateGroups && _extCtxOk()) setupDateGroups();
  });
}

function setupDateGroups() {
  const nav = _getHistoryNav();
  if (!nav) return;
  const groups = new Map();
  for (const link of queryAll('sidebarLink', nav)) {
    const date = conversationDates.get(extractId(link.getAttribute('href')));
    const bucket = date ? _bucket(date.time) : null;
    const row = link.parentElement?.querySelector('[aria-label="Chat actions"]') ? link.parentElement : _sidebarRow(link);
    row.classList.toggle('cgpt-dg-hidden', Boolean(bucket && collapsedDates.has(bucket)));
    if (!bucket) continue;
    if (!groups.has(bucket)) groups.set(bucket, row);
  }

  for (const heading of nav.querySelectorAll('[data-cgpt-dg-hdr]')) {
    if (heading.nextElementSibling === groups.get(heading.dataset.cgptDgHdr)) groups.delete(heading.dataset.cgptDgHdr);
    else heading.remove();
  }
  for (const [bucket, row] of groups) {
    const heading = document.createElement(row.matches('li') ? 'li' : 'div');
    heading.dataset.cgptDgHdr = bucket;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cgpt-dg-hdr';
    button.textContent = bucket;
    button.setAttribute('aria-expanded', String(!collapsedDates.has(bucket)));
    button.onclick = () => {
      if (!collapsedDates.delete(bucket)) collapsedDates.add(bucket);
      button.setAttribute('aria-expanded', String(!collapsedDates.has(bucket)));
      setupDateGroups();
    };
    heading.append(button);
    row.before(heading);
  }
}

function teardownDateGroups() {
  collapsedDates.clear();
  document.querySelectorAll('[data-cgpt-dg-hdr]').forEach(el => el.remove());
  document.querySelectorAll('.cgpt-dg-hidden').forEach(el => el.classList.remove('cgpt-dg-hidden'));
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

function _findChatLink(id) {
  const resolved = _resolveChatId(id) || id;
  return [...document.querySelectorAll('a[data-cgpt-id]')].find(link => link.dataset.cgptId === resolved || link.dataset.cgptId === id) || null;
}

function _ensureLockIcon(link, id) {
  let icon = link.querySelector('.cgpt-lock-icon');
  if (!icon) {
    icon = document.createElement('span');
    icon.className = 'cgpt-lock-icon';
    icon.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M18 10h-1V7a5 5 0 0 0-10 0v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-6 7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"/></svg>`;
    link.appendChild(icon);
  }
  icon.classList.toggle('cgpt-is-locked', _lockedIds.has(id));
  icon.classList.toggle('cgpt-is-encrypted', _encryptedIds.has(id));
  icon.title = _encryptedIds.has(id) ? 'Encrypted' : (_lockedIds.has(id) ? 'Hidden' : '');
  return icon;
}

function _vaultMessageId(el, role, text) {
  const explicit = el?.getAttribute('data-message-id') || el?.getAttribute('id') || '';
  if (explicit) return `${role}:${explicit}`;
  let hash = 2166136261;
  for (const char of text) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `${role}:h${(hash >>> 0).toString(16)}`;
}

function _vaultMessageText(el) {
  const prose = el?.querySelector('.markdown, [class*="prose"], [class*="markdown"], [data-message-content]') || el;
  return (prose?.innerText || prose?.textContent || '').trim();
}

async function _loadVaultRecords() {
  if (_vaultLoadPromise) return _vaultLoadPromise;
  _vaultLoadPromise = _storeGet([VAULT_TRANSCRIPT_KEY]).then(data => {
    const stored = data[VAULT_TRANSCRIPT_KEY] || {};
    _vaultRecords = new Map(Object.entries(stored).map(([chatId, records]) => [chatId, Array.isArray(records) ? records : []]));
    return _vaultRecords;
  });
  return _vaultLoadPromise;
}

async function _persistVaultRecords() {
  _vaultSavePromise = _vaultSavePromise.catch(() => {}).then(() => _storeSet({
    [VAULT_TRANSCRIPT_KEY]: Object.fromEntries(_vaultRecords),
  }));
  return _vaultSavePromise;
}

async function _recordVaultMessage(chatId, role, text, element) {
  if (!chatId || !_vaultPassphrase || !_s.alphaMode || !_encryptedIds.has(chatId) || !text) return;
  await _loadVaultRecords();
  const records = _vaultRecords.get(chatId) || [];
  const id = _vaultMessageId(element, role, text);
  const now = Date.now();
  const existing = records.find(record => record.id === id);
  const passphrase = _vaultPassphrase;
  if (!passphrase || !_encryptedIds.has(chatId)) return;
  if (existing?.cipher && await decrypt(existing.cipher, passphrase) === text) return;
  const cipher = await encrypt(text, passphrase);
  if (!_encryptedIds.has(chatId)) return;
  if (existing) {
    existing.cipher = cipher;
    existing.updatedAt = now;
  } else {
    records.push({ id, role, cipher, createdAt: now, updatedAt: now });
  }
  _vaultRecords.set(chatId, records.slice(-1000));
  await _persistVaultRecords();
}

async function _decryptVaultMessages(chatId) {
  await _loadVaultRecords();
  const output = [];
  for (const record of _vaultRecords.get(chatId) || []) {
    const text = isEncrypted(record.cipher) ? await decrypt(record.cipher, _vaultPassphrase) : b64Decode(record.cipher);
    if (text != null) output.push({ role: record.role, text });
  }
  return output;
}

async function _scanVaultMessages(chatId) {
  if (!chatId || !_vaultPassphrase || !_encryptedIds.has(chatId)) return;
  const elements = queryAll('msgBlock');
  if (chatId !== _chatIdFromPath()) return;
  for (const element of elements) {
    const role = element.getAttribute('data-message-author-role') || element.getAttribute('data-message-role');
    if (role !== 'user' && role !== 'assistant') continue;
    if (chatId !== _chatIdFromPath()) return;
    await _recordVaultMessage(chatId, role, _vaultMessageText(element), element);
  }
}

function _setupDecryptObserver() {
  if (_vaultDecryptObserver || !_vaultPassphrase) return;
  const target = document.querySelector('main') || document.body;
  const schedule = () => {
    clearTimeout(_vaultScanTimer);
    _vaultScanTimer = setTimeout(() => { _scanVaultMessages(_chatIdFromPath()).catch(console.error); }, 180);
  };
  _vaultDecryptObserver = new MutationObserver(schedule);
  _vaultDecryptObserver.observe(target, { childList: true, subtree: true, characterData: true });
  _scanVaultMessages(_chatIdFromPath()).catch(console.error);
}

function _teardownDecryptObserver() {
  clearTimeout(_vaultScanTimer);
  _vaultDecryptObserver?.disconnect();
  _vaultDecryptObserver = null;
}

function _vaultModeModal(count) {
  return new Promise(resolve => {
    const dark = isDark();
    const overlay = document.createElement('div');
    Object.assign(overlay.style, { position: 'fixed', inset: '0', background: 'rgba(0,0,0,.65)', zIndex: '1000002', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'inherit' });
    const box = document.createElement('div');
    Object.assign(box.style, { background: dark ? '#1a1a1e' : '#fff', color: dark ? '#ececec' : '#111', borderRadius: '18px', padding: '26px', width: 'min(390px,92vw)', boxShadow: '0 24px 64px rgba(0,0,0,.55)', display: 'flex', flexDirection: 'column', gap: '13px' });
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:700;font-size:15px';
    title.textContent = `Lock ${count} chat${count === 1 ? '' : 's'}`;
    const subtitle = document.createElement('div');
    subtitle.style.cssText = 'font-size:11.5px;opacity:.45;margin-top:-5px';
    subtitle.textContent = 'Choose how this chat should be protected.';
    const options = [
      { id: 'hide', label: 'Hide only', description: 'Hide the chat behind your vault PIN. ChatGPT still stores the messages normally.', badge: null },
      { id: 'encrypt', label: 'Encrypt local copy + Hide', description: 'Encrypt extension transcript copies with AES-GCM. ChatGPT still receives normal messages.', badge: 'Local privacy' },
    ];
    let selected = 'hide';
    const optionWrap = document.createElement('div');
    optionWrap.style.cssText = 'display:flex;flex-direction:column;gap:8px';
    const cards = options.map(option => {
      const card = document.createElement('button');
      card.type = 'button';
      card.dataset.option = option.id;
      Object.assign(card.style, { display: 'flex', alignItems: 'flex-start', gap: '12px', padding: '12px 13px', border: dark ? '1.5px solid rgba(255,255,255,.1)' : '1.5px solid rgba(0,0,0,.09)', borderRadius: '12px', background: 'none', cursor: 'pointer', fontFamily: 'inherit', color: dark ? '#ececec' : '#111', textAlign: 'left', width: '100%' });
      const content = document.createElement('div');
      content.style.cssText = 'display:flex;flex-direction:column;gap:4px;flex:1';
      const label = document.createElement('span');
      label.style.cssText = 'font-weight:600;font-size:13px';
      label.textContent = option.label;
      const description = document.createElement('span');
      description.style.cssText = 'font-size:11px;opacity:.5;line-height:1.5';
      description.textContent = option.description;
      content.append(label, description);
      card.appendChild(content);
      if (option.badge) {
        const badge = document.createElement('span');
        badge.style.cssText = 'font-size:9px;font-weight:700;padding:2px 6px;border-radius:20px;background:#10a37f;color:#fff;white-space:nowrap';
        badge.textContent = option.badge;
        card.appendChild(badge);
      }
      card.addEventListener('click', () => {
        selected = option.id;
        cards.forEach(item => {
          const active = item.dataset.option === selected;
          item.style.borderColor = active ? '#10a37f' : (dark ? 'rgba(255,255,255,.1)' : 'rgba(0,0,0,.09)');
          item.style.background = active ? (dark ? 'rgba(16,163,127,.12)' : 'rgba(16,163,127,.07)') : 'none';
        });
      });
      optionWrap.appendChild(card);
      return card;
    });
    cards[0].click();
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    Object.assign(cancel.style, { background: 'none', color: dark ? 'rgba(255,255,255,.35)' : 'rgba(0,0,0,.35)', border: 'none', fontSize: '13px', cursor: 'pointer', fontFamily: 'inherit', padding: '8px 14px' });
    cancel.onclick = () => { overlay.remove(); resolve(null); };
    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.textContent = 'Lock';
    Object.assign(confirm.style, { background: '#10a37f', color: '#fff', border: 'none', borderRadius: '9px', padding: '8px 20px', fontSize: '13px', fontWeight: '600', cursor: 'pointer', fontFamily: 'inherit' });
    confirm.onclick = () => { overlay.remove(); resolve(selected); };
    row.append(cancel, confirm);
    box.append(title, subtitle, optionWrap, row);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    overlay.addEventListener('click', e => { if (e.target === overlay) { overlay.remove(); resolve(null); } });
    const onKey = e => {
      if (e.key === 'Escape') {
        overlay.remove();
        document.removeEventListener('keydown', onKey, true);
        resolve(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => confirm.focus(), 30);
  });
}

async function _bulkLock() {
  if (!_selectedIds.size || !_extCtxOk()) return;
  const selected = [..._selectedIds];
  const allLocked = selected.every(id => _lockedIds.has(id));
  let stored;
  try { stored = (await _storeGet(['cgpt_pin_hash'])).cgpt_pin_hash; }
  catch (e) { if (_isCtxErr(e)) _killScript(); return; }

  if (allLocked) {
    if (stored) {
      const pin = await _vaultPinModal('verify');
      if (!pin) return;
      _vaultPassphrase = pin;
      await _loadVaultRecords();
    }
    selected.forEach(id => {
      _lockedIds.delete(id);
      _encryptedIds.delete(id);
      const link = _findChatLink(id);
      if (!link) return;
      link.style.removeProperty('display');
      delete link.dataset.cgptLocked;
      delete link.dataset.cgptEncrypted;
      _ensureLockIcon(link, id);
    });
    _vaultOpen = false;
    _vaultPassphrase = '';
    _teardownDecryptObserver();
  } else {
    const mode = await _vaultModeModal(selected.filter(id => !_lockedIds.has(id)).length || selected.length);
    if (!mode) return;
    if (mode === 'encrypt') {
      if (!stored) {
        const pin = await _vaultPinModal('set');
        if (!pin) return;
        _vaultPassphrase = pin;
        stored = await hashPin(pin);
        try { await _storeSet({ cgpt_pin_hash: stored }); }
        catch (e) { if (_isCtxErr(e)) _killScript(); return; }
      } else if (!_vaultPassphrase) {
        const pin = await _vaultPinModal('verify');
        if (!pin) return;
        _vaultPassphrase = pin;
      }
      await _loadVaultRecords();
    } else if (!stored) {
      const pin = await _vaultPinModal('set');
      if (!pin) return;
      stored = await hashPin(pin);
      try { await _storeSet({ cgpt_pin_hash: stored }); }
      catch (e) { if (_isCtxErr(e)) _killScript(); return; }
    }
    selected.forEach(id => {
      if (_lockedIds.has(id)) return;
      _lockedIds.add(id);
      if (mode === 'encrypt') _encryptedIds.add(id);
      const link = _findChatLink(id);
      if (!link) return;
      link.dataset.cgptLocked = '1';
      if (mode === 'encrypt') link.dataset.cgptEncrypted = '1';
      _ensureLockIcon(link, id);
      if (!_vaultOpen) link.style.setProperty('display', 'none', 'important');
    });
    if (mode === 'encrypt') {
      const activeChatId = _chatIdFromPath();
      for (const id of selected) {
        if (_encryptedIds.has(id)) await clearLog(id);
      }
      if (activeChatId && selected.includes(activeChatId)) await _scanVaultMessages(activeChatId);
    }
  }
  try { await _storeSet({ cgpt_locked_ids: [..._lockedIds], cgpt_encrypted_ids: [..._encryptedIds] }); }
  catch (e) { if (_isCtxErr(e)) _killScript(); return; }
  if (_encryptedIds.size && _vaultPassphrase) {
    _setupDecryptObserver();
    _scanVaultMessages(_chatIdFromPath()).catch(console.error);
  }
  _renderVaultHeader();
  _renderActionBar();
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

function _renderVaultHeader() {
  const existing = document.getElementById('cgpt-vault-hdr');
  if (!_s.alphaMode) {
    existing?.closest('[data-cgpt-vault-row]')?.remove();
    return;
  }
  const count = _lockedIds.size;
  const anchor = _findNewChatElement();
  if (!anchor) return;
  const row = _sidebarRow(anchor);
  let hdr = existing;
  if (!hdr) {
    hdr = document.createElement('button');
    hdr.id = 'cgpt-vault-hdr';
    hdr.type = 'button';
    hdr.addEventListener('click', () => _openVault().catch(error => console.error('[Modus] Could not open vault:', error.message)));
    const wrapper = document.createElement(row.matches('li') ? 'li' : 'div');
    wrapper.dataset.cgptVaultRow = '1';
    wrapper.appendChild(hdr);
    row.after(wrapper);
  }

  const lckSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true" style="flex-shrink:0;opacity:.55"><path d="M18 10h-1V7a5 5 0 0 0-10 0v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-6 7a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm3-7H9V7a3 3 0 0 1 6 0v3z"/></svg>`;
  const encCount = _encryptedIds.size;
  const hideCount = count - encCount;
  const detailParts = [];
  if (encCount > 0) detailParts.push(`${encCount} encrypted`);
  if (hideCount > 0) detailParts.push(`${hideCount} hidden`);
  const statusTxt = count === 0
    ? 'select chats to lock them'
    : (_vaultOpen ? 'open — click to lock' : (detailParts.join(' · ') + ' — click to unlock'));
  if (hdr.title === statusTxt) return;
  hdr.innerHTML = `${lckSvg}<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Hidden Chats${count ? ' · ' + count : ''}</span>`;
  hdr.title = statusTxt;
}

async function _openVault() {
  if (!_lockedIds.size) return;
  if (_vaultOpen) { _closeVault(); return; }
  const stored = (await _storeGet(['cgpt_pin_hash'])).cgpt_pin_hash;
  if (stored) {
    const pin = await _vaultPinModal('verify');
    if (!pin) return;
    _vaultPassphrase = pin;
  }
  await _loadVaultRecords();
  _vaultOpen = true;
  document.querySelectorAll('[data-cgpt-locked="1"]').forEach(l => l.style.removeProperty('display'));
  _setupDecryptObserver();
  await _scanVaultMessages(_chatIdFromPath()).catch(console.error);
  _renderVaultHeader();
  clearTimeout(_vaultTimer);
  _vaultTimer = setTimeout(_closeVault, 3 * 60 * 1000);
}

function _closeVault() {
  _vaultOpen = false;
  _vaultPassphrase = '';
  clearTimeout(_vaultTimer);
  _teardownDecryptObserver();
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
  if (!_s.alphaMode) return;
  if (_lockedIds.size) {
    queryAll('sidebarLink', _getHistoryNav() ?? document).forEach(link => {
      const rawId = extractId(link.getAttribute('href'));
      if (!rawId) return;
      const id = _resolveChatId(rawId) || rawId;
      _ensureLockIcon(link, id);
      if (!_lockedIds.has(id)) return;
      link.dataset.cgptLocked = '1';
      if (_encryptedIds.has(id)) link.dataset.cgptEncrypted = '1';
      if (!_vaultOpen) link.style.setProperty('display', 'none', 'important');
    });
  }
  _renderVaultHeader();
  if (_vaultPassphrase && _encryptedIds.size) {
    _setupDecryptObserver();
    _scanVaultMessages(_chatIdFromPath()).catch(console.error);
  }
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
    { id:'ctx', label:'Context Package',   desc:'Portable context for one conversation' },
  ];
  let chosen = 'md';
  const fmtWrap = document.createElement('div'); fmtWrap.style.cssText='display:flex;flex-direction:column;gap:5px';
  const selBorder = dark?'#fff':'#000';
  const selBg = dark?'rgba(255,255,255,.06)':'rgba(0,0,0,.04)';
  const defBorder = dark?'rgba(255,255,255,.1)':'rgba(0,0,0,.09)';
  formats.filter(format => format.id !== 'ctx' || _selectedIds.size === 1).forEach(f => {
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

  const convos = [];
  const ids = [..._selectedIds];
  for (const [index, id] of ids.entries()) {
    if (progress) progress.textContent = `Reading ${index + 1} of ${ids.length}…`;
    let convo;
    if (_encryptedIds.has(id)) {
      if (!_vaultPassphrase) throw new Error('Unlock Hidden Chats before exporting an encrypted transcript.');
      const messages = await _decryptVaultMessages(id);
      if (messages.length) convo = { chatId: id, title: 'Hidden chat', messageCount: messages.length, messages, source: 'Vault' };
    } else {
      if (_resolveChatId(_chatIdFromPath()) === id) convo = extractFromDOM();
      if (!convo?.messages.length) convo = await exportLog(id);
    }
    if (!convo?.messages.length) throw new Error('Open each selected chat to make its transcript available, then retry.');
    if (!convo.title) convo.title = _findChatLink(id)?.textContent.trim() || 'Untitled';
    convos.push(convo);
  }
  if (!convos.length) throw new Error('Select a chat first.');

  const date = new Date().toISOString().slice(0,10);
  const sanitize = t => (t||'chat').replace(/[^\w\s-]/g,'').trim().replace(/\s+/g,'_').slice(0,60)||'chat';
  const base = convos.length===1 ? `${sanitize(convos[0].title)}_${date}` : `chatgpt-export_${date}`;

  if (format==='md')   downloadBlob(toMarkdown(convos), `${base}.md`, 'text/markdown');
  if (format==='txt')  downloadBlob(toPlainText(convos), `${base}.txt`, 'text/plain');
  if (format==='json') downloadBlob(toJSON(convos), `${base}.json`, 'application/json');
  if (format==='ctx')  downloadBlob(toContextPackage(convos[0]), `${base}_context.txt`, 'text/plain');
  if (format==='pdf')  printHtml(toPdfHtml(convos));
}

// Batch sidebar and conversation updates on native DOM changes.
let refreshFrame = 0;
let logTimer = 0;
let lastPath = location.pathname;
let vaultReady = false;

function scheduleLog() {
  clearTimeout(logTimer);
  const chatId = _chatIdFromPath();
  if (!_s.alphaMode || !vaultReady || !chatId || _encryptedIds.has(chatId)) return;
  logTimer = setTimeout(() => {
    if (_extCtxOk() && _s.alphaMode && !_encryptedIds.has(chatId) && chatId === _chatIdFromPath()) {
      scanAndLog(chatId).catch(error => console.error('[Modus] Could not save chat log:', error.message));
    }
  }, 1000);
}

function scheduleRefresh() {
  if (!_uiReady || refreshFrame) return;
  refreshFrame = requestAnimationFrame(() => {
    refreshFrame = 0;
    if (!_extCtxOk()) return;
    if (_s.bulkActions) injectCheckboxes();
    if (_s.alphaMode && vaultReady) _renderVaultHeader();
    if (_s.compactSidebar) setupCompactSidebar();
    if (_s.dateGroups) _scheduleDateGroups();
    if (_s.lagFix) observeMessages();
    positionInspector();
  });
}

function _trackPathAlias(before, after) {
  if (before && after && before !== after && before.startsWith('WEB:') && !after.startsWith('WEB:')) _migrateChatId(before, after);
}

function _onNav() {
  if (!_uiReady || lastPath === location.pathname) return;
  const before = conversationId(lastPath);
  const after = _chatIdFromPath();
  lastPath = location.pathname;
  const replacesTemporary = before?.startsWith('WEB:') && after && !after.startsWith('WEB:');
  if (replacesTemporary) _trackPathAlias(before, after);
  _sbBgCache = null;
  closeInspectorDetails();
  _rememberPendingId();
  scheduleRefresh();
  renderInspector();
  scheduleLog();
}

const _mutObs = new MutationObserver(mutations => {
  if (!_extCtxOk()) { _mutObs.disconnect(); return; }
  _onNav();
  for (const mutation of mutations) {
    const element = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
    if (!element || element.closest('#cgpt-top-inspector, #cgpt-action-bar, #cgpt-icon-grid, [data-cgpt-vault-row], [data-cgpt-dg-hdr]')) continue;
    if (mutation.type === 'childList') {
      const changed = [...mutation.addedNodes, ...mutation.removedNodes];
      if (changed.length && changed.every(node => node.nodeType === 1 &&
        node.matches('[id^="cgpt-"], [class^="cgpt-"], [data-cgpt-vault-row], [data-cgpt-dg-hdr]'))) continue;
    }
    if (element.closest('main, #main')) {
      scheduleLog();
      if (mutation.type === 'childList' && [...mutation.addedNodes].some(node => node.nodeType === 1 &&
        (node.matches('[data-message-author-role], [data-message-role]') ||
          node.querySelector('[data-message-author-role], [data-message-role]')))) scheduleRefresh();
    } else if (mutation.type !== 'characterData') scheduleRefresh();
  }
});

window.navigation?.addEventListener('currententrychange', _onNav);
window.addEventListener('popstate', _onNav);
window.addEventListener('resize', () => positionInspector());
document.addEventListener('pointerup', () => { if (_uiReady) scheduleRefresh(); });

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
        setupVault().then(() => { vaultReady = true; scheduleLog(); scheduleRefresh(); }).catch(console.error);
      } else {
        clearTimeout(logTimer);
        _closeVault();
        document.querySelectorAll('[data-cgpt-locked]').forEach(link => link.style.removeProperty('display'));
        document.querySelectorAll('.cgpt-lock-icon').forEach(el => el.remove());
      }
      _renderActionBar();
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
      if (_s.compactSidebar) setupCompactSidebar(); else _clearCompactSidebar();
      break;
    case 'modelBadge':
    case 'contextBar':
    case 'contextWarning':
      renderInspector();
      break;
    case 'dateGroups':
      if (_s.dateGroups) setupDateGroups(); else teardownDateGroups();
      break;
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (!_uiReady || !_extCtxOk() || area !== 'local') return;
  for (const [key, change] of Object.entries(changes)) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    _s[key] = change.newValue ?? DEFAULT_SETTINGS[key];
    _apply(key);
  }
});

async function boot() {
  _s = await loadSettings();
  await _loadIdAliases();
  if (!_extCtxOk()) return;
  if (_s.alphaMode) await setupVault();
  vaultReady = true;
  _rememberPendingId();
  _reconcilePendingId();
  if (_s.lagFix) setupVirtualization();
  renderInspector();
  _mutObs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href'] });
  scheduleRefresh();
  scheduleLog();
}

const scheduleBoot = () => {
  if (_dead || _uiReady) return;
  const launch = () => {
    if (_dead || _uiReady) return;
    _uiReady = true;
    boot().catch(error => { if (!_isCtxErr(error)) console.error('[Modus] Could not initialize:', error.message); });
  };
  if ('requestIdleCallback' in window) {
    requestIdleCallback(launch, { timeout: 2000 });
  } else {
    setTimeout(launch, 0);
  }
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', scheduleBoot, { once: true });
} else {
  scheduleBoot();
}
