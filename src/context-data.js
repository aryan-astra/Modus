const textField = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : null;
const countField = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const contextKeys = ['context_window_tokens', 'context_window', 'context_length', 'max_context_tokens', 'input_token_limit', 'prompt_token_limit'];
const firstCount = (object, keys) => keys.map(key => countField(object?.[key])).find(value => value !== null) ?? null;
const firstText = (object, keys) => keys.map(key => textField(object?.[key])).find(Boolean) ?? null;
const contextWindow = value => firstCount(value, contextKeys) || null;
const chatIdentifier = value => typeof value === 'string' && /^[\w:-]{1,128}$/.test(value) ? value : null;

export const SNIFF_SOURCE = 'cgpt-modus-net';

export function conversationId(pathname) {
  return chatIdentifier(pathname?.match(/\/(?:c|uc)\/([^/?#]+)\/?$/)?.[1]);
}

export function observedEndpoint(input, method, origin) {
  let url;
  try { url = new URL(input, origin); } catch { return null; }
  if (url.origin !== origin) return null;
  const path = url.pathname.replace(/^\/backend-(?:api|anon)(?=\/)/, '').replace(/\/$/, '');
  if (!/^\/backend-(?:api|anon)\//.test(url.pathname)) return null;
  if (method === 'POST' && /^\/(?:f\/)?conversation$/.test(path)) return { kind: 'turn' };
  if (method === 'POST' && path === '/conversation/init') return { kind: 'init' };
  if (method !== 'GET') return null;
  if (path === '/conversations') return { kind: 'conversations' };
  if (path === '/models') return { kind: 'models' };
  if (/^\/accounts\/check(?:\/[^/]+)?$/.test(path)) return { kind: 'account' };
  if (path === '/images/bootstrap') return { kind: 'images' };
  if (path === '/memories') return { kind: 'memory' };
  if (path === '/user_system_messages') return { kind: 'instructions' };
  const id = chatIdentifier(path.match(/^\/conversation\/([^/]+)$/)?.[1]);
  return id && !['init', 'prepare'].includes(id) ? { kind: 'conversation', id } : null;
}

function isAssistantReply(message) {
  return message?.author?.role === 'assistant'
    && (!message.recipient || message.recipient === 'all')
    && message.metadata?.is_visually_hidden_from_conversation !== true
    && !['thoughts', 'reasoning_recap', 'code', 'execution_output'].includes(message.content?.content_type);
}

function responseFacts(message) {
  const metadata = message?.metadata;
  const usage = metadata?.usage ?? message?.usage;
  return {
    model: firstText(metadata, ['model_slug']) || firstText(message, ['model_slug']),
    used: firstCount(usage, ['prompt_tokens', 'input_tokens', 'context_tokens']),
    output: firstCount(usage, ['completion_tokens', 'output_tokens']),
    total: contextWindow(metadata) ?? contextWindow(usage),
  };
}

function projectConversation(data, id) {
  if (!data.mapping || typeof data.mapping !== 'object') return null;
  if (data.conversation_id && data.conversation_id !== id) return null;
  const seen = new Set();
  const attachments = new Set();
  let count = 0;
  let reportsAttachments = false;
  let reply = null;
  let complete = false;
  let key = data.current_node;
  if (!chatIdentifier(key)) return null;
  while (key && Object.hasOwn(data.mapping, key) && !seen.has(key)) {
    seen.add(key);
    const node = data.mapping[key];
    if (!node || typeof node !== 'object') break;
    const message = node.message;
    if (!reply && isAssistantReply(message)) reply = { ...responseFacts(message), replyId: chatIdentifier(message.id) || key };
    if (Array.isArray(message?.metadata?.attachments)) {
      reportsAttachments = true;
      for (const file of message.metadata.attachments) {
        const fileId = firstText(file, ['id', 'file_id']);
        if (fileId && attachments.has(fileId)) continue;
        if (fileId) attachments.add(fileId);
        count++;
      }
    }
    key = node.parent;
    complete = !key;
  }
  if (!seen.size) return null;
  return {
    ...reply,
    requested: firstText(data, ['default_model_slug', 'model_slug']),
    total: reply?.total ?? contextWindow(data),
    files: complete && reportsAttachments ? count : null,
  };
}

const resetValue = value => countField(value) ?? (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

export function projectResponse(endpoint, data) {
  if (!data || typeof data !== 'object') return null;
  switch (endpoint.kind) {
    case 'conversation': return projectConversation(data, endpoint.id);
    case 'models':
      return {
        defaultModel: textField(data.default_model_slug),
        entries: (Array.isArray(data.models) ? data.models : []).slice(0, 150).flatMap(entry => {
          const slug = textField(entry?.slug);
          return slug ? [{ slug, title: firstText(entry, ['title', 'display_name', 'name']), total: contextWindow(entry) }] : [];
        }),
      };
    case 'init':
      return {
        limits: (Array.isArray(data.limits_progress) ? data.limits_progress : []).slice(0, 100).flatMap(row => {
          const feature = firstText(row, ['feature_name', 'feature', 'name']);
          return feature ? [{ feature, remaining: countField(row.remaining), reset: resetValue(row.reset_at ?? row.reset_after) }] : [];
        }),
        blocked: (Array.isArray(data.blocked_features) ? data.blocked_features : []).slice(0, 100)
          .map(row => textField(row) || firstText(row, ['feature_name', 'feature', 'name'])).filter(Boolean),
      };
    case 'account': {
      const key = data.account_ordering?.[0];
      const account = data.accounts?.default?.account ?? (typeof key === 'string' && Object.hasOwn(data.accounts ?? {}, key) ? data.accounts[key]?.account : null);
      return { plan: firstText(account, ['plan_display_name', 'plan_type']) };
    }
    case 'images': {
      const upload = data.upload_quota ?? data;
      return {
        limit: firstCount(upload, ['daily_upload_limit', 'image_upload_limit', 'upload_limit', 'max_uploads_per_day']),
        remaining: firstCount(upload, data.upload_quota ? ['remaining_uploads', 'remaining'] : ['remaining_uploads']),
        reset: resetValue(upload.upload_reset_at ?? (data.upload_quota ? upload.reset_at ?? upload.reset_after : null)),
      };
    }
    case 'memory': return { enabled: typeof data.memory_enabled === 'boolean' ? data.memory_enabled : null,
      count: Array.isArray(data.memories) ? data.memories.length : null };
    case 'instructions': return { enabled: typeof data.enabled === 'boolean' ? data.enabled : null };
    case 'conversations': {
      const items = data.items ?? data.conversations;
      if (!Array.isArray(items)) return null;
      return items.slice(0, 500).flatMap(item => {
        const id = chatIdentifier(item?.id);
        const time = item?.update_time ?? item?.create_time;
        return id && (typeof time === 'string' || Number.isFinite(time)) ? [{ id, time }] : [];
      });
    }
    default: return null;
  }
}

export function createTurnReader() {
  let id = null;
  let replyId = null;
  let facts = null;
  let assistantActive = false;
  let previous = '';

  function read(value) {
    if (!value || typeof value !== 'object') return;
    id = chatIdentifier(value.conversation_id) || id;
    const message = value.message;
    if (message) assistantActive = isAssistantReply(message);
    if (message && assistantActive) {
      const nextId = chatIdentifier(message.id);
      if (!facts || nextId !== replyId) facts = { replyId: nextId, model: null, used: null, output: null, total: null };
      replyId = nextId;
      for (const [key, field] of Object.entries(responseFacts(message))) {
        if (field != null) facts[key] = field;
      }
    }
    // A delta only belongs to the assistant record most recently opened by
    // the stream. Ignore content deltas and patches to other message types.
    if (value.p === '/message/metadata' && assistantActive && facts && ['add', 'replace', 'append'].includes(value.o)) {
      for (const [key, field] of Object.entries(responseFacts({ metadata: value.v }))) {
        if (field != null) facts[key] = field;
      }
    } else if (assistantActive && facts && ['add', 'replace'].includes(value.o)) {
      const field = value.p?.match(/^\/message\/metadata\/(model_slug|usage(?:\/(?:prompt_tokens|input_tokens|context_tokens|completion_tokens|output_tokens))?|context_window_tokens)$/)?.[1];
      if (field === 'model_slug') facts.model = textField(value.v);
      if (field === 'usage') Object.assign(facts, { used: firstCount(value.v, ['prompt_tokens', 'input_tokens', 'context_tokens']), output: firstCount(value.v, ['completion_tokens', 'output_tokens']) });
      if (/^usage\/(?:prompt|input|context)_tokens$/.test(field)) facts.used = countField(value.v);
      if (/^usage\/(?:completion|output)_tokens$/.test(field)) facts.output = countField(value.v);
      if (field === 'context_window_tokens') facts.total = countField(value.v) || null;
    }

    if (Array.isArray(value.v) && (value.o === 'patch' || !value.p)) value.v.forEach(read);
    else if (value.v && !value.p) read(value.v);
  }

  return value => {
    read(value);
    const result = { id, facts };
    const serialized = JSON.stringify(result);
    if (serialized === previous) return null;
    previous = serialized;
    return JSON.parse(serialized);
  };
}

export function buildContextSnapshot({ conversation, models, init, account, images, memory, instructions } = {}) {
  const model = conversation?.model ?? null;
  const requested = conversation?.requested ?? null;
  const entry = models?.entries?.find(item => item.slug === model);
  const label = slug => models?.entries?.find(item => item.slug === slug)?.title || slug;
  return {
    model: label(model),
    requested: label(requested),
    defaultModel: label(models?.defaultModel ?? null),
    used: conversation?.used ?? null,
    output: conversation?.output ?? null,
    total: conversation?.total ?? entry?.total ?? null,
    files: conversation?.files ?? null,
    plan: account?.plan ?? null,
    uploads: images,
    limits: init?.limits ?? [],
    blocked: init?.blocked ?? [],
    memory,
    instructions,
  };
}

export const formatTokenCount = value => countField(value) === null ? 'Not reported' : value.toLocaleString();
