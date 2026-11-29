// One chat interface over several OpenAI-compatible providers.
//
// Groq, DeepSeek and OpenRouter all speak the /chat/completions dialect, so the
// only real differences are the base URL, the key, and a couple of response
// quirks. Everything the agent needs is normalised here: {content, toolCalls}.
import process from 'node:process';

export const PROVIDERS = {
  groq: {
    label: 'Groq',
    base: 'https://api.groq.com/openai/v1',
    keyEnv: 'GROQ_API_KEY',
    defaultModel: 'openai/gpt-oss-120b',
    models: [
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B — strongest' },
      { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B — faster' },
      { id: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B' },
      { id: 'allam-2-7b', label: 'ALLaM 2 7B — Arabic' },
    ],
  },
  deepseek: {
    label: 'DeepSeek',
    base: 'https://api.deepseek.com',
    keyEnv: 'DEEPSEEK_API_KEY',
    defaultModel: 'deepseek-flash',
    models: [
      { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    ],
  },
  openrouter: {
    label: 'OpenRouter',
    base: 'https://openrouter.ai/api/v1',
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

/**
 * One chat completion. Returns a normalised shape:
 *   { content, toolCalls: [{id, name, args}], provider, model }
 * or   { error, message } when the provider refuses.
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

  let res;
  try {
    res = await fetch(`${p.base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(payload) });
  } catch (err) {
    return { error: 'network_error', message: `${p.label} unreachable: ${err.message}` };
  }

  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }

  if (!res.ok) {
    const raw = data?.error?.message ?? data?.message ?? data?.error?.code ?? `HTTP ${res.status}`;
    const message = String(raw);
    if (/rate limit|rate_limit|too many requests/i.test(message)) {
      const retry = Number(data?.error?.retry_after ?? data?.retryAfter ?? 20);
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
    return { error: 'provider_error', status: res.status, message: friendly };
  }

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
