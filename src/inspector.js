import { SNIFF_SOURCE, conversationId, buildContextSnapshot, formatTokenCount } from './context-data.js';

const observations = new Map();
const conversationDates = new Map();
const observationKinds = new Set(['conversation', 'turn', 'account', 'models', 'init', 'images', 'memory', 'instructions']);
let inspectorFrame = 0;
let dismissedWarning;
let traffic = 0;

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
    !Number.isFinite(item.at) || !['start', 'data', 'end', 'error'].includes(item.phase)) return;

  if (item.kind === 'traffic') {
    const count = item.data?.count;
    if (!Number.isSafeInteger(count) || count <= traffic) return;
    traffic = count;
    if (traffic === 1 || !document.getElementById('cgpt-ctx-popover')?.hidden) scheduleInspector();
    return;
  }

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

  if (!observationKinds.has(item.kind) || (item.kind === 'conversation' && !item.id)) return;
  if (item.id != null && (typeof item.id !== 'string' || !/^[\w:-]{1,128}$/.test(item.id))) return;
  rememberObservation(item.kind, ['turn', 'conversation'].includes(item.kind) ? item.id : null, item);
  if (item.kind === 'turn' && item.id && /^(?:WEB:|local-chatgpt:)[\w-]+$/.test(item.originId) && item.originId !== item.id) {
    rememberObservation('turn', item.originId, item);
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
  if (!turn || turn.phase === 'error') return { data: history?.data, at: history?.at, status: history ? 'ready' : 'waiting' };
  const reply = turn.data;
  const sameReply = Boolean(reply?.replyId && history?.data?.replyId === reply.replyId);
  const newerDetail = history?.request > turn.request && history.data?.replyAt >= turn.startedAt - 2000;
  const detail = sameReply || newerDetail ? history.data : null;
  const data = { requested: reply?.requested ?? history?.data?.requested };
  for (const field of ['model', 'used', 'output', 'total', 'files']) {
    data[field] = (newerDetail && !sameReply ? detail?.[field] : reply?.[field] ?? detail?.[field]) ?? null;
  }
  return {
    data,
    limits: reply?.limits,
    at: data.model || data.used !== null || detail ? turn.at : null,
    status: turn.phase === 'end' ? 'ready' : 'streaming',
  };
}

function getInspectorSnapshot() {
  const chat = observedConversation(conversationId(location.pathname));
  const result = { conversation: chat.data };
  for (const kind of ['models', 'account', 'init', 'images', 'memory', 'instructions']) result[kind] = observations.get(`${kind}:`)?.data;
  if (chat.limits) result.init = {
    ...result.init, ...chat.limits, fileSizeMb: chat.limits.fileSizeMb ?? result.init?.fileSizeMb,
  };
  return { ...buildContextSnapshot(result), at: chat.at, status: chat.status ?? 'waiting' };
}

window.addEventListener('message', ingestObservation);
window.postMessage({ source: SNIFF_SOURCE, phase: 'ready' }, location.origin);

function getInspector() {
  let inspector = document.getElementById('cgpt-top-inspector');
  if (!inspector) {
    inspector = document.createElement('section');
    inspector.id = 'cgpt-top-inspector';
    inspector.setAttribute('aria-label', 'Modus chat activity');
    inspector.innerHTML = `
      <button type="button" id="cgpt-activity-button" class="cgpt-topbtn" aria-controls="cgpt-ctx-popover" aria-expanded="false">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M4 17V13m5 4V7m6 10v-7m5 7V4"/>
        </svg>
        <span id="cgpt-badge-label">Activity</span>
        <svg class="cgpt-activity-chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m4 6 4 4 4-4"/>
        </svg>
      </button>
      <div id="cgpt-ctx-popover" class="cgpt-menu" role="region" aria-labelledby="cgpt-activity-heading" tabindex="-1" hidden></div>
      <div id="cgpt-ctx-warn" class="cgpt-context-warning" hidden>
        <span role="status">This reply used at least 90% of the reported context window.</span>
        <button type="button" aria-label="Dismiss context warning">&#215;</button>
      </div>`;
    const panel = inspector.querySelector('.cgpt-menu');
    const button = inspector.querySelector('.cgpt-topbtn');
    button.addEventListener('click', () => {
      if (!panel.hidden) closeInspectorDetails(true);
      else {
        panel.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        renderInspectorDetails(panel, getInspectorSnapshot());
        panel.focus();
      }
    });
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
  const trigger = document.getElementById('cgpt-activity-button');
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
  const controls = [...document.querySelectorAll('header button, header [role="button"], [role="banner"] button')]
    .map(button => button.getBoundingClientRect())
    .filter(rect => rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.top < 54 &&
      rect.left > innerWidth * 0.55);
  const boundary = Math.min(innerWidth - 12, ...controls.map(rect => rect.left - 6));
  const control = controls.find(rect => rect.left - 6 === boundary);
  inspector.style.setProperty('--cgpt-toolbar-right', `${Math.round(innerWidth - boundary)}px`);
  inspector.style.setProperty('--cgpt-toolbar-top', `${control ? Math.round(Math.max(4, control.top + (control.height - 36) / 2)) : 8}px`);
}

function renderInspector() {
  if (!_s.modelBadge && !_s.contextBar && !_s.contextWarning) {
    document.getElementById('cgpt-top-inspector')?.remove();
    return;
  }
  const snapshot = getInspectorSnapshot();
  const inspector = getInspector();
  const button = inspector.querySelector('.cgpt-topbtn');
  const label = _s.modelBadge && snapshot.model ? snapshot.model : 'Activity';
  button.hidden = !_s.modelBadge && !_s.contextBar;
  button.querySelector('span').textContent = label;
  button.title = 'Chat activity';
  button.setAttribute('aria-label', label === 'Activity' ? 'Chat activity' : `Chat activity, response model ${label}`);
  if (button.hidden) closeInspectorDetails();
  const panel = inspector.querySelector('.cgpt-menu');
  if (!panel.hidden) renderInspectorDetails(panel, snapshot);

  const ratio = snapshot.used !== null && snapshot.total !== null ? snapshot.used / snapshot.total : null;
  inspector.querySelector('.cgpt-context-warning').hidden =
    !_s.contextWarning || ratio === null || ratio < 0.9 || snapshot.at === dismissedWarning;
  positionInspector(inspector);
}

function resetLabel(value) {
  if (typeof value === 'number') return `reset interval ${value.toLocaleString()} s`;
  if (value) return `resets ${new Date(value).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}`;
  return '';
}

function appendInspectorGroup(panel, title, rows, note) {
  const reported = rows.filter(([, value]) => value != null && value !== '');
  if (!reported.length && !note) return;
  const section = document.createElement('section');
  const heading = document.createElement('h3');
  heading.textContent = title;
  section.append(heading);
  if (reported.length) {
    const list = document.createElement('dl');
    for (const [label, value] of reported) {
      const row = document.createElement('div');
      const term = document.createElement('dt');
      term.textContent = label;
      const detail = document.createElement('dd');
      detail.textContent = value;
      row.append(term, detail);
      list.append(row);
    }
    section.append(list);
  }
  if (note) {
    const hint = document.createElement('p');
    hint.className = 'cgpt-inspector-note';
    hint.textContent = note;
    section.append(hint);
  }
  panel.append(section);
}

function formatFeature(feature) {
  const name = feature.replace(/[_-]+/g, ' ');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function renderInspectorDetails(panel, snapshot) {
  const heading = document.createElement('h2');
  heading.id = 'cgpt-activity-heading';
  heading.textContent = 'Chat activity';
  panel.replaceChildren(heading);
  const tokens = value => value == null ? null : formatTokenCount(value);
  const hasTokenUsage = snapshot.used != null || snapshot.output != null;
  const contextNote = snapshot.status === 'streaming' ? 'Reading the current reply.'
    : snapshot.status === 'waiting' ? 'Waiting for a conversation response from ChatGPT.'
    : _s.contextBar && !hasTokenUsage ? 'ChatGPT did not report token usage for this reply.'
    : null;
  appendInspectorGroup(panel, 'Conversation', [
    ['Response model', _s.modelBadge ? snapshot.model : null],
    ['Conversation default', snapshot.requested],
    ['Input tokens', _s.contextBar ? tokens(snapshot.used) : null],
    ['Output tokens', _s.contextBar ? tokens(snapshot.output) : null],
    ['Context window', _s.contextBar ? tokens(snapshot.total) : null],
    ['Context used', _s.contextBar && snapshot.used != null && snapshot.total != null ? `${Math.round(snapshot.used / snapshot.total * 100)}%` : null],
    ['Attachments', tokens(snapshot.files)],
  ], contextNote);
  appendInspectorGroup(panel, 'Account', [
    ['Plan', snapshot.plan],
    ['Default model', snapshot.defaultModel],
    ['Memory', snapshot.memory?.enabled == null ? null : snapshot.memory.enabled ? 'On' : 'Off'],
    ['Saved memories', tokens(snapshot.memory?.count)],
    ['Custom instructions', snapshot.instructions?.enabled == null ? null : snapshot.instructions.enabled ? 'On' : 'Off'],
  ]);
  const limits = snapshot.limits.map(({ feature, remaining, reset }) => [
    formatFeature(feature),
    [remaining == null ? null : `${remaining} remaining`, resetLabel(reset)].filter(Boolean).join(' \u00B7 '),
  ]);
  if (snapshot.uploads) {
    const { remaining, limit, reset } = snapshot.uploads;
    limits.unshift(['Uploads', [remaining == null ? null : `${remaining} remaining`, limit == null ? null : `${limit} limit`, resetLabel(reset)].filter(Boolean).join(' \u00B7 ')]);
  }
  if (snapshot.fileSizeMb != null) limits.unshift(['Max attachment size', `${snapshot.fileSizeMb} MB`]);
  if (snapshot.blocked.length) limits.push(['Blocked features', snapshot.blocked.map(formatFeature).join(', ')]);
  appendInspectorGroup(panel, 'Limits', limits);

  const footer = document.createElement('p');
  footer.className = 'cgpt-inspector-footer';
  footer.textContent = traffic ? `${traffic.toLocaleString()} API response${traffic === 1 ? '' : 's'} observed on this page` : 'Listening for ChatGPT API responses';
  panel.append(footer);
}
