import { conversationId } from './context-data.js';
import { modusIcon } from './ui-icons.js';

let titleRename;

export function setupTitleRename() {
  const id = conversationId(location.pathname);
  const title = id && [...document.querySelectorAll('header [class*="conversation-title-inline"], header [data-testid="conversation-title"]')]
    .find(element => (element === titleRename?.title || element.getClientRects().length) && element.closest('header')?.querySelector('button[aria-label="Chat actions"]'));
  if (titleRename?.title === title && titleRename?.id === id && titleRename.button.isConnected) return;
  if (titleRename) {
    titleRename.button.remove();
    titleRename.editor?.remove();
    titleRename.title.removeAttribute('data-modus-title');
    titleRename.title.removeAttribute('data-modus-editing');
    titleRename = undefined;
  }
  if (!title) return;

  title.dataset.modusTitle = '';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cgpt-title-rename';
  button.setAttribute('aria-label', 'Rename chat');
  button.title = 'Rename chat';
  button.innerHTML = modusIcon('pencil');
  const record = { id, title, button };
  titleRename = record;
  title.append(button);
  button.addEventListener('click', () => editTitle(record));
}

function editTitle(record) {
  const { title, button, id } = record;
  if (record.editor?.isConnected || record.saving) return;
  const previous = title.textContent.trim();
  if (!previous) return;
  const editor = document.createElement('input');
  editor.type = 'text';
  editor.className = 'cgpt-title-input';
  editor.setAttribute('aria-label', 'Chat title');
  editor.value = previous;
  record.editor = editor;
  title.dataset.modusEditing = '';
  title.after(editor);
  editor.focus();
  editor.select();

  let finished = false;
  const finish = async (save, focus = false) => {
    if (finished) return;
    finished = true;
    const value = editor.value.trim();
    editor.remove();
    delete title.dataset.modusEditing;
    record.editor = null;
    if (!save || !value || value === previous || conversationId(location.pathname) !== id) {
      if (focus) button.focus();
      return;
    }
    record.saving = true;
    try {
      const ok = await submitNativeRename(record, value);
      if (!ok && conversationId(location.pathname) === id) {
        button.title = 'Rename chat using ChatGPT’s Chat actions menu';
        if (focus && !document.querySelector('[role="dialog"] input[aria-label="Chat title"]')) button.focus();
      }
    } finally {
      record.saving = false;
    }
  };
  editor.addEventListener('keydown', event => {
    if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    finish(event.key === 'Enter', true).catch(() => {});
  });
  editor.addEventListener('blur', () => finish(true).catch(() => {}), { once: true });
}

async function submitNativeRename({ title, id }, value) {
  const trigger = title.closest('header')?.querySelector('button[aria-label="Chat actions"]');
  const active = () => trigger?.isConnected && conversationId(location.pathname) === id;
  if (!active() || document.querySelector('[role="dialog"] input[aria-label="Chat title"]')) return false;
  if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
  const option = () => {
    const linked = document.getElementById(trigger.getAttribute('aria-controls') || '');
    const menu = linked || [...document.querySelectorAll('[role="menu"]')].find(node =>
      node.getAttribute('aria-labelledby') === trigger.id || node.getAttribute('aria-label') === 'Chat actions');
    return menu && _nativeControl(menu, '[role="menuitem"], button', 'rename');
  };
  if (!option() && trigger.getAttribute('aria-expanded') !== 'true') {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  }
  const rename = await _waitForControl(() => active() && option());
  if (!rename || !active()) return false;
  rename.click();
  const field = await _waitForControl(() => active() && document.querySelector('[role="dialog"] input[aria-label="Chat title"]'));
  if (!field || !active()) return false;
  if (field.maxLength > 0 && value.length > field.maxLength) { field.focus(); return false; }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!setter) return false;
  setter.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  // Let React reconcile the native validation before invoking Save.
  const owner = field.closest('[role="dialog"]');
  const save = await _waitForControl(() => active() && field.isConnected &&
    _nativeControl(owner, 'button:not(:disabled):not([aria-disabled="true"])', 'save'));
  if (!save || !active() || field.value !== value) return false;
  save.click();
  return true;
}
