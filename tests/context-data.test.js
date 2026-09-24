import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildContextSnapshot, formatTokenCount } from '../src/context-data.js';

describe('API context data', () => {
  it('uses conversation API model and usage without inventing a context total', () => {
    const snapshot = buildContextSnapshot({
      conversation: {
        default_model_slug: 'gpt-4o',
        mapping: {
          n: {
            message: {
              metadata: { usage: { prompt_tokens: 128000, completion_tokens: 0 } },
            },
          },
        },
      },
      models: { models: [{ slug: 'gpt-4o', title: 'GPT-4o' }] },
    });

    assert.equal(snapshot.model.slug, 'gpt-4o');
    assert.equal(snapshot.model.title, 'GPT-4o');
    assert.equal(snapshot.model.source, 'conversation.default_model_slug');
    assert.equal(snapshot.context.usedTokens, 128000);
    assert.equal(snapshot.context.totalTokens, null);
    assert.equal(snapshot.context.totalSource, 'unavailable');
  });

  it('accepts an explicit API context limit and API quota rows', () => {
    const snapshot = buildContextSnapshot({
      conversation: {
        default_model_slug: 'gpt-5-6',
        context_window: 262144,
        mapping: { n: { message: { metadata: { usage: { input_tokens: 4200 } } } } },
      },
      models: { models: [{ slug: 'gpt-5-6', title: 'GPT-5.6 Luna' }] },
      init: {
        limits_progress: [{ feature_name: 'image_generation', remaining: 7, reset_after: 3600 }],
        blocked_features: [{ name: 'canvas' }],
      },
      account: { accounts: { default: { account: { plan_display_name: 'Free' } } } },
      images: { daily_upload_limit: 10, remaining: 3, reset_at: '2026-09-24T00:00:00Z' },
    });

    assert.equal(snapshot.context.usedTokens, 4200);
    assert.equal(snapshot.context.totalTokens, 262144);
    assert.equal(snapshot.context.totalSource, 'conversation.context_window');
    assert.deepEqual(snapshot.limits[0], {
      feature: 'image_generation',
      remaining: 7,
      resetAfter: 3600,
      source: 'conversation_init.limits_progress',
    });
    assert.deepEqual(snapshot.uploads, {
      available: true,
      limit: 10,
      remaining: 3,
      resetAt: '2026-09-24T00:00:00Z',
      source: 'images.bootstrap',
    });
    assert.equal(snapshot.account.plan, 'Free');
    assert.deepEqual(snapshot.blockedFeatures, ['canvas']);
  });

  it('does not treat model max output tokens as a context window', () => {
    const snapshot = buildContextSnapshot({
      conversation: { default_model_slug: 'gpt-5-6', mapping: {} },
      models: { models: [{ slug: 'gpt-5-6', max_tokens: 34834 }] },
    });

    assert.equal(snapshot.context.totalTokens, null);
    assert.equal(formatTokenCount(128000), '128k');
    assert.equal(formatTokenCount(999), '999');
    assert.equal(formatTokenCount(null), 'Not reported');
  });
});
