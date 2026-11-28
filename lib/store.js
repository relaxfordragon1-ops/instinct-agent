// File-backed JSON store: sessions, memories, and tasks survive restarts.
//
// One file, atomic writes (write temp + rename), debounced so a burst of
// tool calls does not turn into a burst of disk writes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const FILE = path.join(DIR, 'store.json');
const TMP = path.join(DIR, 'store.json.tmp');

let state = { sessions: {} };
let writeTimer = null;

export function load() {
  try {
    state = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!state.sessions) state.sessions = {};
  } catch {
    state = { sessions: {} };
  }
  return state;
}

function flush() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(TMP, JSON.stringify(state, null, 2));
    fs.renameSync(TMP, FILE);
  } catch (err) {
    console.error('[store] write failed:', err.message);
  }
}

export function persist() {
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    flush();
  }, 120);
  if (writeTimer.unref) writeTimer.unref();
}

export function session(id) {
  const key = String(id || 'default').slice(0, 80);
  if (!state.sessions[key]) {
    state.sessions[key] = {
      id: key,
      createdAt: new Date().toISOString(),
      messages: [],
      memories: [],
      tasks: [],
      settings: { provider: 'groq', model: null },
    };
  }
  const s = state.sessions[key];
  s.messages ??= [];
  s.memories ??= [];
  s.tasks ??= [];
  s.settings ??= { provider: 'groq', model: null };
  return s;
}

export function dropSession(id) {
  const key = String(id || 'default').slice(0, 80);
  delete state.sessions[key];
  persist();
}

export function shortId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function addMessage(sess, role, content, extra = {}) {
  sess.messages.push({ role, content, at: new Date().toISOString(), ...extra });
  // Keep the transcript bounded; the agent also keeps durable memories separately.
  if (sess.messages.length > 120) sess.messages.splice(0, sess.messages.length - 120);
  persist();
}
