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

// A copy of the transcript lives in the browser too. The server's disk is
// wiped on every redeploy, so this copy is what keeps the chat alive across
// refreshes and restarts; the server copy is the one that feeds the model.
const historyKey = `instinct.history.${sessionId}`;

function loadLocalHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(historyKey) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveLocalHistory() {
  try {
    localStorage.setItem(historyKey, JSON.stringify(localHistory.slice(-80)));
  } catch {
    /* storage full or blocked — the server copy still works */
  }
}

let localHistory = loadLocalHistory();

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

// ---------- install as an app ----------
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  const btn = $('#installBtn');
  btn.hidden = false;
  btn.onclick = async () => {
    btn.hidden = true;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
  };
});
window.addEventListener('appinstalled', () => { $('#installBtn').hidden = true; });

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}

// ---------- app shortcuts (?prompt=…) ----------
const shortcut = new URLSearchParams(location.search).get('prompt');
if (shortcut) {
  history.replaceState({}, '', location.pathname);
  input.value = shortcut;
  setTimeout(() => send(shortcut), 600);
}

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
  const dialect = $('#dialect');
  const plan = $('#plan');
  mems.innerHTML = '';
  tasks.innerHTML = '';
  dialect.innerHTML = '';
  plan.innerHTML = '';

  $('#memCount').textContent = state.memories?.length ?? 0;
  $('#taskCount').textContent = state.tasks?.filter((t) => t.status === 'open').length ?? 0;
  $('#dialectCount').textContent = state.dialect?.length ?? 0;
  $('#planCount').textContent = state.plan?.length ?? 0;

  if (!state.plan?.length) {
    plan.innerHTML = '<li class="empty">مفيش خطة شغالة دلوقتي.</li>';
  } else {
    for (const step of state.plan) {
      const li = document.createElement('li');
      li.className = step.status === 'done' ? 'done' : '';
      li.textContent = step.title;
      plan.appendChild(li);
    }
  }

  if (!state.tasks?.length) {
    tasks.innerHTML = '<tr><td colspan="4" class="empty">لوحتك فاضية.</td></tr>';
  } else {
    for (const t of state.tasks) {
      const tr = document.createElement('tr');
      const due = t.due ?? '—';
      const isDue = (state.dueToday ?? []).some((d) => d.id === t.id) && t.status !== 'done';
      tr.innerHTML = `<td>${escapeHtml(t.title)}</td><td class="${isDue ? 'warn' : ''}">${escapeHtml(due)}</td>`
        + `<td>${t.status === 'done' ? 'خلص' : 'مفتوح'}</td>`
        + `<td class="row-actions">${t.status === 'done' ? '' : `<button data-task="${t.id}" data-act="done">✓</button>`}</td>`;
      tasks.appendChild(tr);
    }
  }

  if (!state.memories?.length) {
    mems.innerHTML = '<li class="empty">لسه — قول لي حاجة.</li>';
  } else {
    for (const m of state.memories) {
      const li = document.createElement('li');
      li.textContent = m.fact;
      mems.appendChild(li);
    }
  }

  if (!state.dialect?.length) {
    dialect.innerHTML = '<li class="empty">لسه ما اتعلمت منك كلمة.</li>';
  } else {
    for (const d of state.dialect) {
      const li = document.createElement('li');
      li.innerHTML = `${escapeHtml(d.phrase)}<small>${escapeHtml(d.meaning ?? '')}</small>`;
      dialect.appendChild(li);
    }
  }
}

$('#tasks').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-task]');
  if (!btn) return;
  await fetch('/api/task', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId, id: btn.dataset.task, action: btn.dataset.act }),
  });
  loadState();
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function loadState() {
  try {
    const res = await fetch(`/api/state?session=${encodeURIComponent(sessionId)}`);
    const state = await res.json();
    renderState(state);
    statusEl.textContent = 'متصل · بيتحفظ';
    if (state.settings) {
      $('#modelLabel').textContent = state.settings.model ?? state.settings.provider ?? 'الموديل';
    }
    return state;
  } catch {
    statusEl.textContent = 'مش متصل';
    return null;
  }
}

function renderTranscript(messages) {
  messagesEl.innerHTML = '';
  for (const m of messages) {
    if (m.role === 'user') addBubble(m.content, 'me');
    else if (m.role === 'assistant') addBubble(m.content, 'ai', m.tools ?? []);
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function greet(state) {
  addBubble(
    state?.dueToday?.length
      ? `أهلاً — عندك ${state.dueToday.length} حاجة مستحقة: ${state.dueToday.map((d) => d.title).join('، ')}. قول لي شنو تحتاج.`
      : 'أهلاً بيك. أنا هنا — قول لي شنو في بالك وأنا بحفظ كل حاجة.',
    'ai',
  );
}

/** Restore the conversation: server copy first, browser copy as the fallback. */
async function boot() {
  const state = await loadState();
  if (!state) {
    greet(null);
    return;
  }

  const serverMessages = state.messages ?? [];
  if (serverMessages.length) {
    localHistory = serverMessages.map((m) => ({
      role: m.role,
      content: m.content,
      tools: m.tools ?? [],
      at: m.at,
    }));
    saveLocalHistory();
    renderTranscript(localHistory);
    return;
  }

  if (localHistory.length) {
    renderTranscript(localHistory);
    // The server lost its copy (a redeploy wipes its disk) — hand it back so
    // the assistant keeps the context of the chat it is already showing.
    try {
      await fetch('/api/rehydrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: sessionId, messages: localHistory }),
      });
    } catch {
      /* the transcript is still on screen; the next turn re-syncs it */
    }
    return;
  }

  greet(state);
}

async function send(text) {
  if (sending || !text.trim()) return;
  sending = true;
  sendBtn.disabled = true;
  addBubble(text, 'me');
  localHistory.push({ role: 'user', content: text, tools: [], at: new Date().toISOString() });
  saveLocalHistory();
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
    localHistory.push({
      role: 'assistant',
      content: data.reply ?? 'Something went wrong.',
      tools: data.tools ?? [],
      at: new Date().toISOString(),
    });
    saveLocalHistory();
    addAssets(data.assets);
    renderState(data);
    if (data.switched) {
      addBubble(`بدّلت الموديل تلقائي لـ ${data.provider} عشان المزوّد الأول كان مشغول.`, 'sys');
      loadProviders();
    }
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
  if (!confirm('تمسح المحادثة والمهام والذاكرة وتبدأ من جديد؟')) return;
  await fetch('/api/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionId }),
  });
  localHistory = [];
  saveLocalHistory();
  messagesEl.innerHTML = '';
  greet(null);
  loadState();
});

boot();
