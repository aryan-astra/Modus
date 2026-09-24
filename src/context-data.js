const finiteNumber = value => typeof value === 'number' && Number.isFinite(value) ? value : null;

const firstNumber = (value, keys) => {
  if (!value || typeof value !== 'object') return null;
  for (const key of keys) {
    const result = finiteNumber(value[key]);
    if (result !== null) return result;
  }
  return null;
};

const firstString = (value, keys) => {
  if (!value || typeof value !== 'object') return null;
  for (const key of keys) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
  }
  return null;
};

const findField = (value, keys, depth = 0) => {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      const result = value[key];
      if (result !== null && result !== undefined && (typeof result !== 'object' || result === null)) {
        return { value: result, path: key };
      }
    }
  }
  for (const [key, child] of Object.entries(value)) {
    if (!child || typeof child !== 'object') continue;
    const result = findField(child, keys, depth + 1);
    if (result) return { value: result.value, path: `${key}.${result.path}` };
  }
  return null;
};

const getCurrentNode = (conversation, mapping) => {
  if (!mapping || typeof mapping !== 'object') return null;
  const current = conversation?.current_node && mapping[conversation.current_node];
  if (current) return current;
  const nodes = Object.values(mapping).filter(node => node?.message);
  return nodes[nodes.length - 1] || null;
};

const getUsage = conversation => {
  const mapping = conversation?.mapping;
  const current = getCurrentNode(conversation, mapping);
  const nodes = current ? [current, ...Object.values(mapping || {})] : Object.values(mapping || {});
  for (const node of nodes) {
    const usage = node?.message?.metadata?.usage;
    const used = firstNumber(usage, ['prompt_tokens', 'input_tokens', 'context_tokens', 'total_tokens']);
    if (used !== null) return { used, completion: firstNumber(usage, ['completion_tokens', 'output_tokens']) };
  }
  return { used: null, completion: null };
};

const getModel = (conversation, models) => {
  const current = getCurrentNode(conversation, conversation?.mapping);
  const messageSlug = firstString(current?.message?.metadata, ['model_slug']);
  const slug = firstString(conversation, ['default_model_slug', 'model_slug']) || messageSlug;
  const entries = Array.isArray(models?.models) ? models.models : [];
  const entry = entries.find(item => item?.slug === slug);
  return {
    slug,
    title: firstString(entry, ['title', 'display_name', 'name']) || slug,
    source: slug ? 'conversation.default_model_slug' : 'unavailable',
    maxOutputTokens: firstNumber(entry, ['max_tokens']),
  };
};

const getContextTotal = (conversation, models, slug) => {
  const keys = [
    'context_window_tokens',
    'context_window',
    'context_length',
    'max_context_tokens',
    'input_token_limit',
    'prompt_token_limit',
    'token_limit',
  ];
  const result = findField(conversation, keys);
  if (result && finiteNumber(result.value) !== null) return { value: result.value, source: `conversation.${result.path}` };
  const entry = Array.isArray(models?.models) ? models.models.find(item => item?.slug === slug) : null;
  const modelResult = findField(entry, keys);
  return modelResult && finiteNumber(modelResult.value) !== null
    ? { value: modelResult.value, source: `models.${modelResult.path}` }
    : { value: null, source: 'unavailable' };
};

const getAttachmentCount = conversation => {
  const mapping = conversation?.mapping;
  const current = getCurrentNode(conversation, mapping);
  const nodes = current ? [current, ...Object.values(mapping || {})] : Object.values(mapping || {});
  let count = 0;
  for (const node of nodes) {
    const attachments = node?.message?.metadata?.attachments;
    if (Array.isArray(attachments)) count += attachments.length;
  }
  return count;
};

const getLimits = init => {
  const rows = Array.isArray(init?.limits_progress) ? init.limits_progress : [];
  return rows.map(row => ({
    feature: firstString(row, ['feature_name', 'feature', 'name']) || 'unnamed',
    remaining: finiteNumber(row?.remaining),
    resetAfter: finiteNumber(row?.reset_after),
    source: 'conversation_init.limits_progress',
  }));
};

const getBlockedFeatures = init => {
  const rows = Array.isArray(init?.blocked_features) ? init.blocked_features : [];
  return rows.map(row => typeof row === 'string' ? row : firstString(row, ['name', 'feature', 'feature_name'])).filter(Boolean);
};

const getAccountPlan = account => {
  const accounts = account?.accounts;
  const entries = accounts && typeof accounts === 'object' ? Object.values(accounts) : [];
  const selected = accounts?.default || entries[0] || {};
  const plan = firstString(selected?.account, ['plan_display_name', 'plan_type']);
  return { plan: plan || null, source: plan ? 'accounts.check' : 'unavailable' };
};

const getUploadQuota = images => {
  const limit = findField(images, [
    'daily_upload_limit',
    'daily_image_limit',
    'image_upload_limit',
    'upload_limit',
    'max_uploads_per_day',
    'max_images_per_day',
  ]);
  const remaining = findField(images, ['remaining_uploads', 'images_remaining', 'remaining_count', 'remaining']);
  const reset = findField(images, ['reset_at', 'resets_at', 'reset_after']);
  const available = limit || remaining || reset;
  return {
    available: Boolean(available),
    limit: limit && finiteNumber(limit.value) !== null ? limit.value : null,
    remaining: remaining && finiteNumber(remaining.value) !== null ? remaining.value : null,
    resetAt: reset && typeof reset.value === 'string' ? reset.value : null,
    source: available ? 'images.bootstrap' : 'unavailable',
  };
};

export const buildContextSnapshot = ({
  conversation = {},
  models = {},
  init = {},
  account = {},
  images = {},
} = {}) => {
  const usage = getUsage(conversation);
  const model = getModel(conversation, models);
  const total = getContextTotal(conversation, models, model.slug);
  return {
    model,
    context: {
      usedTokens: usage.used,
      completionTokens: usage.completion,
      totalTokens: total.value,
      usedSource: usage.used === null ? 'unavailable' : 'conversation.metadata.usage',
      totalSource: total.source,
      fileCount: getAttachmentCount(conversation),
    },
    limits: getLimits(init),
    blockedFeatures: getBlockedFeatures(init),
    account: getAccountPlan(account),
    uploads: getUploadQuota(images),
  };
};

export const formatTokenCount = value => {
  if (!Number.isFinite(value)) return 'Not reported';
  if (Math.abs(value) >= 1000) return `${Math.round(value / 1000)}k`;
  return String(value);
};
