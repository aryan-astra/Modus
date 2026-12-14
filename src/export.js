import { renderPdf } from './pdf.js';
import { conversationId } from './context-data.js';

const modern = '[data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"]';
const legacy = '[data-message-author-role="user"], [data-message-author-role="assistant"], [data-message-role="user"], [data-message-role="assistant"]';
export const messageSelector = modern + ', ' + legacy;
export function transcriptTurns(doc) {
  const transcript = doc.querySelector('[role="region"][aria-label="Conversation"]') || doc.querySelector('main, [role="main"]');
  const nodes = (transcript || doc).querySelectorAll(messageSelector);
  // Count each turn once, even when ChatGPT nests legacy role markers.
  return Array.from(nodes).filter(node => node.matches(modern) ||
    (!node.closest(modern) && !node.querySelector(modern)));
}

export function extractFromDOM(doc = document, model = null, { keys, markdown: rich = true, cache, limit = Infinity } = {}) {
  const chatId = conversationId(doc.location.pathname);
  if (!chatId) return null;

  const titleEl = doc.querySelector('[data-testid="conversation-title"], nav a[aria-current="page"], [aria-label="Chat history"] a[aria-current="page"]');
  const title = titleEl?.textContent.trim() || doc.title.trim() || 'Untitled';

  const turns = transcriptTurns(doc);
  const seen = new Set();
  const msgs = [];
  // One page can contain both layouts, including two wrappers for one turn.
  for (const node of turns) {
    if (msgs.length >= limit) break;
    const modernTurn = node.matches(modern);
    const role = node.getAttribute('data-chatgpt-search-unit-key')?.split(':').at(-1) ||
      node.getAttribute('data-message-author-role') || node.getAttribute('data-message-role');
    const id = node.getAttribute('data-chatgpt-search-unit-key') || node.getAttribute('data-message-id');
    if (id && seen.has(id)) continue;
    const selectors = role === 'user'
      ? '[data-user-message-bubble], [data-submit-message-animation-target], [data-message-content]'
      : '[data-response-body], [data-markdown-text-style], .markdown, [data-message-content]';
    // A single answer can have sibling text blocks. Keep their outermost
    // containers in DOM order so nested Markdown never duplicates text.
    const bodies = Array.from(node.querySelectorAll(selectors)).filter(body => {
      const parent = body.parentElement?.closest(selectors);
      return !parent || !node.contains(parent);
    });
    if (!bodies.length && modernTurn) continue;
    if (!bodies.length) bodies.push(node);
    const text = bodies.map(body => (body.innerText || body.textContent || '').trim()).filter(Boolean).join('\n\n');
    if (!text) continue;
    if (id) seen.add(id);
    keys?.push(id);
    // ChatGPT can mount a prefix and render the rest on the next scroll.
    // Reuse formatted output only when unchanged, or when a previously
    // complete reply collapses back to a prefix as it leaves the viewport.
    const prior = id && cache?.get(id);
    if (prior && prior.text.startsWith(text)) {
      msgs.push(prior);
      continue;
    }
    const markdown = rich && role === 'assistant' ? bodies.map(exportMarkdownNode).join('\n\n').trim() : '';
    msgs.push({ role, text, ...(markdown && markdown !== text ? { markdown } : {}) });
  }
  return {
    chatId, title, model, exportedAt: new Date().toISOString(),
    messageCount: msgs.length, messages: msgs, source: 'DOM',
  };
}

function exportMarkdownNode(node) {
  if (node.nodeType === 3) return node.textContent;
  if (node.nodeType !== 1 || node.matches('button, [role="button"], [hidden], [aria-hidden="true"], [data-markdown-copy="exclude"]')) return '';
  const tag = node.tagName;
  if (tag === 'BR') return '\n';
  if (tag === 'PRE') {
    const code = node.querySelector('code') || node;
    const fence = '`'.repeat(Math.max(3, ...[...code.textContent.matchAll(/`+/g)].map(match => match[0].length + 1)));
    const language = code.className?.match?.(/(?:^|\s)language-([\w+-]+)/)?.[1] || '';
    return `\n\n${fence}${language}\n${code.textContent.replace(/\n$/, '')}\n${fence}\n\n`;
  }
  if (tag === 'TABLE') {
    const rows = [...node.rows].map(row => [...row.cells].map(cell =>
      exportMarkdownNode(cell).trim().replace(/\s+/g, ' ').replaceAll('|', '\\|')));
    if (!rows.length) return '';
    rows.splice(1, 0, rows[0].map(() => '---'));
    return '\n\n' + rows.map(row => '| ' + row.join(' | ') + ' |').join('\n') + '\n\n';
  }
  const content = [...node.childNodes].map(exportMarkdownNode).join('');
  if (!content.trim()) return content;
  if (tag === 'CODE') {
    const fence = '`'.repeat(1 + Math.max(0, ...[...content.matchAll(/`+/g)].map(match => match[0].length)));
    const inner = content.startsWith('`') || content.endsWith('`') ? ` ${content} ` : content;
    return fence + inner + fence;
  }
  if (/^H[1-6]$/.test(tag)) return `\n${'#'.repeat(Number(tag[1]))} ${content.trim()}\n\n`;
  if (tag === 'STRONG' || tag === 'B') return `**${content.trim()}**`;
  if (tag === 'EM' || tag === 'I') return `*${content.trim()}*`;
  if (tag === 'A' && /^https?:/i.test(node.href)) return `[${content.trim()}](<${node.href}>)`;
  if (tag === 'LI') {
    const list = node.parentElement;
    const marker = list?.tagName === 'OL' ? `${list.start + [...list.children].indexOf(node)}.` : '-';
    return `${marker} ${content.trim()}\n`;
  }
  if (tag === 'BLOCKQUOTE') return `\n${content.trim().split('\n').map(line => '> ' + line).join('\n')}\n\n`;
  if (['P', 'UL', 'OL'].includes(tag)) return `${content.trimEnd()}\n\n`;
  return content;
}

/**
 * Build a Markdown export from conversation data.
 */
export function toMarkdown(convos) {
  if (!Array.isArray(convos)) convos = [convos];
  const date = new Date().toISOString().slice(0, 10);
  const out = [];
  convos.forEach((c, ci) => {
    const msgs = Array.isArray(c?.messages) ? c.messages : [];
    if (ci > 0) out.push('', '---', '');
    out.push('# ' + (c?.title || 'Untitled'), '');
    out.push('Model: ' + (c?.model || 'Not reported'));
    out.push('Exported: ' + date);
    out.push('Source: ' + (c?.source || 'Modus'));
    if (c?.messageCount !== undefined) out.push('Messages: ' + c.messageCount);
    out.push('');
    msgs.forEach(m => {
      const role = m?.role === 'user' ? 'USER' : 'ASSISTANT';
      out.push('## ' + role, '');
      out.push(m?.markdown || (typeof m?.text === 'string' ? m.text : ''));
      out.push('');
    });
  });
  return out.join('\n');
}

/**
 * Build a plain text export.
 */
export function toPlainText(convos) {
  if (!Array.isArray(convos)) convos = [convos];
  const SEP = '-'.repeat(72);
  const date = new Date().toISOString().slice(0, 10);
  const out = [];
  convos.forEach((c, ci) => {
    const msgs = Array.isArray(c?.messages) ? c.messages : [];
    if (ci > 0) out.push('', SEP, '');
    out.push((c?.title || 'UNTITLED').toUpperCase(), '');
    out.push('Model:    ' + (c?.model || 'Not reported'));
    out.push('Exported: ' + date);
    out.push('Source:   ' + (c?.source || 'Modus'));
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
export function toJSON(convos) {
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
export function toContextPackage(convo) {
  if (!convo) return '';
  const msgs = Array.isArray(convo.messages) ? convo.messages : [];
  const sysPrompt = `You are receiving a conversation context from Modus. This export contains ${msgs.length} messages:\n\n`;
  const history = msgs.map(m => {
    const role = m.role === 'user' ? 'User' : 'Assistant';
    return `${role}: ${m.text}`;
  }).join('\n\n');
  return sysPrompt + history + `\n\n---\nEnd of conversation "${convo.title || 'Untitled'}". Model: ${convo.model || 'Not reported'}`;
}

/**
 * Build HTML for PDF printing.
 */
export function toPdfHtml(convos, options) {
  return renderPdf(Array.isArray(convos) ? convos : [convos], options);
}

/**
 * Download a blob with the given filename.
 */
export function downloadBlob(content, filename, mime) {
  const blob = new Blob([content], { type: mime + ';charset=utf-8' });
  // A download click can be cancelled by the host without notifying the page.
  // Keep the exact file available until dismissed, without persisting chats.
  document.querySelector('.cgpt-file-ready')?.remove();
  const box = document.createElement('dialog');
  box.className = 'cgpt-surface cgpt-glass cgpt-file-ready';
  box.setAttribute('aria-label', 'Export ready');
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  box.append(status);
  function action(label, run) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.className = 'cgpt-ui-button';
    button.addEventListener('click', async event => {
      if (!event.isTrusted || button.disabled) return;
      button.disabled = true;
      try { await run(); }
      catch (error) {
        status.textContent = error.name === 'AbortError' ? 'Save canceled' : 'Unavailable here. Try another option.';
      } finally { button.disabled = false; }
    });
    box.append(button);
  }
  function download() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    box.append(a);
    try { a.click(); } finally {
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    status.textContent = mime === 'text/html' ? 'Open the HTML file to print or save as PDF.' : 'Download requested. Missing file?';
  }
  action('Retry', download);
  if (typeof window.showSaveFilePicker === 'function') action('Save as', async () => {
    const handle = await window.showSaveFilePicker({ suggestedName: filename });
    const writer = await handle.createWritable();
    try {
      await writer.write(blob);
      await writer.close();
      status.textContent = 'File saved';
    } catch (error) {
      await writer.abort().catch(() => {});
      throw error;
    }
  });
  action('Copy', async () => {
    try {
      await navigator.clipboard.writeText(content);
      status.textContent = 'Copied to clipboard';
    } catch {
      const host = document.createElement('div');
      box.append(host);
      const field = document.createElement('textarea');
      host.attachShadow({ mode:'closed' }).append(field);
      field.value = content;
      field.select();
      const copied = document.execCommand?.('copy');
      if (copied) host.remove();
      status.textContent = copied ? 'Copied to clipboard' : 'Press Ctrl+C or Cmd+C to copy';
    }
  });
  action('Done', () => box.close());
  box.addEventListener('close', () => box.remove(), { once:true });
  (document.fullscreenElement || document.body).append(box);
  if (mime === 'text/html') box.showModal();
  else box.show();
  try { download(); } catch { status.textContent = 'Download blocked. Try another option.'; }
}

// Keep the complete report separate from the one-page thumbnail. Some
// embedded browsers silently ignore print(), so check for beforeprint.
export async function printHtml(html, signal) {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-10000px;top:0;pointer-events:none';
  host.setAttribute('aria-hidden', 'true');
  const frame = document.createElement('iframe');
  frame.title = 'Print transcript';
  frame.style.cssText = 'width:210mm;height:297mm;border:none';
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  host.attachShadow({ mode:'closed' }).append(frame);
  document.body.append(host);
  let started = false;
  try {
    const view = frame.contentWindow;
    const doc = view.document;
    doc.open();
    doc.write(html);
    doc.close();
    view.addEventListener('beforeprint', () => { started = true; }, { once:true });
    view.addEventListener('afterprint', () => host.remove(), { once:true });
    await new Promise(resolve => setTimeout(resolve, 50));
    signal?.throwIfAborted();
    view.print();
    if (!started) await new Promise(resolve => setTimeout(resolve, 500));
    if (started) {
      if (host.isConnected) setTimeout(() => host.remove(), 120000);
      return;
    }
  } catch {
    // Fall through to a self-contained report that can be printed offline.
  }
  host.remove();
  signal?.throwIfAborted();
  downloadBlob(html, 'Modus-report.html', 'text/html');
}
