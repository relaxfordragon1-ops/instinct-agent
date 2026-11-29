// Telegram bridge — talk to the agent from Telegram.
//
// The bot polls the Telegram Bot API, maps every chat to its own agent
// session (so memories, tasks and the learned dialect are per chat), and
// sends the agent's Arabic replies back.
//
// Env: TELEGRAM_BOT_TOKEN (required), TELEGRAM_ALLOWED_CHAT_IDS (optional
// comma-separated allow-list; empty means "serve anyone who finds the bot").
import process from 'node:process';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ALLOWED = (process.env.TELEGRAM_ALLOWED_CHAT_IDS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

let onMessage = null;
let polling = false;

export function configured() {
  return Boolean(TOKEN);
}

export function allowedChatIds() {
  return ALLOWED;
}

export function permitted(chatId) {
  if (!ALLOWED.length) return true;
  return ALLOWED.includes(String(chatId));
}

async function api(method, payload = {}) {
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description ?? 'unknown error'}`);
  return data.result;
}

export async function getMe() {
  return api('getMe');
}

export async function sendMessage(chatId, text) {
  const body = String(text ?? '').slice(0, 4000);
  return api('sendMessage', { chat_id: chatId, text: body, disable_web_page_preview: true });
}

export async function setWebhook(url) {
  return api('setWebhook', { url, drop_pending_updates: true });
}

/** Handle one incoming update. Shared by the webhook route and the poller. */
export async function handleUpdate(update, agent) {
  const msg = update?.message ?? update?.edited_message;
  if (!msg?.chat?.id || !msg.text) return null;

  const chatId = String(msg.chat.id);
  if (!permitted(chatId)) {
    console.warn(`[telegram] chat ${chatId} is not on the allow-list — ignored`);
    return null;
  }

  const text = String(msg.text).trim();
  if (text.startsWith('/start')) {
    await sendMessage(chatId, 'أهلاً بيك! أنا مساعدك. قول لي شنو تحتاج وأنا بحفظ كل حاجة.\n\n/mode <provider> — بدّل الموديل\n/tasks — شو عندي\n/forget — امسح كل كلامي');
    return { chatId, kind: 'greeting' };
  }
  if (text.startsWith('/tasks')) {
    const state = await agent.state(chatId);
    const open = state.tasks.filter((t) => t.status === 'open');
    await sendMessage(chatId, open.length
      ? `عندك ${open.length} مهمة:\n${open.map((t) => `• ${t.title}${t.due ? ` (مستحق ${t.due})` : ''}`).join('\n')}`
      : 'لوحتك فاضية — ما في مهام مفتوحة.');
    return { chatId, kind: 'tasks' };
  }
  if (text.startsWith('/forget')) {
    await agent.reset(chatId);
    await sendMessage(chatId, 'خلاص، نسيت كل حاجة.');
    return { chatId, kind: 'reset' };
  }
  if (text.startsWith('/mode')) {
    const provider = text.split(/\s+/)[1] ?? '';
    await agent.mode(chatId, provider);
    await sendMessage(chatId, `تمام، الموديل دلوقتي: ${provider || 'الافتراضي'}.`);
    return { chatId, kind: 'mode' };
  }

  const reply = await agent.reply(chatId, text);
  await sendMessage(chatId, reply);
  return { chatId, kind: 'chat' };
}

/** Long-poll loop. Safe to restart; the offset is kept in memory only. */
export async function startPolling(agent, { onError } = {}) {
  if (!TOKEN || polling) return;
  polling = true;
  let offset = 0;

  const loop = async () => {
    while (polling) {
      try {
        const updates = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
        for (const update of updates) {
          offset = update.update_id + 1;
          try {
            await handleUpdate(update, agent);
          } catch (err) {
            console.error('[telegram] update failed:', err.message);
          }
        }
      } catch (err) {
        console.error('[telegram] poll error:', err.message);
        onError?.(err);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  };

  loop().catch((err) => console.error('[telegram] poller died:', err.message));
  console.log('[telegram] polling started');
}
