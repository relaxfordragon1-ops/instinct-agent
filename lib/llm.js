// One chat interface over several OpenAI-compatible providers.
//
// Groq, DeepSeek and OpenRouter all speak the /chat/completions dialect, so the
// only real differences are the base URL, the key, and a couple of response
// quirks. Everything the agent needs is normalised here: {content, toolCalls}.
import process from 'node:process';

export const PROVIDERS = {
  groq: {
    label: 'Groq',
    base: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
    keyEnv: 'GROQ_API_KEY',
    defaultModel: 'openai/gpt-oss-120b',
    models: [
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B — strongest' },
      { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B — faster' },
      { id: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B' },
      { id: 'allam-2-7b', label: 'ALLaM 2 7B — Arabic', tools: false },
    ],
  },
  deepseek: {
    label: 'DeepSeek',
    base: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
    keyEnv: 'DEEPSEEK_API_KEY',
    defaultModel: 'deepseek-flash',
    models: [
      { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    ],
  },
  openrouter: {
    label: 'OpenRouter',
    base: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    defaultModel: 'openrouter/free',
    models: [
      { id: 'openrouter/auto', label: 'Auto — let OpenRouter route' },
      { id: 'openrouter/free', label: 'Free — cheapest available' },
      { id: 'z-ai/glm-5.2', label: 'GLM 5.2' },
      { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
      { id: 'deepseek/deepseek-chat', label: 'DeepSeek Chat (via OpenRouter)' },
      { id: 'qwen/qwen3-32b', label: 'Qwen3 32B' },
      { id: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama 3.3 70B' },
      { id: 'openai/gpt-4o-mini', label: 'GPT-4o mini' },
      { id: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning (free)' },
      { id: 'google/gemma-4-31b-it:free', label: 'Gemma 4 31B (free)' },
    ],
  },
};

export const DEFAULT_PROVIDER = 'groq';

export function providerIds() {
  return Object.keys(PROVIDERS);
}

export function getProvider(id) {
  return PROVIDERS[id] ?? null;
}

/** Normalise the key shape: OpenRouter keys are `sk-or-v1-…`; accept the bare suffix too. */
function authHeader(providerId, key) {
  if (providerId === 'openrouter' && !key.startsWith('sk-')) return `Bearer sk-or-v1-${key}`;
  return `Bearer ${key}`;
}

export function providerStatus() {
  return Object.entries(PROVIDERS).map(([id, p]) => ({
    id,
    label: p.label,
    configured: Boolean(process.env[p.keyEnv]),
    defaultModel: p.defaultModel,
    models: p.models,
  }));
}

export function resolveModel({ provider, model }) {
  const p = getProvider(provider) ?? PROVIDERS[DEFAULT_PROVIDER];
  const known = p.models.some((m) => m.id === model);
  return { providerId: getProvider(provider) ? provider : DEFAULT_PROVIDER, base: p.base, model: known || !model ? model || p.defaultModel : model };
}

const MAX_RETRIES = 2;
const MAX_WAIT_MS = 6000;

// Groq (and friends) meter each model separately: a model can be out of daily
// tokens while its sibling still has plenty. Remember which buckets are spent
// so the next request skips them instead of paying the retry cost again.
const cooldowns = new Map();

function cooldownKey(provider, model) {
  return `${provider}:${model ?? PROVIDERS[provider]?.defaultModel}`;
}

/** Seconds left before this provider/model may be used again (0 = usable now). */
export function cooldownRemaining(provider, model) {
  const until = cooldowns.get(cooldownKey(provider, model));
  if (!until) return 0;
  if (until <= Date.now()) {
    cooldowns.delete(cooldownKey(provider, model));
    return 0;
  }
  return Math.ceil((until - Date.now()) / 1000);
}

export function markCooldown(provider, model, seconds) {
  const s = Math.min(Math.max(Number(seconds) || 0, 20), 3600);
  cooldowns.set(cooldownKey(provider, model), Date.now() + s * 1000);
}

/** Pull "Please try again in 24.19s" / "in 3 minutes" out of a provider error. */
function retryHint(message) {
  const m = String(message).match(/try again in ([\d.]+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)/i);
  if (!m) return 0;
  const value = Number(m[1]) || 0;
  const unit = m[2].toLowerCase();
  if (unit.startsWith('h')) return value * 3600;
  if (unit.startsWith('m')) return value * 60;
  return value;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One chat completion. Returns a normalised shape:
 *   { content, toolCalls: [{id, name, args}], provider, model }
 * or   { error, message } when the provider refuses.
 *
 * Rate limits are retried with a backoff instead of failing the whole turn.
 */
export async function chatCompletion({
  provider = DEFAULT_PROVIDER,
  model,
  messages,
  tools,
  toolChoice = 'auto',
  temperature = 0.7,
  maxTokens = 900,
  json = false,
}) {
  const p = getProvider(provider);
  if (!p) return { error: 'unknown_provider', message: `Unknown provider "${provider}".` };

  const key = process.env[p.keyEnv];
  if (!key) {
    return {
      error: 'provider_not_configured',
      message: `${p.label} is not configured on this server (${p.keyEnv} is missing).`,
    };
  }

  const target = model || p.defaultModel;
  const cooling = cooldownRemaining(provider, target);
  if (cooling > 0) {
    return {
      error: 'cooling_down',
      status: 429,
      retryAfter: cooling,
      message: `${p.label}/${target} is busy for another ${cooling}s.`,
    };
  }

  const payload = { model: target, messages, temperature, max_tokens: maxTokens };
  if (tools?.length) {
    payload.tools = tools;
    payload.tool_choice = toolChoice;
  }
  if (json) payload.response_format = { type: 'json_object' };

  const headers = {
    Authorization: authHeader(provider, key),
    'Content-Type': 'application/json',
  };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://instinct-agent.onrender.com';
    headers['X-Title'] = 'Instinct Agent';
  }

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    let res;
    try {
      res = await fetch(`${p.base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(payload) });
    } catch (err) {
      return { error: 'network_error', message: `${p.label} unreachable: ${err.message}` };
    }

    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }

    if (res.ok) {
      const msg = data?.choices?.[0]?.message ?? {};
      const toolCalls = (msg.tool_calls ?? []).map((c) => {
        let args = {};
        try { args = JSON.parse(c.function?.arguments ?? '{}'); } catch { args = {}; }
        return { id: c.id, name: c.function?.name, args, raw: c.function?.arguments };
      });

      return {
        provider,
        model: data?.model ?? target,
        content: String(msg.content ?? '').trim(),
        toolCalls,
        finishReason: data?.choices?.[0]?.finish_reason ?? null,
      };
    }

    const raw = data?.error?.message ?? data?.message ?? data?.error?.code ?? `HTTP ${res.status}`;
    const message = String(raw);
    const rateLimited = res.status === 429 || /rate limit|rate_limit|too many requests/i.test(message);

    if (rateLimited) {
      const hint = retryHint(message);
      const daily = /tokens per day|\bTPD\b|daily limit|per day|day limit/i.test(message);
      const retry = Number(data?.error?.retry_after ?? data?.retryAfter ?? res.headers.get('retry-after') ?? hint ?? 6) || 6;

      if (daily) {
        // The quota bucket for this model is spent. Remember it so the next
        // request goes straight to a model that still has tokens.
        markCooldown(provider, target, hint ? hint + 15 : 900);
        return {
          error: 'daily_limit',
          status: res.status,
          retryAfter: Math.round(hint || 900),
          message: `${p.label}/${target} is out of daily tokens (${message}).`,
        };
      }

      // A short-term limit: back off briefly, and remember it meanwhile.
      // Only retry when the provider told us how long to wait, and only if
      // that wait is short enough to keep the conversation feeling instant.
      markCooldown(provider, target, Math.max(hint, 5));
      const canRetry = attempt < MAX_RETRIES && hint > 0 && hint <= 12;
      if (canRetry) {
        const wait = Math.min(hint * 1000, MAX_WAIT_MS);
        console.warn(`[llm] ${p.label}/${target} rate limited — retrying in ${Math.round(wait / 1000)}s (${attempt + 1}/${MAX_RETRIES})`);
        await sleep(wait);
        continue;
      }

      return {
        error: 'rate_limited',
        status: res.status,
        retryAfter: retry,
        message: `${p.label} is rate limited right now. Wait about ${retry}s and try again.`,
      };
    }

    const friendly = /insufficient balance|insufficient.*balance|quota/i.test(message)
      ? `${p.label} account has no credit left (${message}). Top up the account or switch provider in settings.`
      : message;

    // Some models simply cannot call tools. The agent needs one that can, so
    // report it as a recoverable problem and let it move on.
    if (/tool calling.{0,20}not supported|does not support (tools|tool calling)/i.test(message)) {
      return { error: 'no_tool_support', status: res.status, message: `${target} cannot call tools.` };
    }

    return { error: 'provider_error', status: res.status, message: friendly };
  }

  return { error: 'provider_error', message: `${p.label} did not answer.` };
}
