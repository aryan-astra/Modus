const textField = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : null;
const countField = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const contextKeys = ['context_window_tokens', 'context_window', 'context_length', 'max_context_tokens', 'max_context_length', 'context_window_size', 'input_token_limit', 'prompt_token_limit'];
const firstCount = (object, keys) => keys.map(key => countField(object?.[key])).find(value => value !== null) ?? null;
const firstText = (object, keys) => keys.map(key => textField(object?.[key])).find(Boolean) ?? null;
const contextWindow = value => firstCount(value, contextKeys) || null;
function chatIdentifier(value) {
  if (typeof value !== 'string') return null;
  try { value = decodeURIComponent(value); } catch { return null; }
  return /^[\w:-]{1,128}$/.test(value) ? value : null;
}

export const SNIFF_SOURCE = 'cgpt-modus-net';
export const temporaryChatKey = '@temporary';

export function conversationId(pathname) {
  return chatIdentifier(pathname?.match(/\/(?:c|uc)\/([^/?#]+)\/?$/)?.[1]);
}

export function observedChatKey(pathname, search) {
  return conversationId(pathname) ??
    (pathname === '/' && new URLSearchParams(search).get('temporary-chat') === 'true' ? temporaryChatKey : null);
}

export function observedEndpoint(input, method, origin) {
  let url;
  try { url = new URL(input, origin); } catch { return null; }
  if (url.origin !== origin) return null;
  if (!/^\/backend-(?:api|anon)\//.test(url.pathname)) return null;
  const path = url.pathname.replace(/^\/backend-(?:api|anon)(?:\/v\d+(?=\/))?/, '').replace(/\/$/, '');
  if (/(?:^|[\/_-])(?:auth|sentinel|sessions?|tokens?)(?:[\/_-]|$)/i.test(path)) return null;
  if (method === 'POST' && /^\/(?:f\/)?conversation$/.test(path)) return { kind: 'turn' };
  if (path === '/conversation/init' && ['GET', 'POST'].includes(method)) return { kind: 'init' };
  if (method === 'GET') {
    if (path.endsWith('/conversations')) return { kind: 'conversations' };
    if (path === '/models') return { kind: 'models' };
    if (/^\/accounts\/(?:optimized\/)?check(?:\/[^/]+)?$/.test(path)) return { kind: 'account' };
    if (path === '/images/bootstrap') return { kind: 'images' };
    if (path === '/memories') return { kind: 'memory' };
    if (path === '/user_system_messages') return { kind: 'instructions' };
    const id = chatIdentifier(path.match(/^\/conversations?\/([^/]+)$/)?.[1]);
    if (id && !['init', 'prepare'].includes(id)) return { kind: 'conversation', id };
  }
  // Shape matching is limited to plausible Activity routes. Leave other
  // response bodies alone, even when they happen to be same-origin JSON.
  return /(?:^|[\/_-])(?:conversations?|chats?|threads?|messages?|replies|responses?|models?|accounts?|limits?|quotas?)(?:[\/_-]|$)/i.test(path)
    ? { kind: 'unclassified' } : null;
}

function isAssistantMessage(message) {
  return message?.author?.role === 'assistant'
    && (!message.recipient || message.recipient === 'all')
    && !['thoughts', 'reasoning_recap', 'code', 'execution_output'].includes(message.content?.content_type);
}

function isAssistantReply(message) {
  return isAssistantMessage(message) && message.metadata?.is_visually_hidden_from_conversation !== true;
}

const finishLabels = {
  stop: 'Completed',
  length: 'Length limit',
  max_tokens: 'Token limit',
  content_filter: 'Content filter',
  tool_calls: 'Tool calls',
};

function observedFinish(type) {
  return typeof type === 'string' && Object.hasOwn(finishLabels, type) ? finishLabels[type] : null;
}

const inputKeys = ['prompt_tokens', 'input_tokens', 'context_tokens'];
const outputKeys = ['completion_tokens', 'output_tokens'];
const modelKeys = ['resolved_model_slug', 'model_slug'];

function responseFacts(message) {
  const metadata = message?.metadata;
  const usage = metadata?.usage ?? metadata?.token_usage ?? message?.usage ?? message?.token_usage;
  const finish = observedFinish(metadata?.finish_details?.type ?? metadata?.finish_reason ?? message?.finish_reason);
  return {
    model: firstText(metadata, modelKeys) || firstText(message, modelKeys),
    ...(finish && { finish }),
    used: firstCount(usage, inputKeys),
    output: firstCount(usage, outputKeys),
    total: contextWindow(metadata) ?? contextWindow(usage),
  };
}

function projectConversation(data, id) {
  if (data.conversation_id && chatIdentifier(data.conversation_id) !== id) return null;
  if (Array.isArray(data.messages)) {
    const active = chatIdentifier(data.current_node);
    const index = active ? data.messages.findIndex(message => chatIdentifier(message?.id) === active) : -1;
    // Skip history pages that don't contain the active message.
    if (index === -1) return null;
    return summarizeConversation(data, data.messages.slice(0, index + 1).reverse(), data.page_info?.has_previous_page === false);
  }
  if (!data.mapping || typeof data.mapping !== 'object') return null;
  let key = chatIdentifier(data.current_node);
  if (!key) return null;
  const nodes = [];
  const seen = new Set();
  while (key && Object.hasOwn(data.mapping, key) && !seen.has(key)) {
    const node = data.mapping[key];
    if (!node || typeof node !== 'object') break;
    seen.add(key);
    if (node.message) nodes.push({ ...node.message, id: node.message.id ?? key });
    key = node.parent;
  }
  return seen.size ? summarizeConversation(data, nodes, !key) : null;
}

function summarizeConversation(data, messages, complete) {
  const attachments = new Set();
  let count = 0;
  let reportsAttachments = false;
  let reply = null;
  let foundUser = false;
  const textTurns = { user: 0, assistant: 0 };
  for (const message of messages) {
    // History is newest first. Older turns still count for attachments,
    // but their assistant replies cannot answer the newest visible prompt.
    const user = message?.author?.role === 'user' && message.metadata?.is_visually_hidden_from_conversation !== true;
    if (user) foundUser = true;
    // Keep role counts for export readiness. No message text leaves this projection.
    if ((user || (isAssistantReply(message) && (!message.channel || message.channel === 'final'))) && ['text', 'multimodal_text'].includes(message.content?.content_type) &&
        Array.isArray(message.content.parts) && message.content.parts.some(part => typeof part === 'string' && /\S/.test(part))) {
      textTurns[message.author.role]++;
    }
    if (!reply && !foundUser && isAssistantReply(message)) {
      reply = { ...responseFacts(message), replyId: chatIdentifier(message.id), replyAt: messageTime(message.create_time) };
    }
    if (Array.isArray(message?.metadata?.attachments)) {
      reportsAttachments = true;
      for (const file of message.metadata.attachments) {
        const fileId = firstText(file, ['id', 'file_id']);
        if (fileId && attachments.has(fileId)) continue;
        if (fileId) attachments.add(fileId);
        count++;
      }
    }
  }
  return {
    ...reply, textTurns,
    ...(data.page_info?.has_previous_page === true && { olderPages: true }),
    requested: firstText(data, ['default_model_slug', 'model_slug']),
    total: reply?.total ?? contextWindow(data),
    files: complete && reportsAttachments ? count : null,
    activityTime: messageTime(data.update_time) ?? messageTime(data.create_time),
  };
}

function messageTime(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return Date.parse(value);
  return null;
}

// Recognize stable, explicit shapes when a route changes. Only extract the
// same metadata fields used for known endpoints.
export function identifyResponse(endpoint, value) {
  if (!value || typeof value !== 'object') return null;
  if (endpoint.kind === 'conversations' && Array.isArray(value.data)) return { endpoint, data: value.data };
  const data = value.data && typeof value.data === 'object' && !Array.isArray(value.data) ? value.data : value;
  const history = data.conversation?.current_node ? data.conversation : data;
  const id = chatIdentifier(history.conversation_id ?? history.id ?? endpoint.id);
  if (history.current_node && (Array.isArray(history.messages) || history.mapping)) {
    if (endpoint.id && endpoint.id !== id) return null;
    if (id) return { endpoint: { kind: 'conversation', id }, data: history };
  }
  if (endpoint.kind !== 'unclassified') return { endpoint, data };
  if (typeof data.default_model_slug === 'string' && Array.isArray(data.models) &&
      data.models.some(model => typeof model?.slug === 'string')) return { endpoint: { kind: 'models' }, data };
  if (Array.isArray(data.limits_progress) && (Array.isArray(data.blocked_features) || data.file_attachment_limits)) {
    return { endpoint: { kind: 'init' }, data };
  }
  if (data.accounts?.default?.account || (Array.isArray(data.account_ordering) && data.accounts) ||
      (data.account && data.account_user && data.features)) {
    return { endpoint: { kind: 'account' }, data };
  }
  return null;
}

const resetValue = value => countField(value) ?? (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);

function quotaReset(row) {
  const absolute = row?.reset_at ?? row?.upload_reset_at;
  if (typeof absolute === 'number' && Number.isFinite(absolute)) {
    const date = new Date(absolute < 1e12 ? absolute * 1000 : absolute);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return resetValue(absolute ?? row?.reset_after);
}

function quotaNumbers(row) {
  const total = firstCount(row, ['limit', 'total', 'max_requests']);
  const used = firstCount(row, ['used', 'used_count', 'consumed']);
  const percent = row?.used_percent;
  return {
    ...(total != null && total > 0 && { total }),
    ...(used != null && { used }),
    ...(typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100 && { percent }),
  };
}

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
          return feature ? [{ feature, remaining: countField(row.remaining), reset: quotaReset(row), ...quotaNumbers(row) }] : [];
        }),
        fileSizeMb: countField(data.file_attachment_limits?.max_size_mb),
        blocked: (Array.isArray(data.blocked_features) ? data.blocked_features : []).slice(0, 100)
          .map(row => textField(row) || firstText(row, ['feature_name', 'feature', 'name'])).filter(Boolean),
      };
    case 'account': {
      const key = data.account_ordering?.[0];
      const account = data.account ?? data.accounts?.default?.account ??
        (typeof key === 'string' && Object.hasOwn(data.accounts ?? {}, key) ? data.accounts[key]?.account : null);
      const plan = firstText(account, ['plan_display_name', 'plan_type']);
      return plan ? { plan } : null;
    }
    case 'images': {
      const upload = data.upload_quota ?? data;
      return {
        limit: firstCount(upload, ['daily_upload_limit', 'image_upload_limit', 'upload_limit', 'max_uploads_per_day']),
        remaining: firstCount(upload, data.upload_quota ? ['remaining_uploads', 'remaining'] : ['remaining_uploads']),
        reset: quotaReset(data.upload_quota ? upload : { upload_reset_at: upload.upload_reset_at }),
        ...quotaNumbers(upload),
      };
    }
    case 'memory': return { enabled: typeof data.memory_enabled === 'boolean' ? data.memory_enabled : null,
      count: Array.isArray(data.memories) ? data.memories.length : null };
    case 'instructions': return { enabled: typeof data.enabled === 'boolean' ? data.enabled : null };
    case 'conversations': {
      const items = Array.isArray(data) ? data : data.items ?? data.conversations;
      if (!Array.isArray(items)) return null;
      return items.slice(0, 500).flatMap(item => {
        const id = chatIdentifier(item?.id);
        const time = messageTime(item?.update_time) ?? messageTime(item?.create_time);
        return id && time !== null ? [{ id, time }] : [];
      });
    }
    default: return null;
  }
}

export function createTurnReader() {
  let id = null;
  let active = null;
  let reply = null;
  let requested = null;
  let limits = null;
  let finished = false;
  let previous = '';

  // Keep only fields Activity needs. Project both streams and history through
  // responseFacts so aliases and precedence stay identical after a patch.
  function patch(key, value, replace = false) {
    if (!key) {
      if (replace) active.metadata = {};
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      for (const [name, field] of Object.entries(value)) {
        if (name) patch(name, field, replace);
      }
      return;
    }
    const meta = active.metadata;
    if (key === 'token_usage' || key.startsWith('token_usage/')) key = key.replace('token_usage', 'usage');
    if (key === 'usage') {
      if (replace) meta.usage = {};
      if (!value || typeof value !== 'object' || Array.isArray(value)) return;
      for (const [name, field] of Object.entries(value)) patch('usage/' + name, field);
    } else if (key.startsWith('usage/')) {
      const name = key.slice(6);
      if (inputKeys.includes(name) || outputKeys.includes(name) || contextKeys.includes(name)) {
        (meta.usage ??= {})[name] = countField(value);
      }
    } else if (modelKeys.includes(key)) meta[key] = textField(value);
    else if (contextKeys.includes(key)) meta[key] = countField(value);
    else if (key === 'is_visually_hidden_from_conversation') meta[key] = value === true;
    else if (key === 'finish_reason') meta.finish_reason = textField(value);
    else if (key === 'finish_details' || key === 'finish_details/type') {
      meta.finish_details = { type: textField(key === 'finish_details' ? value?.type : value) };
    }
  }

  function read(value, depth = 0) {
    if (depth > 4 || !value || typeof value !== 'object' || Array.isArray(value)) return;
    if (value.conversation_id != null) {
      const incoming = chatIdentifier(value.conversation_id);
      if (!incoming || id && incoming !== id) return;
      id = incoming;
    }
    const operation = ['add', 'replace', 'append', 'remove'].includes(value.o);
    const change = value.o === 'remove' ? null : value.v;
    const wholeMessage = operation && value.p === '/message';
    const message = wholeMessage ? change : value.message;
    if (wholeMessage || message?.author?.role === 'user') reply = null;
    if (wholeMessage) active = null;
    if (message) {
      const replyId = chatIdentifier(message.id);
      if (isAssistantMessage(message) && replyId) {
        if (active?.replyId !== replyId) active = { replyId, metadata: {} };
        const at = messageTime(message.create_time);
        if (at) active.replyAt = at;
        for (const key of [...modelKeys, 'usage', 'token_usage', 'finish_reason']) {
          if (message[key] != null) patch(key, message[key]);
        }
        patch('', message.metadata);
      } else active = null;
    }

    if (active && operation && typeof value.p === 'string') {
      const field = value.p.match(/^\/message\/(?:metadata(?:\/|$))?(.*)$/);
      if (field && value.p !== '/message/') patch(field[1], change, value.o !== 'append');
    }

    if (active && value.type === 'server_ste_metadata' && active.replyId === chatIdentifier(value.metadata?.message_id)) {
      const { model_slug, resolved_model_slug, ...rest } = value.metadata;
      if (resolved_model_slug) patch('resolved_model_slug', resolved_model_slug);
      if (!responseFacts(active).model) patch('model_slug', model_slug);
      patch('', rest);
    }
    if (value.type === 'conversation_detail_metadata') {
      requested = textField(value.default_model_slug) ?? requested;
      if (Array.isArray(value.limits_progress)) limits = projectResponse({ kind: 'init' }, value);
    }
    if (value.type === 'message_stream_complete') finished = true;

    if (active && !active.metadata.is_visually_hidden_from_conversation) reply = active;
    else if (reply === active) reply = null;
    if (Array.isArray(value.v) && (value.o === 'patch' || !value.p)) {
      for (const delta of value.v) read(delta, depth + 1);
    } else if (!value.p && value.v) read(value.v, depth + 1);
    else if (!value.p && !value.message && value.data) read(value.data, depth + 1);
  }

  return value => {
    // Text-only deltas cannot change the metadata snapshot.
    if (typeof value?.p === 'string' && value.p.startsWith('/message/content/') &&
        !value.message && !value.conversation_id && !value.type && previous) return null;
    read(value);
    const facts = reply || requested || limits ? {} : null;
    if (reply) {
      Object.assign(facts, { replyId: reply.replyId }, responseFacts(reply));
      if (reply.replyAt) facts.replyAt = reply.replyAt;
    }
    if (requested) facts.requested = requested;
    if (limits) facts.limits = limits;
    const result = { id, facts, ...(finished && { finished }) };
    const serialized = JSON.stringify(result);
    if (serialized === previous) return null;
    previous = serialized;
    return result;
  };
}

export function buildContextSnapshot({ conversation, models, init, account, images, memory, instructions } = {}) {
  const model = conversation?.model ?? null;
  const requested = conversation?.requested ?? null;
  const entry = models?.entries?.find(item => item.slug === model);
  const label = slug => models?.entries?.find(item => item.slug === slug)?.title || slug;
  return {
    model: label(model),
    finish: conversation?.finish ?? null,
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
    fileSizeMb: init?.fileSizeMb ?? null,
    memory,
    instructions,
  };
}

export const formatTokenCount = value => countField(value) === null ? 'Not reported' : value.toLocaleString();
