// ===========================================================================
// ChatGPT Enhanced - Export Module Tests
// ===========================================================================
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Inline the export functions for testing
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

function toJSON(convos) {
  if (!Array.isArray(convos)) convos = [convos];
  return JSON.stringify({
    format: 'chatgpt-enhanced-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    conversations: convos,
  }, null, 2);
}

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

  describe('parseApiResponse', () => {
    it('should parse a valid API response', () => {
      const data = {
        title: 'My Chat',
        default_model_slug: 'gpt-4o',
        current_node: 'node2',
        mapping: {
          node1: {
            parent: null,
            message: {
              author: { role: 'user' },
              content: { parts: ['Hello'] },
              create_time: 1000,
            },
          },
          node2: {
            parent: 'node1',
            message: {
              author: { role: 'assistant' },
              content: { parts: ['Hi there'] },
              create_time: 2000,
            },
          },
        },
      };

      const result = parseApiResponse(data, 'abc');
      assert.ok(result, 'Should return parsed data');
      assert.equal(result.chatId, 'abc');
      assert.equal(result.title, 'My Chat');
      assert.equal(result.model, 'gpt-4o');
      assert.equal(result.messageCount, 2);
      // Messages should be in order: user first, then assistant
      assert.equal(result.messages[0].role, 'user');
      assert.equal(result.messages[0].text, 'Hello');
      assert.equal(result.messages[1].role, 'assistant');
      assert.equal(result.messages[1].text, 'Hi there');
    });

    it('should handle null/missing data', () => {
      assert.equal(parseApiResponse(null, 'id'), null);
      assert.equal(parseApiResponse({}, 'id'), null);
      // mapping: {} is valid but produces empty messages
      const emptyResult = parseApiResponse({ mapping: {} }, 'id');
      assert.ok(emptyResult, 'Should return result even with empty mapping');
      assert.equal(emptyResult.messageCount, 0);
    });

    it('should handle new content format (objects in parts)', () => {
      const data = {
        title: 'Test',
        current_node: 'n1',
        mapping: {
          n1: {
            parent: null,
            message: {
              author: { role: 'user' },
              content: { parts: [{ type: 'text', text: 'New format' }] },
            },
          },
        },
      };
      const result = parseApiResponse(data, 'id');
      assert.ok(result);
      assert.equal(result.messages[0].text, 'New format');
    });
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
