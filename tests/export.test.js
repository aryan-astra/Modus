// ===========================================================================
// ChatGPT Enhanced - Export Module Tests
// ===========================================================================
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { JSDOM } from 'jsdom';
import { extractFromDOM, toMarkdown, toPlainText, toJSON, toContextPackage, toPdfHtml } from '../src/export.js';

describe('Export Module', () => {
  const sampleConvo = {
    chatId: 'test-123',
    title: 'Test Conversation',
    model: 'gpt-4o',
    messageCount: 2,
    messages: [
      { role: 'user', text: 'Hello!' },
      { role: 'assistant', text: 'Hi there! How can I help?' },
    ],
  };

  it('keeps mixed layouts in order and exports nested turns just once', t => {
    const { window } = new JSDOM(`
      <main>
        <div data-message-role="user" data-message-id="a">First</div>
        <div data-chatgpt-search-unit-key="turn:1:assistant">
          <div data-message-author-role="assistant"><div data-response-body>Second</div></div>
        </div>
        <div data-message-author-role="user"><div data-chatgpt-search-unit-key="turn:2:user">
          <div data-user-message-bubble>Third</div></div><button>Copy</button>
        </div>
        <div data-message-role="assistant" data-message-id="d">Fourth</div>
        <div data-message-role="assistant" data-message-id="d">Fourth</div>
      </main>`, { url: 'https://chatgpt.com/c/mixed' });
    t.after(() => window.close());
    assert.deepEqual(extractFromDOM(window.document).messages.map(m => m.text), ['First', 'Second', 'Third', 'Fourth']);
  });

  it('exports modern ChatGPT turns and retains heading, list and code formatting', t => {
    const { window } = new JSDOM(`<title>Browser chat</title>
      <button id="cgpt-activity-button" data-response-model="Stale badge"></button>
      <div role="region" aria-label="Conversation">
        <div data-chatgpt-search-unit-key="turn:0:user"><div data-user-message-bubble>Example question</div><button>Copy message</button></div>
        <div data-chatgpt-search-unit-key="turn:1:assistant"><div data-response-body>
          <h2>Answer</h2><ul><li>One</li></ul><pre><code class="language-js">const x = 2 * 3;</code></pre>
        </div><button>Copy response</button></div>
      </div>`, { url: 'https://chatgpt.com/c/sample' });
    t.after(() => window.close());
    assert.equal(extractFromDOM(window.document).model, null);
    const chat = extractFromDOM(window.document, 'Observed model');
    assert.equal(chat.title, 'Browser chat');
    assert.equal(chat.model, 'Observed model');
    assert.equal(chat.messageCount, 2);
    assert.match(toMarkdown(chat), /## Answer[\s\S]*- One[\s\S]*```js/);
    assert.doesNotMatch(toPlainText(chat), /Copy response|Copy message/);
    assert.match(toPdfHtml(chat), /<pre class="cb"><code>const x = 2 \* 3;<\/code><\/pre>/);
  });

  it('escapes the model and title in printed exports', () => {
    const pdf = toPdfHtml({ ...sampleConvo, model: '<img>', title: '<script>' });
    assert.match(pdf, /&lt;img&gt;/);
    assert.doesNotMatch(pdf, /<img>|<script>/);
  });

  it('prints the model and source by chat rather than labeling every chat with the first model', () => {
    const html = toPdfHtml([
      { ...sampleConvo, source: 'DOM' },
      { ...sampleConvo, title: 'Second', model: null, source: 'Saved transcript' },
    ]);
    const { window } = new JSDOM(html);
    const labels = [...window.document.querySelectorAll('.ctitle + .meta')].map(node => node.textContent);
    assert.deepEqual(labels, ['Model: gpt-4oSource: DOM', 'Model: Not reportedSource: Saved transcript']);
    assert.equal(window.document.querySelector('.meta').textContent.includes('gpt-4o'), false);
    window.close();
  });

  describe('toMarkdown', () => {
    it('should produce valid Markdown', () => {
      const md = toMarkdown(sampleConvo);
      assert.ok(md.includes('# Test Conversation'));
      assert.ok(md.includes('## USER'));
      assert.ok(md.includes('Hello!'));
      assert.ok(md.includes('## ASSISTANT'));
      assert.ok(md.includes('Hi there! How can I help?'));
      assert.ok(md.includes('Model: gpt-4o'));
    });

    it('should handle multiple conversations with separator', () => {
      const md = toMarkdown([sampleConvo, { ...sampleConvo, title: 'Chat 2' }]);
      assert.ok(md.includes('---'));
      assert.ok(md.includes('# Chat 2'));
    });

    it('should handle empty messages', () => {
      const md = toMarkdown({ title: 'Empty', messages: [] });
      assert.ok(md.includes('# Empty'));
    });
  });

  describe('toPlainText', () => {
    it('should produce plain text output', () => {
      const txt = toPlainText(sampleConvo);
      assert.ok(txt.includes('TEST CONVERSATION'));
      assert.ok(txt.includes('[USER]'));
      assert.ok(txt.includes('Hello!'));
      assert.ok(txt.includes('[ASSISTANT]'));
    });

    it('should include separator for multiple convos', () => {
      const txt = toPlainText([sampleConvo, sampleConvo]);
      const sepCount = (txt.match(/^-{72}$/gm) || []).length;
      assert.ok(sepCount >= 2, 'Should have separators between conversations');
    });
  });

  describe('toJSON', () => {
    it('should produce valid JSON', () => {
      const json = toJSON(sampleConvo);
      const parsed = JSON.parse(json);
      assert.equal(parsed.format, 'chatgpt-enhanced-export');
      assert.equal(parsed.version, 1);
      assert.ok(Array.isArray(parsed.conversations));
      assert.equal(parsed.conversations[0].title, 'Test Conversation');
    });
  });

  describe('toContextPackage', () => {
    it('should produce a context package with system prompt', () => {
      const ctx = toContextPackage(sampleConvo);
      assert.ok(ctx.includes('You are receiving a conversation context'));
      assert.ok(ctx.includes('User: Hello!'));
      assert.ok(ctx.includes('Assistant: Hi there! How can I help?'));
      assert.ok(ctx.includes('Test Conversation'));
    });

    it('should handle empty conversation', () => {
      const ctx = toContextPackage({ title: 'Empty', messages: [] });
      assert.ok(ctx.includes('0 messages'));
    });

    it('should return empty string for null', () => {
      assert.equal(toContextPackage(null), '');
    });
  });
});
