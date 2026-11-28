const $ = (sel) => document.querySelector(sel);

const messagesEl = $('#messages');
const form = $('#form');
const input = $('#input');
const statusEl = $('#status');
const sendBtn = $('.send');

const sessionId = (() => {
  let id = localStorage.getItem('instinct.session');
  if (!id) {
    id = `s_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    localStorage.setItem('instinct.session', id);
  }
  return id;
})();

let sending = false;
let providerList = [];

// ---------- model settings ----------
async function loadProviders() {
  const res = await fetch(`/api/providers?session=${encodeURIComponent(sessionId)}`);
  const data = await res.json();
  providerList = data.providers ?? [];
  const current = data.current ?? { provider: 'groq', model: null };

  const pSel = $('#provider');
  pSel.innerHTML = '';
  for (const p of providerList) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.configured ? p.label : `${p.label} (no API key)`;
    if (p.id === current.provider) opt.selected = true;
    pSel.appendChild(opt);
  }
  fillModels(current.provider, current.model);
  updateProviderNote();
}

function fillModels(providerId, selected) {
  const p = providerList.find((x) => x.id === providerId);
  const mSel = $('#model');
  mSel.innerHTML = '';
  for (const m of p?.models ?? []) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label ? `${m.label} — ${m.id}` : m.id;
    if (m.id === selected) opt.selected = true;
    mSel.appendChild(opt);
  }
  $('#customModel').value = selected && !(p?.models ?? []).some((m) => m.id === selected) ? selected : '';
  const chosen = selected ?? p?.defaultModel ?? '';
  $('#modelLabel').textContent = chosen || 'model';
}

function updateProviderNote() {
  const p = providerList.find((x) => x.id === $('#provider').value);
  const note = $('#providerNote');
  const custom = $('#customModel');
  const mSel = $('#model');
  if (!p) { note.textContent = ''; return; }
  if (!p.configured) {
    note.textContent = `${p.label} has no API key on the server — add ${p.label.toUpperCase()}_API_KEY to use it.`;
  } else {
    note.textContent = '';
  }
  const disabled = !p.configured;
  mSel.disabled = disabled;
  custom.disabled = disabled;
}

async function saveSettings() {
  const provider = $('#provider').value;
  const custom = $('#customModel').value.trim();
  const model = custom || $('#model').value || null;
  const res = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId, provider, model }),
  });
  if (res.ok) {
    const data = await res.json();
    $('#modelLabel').textContent = data.current.model ?? 'default';
    $('#settings').hidden = true;
    addBubble(`Model switched to ${data.current.provider}${data.current.model ? ` · ${data.current.model}` : ''}.`, 'sys');
  }
}

$('#settingsBtn').addEventListener('click', () => { $('#settings').hidden = false; loadProviders(); });
$('#closeSettings').addEventListener('click', () => { $('#settings').hidden = true; });
$('#saveSettings').addEventListener('click', saveSettings);
$('#provider').addEventListener('change', () => { fillModels($('#provider').value, null); updateProviderNote(); });
$('#customModel').addEventListener('input', () => { if ($('#customModel').value.trim()) $('#model').selectedIndex = -1; });

function addBubble(text, who, tools = []) {
  const el = document.createElement('div');
  el.className = `msg ${who}`;
  el.textContent = text;
  if (tools.length) {
    const tag = document.createElement('div');
    tag.className = 'tools';
    tag.textContent = `used: ${tools.join(', ')}`;
    el.appendChild(tag);
  }
  messagesEl.appendChild(el);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return el;
}

function addTyping() {
  const el = document.createElement('div');
  el.className = 'msg ai';
  el.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
  messagesEl.appendChild(el);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return el;
}

function addAssets(assets) {
  for (const a of assets ?? []) {
    if (a.type !== 'video' || !a.url) continue;
    const wrap = document.createElement('div');
    wrap.className = 'asset';
    const video = document.createElement('video');
    video.src = a.url;
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    wrap.appendChild(video);
    const meta = document.createElement('small');
    meta.textContent = [a.model, a.resolution, a.duration ? `${a.duration}s` : null].filter(Boolean).join(' · ');
    wrap.appendChild(meta);
    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

function renderState(state) {
  const mems = $('#memories');
  const tasks = $('#tasks');
  mems.innerHTML = '';
  tasks.innerHTML = '';

  $('#memCount').textContent = state.memories?.length ?? 0;
  $('#taskCount').textContent = state.tasks?.filter((t) => t.status === 'open').length ?? 0;

  if (!state.memories?.length) {
    mems.innerHTML = '<li class="empty">Nothing yet — tell me something.</li>';
  } else {
    for (const m of state.memories) {
      const li = document.createElement('li');
      li.textContent = m.fact;
      mems.appendChild(li);
    }
  }

  if (!state.tasks?.length) {
    tasks.innerHTML = '<li class="empty">Your plate is clear.</li>';
  } else {
    for (const t of state.tasks) {
      const li = document.createElement('li');
      const due = t.due ? ` · due ${t.due}` : '';
      li.className = t.status === 'done' ? 'done' : (state.dueToday ?? []).some((d) => d.id === t.id) ? 'due' : '';
      li.innerHTML = `${escapeHtml(t.title)}<small>${t.status}${escapeHtml(due)}</small>`;
      tasks.appendChild(li);
    }
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function loadState() {
  try {
    const res = await fetch(`/api/state?session=${encodeURIComponent(sessionId)}`);
    const state = await res.json();
    renderState(state);
    if (!messagesEl.children.length) {
      addBubble(
        state.dueToday?.length
          ? `Hey — you have ${state.dueToday.length} thing${state.dueToday.length > 1 ? 's' : ''} due: ${state.dueToday.map((d) => d.title).join(', ')}. What do you need?`
          : "Hey. I'm here whenever — tell me what's on your mind and I'll keep track of it.",
        'ai',
      );
    }
    statusEl.textContent = 'online · remembers you';
    if (state.settings) {
      $('#modelLabel').textContent = state.settings.model ?? state.settings.provider ?? 'model';
    }
  } catch {
    statusEl.textContent = 'offline';
  }
}

async function send(text) {
  if (sending || !text.trim()) return;
  sending = true;
  sendBtn.disabled = true;
  addBubble(text, 'me');
  input.value = '';
  input.style.height = 'auto';

  const typing = addTyping();
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: sessionId, message: text }),
    });
    const data = await res.json();
    typing.remove();
    addBubble(data.reply ?? 'Something went wrong.', 'ai', data.tools ?? []);
    addAssets(data.assets);
    renderState(data);
  } catch (err) {
    typing.remove();
    addBubble(`Could not reach the server: ${err.message}`, 'sys');
  } finally {
    sending = false;
    sendBtn.disabled = false;
    input.focus();
  }
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  send(input.value);
});

input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send(input.value);
  }
});

for (const chip of document.querySelectorAll('.chip')) {
  chip.addEventListener('click', () => {
    input.value = chip.dataset.prompt;
    send(chip.dataset.prompt);
  });
}

$('#reset').addEventListener('click', async () => {
  await fetch('/api/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId }),
  });
  messagesEl.innerHTML = '';
  loadState();
});

loadState();
