// ===========================================================================
// ChatGPT Enhanced - Content Script Entry Point
// ===========================================================================
// Modular architecture:
//   src/compat/selectors.js  — centralized DOM selector strategies
//   src/chatlog.js           — incremental DOM-based message logging
//   src/export.js            — export in MD/TXT/JSON/PDF + context package
//   src/content.js           — this file: orchestrator + feature implementations
// ===========================================================================

import { findSidebarRoot, findHistorySidebar, sidebarChatLinks, sidebarLandmark } from './compat/selectors.js';
import { setupTitleRename } from './rename.js';
import { modusIcon } from './ui-icons.js';
import { conversationId, observedChatKey, temporaryChatKey } from './context-data.js';
import { renderInspector, positionInspector, closeInspectorDetails, conversationDates, forgetTemporaryActivity } from './inspector.js';
import { DEFAULT_SETTINGS, loadSettings, settingValue } from './settings.js';
import { loadExportChat, readTranscript, mountedOpening } from './export-reader.js';
import { scanAndLog, exportLog } from './chatlog.js';
import {
  messageSelector, toMarkdown, toPlainText, toJSON, toContextPackage, toPdfHtml,
  downloadBlob, printHtml,
} from './export.js';

// ---------------------------------------------------------------------------
// SETTINGS
// ---------------------------------------------------------------------------
let _s = { ...DEFAULT_SETTINGS };

// ---------------------------------------------------------------------------
// HELPERS
// ---------------------------------------------------------------------------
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
function _isCtxErr(e) {
  const msg = (e?.message || String(e) || '').toLowerCase();
  return msg.includes('invalidat') || msg.includes('extension context') || !_extCtxOk();
}

async function _storeGet(keys) {
  if (!_extCtxOk()) return {};
  return chrome.storage.local.get(keys);
}

// ---------------------------------------------------------------------------
// FEATURE 1 — Typing Lag Fix (content-visibility virtualization)
// ---------------------------------------------------------------------------
const transcriptSelector = 'main, [role="main"], [role="region"][aria-label="Conversation"]';
const turnWrapper = '[data-turn-id], [data-turn], [data-testid^="conversation-turn-"]';
const transcriptMarkers = turnWrapper + ', ' + messageSelector + ', [data-virtualized-turn]';
let transcriptFrame = 0;
let renderedTurns = new Set();

function teardownVirtualization() {
  cancelAnimationFrame(transcriptFrame);
  transcriptFrame = 0;
  for (const turn of renderedTurns) delete turn.dataset.cgptLiteTurn;
  renderedTurns.clear();
}

function scheduleVirtualization() {
  if (!_s.lagFix || transcriptFrame) return;
  transcriptFrame = requestAnimationFrame(() => {
    transcriptFrame = 0;
    if (_extCtxOk()) observeMessages();
  });
}

function observeMessages() {
  const transcript = document.querySelector('[role="region"][aria-label="Conversation"]') ||
    document.querySelector('main, [role="main"]');
  const older = new Set();
  if (transcript && !transcript.matches('[data-virtualized-turn]') && !transcript.querySelector('[data-virtualized-turn]')) {
    const turns = new Set();
    for (const message of transcript.querySelectorAll(messageSelector)) {
      const wrapper = message.closest(turnWrapper);
      turns.add(wrapper && transcript.contains(wrapper) ? wrapper : message);
    }
    if (turns.size >= 24) {
      for (const turn of [...turns].slice(0, -12)) older.add(turn);
    }
  }
  for (const turn of renderedTurns) if (!older.has(turn)) delete turn.dataset.cgptLiteTurn;
  for (const turn of older) if (!renderedTurns.has(turn)) turn.dataset.cgptLiteTurn = '';
  renderedTurns = older;
}

// ---------------------------------------------------------------------------
// FEATURE 2 — Bulk Checkbox Injection
// ---------------------------------------------------------------------------
// The sidebar can recycle a row while its chat remains selected.
const selectedChats = new Map();
function setChatSelection(control, selected) {
  const { chatId, chatPath } = control.dataset;
  if (selected) selectedChats.set(chatId, chatPath);
  else selectedChats.delete(chatId);
}

let _lastCb = null;
const previouslyEncrypted = new Set();
const selectionInputs = new WeakMap();

function injectCheckboxes() {
  const nav = findHistorySidebar();
  const links = sidebarChatLinks(nav);
  const controlsInUse = new Set();
  links.forEach((link, idx) => {
    const chatId = conversationId(link.pathname);
    if (!chatId) return;
    link.dataset.cgptId = chatId;
    link.classList.add('cgpt-bulk-item');
    const name = link.getAttribute('aria-label') || link.textContent.trim() || 'chat';
    const existing = selectionInputs.get(link);
    const parent = link.parentElement;
    const row = parent && parent !== nav && parent.querySelectorAll(':scope > a[href]').length === 1 &&
      getComputedStyle(parent).display !== 'contents' ? parent : link;
    if (existing?.parentElement?.parentElement === row) {
      controlsInUse.add(existing.parentElement);
      if (existing === _lastCb && existing.dataset.chatId !== chatId) _lastCb = null;
      existing.dataset.index = idx;
      existing.dataset.chatId = chatId;
      existing.dataset.chatPath = link.pathname;
      existing.checked = selectedChats.has(chatId);
      existing.setAttribute('aria-label', `Select ${name}`);
      return;
    }
    const previousRow = existing?.parentElement?.parentElement;
    existing?.parentElement?.remove();
    if (previousRow && !previousRow.querySelector(':scope > .cgpt-select-control')) {
      previousRow.classList.remove('cgpt-select-row');
      previousRow.removeAttribute('data-modus-select-position');
    }

    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.className = 'cgpt-cb';
    cb.setAttribute('aria-label', `Select ${name}`);
    cb.dataset.chatId = chatId; cb.dataset.index = idx;
    cb.dataset.chatPath = link.pathname;
    cb.checked = selectedChats.has(chatId);

    let shiftSelection = false;
    cb.addEventListener('click', e => {
      e.stopPropagation();
      if (_bulkRunning) { e.preventDefault(); return; }
      shiftSelection = e.shiftKey;
    });
    cb.addEventListener('change', e => {
      e.stopPropagation();
      const currentNav = findHistorySidebar();
      const controls = currentNav?.querySelectorAll('.cgpt-cb') || [];
      if (shiftSelection && currentNav?.contains(_lastCb) && _lastCb !== cb && _visibleControl(_lastCb)) {
        const lo = Math.min(+_lastCb.dataset.index, +cb.dataset.index);
        const hi = Math.max(+_lastCb.dataset.index, +cb.dataset.index);
        const st = _lastCb.checked;
        controls.forEach(o => {
          const i = +o.dataset.index;
          if (i >= lo && i <= hi && _visibleControl(o)) {
            setChatSelection(o, st);
          }
        });
      } else {
        setChatSelection(cb, cb.checked);
      }
      for (const control of controls) control.checked = selectedChats.has(control.dataset.chatId);
      _lastCb = cb;
      _renderActionBar(currentNav);
    });
    const select = document.createElement('label');
    select.className = 'cgpt-select-control';
    const appearance = document.createElement('span');
    appearance.className = 'cgpt-select-mark';
    appearance.innerHTML = modusIcon('check');
    select.append(cb, appearance);
    controlsInUse.add(select);
    selectionInputs.set(link, cb);
    const { position } = getComputedStyle(row);
    if (!position || position === 'static') {
      row.setAttribute('data-modus-select-position', '');
    }
    if (row !== link) {
      row.classList.add('cgpt-select-row');
      link.before(select);
    } else {
      link.prepend(select);
    }
  });
  for (const control of document.querySelectorAll('.cgpt-select-control')) {
    if (controlsInUse.has(control)) continue;
    const row = control.parentElement;
    const link = row.matches('a.cgpt-bulk-item') ? row : control.nextElementSibling;
    control.remove();
    if (!row.querySelector(':scope > .cgpt-select-control')) {
      row.classList.remove('cgpt-select-row');
      row.removeAttribute('data-modus-select-position');
    }
    if (link?.matches('a.cgpt-bulk-item') && !links.includes(link)) {
      link.classList.remove('cgpt-bulk-item');
      delete link.dataset.cgptId;
    }
  }
  if (selectedChats.size) _renderActionBar(nav);
}

// ---------------------------------------------------------------------------
// ACTION BAR
// ---------------------------------------------------------------------------
function selectionButton(label, icon, action, style = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `cgpt-ui-button ${style}`;
  if (icon) button.innerHTML = modusIcon(icon);
  const title = document.createElement('span');
  title.textContent = label;
  button.append(title);
  button.addEventListener('click', action);
  return button;
}

function _renderActionBar(nav = findHistorySidebar()) {
  let bar = document.getElementById('cgpt-action-bar');
  if (!selectedChats.size) { bar?.remove(); return; }
  const host = document.fullscreenElement || document.body;
  if (!bar) {
    bar = document.createElement('section');
    bar.id = 'cgpt-action-bar';
    bar.className = 'cgpt-surface cgpt-glass';
    bar.setAttribute('aria-label', 'Selected chats');

    const summary = document.createElement('div');
    summary.className = 'cgpt-selection-summary';
    const count = document.createElement('span');
    count.id = 'cgpt-count';
    count.setAttribute('aria-live', 'polite');
    summary.append(count, selectionButton('All shown', null, _selectAll), selectionButton('Clear', null, _deselectAll));

    const actions = document.createElement('div');
    actions.className = 'cgpt-selection-actions';
    const exportButton = selectionButton('Export', 'download', () => _showExportModal([...selectedChats.keys()]), 'cgpt-is-primary');
    exportButton.id = 'cgpt-exp-btn';
    actions.append(exportButton, selectionButton('Archive', 'archive', () => _bulkAction('archive')),
      selectionButton('Delete', 'trash', () => _bulkAction('delete'), 'cgpt-is-danger'));
    bar.append(summary, actions);
  }
  if (bar.parentElement !== host) host.append(bar);
  const bounds = nav?.getBoundingClientRect();
  const sidebarVisible = nav && host.contains(nav);
  bar.hidden = !sidebarVisible;
  if (bounds?.width) {
    const left = Math.max(0, bounds.left);
    const right = Math.min(innerWidth, bounds.right);
    bar.hidden = !sidebarVisible || right <= left;
    bar.style.setProperty('--cgpt-selection-left', `${left}px`);
    bar.style.setProperty('--cgpt-selection-width', `${right - left}px`);
  }
  const count = bar.querySelector('#cgpt-count');
  const label = `${selectedChats.size} selected`;
  if (!_bulkRunning && count.textContent !== label) count.textContent = label;
  for (const button of bar.querySelectorAll('button')) button.disabled = _bulkRunning;

}

// Bulk actions use the native controls for chats already visible in the sidebar.
let _bulkRunning = false;

function _selectAll() {
  const nav = findHistorySidebar();
  nav?.querySelectorAll('.cgpt-cb').forEach(cb => {
    if (!_visibleControl(cb)) return;
    cb.checked = true;
    setChatSelection(cb, true);
  });
  _renderActionBar(nav);
}

function _deselectAll() {
  const returnFocus = document.getElementById('cgpt-action-bar')?.contains(document.activeElement) ? _lastCb : null;
  selectedChats.clear();
  _lastCb = null;
  document.querySelectorAll('.cgpt-cb').forEach(cb => {
    cb.checked = false;
  });
  _renderActionBar();
  returnFocus?.focus({ preventScroll: true });
}

function _nativeControlText(node) {
  if (node.nodeType === 3) return node.nodeValue;
  if (node.nodeType !== 1 || node.matches('[aria-hidden="true"], [hidden], [inert], svg, kbd, script, style')) return '';
  return [...node.childNodes].map(_nativeControlText).join('');
}

function _nativeControl(root, selector, label) {
  const expected = Array.isArray(label) ? label : [label];
  return [...root.querySelectorAll(selector)].find(element => {
    if (!_visibleControl(element)) return false;
    const labelledBy = (element.getAttribute('aria-labelledby') || '').trim().split(/\s+/)
      .map(id => element.ownerDocument.getElementById(id)).filter(Boolean).map(_nativeControlText).join(' ').trim();
    const name = labelledBy || element.getAttribute('aria-label') || _nativeControlText(element);
    return expected.includes(name.replace(/\s+/g, ' ').trim().toLowerCase());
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

function _visibleControl(element) {
  return element?.getClientRects().length &&
    !element.matches(':disabled, [aria-disabled="true"]') &&
    !element.closest('[aria-hidden="true"], [hidden], [inert]');
}

const chatActionTriggers = 'button[aria-label="Chat actions" i], button[data-testid="history-item-options"], button[data-testid*="conversation-options"]';

function _findChatActions(link) {
  const links = 'a[href*="/c/"], a[href*="/uc/"]';
  for (let row = link; row && (row === link || row.querySelectorAll(links).length === 1); row = row.parentElement) {
    if (row.matches('aside, nav, [role="navigation"], main')) break;
    const candidates = [...row.querySelectorAll(chatActionTriggers)].filter(_visibleControl);
    if (candidates.length) return candidates.length === 1 ? candidates[0] : null;
  }
  return null;
}

function _ownChatMenu(trigger) {
  const ids = (trigger.getAttribute('aria-controls') || '').trim().split(/\s+/).filter(Boolean);
  if (trigger.id.endsWith('-trigger')) ids.push(trigger.id.replace(/-trigger$/, '-items'));
  for (const id of ids) {
    const menu = document.getElementById(id);
    if (_visibleControl(menu)) return menu;
  }
  if (!trigger.id) return null;
  return [...document.querySelectorAll('[role="menu"][aria-labelledby]')].find(menu =>
    _visibleControl(menu) && menu.getAttribute('aria-labelledby').split(/\s+/).includes(trigger.id)) || null;
}

function _dispatchMenuKey(element, key) {
  element.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
}

async function _openChatMenu(trigger, action) {
  const option = () => {
    const menu = _ownChatMenu(trigger);
    return menu && _nativeControl(menu, '[role="menuitem"], button, a', action);
  };
  if (trigger.getAttribute('aria-expanded') !== 'true' && !_ownChatMenu(trigger)) {
    // Native popovers use keyboard activation. Other layouts use a click handler.
    const keyboard = trigger.getAttribute('aria-haspopup') === 'menu';
    if (keyboard) _dispatchMenuKey(trigger, 'Enter');
    else trigger.click();
    if (!await _waitForControl(() => _ownChatMenu(trigger) || trigger.getAttribute('aria-expanded') === 'true', 150)) {
      if (!trigger.isConnected) return null;
      if (keyboard) trigger.click();
      else _dispatchMenuKey(trigger, 'Enter');
    }
  }
  const item = await _waitForControl(option);
  if (!item) {
    const menu = _ownChatMenu(trigger);
    if (menu) _dispatchMenuKey(menu, 'Escape');
  }
  return item;
}

const nativeDialogs = '[role="dialog"], [role="alertdialog"], dialog[open]';

async function _confirmNativeDelete(existingDialogs) {
  const notice = await _waitForControl(() => {
    const dialogs = [...document.querySelectorAll(nativeDialogs)]
      .filter(dialog => !existingDialogs.has(dialog) && _visibleControl(dialog));
    if (dialogs.length !== 1) return null;
    const [dialog] = dialogs;
    const confirm = _nativeControl(dialog, 'button', ['delete chat', 'delete']);
    return confirm && { dialog, confirm };
  });
  if (!notice) return false;

  const { dialog, confirm } = notice;
  // ChatGPT has a checked-by-default option to also delete the chat's files.
  // Bulk Delete authorizes the conversation only.
  const boxes = 'input[type="checkbox"], [role="checkbox"]';
  const checked = box => box.matches(':checked, :indeterminate, [aria-checked="true"], [aria-checked="mixed"], [data-state="checked"]');
  for (const box of dialog.querySelectorAll(boxes)) {
    if (dialog.contains(box) && checked(box) && _visibleControl(box)) box.click();
  }
  // Native UI may replace the controls on change. Re-read the live dialog.
  const safe = () => dialog.isConnected && dialog.contains(confirm) && _visibleControl(confirm) &&
    ![...dialog.querySelectorAll(boxes)].some(checked);
  if (!await _waitForControl(safe, 500) || !_s.bulkActions || !safe()) {
    _nativeControl(dialog, 'button', 'cancel')?.click();
    return false;
  }
  confirm.click();
  return true;
}

function _sidebarContainsChat(id) {
  return _chatLinks(id).length > 0;
}

async function _applyNativeAction(link, id, action) {
  const trigger = _findChatActions(link);
  if (!trigger || trigger.getAttribute('aria-expanded') === 'true' || _ownChatMenu(trigger)) return false;
  const existingDialogs = new Set([...document.querySelectorAll(nativeDialogs)].filter(_visibleControl));
  const item = await _openChatMenu(trigger, action);
  if (!item || !link.isConnected || conversationId(link.pathname) !== id || !_s.bulkActions) return false;
  const sidebar = findHistorySidebar();
  // ChatGPT may recycle a row or its menu trigger while the menu opens.
  if (!sidebarChatLinks(sidebar).includes(link) || _findChatActions(link) !== trigger ||
      !_ownChatMenu(trigger)?.contains(item)) return false;
  item.click();
  if (action === 'delete' && !await _confirmNativeDelete(existingDialogs)) return false;

  // Test the chat identity across pinned, project and recent copies. A row can
  // be replaced during a native update even when the action did not succeed.
  let absentSince = null;
  return Boolean(await _waitForControl(() => {
    const available = sidebar?.isConnected || findHistorySidebar();
    const dialogsClosed = [...document.querySelectorAll(nativeDialogs)]
      .every(dialog => existingDialogs.has(dialog) || !_visibleControl(dialog));
    if (available && dialogsClosed && !_sidebarContainsChat(id) &&
        !sidebarChatLinks(sidebar).some(current => conversationId(current.pathname) === id)) {
      absentSince ??= Date.now();
      return Date.now() - absentSince >= 250;
    }
    absentSince = null;
    return false;
  }, 5000));
}

async function _bulkAction(action) {
  if (!selectedChats.size || !_extCtxOk() || _bulkRunning) return;
  const trigger = document.activeElement;
  _bulkRunning = true;
  const ids = [...selectedChats.keys()];
  _renderActionBar();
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
    let unavailable = 0;
    for (const [index, id] of ids.entries()) {
      const count = document.getElementById('cgpt-count');
      if (count) count.textContent = `${action === 'delete' ? 'Deleting' : 'Archiving'} ${index + 1}/${ids.length}…`;
      if (!_s.bulkActions) break;
      const link = _findChatLink(id);
      if (!link || !_findChatActions(link)) { unavailable++; continue; }
      if (!await _applyNativeAction(link, id, action)) break;
      selectedChats.delete(id);
      done++;
    }
    if (done < ids.length) {
      await _modal({
        title: `${done} of ${ids.length} chats ${action === 'delete' ? 'deleted' : 'archived'}`,
        message: unavailable === ids.length ? 'Open the sections containing the selected chats and try again.' :
          'ChatGPT did not confirm every change. Check the remaining selected chats in the sidebar.',
        buttons: [{ label: 'Close', value: true }],
      });
    }
  } finally {
    _bulkRunning = false;
    _renderActionBar();
    if (document.activeElement === document.body && trigger?.isConnected) trigger.focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------------------
// MODAL
// ---------------------------------------------------------------------------
function _clickedDialogBackdrop(event) {
  const dialog = event.currentTarget;
  if (event.target !== dialog) return false;
  const { left, top, right, bottom } = dialog.getBoundingClientRect();
  return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
}

function _modal({ title, message, buttons }) {
  return new Promise(resolve => {
    const previousFocus = document.activeElement;
    const dialog = document.createElement('dialog');
    dialog.className = 'cgpt-surface cgpt-glass cgpt-dialog cgpt-bulk-modal';
    dialog.setAttribute('aria-labelledby', 'cgpt-bulk-title');
    dialog.setAttribute('aria-describedby', 'cgpt-bulk-description');

    const heading = document.createElement('h2');
    heading.id = 'cgpt-bulk-title';
    heading.textContent = title;
    const description = document.createElement('p');
    description.id = 'cgpt-bulk-description';
    description.textContent = message;
    const actions = document.createElement('footer');

    let result = null;
    for (const { label, value, danger } of buttons) {
      const button = selectionButton(label, null, () => {
        result = value;
        dialog.close();
      }, danger ? 'cgpt-confirm-danger' : '');
      actions.append(button);
    }
    actions.firstElementChild.autofocus = true;
    dialog.append(heading, description, actions);
    dialog.addEventListener('click', event => {
      if (_clickedDialogBackdrop(event)) dialog.close();
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      previousFocus?.focus({ preventScroll: true });
      resolve(result);
    }, { once: true });

    closeInspectorDetails();
    (document.fullscreenElement || document.body).append(dialog);
    dialog.showModal();
  });
}

// ---------------------------------------------------------------------------
// FEATURE 3 — Compact Sidebar
// ---------------------------------------------------------------------------
const compactItems = {
  dot: ['Dot', 'dot'],
  space: ['Space', 'space'],
  notion: ['Notion', 'notion'],
  more: ['More', 'more'],
  images: ['Images', 'image'],
  scheduled: ['Tasks', 'schedule'],
  library: ['Library', 'library'],
  plugins: ['Plugins', 'plugins'],
  apps: ['Apps', 'plugins'],
  codex: ['Codex', 'code'],
  deep_research: ['Research', 'compass'],
  explore: ['Explore', 'compass'],
};
let compactSources = [];
let compactRoot;
const menuObservers = new Set();

function _sidebarRow(element) {
  return element.closest('li, [role="listitem"]') || element;
}

function _clearCompactSidebar() {
  if (compactRoot) delete compactRoot.dataset.modusCompact;
  compactRoot = null;
  for (const observer of menuObservers) observer.disconnect();
  menuObservers.clear();
  for (const menu of document.querySelectorAll('[data-modus-explore-menu]')) {
    delete menu.dataset.modusExploreMenu;
    menu.style.removeProperty('--modus-menu-left');
    menu.style.removeProperty('--modus-menu-top');
  }
  document.getElementById('cgpt-icon-grid')?.remove();
  for (const { row, native, tabindex, ariaHidden } of compactSources) {
    delete row.dataset.cgptGridHidden;
    if (!native.hasAttribute('data-cgpt-explore-source')) continue;
    delete native.dataset.cgptExploreSource;
    native.style.removeProperty('--cgpt-explore-left');
    native.style.removeProperty('--cgpt-explore-top');
    if (tabindex === null) native.removeAttribute('tabindex'); else native.setAttribute('tabindex', tabindex);
    if (ariaHidden === null) native.removeAttribute('aria-hidden'); else native.setAttribute('aria-hidden', ariaHidden);
  }
  compactSources = [];
}

function _connectExploreShortcut(button, native) {
  const synchronize = () => {
    const expanded = native.getAttribute('aria-expanded') === 'true';
    button.setAttribute('aria-expanded', String(expanded));
    const id = native.getAttribute('aria-controls');
    if (id && expanded) {
      button.setAttribute('aria-controls', id);
      requestAnimationFrame(() => {
        const menu = document.getElementById(id);
        if (!menu || native.getAttribute('aria-expanded') !== 'true') return;
        const positioned = menu.closest('[data-radix-popper-content-wrapper]') || menu;
        const sidebar = findHistorySidebar()?.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        const width = positioned.getBoundingClientRect().width || 160;
        const leftEdge = Math.max(8, (sidebar?.left ?? 0) + 8);
        const rightEdge = Math.min(innerWidth, sidebar?.right || innerWidth) - width - 8;
        const left = Math.max(leftEdge, Math.min(rect.left + (rect.width - width) / 2, rightEdge));
        positioned.dataset.modusExploreMenu = '1';
        positioned.style.setProperty('--modus-menu-left', `${Math.round(left)}px`);
        positioned.style.setProperty('--modus-menu-top', `${Math.round(rect.bottom + 5)}px`);
      });
    } else {
      button.removeAttribute('aria-controls');
      requestAnimationFrame(() => { if (document.activeElement === native) button.focus(); });
    }
  };
  button.setAttribute('aria-haspopup', 'menu');
  const exploreObserver = new MutationObserver(synchronize);
  menuObservers.add(exploreObserver);
  exploreObserver.observe(native, { attributes: true, attributeFilter: ['aria-expanded', 'aria-controls'] });
  synchronize();
  button.addEventListener('click', () => {
    if (!native.isConnected || native.getAttribute('aria-expanded') === 'true') return;
    const anchor = button.getBoundingClientRect();
    native.style.setProperty('--cgpt-explore-left', `${Math.round(anchor.left)}px`);
    native.style.setProperty('--cgpt-explore-top', `${Math.round(anchor.bottom)}px`);
    native.click();
    // Radix dropdowns use Enter rather than click on the anchor.
    if (native.getAttribute('aria-expanded') !== 'true') {
      requestAnimationFrame(() => {
        if (native.isConnected && native.getAttribute('aria-expanded') !== 'true') {
          native.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        }
      });
    }
  });
}

const compactShortcutSelector = Object.keys(compactItems).flatMap(name => [
  '[data-octane-navigation-item="' + name + '"]', 'a[href="/' + name + '"]',
  'a[aria-label="' + name + '" i]', 'button[aria-label="' + name + '" i]',
]).join(', ');

// Space sometimes renders its action beside the link in a plain wrapper.
function spaceActionRow(link, nav) {
  for (let row = link.parentElement; row && row !== nav; row = row.parentElement) {
    const controls = row.querySelectorAll('a, button, [role="button"], input');
    if (controls.length > 2) break;
    if (controls.length === 2) {
      const action = row.querySelector('button');
      if (action && /^create in space$/i.test((action.getAttribute('aria-label') || action.title || action.textContent).trim())) return row;
      break;
    }
  }
  return _sidebarRow(link);
}

function setupCompactSidebar() {
  const nav = findSidebarRoot(document, region => region.querySelector(compactShortcutSelector));
  if (!nav) { _clearCompactSidebar(); return; }
  const sources = [];
  const seen = new Set();
  const historyStart = nav.querySelector('h2, h3, [role="heading"], a[href*="/c/"], a[href*="/uc/"]');
  for (const native of nav.querySelectorAll('a, button, [role="button"]')) {
    if (native.closest('#cgpt-icon-grid, main, [role="main"], [role="dialog"], dialog, [role="menu"], [hidden], [inert]') || native.closest('a[href*="/c/"], a[href*="/uc/"]')) continue;
    if (native.parentElement.closest('[aria-hidden="true"]') ||
        (native.getAttribute('aria-hidden') === 'true' && !native.hasAttribute('data-cgpt-explore-source'))) continue;
    const href = native.getAttribute('href') || '';
    const label = (native.getAttribute('aria-label') || native.textContent).trim();
    const key = native.getAttribute('data-octane-navigation-item');
    const route = href.match(/^\/([a-z_]+)(?:[/?#]|$)/)?.[1];
    const aboveHistory = !historyStart || Boolean(native.compareDocumentPosition(historyStart) & Node.DOCUMENT_POSITION_FOLLOWING);
    const glyph = native.querySelector('svg');
    const tool = aboveHistory && glyph && label && native.matches('[data-sidebar-destination], [data-octane-navigation-item]') &&
      !/^(new|create|search|toggle|close|open sidebar|profile|settings|upgrade)\b/i.test(label) && href !== '/' && key !== 'new_chat';
    const name = [key, route, label.toLowerCase()].find(value => Object.hasOwn(compactItems, value)) ||
      (tool ? 'native:' + label : null);
    if (!name || seen.has(name)) continue;
    if (['more', 'dot', 'space', 'notion'].includes(name) && !aboveHistory) continue;
    if (name === 'more' && (!glyph || !native.hasAttribute('aria-haspopup'))) continue;
    const menu = name === 'explore' || native.matches('[aria-haspopup="menu"], [aria-haspopup="true"]');
    if (!menu && native.matches('[aria-haspopup]:not([aria-haspopup="false"])')) continue;
    const row = name === 'space' && native.matches('a') ? spaceActionRow(native, nav) : _sidebarRow(native);
    if (row !== native && row.querySelectorAll('a, button, [role="button"]').length > 1 &&
        !(name === 'space' && row.querySelectorAll('a').length === 1 && native.matches('a'))) continue;
    if (!native.getClientRects().length && row.dataset.cgptGridHidden !== '1') continue;
    const previous = compactSources.find(source => source.native === native);
    const create = name === 'space' && native !== row && row.querySelector('button');
    if (create && (row.querySelectorAll('button').length > 1 ||
        !/^create in space$/i.test((create.getAttribute('aria-label') || create.title || create.textContent).trim()))) continue;
    seen.add(name);
    sources.push({ native, row, name, label, menu, create, tabindex: previous ? previous.tabindex : native.getAttribute('tabindex'),
      ariaHidden: previous ? previous.ariaHidden : native.getAttribute('aria-hidden') });
  }

  const grid = document.getElementById('cgpt-icon-grid');
  const root = nav.closest('[data-desktop-sidebar], aside') || nav;
  if (compactRoot === root && grid?.isConnected && sources.length === compactSources.length &&
      sources.every((source, i) => ['native', 'row', 'name', 'label', 'menu', 'create'].every(k => source[k] === compactSources[i][k]))) return;
  _clearCompactSidebar();
  const first = sources[0]?.row;
  if (!first) return;

  const group = document.createElement(first.matches('li') ? 'li' : 'div');
  group.id = 'cgpt-icon-grid';
  group.setAttribute('aria-label', 'ChatGPT shortcuts');
  for (const { native, name, label, row, menu, create } of sources) {
    const [short, icon] = compactItems[name] || [label];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cgpt-grid-btn';
    button.setAttribute('aria-label', label || short);
    button.title = label || short;
    if (icon) button.innerHTML = modusIcon(icon);
    else {
      const svg = native.querySelector('svg').cloneNode(true);
      svg.setAttribute('aria-hidden', 'true');
      svg.classList.add('cgpt-icon');
      svg.removeAttribute('id');
      button.append(svg);
    }
    const title = document.createElement('span');
    title.textContent = short;
    button.append(title);
    if (menu) {
      native.dataset.cgptExploreSource = '1';
      native.setAttribute('tabindex', '-1');
      native.setAttribute('aria-hidden', 'true');
      _connectExploreShortcut(button, native);
    } else {
      row.dataset.cgptGridHidden = '1';
      button.addEventListener('click', () => { if (native.isConnected) native.click(); });
    }
    group.append(button);
    if (create) {
      const plus = document.createElement('button');
      plus.type = 'button';
      plus.className = 'cgpt-grid-btn';
      plus.title = create.getAttribute('aria-label') || create.title || create.textContent.trim();
      plus.setAttribute('aria-label', plus.title);
      plus.innerHTML = modusIcon('plus');
      plus.onclick = () => { if (create.isConnected) create.click(); };
      group.append(plus);
    }
  }
  first.before(group);
  compactRoot = root;
  root.dataset.modusCompact = '1';
  compactSources = sources;
}

// ---------------------------------------------------------------------------
// FEATURE 8 — Date Groups
// ---------------------------------------------------------------------------
let dateGroupsScheduled = false;
let collapsedDates = new WeakMap();
let hiddenDateRows = new Set();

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

// Resolve the row structurally. Its actions have no layout while collapsed.
function dateGroupRow(link, nav, singleRows) {
  let row = link;
  for (let parent = link.parentElement; parent && parent !== nav; parent = parent.parentElement) {
    if (parent.matches('ul, ol, section, aside, nav, [role="list"], [role="navigation"]')) break;
    if (!singleRows.has(parent)) {
      singleRows.set(parent, parent.querySelectorAll('a[href]').length === 1 &&
        !parent.querySelector('h1, h2, h3, h4, [role="heading"]'));
    }
    if (!singleRows.get(parent)) break;
    // A native action wrapper often sits inside a second, per-chat list item.
    row = parent;
    if (parent.matches('li, [role="listitem"]')) break;
  }
  return row;
}

function setupDateGroups() {
  const nav = findHistorySidebar();
  if (!nav) return;
  const singleRows = new Map();
  const headings = new Set(nav.querySelectorAll('[data-cgpt-dg-hdr]'));
  const hidden = new Set();
  let previous;
  for (const link of sidebarChatLinks(nav)) {
    const date = conversationDates.get(conversationId(link.pathname));
    const bucket = date ? _bucket(date.time) : null;
    if (!bucket) { previous = null; continue; }
    const row = dateGroupRow(link, nav, singleRows);
    const section = row.parentElement;
    if (!collapsedDates.has(section)) collapsedDates.set(section, new Set());
    const collapsed = collapsedDates.get(section);
    if (collapsed.has(bucket)) hidden.add(row);

    const before = row.previousElementSibling;
    const existing = headings.has(before) ? before : null;
    const contiguous = previous?.bucket === bucket && previous.section === section;
    previous = { bucket, section };
    if (contiguous) continue;

    let heading = existing;
    if (heading?.dataset.cgptDgHdr === bucket) {
      headings.delete(heading);
    } else {
      heading = document.createElement(row.matches('li') ? 'li' : 'div');
      heading.dataset.cgptDgHdr = bucket;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cgpt-dg-hdr';
      button.innerHTML = modusIcon('chevron');
      button.append(document.createTextNode(bucket));
      heading.append(button);
      row.before(heading);
    }
    const button = heading.firstElementChild;
    button.setAttribute('aria-expanded', String(!collapsed.has(bucket)));
    button.onclick = () => {
      if (!collapsed.delete(bucket)) collapsed.add(bucket);
      setupDateGroups();
    };
  }
  for (const heading of headings) heading.remove();
  for (const row of hiddenDateRows) if (!hidden.has(row)) row.classList.remove('cgpt-dg-hidden');
  for (const row of hidden) row.classList.add('cgpt-dg-hidden');
  hiddenDateRows = hidden;
}

function teardownDateGroups() {
  collapsedDates = new WeakMap();
  hiddenDateRows.clear();
  document.querySelectorAll('[data-cgpt-dg-hdr]').forEach(el => el.remove());
  document.querySelectorAll('.cgpt-dg-hidden').forEach(el => el.classList.remove('cgpt-dg-hidden'));
}

function _chatLinks(id) {
  return sidebarChatLinks(findHistorySidebar()).filter(link => conversationId(link.pathname) === id);
}

function _findChatLink(id) {
  const matches = _chatLinks(id);
  return matches.find(link => link.getClientRects().length && _findChatActions(link)) || matches[0] || null;
}

// ---------------------------------------------------------------------------
// FEATURE 10 — Export (improved, DOM-first)
// ---------------------------------------------------------------------------
const exportFormats = [
  { id: 'md', name: 'Markdown', extension: '.md', icon: 'file', summary: 'Keeps headings, lists and code' },
  { id: 'txt', name: 'Plain text', extension: '.txt', icon: 'rows', summary: 'A readable transcript for any editor' },
  { id: 'pdf', name: 'PDF', extension: '', icon: 'file', summary: 'Choose a layout and preview the first page' },
  { id: 'json', name: 'JSON', extension: '.json', icon: 'code', summary: 'Structured data with message roles' },
  { id: 'ctx', name: 'Context package', extension: '.txt', icon: 'copy', summary: 'One chat, ready to share with another AI' },
];

function createPdfOptions(form, multiple) {
  const panel = form.querySelector('.cgpt-pdf');
  const host = form.querySelector('.cgpt-pdf-page');
  const caption = form.querySelector('.cgpt-pdf-caption');
  const layouts = [
    ['digest', 'Digest', 'Compact'],
    ['folio', 'Folio', 'Editorial'],
    ['blueprint', 'Blueprint', 'Technical'],
  ];
  panel.innerHTML = '<legend>PDF layout</legend><div class="cgpt-layouts">' + layouts.map(([id, name, hint], index) =>
    '<label><input type="radio" name="layout" value="'+id+'" '+(index ? '' : 'checked')+'>'+
    '<span class="cgpt-specimen '+id+'" aria-hidden="true">Aa</span><strong>'+name+'</strong><small>'+hint+'</small></label>'
  ).join('')+'</div><label class="cgpt-pdf-mono"><input type="checkbox" name="mono">Black and white</label>'+
    (multiple ? '<fieldset class="cgpt-pdf-split"><legend>Save selected chats as</legend>'+
      '<label><input type="radio" name="batch" value="combined" required disabled>One PDF</label>'+
      '<label><input type="radio" name="batch" value="separate" required disabled>Separate PDFs</label></fieldset>' : '');
  const options = () => ({ layout: form.elements.layout.value, mono: form.elements.mono.checked });
  // Keep transcript markup out of the surrounding page and disable scripts.
  const root = host.attachShadow({ mode:'closed' });
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox','');
  frame.setAttribute('scrolling', 'no');
  frame.title = 'First page preview';
  frame.tabIndex = -1;
  frame.style.cssText = 'border:0;width:210mm;height:297mm;transform-origin:top left;pointer-events:none;display:block';
  const resize = () => { frame.style.transform = 'scale(' + host.clientWidth / 794 + ')'; };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  observer?.observe(host);
  function show(active) {
    panel.hidden = !active;
    host.parentElement.hidden = !active;
    form.classList.toggle('cgpt-pdf-active', active);
    for (const input of panel.querySelectorAll('[name=batch]')) input.disabled = !active;
    if (!active) frame.remove();
  }
  function preview(chat, index) {
    caption.textContent = chat ? 'First page' + (multiple ? ' / Chat ' + (index + 1) : '') : 'Loading preview...';
    if (!chat) { frame.remove(); return; }
    frame.srcdoc = toPdfHtml(chat, { ...options(), preview:true });
    if (!frame.isConnected) root.append(frame);
    resize();
  }
  return { panel, options, show, preview, destroy: () => observer?.disconnect() };
}

function _showExportModal(ids) {
  if (!ids.length || document.getElementById('cgpt-export-sheet')) return;
  const focus = document.activeElement;
  const previousFocus = focus?.closest('#cgpt-ctx-popover') ? document.getElementById('cgpt-activity-button') : focus;
  const selected = ids.map(id => ({
    id, path: id === _chatIdFromPath() ? location.pathname : selectedChats.get(id),
  }));
  // Freeze the sidebar order before background tabs or navigation can change it.
  // Keep the original paths and stable selection order for unmounted rows.
  const rank = new Map();
  for (const link of sidebarChatLinks(findHistorySidebar())) {
    const id = conversationId(link.pathname);
    if (!rank.has(id)) rank.set(id, rank.size);
  }
  const pdfSelection = [...selected].sort((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size));
  const dialog = document.createElement('dialog');
  dialog.id = 'cgpt-export-sheet';
  dialog.className = 'cgpt-surface cgpt-glass cgpt-dialog';
  dialog.setAttribute('aria-labelledby', 'cgpt-export-title');
  dialog.innerHTML = `
    <form>
      <header class="cgpt-export-header">
        <div class="cgpt-export-emblem">${modusIcon('download')}</div>
        <button class="cgpt-ui-button cgpt-export-close" type="button" aria-label="Close export">${modusIcon('close')}</button>
        <h2 id="cgpt-export-title">${ids.length === 1 ? 'Export chat' : `Export ${ids.length} chats`}</h2>
        <p>${ids.some(id => id !== _chatIdFromPath()) ? 'Selected chats load one at a time in the background.' : 'Save a copy of the messages loaded in this chat.'}</p>
      </header>
      <fieldset>
        <legend>File format</legend>
        <div class="cgpt-export-formats"></div>
      </fieldset>
      <fieldset hidden class="cgpt-pdf"></fieldset>
      <div hidden class="cgpt-pdf-view">
        <div class="cgpt-pdf-page"></div>
        <span class="cgpt-pdf-caption"></span>
      </div>
      <footer class="cgpt-export-footer">
        <p role="status" class="cgpt-export-status" hidden></p>
        <label class="cgpt-use-saved" hidden><input type="checkbox"> Allow saved copies for unavailable chats</label>
        <button class="cgpt-ui-button cgpt-is-primary" type="submit">${modusIcon('download')}<span>Download .md</span></button>
        <button class="cgpt-ui-button cgpt-print-file" hidden type="submit">Download printable HTML</button>
      </footer>
    </form>`;

  const form = dialog.querySelector('form');
  const list = dialog.querySelector('.cgpt-export-formats');
  const fields = dialog.querySelector('fieldset');
  const state = dialog.querySelector('.cgpt-export-status');
  const submit = dialog.querySelector('[type="submit"]');
  const close = dialog.querySelector('.cgpt-export-close');
  const backup = dialog.querySelector('.cgpt-use-saved');
  let controller;
  const printFile = form.querySelector('.cgpt-print-file');
  const submitLabel = submit.querySelector('span');
  let format = exportFormats[0];
  const pdf = createPdfOptions(form, selected.length > 1);
  let previewController, jobs, loaded, previewChat, readyChats, index = 0;
  const separate = () => form.elements.batch?.value === 'separate';
  const buttonText = () => {
    if (format.id !== 'pdf') return 'Download ' + format.extension;
    if (separate()) return 'Print PDF ' + (index + 1) + ' of ' + selected.length;
    return readyChats ? 'Open print view' : 'Prepare PDF';
  };
  function resetPreview() {
    previewController?.abort();
    jobs = loaded = previewChat = readyChats = null;
  }
  function showPage(chat) {
    previewChat = chat;
    pdf.preview(chat, index);
  }
  function loadPreview() {
    resetPreview();
    const { signal } = previewController = new AbortController();
    showPage(null);
    state.classList.remove('cgpt-export-error');
    state.hidden = false;
    loaded = [];
    jobs = [];
    // One active helper, one promise per chat. Printing joins the same work
    // even if the user picks a layout or changes the batch mode mid-load.
    let tail = Promise.resolve();
    for (let i = index; i < pdfSelection.length; i++) {
      jobs[i] = tail = tail.then(async () => {
        if (signal.aborted) return;
        try {
          const chat = await readExportChat(pdfSelection[i], i, selected.length, state, signal, backup, true,
            i === index ? page => { if (!signal.aborted && i === index) showPage(page); } : undefined);
          if (signal.aborted) return;
          loaded[i] = chat;
          if (i === index) showPage(chat);
          return { chat };
        } catch (error) {
          if (signal.aborted) return;
          if (i === index && !previewChat) form.querySelector('.cgpt-pdf-caption').textContent = 'Preview unavailable';
          return { error };
        }
      });
    }
    Promise.all(jobs.slice(index)).then(results => {
      if (signal.aborted || controller) return;
      const failed = results.find(result => result?.error);
      state.hidden = !failed;
      if (failed) {
        state.textContent = failed.error.message;
        state.classList.add('cgpt-export-error');
      }
    });
  }
  pdf.panel.addEventListener('change', event => {
    if (previewChat && event.target.name !== 'batch') pdf.preview(previewChat, index);
    if (readyChats && readyChats.length !== (separate() ? 1 : selected.length)) readyChats = null;
    submitLabel.textContent = buttonText();
  });
  backup.addEventListener('change', () => {
    if (format.id === 'pdf' && !controller) {
      loadPreview();
      submitLabel.textContent = buttonText();
    }
  });

  for (const option of exportFormats.filter(item => item.id !== 'ctx' || ids.length === 1)) {
    const label = document.createElement('label');
    label.className = 'cgpt-format-option';
    label.innerHTML = `
      <input type="radio" name="format" value="${option.id}">
      <span class="cgpt-format-icon">${modusIcon(option.icon)}</span>
      <span class="cgpt-format-copy"><strong>${option.name}</strong><small>${option.summary}</small></span>
      <span class="cgpt-format-extension">${option.extension}</span>
      <span class="cgpt-format-mark">${modusIcon('check')}</span>`;
    const radio = label.querySelector('input');
    radio.checked = option === format;
    radio.addEventListener('change', () => {
      resetPreview();
      format = option;
      index = 0;
      const split = form.querySelector('.cgpt-pdf-split');
      if (split) split.disabled = false;
      pdf.show(option.id === 'pdf');
      printFile.hidden = option.id !== 'pdf';
      submitLabel.textContent = buttonText();
      state.hidden = true;
      if (option.id === 'pdf') loadPreview();
    });
    list.append(label);
  }
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => {
    if (!submit.disabled && _clickedDialogBackdrop(event)) dialog.close();
  });
  dialog.addEventListener('close', () => {
    controller?.abort();
    resetPreview();
    pdf.destroy();
    dialog.remove();
    previousFocus?.focus({ preventScroll: true });
  }, { once: true });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled || !event.isTrusted) return;
    controller = new AbortController();
    const { signal } = controller;
    const offline = event.submitter === printFile;
    let advance = false;
    try {
      submit.disabled = printFile.disabled = fields.disabled = pdf.panel.disabled = backup.querySelector('input').disabled = true;
      close.setAttribute('aria-label', 'Cancel export');
      submitLabel.textContent = 'Preparing export';
      state.hidden = false;
      state.classList.remove('cgpt-export-error');
      if (format.id !== 'pdf') {
        const convos = await readSelection(selected, format.id, state, signal, backup);
        downloadSelection(format.id, convos);
        dialog.close();
        return;
      }
      if (!readyChats) {
        if (!jobs) loadPreview();
        const results = await Promise.all(separate() ? [jobs[index]] : jobs);
        signal.throwIfAborted();
        const failure = results.find(result => result.error);
        if (failure) {
          jobs = null;
          throw failure.error;
        }
        readyChats = results.map(result => result.chat);
        if (!offline && navigator.userActivation?.isActive === false) {
          state.textContent = 'PDF ready. Open the print view and choose Save as PDF.';
          return;
        }
      }
      const html = toPdfHtml(readyChats, pdf.options());
      if (offline) {
        downloadBlob(html, 'Modus-report-' + (index + 1) + '.html', 'text/html');
      } else {
        state.hidden = false;
        state.textContent = 'Choose Save as PDF in the print dialog.';
        submitLabel.textContent = 'Opening print dialog';
        await printHtml(html, signal);
      }
      signal.throwIfAborted();
      if (separate() && index + 1 < selected.length) {
        index++;
        advance = true;
        form.querySelector('.cgpt-pdf-split').disabled = true;
      } else dialog.close();
    } catch (error) {
      if (signal.aborted) return;
      state.textContent = error.message;
      state.hidden = false;
      state.classList.add('cgpt-export-error');
    } finally {
      controller = null;
      submit.disabled = printFile.disabled = fields.disabled = pdf.panel.disabled = backup.querySelector('input').disabled = false;
      close.setAttribute('aria-label', 'Close export');
      if (advance) {
        readyChats = null;
        showPage(loaded[index]);
        state.hidden = Boolean(loaded[index]);
        if (!state.hidden) state.textContent = 'Loading chat ' + (index + 1) + ' of ' + selected.length + '...';
      }
      submitLabel.textContent = buttonText();
    }
  });
  (document.fullscreenElement || document.body).append(dialog);
  closeInspectorDetails();
  dialog.showModal();
  form.querySelector('input:checked')?.focus();
}

function exportCurrentChat() {
  const id = _chatIdFromPath();
  if (id) _showExportModal([id]);
}

async function readExportChat({ id, path }, index, total, progress, signal, backup, markdown, onPage) {
  signal.throwIfAborted();
  if (!_extCtxOk()) throw new Error('Refresh ChatGPT and try again.');
  const step = 'chat ' + (index + 1) + ' of ' + total;
  progress.textContent = 'Loading ' + step + '...';
  const opening = onPage && mountedOpening(id);
  if (opening) {
    onPage(opening);
    // Give the thumbnail a paint opportunity before walking a large DOM.
    await new Promise(resolve => setTimeout(resolve, 0));
    signal.throwIfAborted();
  }
  let convo = id === _chatIdFromPath() ? readTranscript(markdown) : null;
  if (!convo?.messages.length) {
    try {
      if (!path) throw new Error('The sidebar link is no longer available. Reselect the chat and retry.');
      convo = await loadExportChat(id, path, signal, () => {
        progress.textContent = 'Retrying ' + step + '...';
      }, markdown, count => {
        progress.textContent = 'Reading ' + step + ' (' + count + ' messages)';
      }, onPage);
    } catch (error) {
      signal.throwIfAborted();
      const saved = await exportLog(id).catch(() => null);
      signal.throwIfAborted();
      if (saved?.messages.length) backup.hidden = false;
      if (!backup.querySelector('input').checked || !saved?.messages.length) {
        throw new Error('Could not load ' + step + '. ' + error.message);
      }
      convo = saved;
    }
  }
  if (!convo.title) convo.title = _findChatLink(id)?.textContent.trim() || 'Untitled';
  return convo;
}

async function readSelection(selected, format, progress, signal, backup) {
  const convos = [];
  const markdown = format !== 'txt' && format !== 'ctx';
  for (let i = 0; i < selected.length; i++) {
    convos.push(await readExportChat(selected[i], i, selected.length, progress, signal, backup, markdown));
  }
  signal.throwIfAborted();
  return convos;
}

function downloadSelection(format, convos) {
  const date = new Date().toISOString().slice(0,10);
  const sanitize = t => (t||'chat').replace(/[^\p{L}\p{N}\s_-]/gu,'').trim().replace(/\s+/g,'_').slice(0,60)||'chat';
  const base = convos.length===1 ? `${sanitize(convos[0].title)}_${date}` : `chatgpt-export_${date}`;

  if (format==='md')   downloadBlob(toMarkdown(convos), `${base}.md`, 'text/markdown');
  if (format==='txt')  downloadBlob(toPlainText(convos), `${base}.txt`, 'text/plain');
  if (format==='json') downloadBlob(toJSON(convos), `${base}.json`, 'application/json');
  if (format==='ctx')  downloadBlob(toContextPackage(convos[0]), `${base}_context.txt`, 'text/plain');
}

// Batch sidebar and conversation updates on native DOM changes.
let refreshFrame = 0;
let logTimer = 0;
let lastPath = location.pathname;
let lastActivityChat = observedChatKey(lastPath, location.search);

function scheduleLog() {
  clearTimeout(logTimer);
  const chatId = _chatIdFromPath();
  if (readingForExport || !_s.saveTranscripts || !chatId || previouslyEncrypted.has(chatId)) return;
  logTimer = setTimeout(() => {
    if (!readingForExport && _extCtxOk() && _s.saveTranscripts && !previouslyEncrypted.has(chatId) && chatId === _chatIdFromPath()) {
      scanAndLog(chatId).catch(error => console.error('[Modus] Could not save chat log:', error.message));
    }
  }, 2200);
}

function scheduleRefresh() {
  if (!_uiReady || refreshFrame) return;
  refreshFrame = requestAnimationFrame(() => {
    refreshFrame = 0;
    if (!_extCtxOk()) return;
    if (_s.bulkActions) injectCheckboxes();
    if (_s.compactSidebar) setupCompactSidebar();
    if (_s.dateGroups) _scheduleDateGroups();
    positionInspector();
    setupTitleRename();
  });
}

function _onNav() {
  const chat = observedChatKey(location.pathname, location.search);
  if (!_uiReady || lastPath === location.pathname && lastActivityChat === chat) return;
  if (lastActivityChat === temporaryChatKey) forgetTemporaryActivity();
  lastPath = location.pathname;
  lastActivityChat = chat;
  closeInspectorDetails();
  setupTitleRename();
  scheduleRefresh();
  scheduleVirtualization();
  renderInspector();
  scheduleLog();
}

const layoutRegion = 'header, [role="banner"], [role="toolbar"], [role="tablist"], ' + sidebarLandmark;
const layoutRoots = layoutRegion + ', ' + transcriptSelector;
const localUi = '#cgpt-top-inspector, #cgpt-action-bar, #cgpt-export-sheet, #cgpt-icon-grid, .cgpt-bulk-modal, [data-cgpt-dg-hdr], [data-modus-title]';

const _mutObs = new MutationObserver(mutations => {
  if (!_extCtxOk()) { _mutObs.disconnect(); return; }
  _onNav();
  for (const mutation of mutations) {
    const element = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
    if (!element) continue;
    if (element.matches('[data-modus-title]') && !element.querySelector('.cgpt-title-rename')) scheduleRefresh();
    if (element.closest(localUi)) continue;

    const transcript = element.closest(transcriptSelector);
    if (transcript && !element.closest('header, [role="banner"], [role="toolbar"], [role="tablist"]')) {
      if (_s.saveTranscripts) scheduleLog();
      if (!_s.lagFix || transcriptFrame) continue;
      if (mutation.type === 'attributes' && mutation.attributeName === 'data-virtualized-turn') {
        scheduleVirtualization();
      } else if (mutation.type === 'childList' && !element.closest(messageSelector)) {
        const changed = [...mutation.addedNodes, ...mutation.removedNodes];
        if (changed.some(node => node.nodeType === 1 &&
            (node.matches(transcriptMarkers) || node.querySelector(transcriptMarkers)))) scheduleVirtualization();
      }
      continue;
    }

    if (mutation.type === 'characterData') continue;
    const changed = [...mutation.addedNodes, ...mutation.removedNodes].filter(node => node.nodeType === 1);
    if (changed.length && changed.every(node =>
        node.matches('[id^="cgpt-"], [class^="cgpt-"], [data-cgpt-dg-hdr], [data-modus-title]'))) continue;
    if (element.closest(layoutRegion) || changed.some(node => node.matches(layoutRoots) || node.querySelector(layoutRoots))) {
      scheduleRefresh();
      if (changed.some(node => node.matches(transcriptSelector) || node.querySelector(transcriptSelector))) {
        scheduleVirtualization();
        if (_s.saveTranscripts) scheduleLog();
      }
    }
  }
});

function observePageChanges() {
  _mutObs.observe(document.body, {
    childList: true, subtree: true, characterData: _s.saveTranscripts, attributes: true,
    attributeFilter: ['href', 'hidden', 'aria-hidden', 'inert', 'data-virtualized-turn'],
  });
}

window.navigation?.addEventListener('currententrychange', _onNav);
window.addEventListener('popstate', _onNav);
window.addEventListener('resize', scheduleRefresh);
document.addEventListener('fullscreenchange', scheduleRefresh);

// ---------------------------------------------------------------------------
// SETTINGS
// ---------------------------------------------------------------------------
function _apply(key) {
  switch (key) {
    case 'lagFix':
      if (_s.lagFix) observeMessages();
      else teardownVirtualization();
      break;
    case 'saveTranscripts':
      observePageChanges();
      scheduleLog();
      break;
    case 'bulkActions':
      if (_s.bulkActions) { injectCheckboxes(); break; }
      document.querySelectorAll('.cgpt-select-control').forEach(control => control.remove());
      document.querySelectorAll('.cgpt-select-row').forEach(row => row.classList.remove('cgpt-select-row'));
      document.querySelectorAll('[data-modus-select-position]').forEach(row => row.removeAttribute('data-modus-select-position'));
      document.querySelectorAll('.cgpt-bulk-item').forEach(link => {
        link.classList.remove('cgpt-bulk-item');
        delete link.dataset.cgptId;
      });
      document.getElementById('cgpt-action-bar')?.remove();
      selectedChats.clear(); _lastCb = null;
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
    if (!Object.hasOwn(DEFAULT_SETTINGS, key)) continue;
    const value = settingValue(key, change.newValue);
    if (_s[key] === value) continue;
    _s[key] = value;
    _apply(key);
  }
});

async function boot() {
  _s = await loadSettings();
  if (!_extCtxOk()) return;
  const legacy = await _storeGet(['cgpt_encrypted_ids']);
  for (const id of legacy.cgpt_encrypted_ids || []) previouslyEncrypted.add(id);
  scheduleVirtualization();
  renderInspector();
  observePageChanges();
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
