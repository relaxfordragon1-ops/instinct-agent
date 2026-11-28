// MiniMax H3 video generation — Sudanese-dialect clips with a native audio track.
//
// Flow: Groq writes the scene + Sudanese dialogue -> this file assembles the
// official H3 prompt -> POST /v2/video_generation -> poll /v2/query/video_generation/{id}.
//
// Env: MINIMAX_API_KEY (required), MINIMAX_API_HOST (optional), MINIMAX_MODEL (optional).
const HOST = process.env.MINIMAX_API_HOST || 'https://api.minimax.io';
const KEY = process.env.MINIMAX_API_KEY;
const MODEL = process.env.MINIMAX_MODEL || 'MiniMax-H3';

export function configured() {
  return Boolean(KEY);
}

const DIALECT_BRIEF = `You write scenes for short videos aimed at Sudanese audiences.

Write the dialogue in natural Sudanese Arabic — not MSA, not Egyptian. Use Sudanese markers:
"يا زول", "شوية", "كتير", "خلاص", "تعال", "امشي", "دار", " شنو", "كي داير", "ما ب", "ما",
"دي", "دا", "轩", "زول", "كول", "ساعة", "كلمة", "شوية زول".
Keep it short, warm and funny. Two speakers maximum. No English words unless they are product names.

Return STRICT JSON:
{"scene": "<one paragraph, English, describing subject, setting, camera, action and ending>",
 "dialogue": [{"speaker": "<name>", "line": "<one Sudanese line>"}],
 "caption": "<one short Sudanese phrase to show on screen>"}`;

async function groqScript({ topic, seconds }) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
      messages: [
        { role: 'system', content: DIALECT_BRIEF },
        {
          role: 'user',
          content: `Topic: ${topic}\nLength: ${seconds || 10} seconds.\nWrite the scene and dialogue.`,
        },
      ],
      response_format: { type: 'json_object' },
      temperature: 0.9,
      max_tokens: 700,
    }),
  });
  if (!res.ok) throw new Error(`Groq script failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const raw = data.choices?.[0]?.message?.content ?? '{}';
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('Groq returned an unparseable script');
    return JSON.parse(match[0]);
  }
}

export function buildPrompt(script, seconds) {
  const lines = [];
  lines.push(script.scene?.trim() || 'A short, warm, everyday scene in Sudan.');
  if (script.dialogue?.length) {
    lines.push('Dialogue (Sudanese Arabic, spoken naturally by each character as they appear):');
    for (const d of script.dialogue) lines.push(`${d.speaker}: "${d.line}"`);
  }
  if (script.caption) lines.push(`On-screen text: "${script.caption}"`);
  lines.push(
    'Sound: warm natural ambience of the setting, clear close-mic voices with authentic Sudanese '
    + 'Arabic pronunciation and rhythm, light background music that never competes with the speech.',
  );
  lines.push(
    `The clip runs ${seconds || 10} seconds, ends on a clean last frame, and never cuts mid-sentence.`,
  );
  return lines.join('\n');
}

export async function generateVideo({ topic, seconds = 10, resolution = '768P', ratio = '16:9', model = MODEL }) {
  if (!KEY) {
    return {
      ok: false,
      error: 'video_not_configured',
      message:
        'Video generation is not configured on this server: MINIMAX_API_KEY is missing. '
        + 'Add it as an environment variable on the Render service to enable it.',
    };
  }
  const script = await groqScript({ topic, seconds });
  const prompt = buildPrompt(script, seconds);

  const createRes = await fetch(`${HOST}/v2/video_generation`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      content: [{ type: 'text', text: prompt }],
      duration: Number(seconds),
      resolution,
      ratio,
      generate_audio: true,
    }),
  });
  const createBody = await createRes.json().catch(() => ({}));
  if (!createRes.ok || !createBody.task_id) {
    return { ok: false, error: 'submit_failed', message: createBody?.base_resp?.status_msg ?? `HTTP ${createRes.status}`, prompt, script };
  }

  const taskId = createBody.task_id;
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    const q = await fetch(`${HOST}/v2/query/video_generation/${taskId}`, {
      headers: { Authorization: `Bearer ${KEY}` },
    });
    const body = await q.json().catch(() => ({}));
    const task = body?.task ?? {};
    const status = task.status;
    if (status === 'succeeded') {
      return { ok: true, taskId, url: task.content?.url ?? null, prompt, script, model, resolution, duration: Number(seconds) };
    }
    if (status === 'failed' || status === 'cancelled') {
      return { ok: false, error: 'generation_failed', message: task.error?.message ?? status, taskId, prompt, script };
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  return { ok: false, error: 'timeout', taskId, message: 'Video generation timed out after 10 minutes.', prompt, script };
}
