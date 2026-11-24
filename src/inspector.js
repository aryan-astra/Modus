import { SNIFF_SOURCE, conversationId, buildContextSnapshot, formatTokenCount } from './context-data.js';

const observations = new Map();
const conversationDates = new Map();
let inspectorFrame = 0;
let dismissedWarning;

function scheduleInspector() {
  if (!_uiReady || inspectorFrame) return;
  inspectorFrame = requestAnimationFrame(() => {
    inspectorFrame = 0;
    if (_extCtxOk()) renderInspector();
  });
}

function ingestObservation(event) {
  if (event.source !== window || event.origin !== location.origin) return;
  const item = event.data;
  if (item?.source !== SNIFF_SOURCE || !Number.isSafeInteger(item.request) || !Number.isSafeInteger(item.revision) ||
    !Number.isFinite(item.at) || !['start', 'data'].includes(item.phase)) return;

  if (item.kind === 'conversations') {
    if (!Array.isArray(item.data)) return;
    for (const { id, time } of item.data) {
      if (!conversationDates.has(id) && conversationDates.size >= 1000) conversationDates.delete(conversationDates.keys().next().value);
      const previous = conversationDates.get(id);
      if (!previous || item.request >= previous.request) conversationDates.set(id, { time, request: item.request });
    }
    if (_uiReady && _s.dateGroups) _scheduleDateGroups();
    return;
  }

  if (!['conversation', 'turn', 'account', 'models', 'init', 'images', 'memory', 'instructions'].includes(item.kind)) return;
  if (item.kind === 'conversation' && !item.id) return;
  if (item.id != null && (typeof item.id !== 'string' || !/^[\w:-]{1,128}$/.test(item.id))) return;
  // Request order wins over delivery order. An older clone may finish
  // parsing after a newer response or after the user starts another turn.
  rememberObservation(item.kind, item.kind === 'turn' || item.kind === 'conversation' ? item.id : null, item);
  if (item.kind === 'turn' && item.id && item.phase === 'data') {
    const pending = observations.get('turn:');
    if (pending?.request === item.request) observations.delete('turn:');
  }
  scheduleInspector();
}

function rememberObservation(kind, id, item) {
  const key = `${kind}:${id ?? ''}`;
  const prior = observations.get(key);
  if (prior && (prior.request > item.request || prior.request === item.request && prior.revision >= item.revision)) return;
  observations.delete(key);
  observations.set(key, item);
  if (observations.size > 80) observations.delete(observations.keys().next().value);
}

function observedConversation(id) {
  if (!id) return {};
  const history = observations.get(`conversation:${id}`);
  const turn = observations.get(`turn:${id}`);
  if (!turn) return { data: history?.data, at: history?.at };
  const reply = turn.data;
  const sameReply = Boolean(reply?.replyId && history?.data?.replyId === reply.replyId);
  const data = { requested: history?.data?.requested };
  for (const field of ['model', 'used', 'output', 'total', 'files']) {
    data[field] = reply?.[field] ?? (sameReply ? history.data[field] : null);
  }
  return {
    data,
    at: ['model', 'used', 'output', 'total', 'files'].some(field => data[field] != null) ? turn.at : null,
  };
}

function getInspectorSnapshot() {
  const chat = observedConversation(conversationId(location.pathname));
  const result = { conversation: chat.data };
  for (const kind of ['models', 'account', 'init', 'images', 'memory', 'instructions']) result[kind] = observations.get(`${kind}:`)?.data;
  return { ...buildContextSnapshot(result), at: chat.at };
}

window.addEventListener('message', ingestObservation);
window.postMessage({ source: SNIFF_SOURCE, phase: 'ready' }, location.origin);

function getInspector() {
  let inspector = document.getElementById('cgpt-top-inspector');
  if (!inspector) {
    inspector = document.createElement('section');
    inspector.id = 'cgpt-top-inspector';
    inspector.setAttribute('aria-label', 'Modus');
    inspector.innerHTML = `
      <div class="cgpt-inspector-controls">
        <button type="button" id="cgpt-model-badge" class="cgpt-topbtn" aria-controls="cgpt-ctx-popover" aria-expanded="false">
          <span id="cgpt-badge-label">Model</span>
        </button>
        <button type="button" id="cgpt-ctx-bar" class="cgpt-topbtn" aria-controls="cgpt-ctx-popover" aria-expanded="false">
          <span id="cgpt-context-label">Context</span>
          <span class="cgpt-ctx-track" hidden><span class="cgpt-ctx-fill"></span></span>
        </button>
      </div>
      <div id="cgpt-ctx-popover" class="cgpt-menu" role="region" aria-label="ChatGPT activity" hidden></div>
      <div id="cgpt-ctx-warn" class="cgpt-context-warning" hidden>
        <span role="status">This reply used at least 90% of the reported context window.</span>
        <button type="button" aria-label="Dismiss context warning">×</button>
      </div>`;
    const panel = inspector.querySelector('.cgpt-menu');
    for (const button of inspector.querySelectorAll('.cgpt-topbtn')) {
      button.addEventListener('click', () => {
        if (!panel.hidden) closeInspectorDetails();
        else {
          panel.hidden = false;
          button.setAttribute('aria-expanded', 'true');
          renderInspectorDetails(panel, getInspectorSnapshot());
        }
      });
    }
    inspector.querySelector('.cgpt-context-warning button').addEventListener('click', () => {
      dismissedWarning = observedConversation(conversationId(location.pathname)).at;
      inspector.querySelector('.cgpt-context-warning').hidden = true;
    });
    document.body.append(inspector);
  }
  return inspector;
}

function closeInspectorDetails(restoreFocus = false) {
  const panel = document.getElementById('cgpt-ctx-popover');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  const trigger = document.querySelector('#cgpt-top-inspector [aria-expanded="true"]');
  trigger?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) trigger?.focus();
}

document.addEventListener('pointerdown', event => {
  if (!event.target.closest?.('#cgpt-top-inspector')) closeInspectorDetails();
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeInspectorDetails(true);
});

function positionInspector(inspector = document.getElementById('cgpt-top-inspector')) {
  if (!inspector) return;
  const nav = _getHistoryNav()?.getBoundingClientRect();
  const left = nav?.width && nav.right < innerWidth * 0.6 ? Math.max(0, nav.right) : 0;
  inspector.style.setProperty('--cgpt-chat-left', `${left}px`);
}

function renderInspector() {
  if (!_s.modelBadge && !_s.contextBar && !_s.contextWarning) {
    document.getElementById('cgpt-top-inspector')?.remove();
    return;
  }
  const snapshot = getInspectorSnapshot();
  const inspector = getInspector();
  const model = inspector.querySelector('#cgpt-model-badge');
  const context = inspector.querySelector('#cgpt-ctx-bar');
  const track = inspector.querySelector('.cgpt-ctx-track');
  const ratio = snapshot.used !== null && snapshot.total !== null ? snapshot.used / snapshot.total : null;

  model.hidden = !_s.modelBadge;
  const modelLabel = snapshot.model ?? 'Model';
  model.querySelector('span').textContent = modelLabel;
  model.title = snapshot.model ? 'Model reported for the assistant reply' : 'Response model not reported';
  model.setAttribute('aria-label', snapshot.model ? `Response model ${modelLabel}` : 'Response model unavailable');

  context.hidden = !_s.contextBar;
  const contextLabel = snapshot.used === null ? 'Context' : `${formatTokenCount(snapshot.used)} tokens`;
  context.querySelector('#cgpt-context-label').textContent = contextLabel;
  const percent = ratio === null ? null : Math.round(ratio * 100);
  context.setAttribute('aria-label', percent === null ? contextLabel : `Context usage ${percent}%`);
  track.hidden = ratio === null;
  track.firstElementChild.style.width = `${Math.min(percent ?? 0, 100)}%`;
  if ((!_s.contextBar && !_s.modelBadge) || inspector.querySelector('[aria-expanded="true"][hidden]')) closeInspectorDetails();
  const panel = inspector.querySelector('.cgpt-menu');
  if (!panel.hidden) renderInspectorDetails(panel, snapshot);

  inspector.querySelector('.cgpt-context-warning').hidden =
    !_s.contextWarning || ratio === null || ratio < 0.9 || snapshot.at === dismissedWarning;
  positionInspector(inspector);
}

function resetLabel(value) {
  if (typeof value === 'number') return `reset interval ${value.toLocaleString()} s`;
  if (value) return `resets ${new Date(value).toLocaleString()}`;
  return '';
}

function appendInspectorGroup(panel, title, rows) {
  const section = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = title;
  const list = document.createElement('dl');
  for (const [label, value] of rows) {
    const term = document.createElement('dt');
    term.textContent = label;
    const detail = document.createElement('dd');
    detail.textContent = value ?? 'Not reported';
    if (value == null) detail.className = 'cgpt-unreported';
    list.append(term, detail);
  }
  section.append(heading, list);
  panel.append(section);
}

function renderInspectorDetails(panel, snapshot) {
  const heading = document.createElement('h2');
  heading.textContent = 'ChatGPT activity';
  panel.replaceChildren(heading);
  const tokens = value => value == null ? null : formatTokenCount(value);
  appendInspectorGroup(panel, 'Current conversation', [
    ['Response model', snapshot.model],
    ['Conversation default model', snapshot.requested],
    ['Input tokens', tokens(snapshot.used)],
    ['Output tokens', tokens(snapshot.output)],
    ['Context window', tokens(snapshot.total)],
    ['Attachments', tokens(snapshot.files)],
  ]);
  const rows = [
    ['Account default model', snapshot.defaultModel],
    ['Plan', snapshot.plan],
  ];
  if (snapshot.uploads && Object.values(snapshot.uploads).some(value => value != null)) {
    const { remaining, limit, reset } = snapshot.uploads;
    rows.push(['Uploads', [
      remaining == null ? null : `${remaining} remaining`,
      limit == null ? null : `${limit} limit`,
      resetLabel(reset),
    ].filter(Boolean).join(' · ')]);
  }
  if (snapshot.memory?.enabled != null || snapshot.memory?.count != null) {
    const { enabled, count } = snapshot.memory;
    rows.push(['Memory', [enabled == null ? null : enabled ? 'Enabled' : 'Disabled', count == null ? null : `${count} entries`].filter(Boolean).join(' · ')]);
  }
  if (snapshot.instructions?.enabled != null) rows.push(['Custom instructions', snapshot.instructions.enabled ? 'Enabled' : 'Disabled']);
  for (const { feature, remaining, reset } of snapshot.limits) {
    rows.push([feature, [remaining == null ? null : `${remaining} remaining`, resetLabel(reset)].filter(Boolean).join(' · ') || null]);
  }
  if (snapshot.blocked.length) rows.push(['Blocked features', snapshot.blocked.join(', ')]);
  appendInspectorGroup(panel, 'Account and limits', rows);
  const footer = document.createElement('p');
  footer.className = 'cgpt-inspector-note';
  footer.textContent = snapshot.at
    ? `Conversation response observed at ${new Date(snapshot.at).toLocaleTimeString()}.`
    : 'Waiting for conversation data from ChatGPT.';
  panel.append(footer);
}
