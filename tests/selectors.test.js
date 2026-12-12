import { it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { findSidebarRoot, findHistorySidebar, sidebarChatLinks } from '../src/compat/selectors.js';
import { conversationId } from '../src/context-data.js';

function page(t, html) {
  const { window } = new JSDOM(html, { url: 'https://chatgpt.com/' });
  t.after(() => window.close());
  return window.document;
}

it('recognizes saved, guest and project routes and rejects invalid IDs', () => {
  for (const path of ['/c/test', '/uc/test/', '/g/project/c/test']) assert.equal(conversationId(path), 'test');
  assert.equal(conversationId('/c/WEB%3Atemp'), 'WEB:temp');
  for (const path of ['/', '/c/', '/c/bad%2Fpath', '/uc/%xx', null]) assert.equal(conversationId(path), null);
});

it('keeps sidebar shortcuts out of chat messages and dialogs', t => {
  const doc = page(t, `<nav aria-label="Sidebar"><a href="/">New chat</a></nav>
    <main><a href="/images">Images</a></main><div role="dialog"><a href="/apps">Apps</a></div>`);
  assert.equal(findSidebarRoot(doc), doc.querySelector('nav'));
  assert.equal(findHistorySidebar(doc), null);
});

it('does not promote transcript navigation or its surrounding shell to a sidebar', t => {
  const doc = page(t, `<div id="shell">
    <aside><a href="/c/real">Saved</a></aside>
    <section role="region" aria-label="Conversation"><nav>
      <a href="/">Home</a><a href="/c/a">Citation</a><a href="/c/b">Citation</a>
    </nav></section>
  </div>`);
  assert.equal(findHistorySidebar(doc), doc.querySelector('aside'));
  assert.equal(findSidebarRoot(doc), doc.querySelector('aside'));
  assert.deepEqual(sidebarChatLinks(doc.getElementById('shell')).map(link => link.textContent), ['Saved']);
});

it('finds the shared sidebar across split navigation regions', t => {
  const doc = page(t, `<div class="sidebar-shell">
    <nav aria-label="Sidebar"><a href="/">New chat</a></nav>
    <nav aria-label="Chat history"><a href="/images">Images</a><a href="/c/abc-123">Chat</a></nav>
  </div>`);
  assert.equal(findSidebarRoot(doc), doc.querySelector('.sidebar-shell'));
});

it('offers selection only for valid local chats outside messages and hidden menus', t => {
  const doc = page(t, `<aside><a href="/uc/guest?x">Guest</a><a href="/g/a/c/b#x">Project</a>
    <a href="https://example.com/c/other">Other</a><a href="/c/test%2Ffile">Invalid</a>
    <a href="/c/%ZZ">Invalid escape</a><div hidden><a href="/c/hidden">Hidden</a></div>
    <div role="menu"><a href="/c/menu">Menu</a></div></aside><main><a href="/c/body">Body</a></main>`);
  assert.deepEqual(sidebarChatLinks(findHistorySidebar(doc)).map(a => a.textContent), ['Guest', 'Project']);
});
