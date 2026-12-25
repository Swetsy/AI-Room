// One small adapter per API style. An adapter turns "history + tools" into one
// streamed model reply, and keeps the provider's own message format in history,
// because each one wants its hidden reasoning returned untouched.
import { redact } from './store.mjs';
import { load } from './pictures.mjs';

export const catalog = {
  gemini: { name: 'Gemini', style: 'chat', url: 'https://generativelanguage.googleapis.com/v1beta/openai', effort: 'flat', usage: true, prefer: ['gemini-helium', 'gemini-3.8-flash'], keyPage: 'https://aistudio.google.com/apikey', color: '#5b9dff' },
  deepseek: { name: 'DeepSeek', style: 'chat', url: 'https://api.deepseek.com', effort: 'flat', usage: true, prefer: ['deepseek-v4-pro', 'deepseek-flash'], keyPage: 'https://platform.deepseek.com/api_keys', color: '#7c83ff' },
  openai: { name: 'ChatGPT', style: 'responses', url: 'https://api.openai.com/v1', effort: 'nested', prefer: ['gpt-6.3-astra'], keyPage: 'https://platform.openai.com/api-keys', color: '#35c79a' },
  anthropic: { name: 'Claude API', style: 'anthropic', url: 'https://api.anthropic.com/v1', effort: 'claude', prefer: ['claude-opus-5-5'], keyPage: 'https://platform.claude.com/settings/keys', color: '#e08a5b' },
  xai: { name: 'Grok', style: 'chat', url: 'https://api.grok.com/v1', effort: 'flat', usage: true, prefer: ['grok-4.7'], keyPage: 'https://console.x.ai', color: '#c9ced6' },
  openrouter: { name: 'OpenRouter', style: 'chat', url: 'https://openrouter.ai/api/v1', effort: 'nested', usage: true, check: '/key', prefer: [], keyPage: 'https://openrouter.ai/keys', color: '#c78bff' },
  mistral: { name: 'Mistral', style: 'chat', url: 'https://api.mistral.ai/v1', prefer: ['mistral-large-latest'], keyPage: 'https://console.mistral.ai/api-keys', color: '#ffb02e' },
  groq: { name: 'Groq', style: 'chat', url: 'https://api.groq.com/openai/v1', usage: true, prefer: [], keyPage: 'https://console.groq.com/keys', color: '#ff7a59' },
  custom: { name: 'Other', style: 'chat', url: '', usage: true, prefer: [], keyPage: '', color: '#8fb3a5' },
  claude: { name: 'Claude', style: 'cli', local: 'Claude Code', url: '', prefer: ['opus'], models: ['opus', 'sonnet', 'haiku', 'fable'], keyPage: '', color: '#e08a5b' },
  codex: { name: 'Codex', style: 'codex', local: 'Codex', url: '', prefer: ['gpt-6.3-astra'], keyPage: '', color: '#b4dc5f' },
};

export class ApiError extends Error {
  constructor(message, status) { super(redact(message)); this.status = status; }
}
const plain = {
  400: 'The AI service did not accept the request.', 401: 'The API key was refused. Check it under "Connect AIs".',
  402: 'This account has no credit left.', 403: 'This key is not allowed to do that.', 404: 'That model was not found for this key.',
  413: 'The conversation got too long for this model.', 429: 'Too many requests, or no quota left on this key.',
};
async function failure(res) {
  const body = await res.text().catch(() => '');
  let detail = '';
  try { const j = JSON.parse(body); const e = Array.isArray(j) ? j[0]?.error : j.error; detail = e?.message || (typeof e === 'string' ? e : '') || j.message || j.detail || ''; } catch { detail = body; }
  if (typeof detail !== 'string') detail = JSON.stringify(detail);
  const lead = plain[res.status] || (res.status >= 500 ? 'The AI service has a problem right now.' : 'The request failed.');
  return new ApiError(`${lead} (${res.status}) ${detail.slice(0, 500)}`.trim(), res.status);
}

const pause = (ms, signal) => new Promise((ok, no) => {
  const t = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); no(signal.reason); }, { once: true });
});

// Retries only before any output arrives, so nothing is shown or billed twice by us.
async function post(url, headers, body, signal, waiting) {
  for (let attempt = 0; ; attempt++) {
    let res, err;
    try { res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal, redirect: 'error' }); }
    catch (e) { if (signal?.aborted) throw signal.reason; err = new ApiError(`Could not reach the AI service. ${e.cause?.code || ''}`.trim(), 0); }
    if (res?.ok) return res;
    if (res) err = await failure(res);
    const again = err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500;
    if (!again || attempt >= 3) throw err;
    const asked = Number(res?.headers.get('retry-after'));
    if (asked > 90) throw err;
    const ms = asked > 0 ? asked * 1000 : 1500 * 2 ** attempt;
    waiting?.(Math.ceil(ms / 1000));
    await pause(ms, signal);
  }
}

async function* events(res, signal, idle = 300_000) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      let timer;
      const late = new Promise((_, no) => { timer = setTimeout(() => no(new ApiError('The AI stopped answering for 5 minutes.', 0)), idle); });
      const { value, done } = await Promise.race([reader.read(), late]).finally(() => clearTimeout(timer));
      if (signal?.aborted) throw signal.reason;
      buffer += done ? decoder.decode() + '\n\n' : decoder.decode(value, { stream: true });
      let m;
      while ((m = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
        if (!data) continue;
        if (data === '[DONE]') return;
        let parsed; try { parsed = JSON.parse(data); } catch { continue; }
        yield parsed;
      }
      if (done) return;
    }
  } finally { reader.cancel().catch(() => {}); }
}

function parseCall(id, name, raw) {
  let args, bad = false;
  try { args = raw ? JSON.parse(raw) : {}; if (!args || typeof args !== 'object' || Array.isArray(args)) throw 0; } catch { args = {}; bad = true; }
  return { id, name, args, bad };
}

// History only holds picture ids. They become real pictures right before sending.
const room = (id) => ({ type: 'room', room: id });
function walk(node, change) {
  if (Array.isArray(node)) return node.map((n) => walk(n, change));
  if (!node || typeof node !== 'object') return node;
  if (node.type === 'room' && /^[0-9a-f]{32}$/.test(node.room)) return change(node.room);
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, v && typeof v === 'object' ? walk(v, change) : v]));
}
const drawn = (history, blind, draw, words) => walk(history, (id) => {
  const p = blind ? null : load(id);
  return p ? draw(p) : words(blind ? '[There is a picture here, but this model cannot see pictures.]' : '[This picture was deleted.]');
});
// Pictures are costly to resend, so only the last few stay once an answer is done.
function lastFew(history, words, few = 4) {
  let n = 0, i = 0;
  walk(history, () => { n++; return null; });
  return n <= few ? history : walk(history, (id) => (i++ < n - few ? words('[An older picture was removed here.]') : room(id)));
}
const say = { chat: (text) => ({ type: 'text', text }), responses: (text) => ({ type: 'input_text', text }) };

const chat = {
  user: (text, pics) => [{ role: 'user', content: pics?.length ? [say.chat(text), ...pics.map(room)] : text }],
  results: (list) => {
    const pics = list.flatMap((r) => r.pictures || []);
    // This format has no pictures inside tool answers, so they follow right after.
    return [...list.map((r) => ({ role: 'tool', tool_call_id: r.id, name: r.name, content: r.text })), ...(pics.length ? [{ role: 'user', content: [say.chat('Pictures from the tool results above:'), ...pics.map(room)] }] : [])];
  },
  settle: (h) => lastFew(h, say.chat),
  async step({ conn, model, effort, key, system, history, tools, signal, onText, onThink, onWait, blind }) {
    const info = catalog[conn.type];
    const body = { model, stream: true, messages: [{ role: 'system', content: system }, ...drawn(history, blind, (p) => ({ type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } }), say.chat)] };
    if (info.usage) body.stream_options = { include_usage: true };
    if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
    if (effort && info.effort === 'flat') body.reasoning_effort = effort;
    if (effort && info.effort === 'nested') body.reasoning = { effort };
    const res = await post(`${conn.url}/chat/completions`, key ? { authorization: `Bearer ${key}` } : {}, body, signal, onWait);
    const msg = { role: 'assistant', content: '' };
    const calls = [];
    let usage = {}, finish;
    for await (const e of events(res, signal)) {
      if (e.error) throw new ApiError(e.error.message || 'The AI stopped with an error.', e.error.code);
      if (e.usage) usage = { in: e.usage.prompt_tokens || 0, out: e.usage.completion_tokens || 0, cached: e.usage.prompt_tokens_details?.cached_tokens || e.usage.prompt_cache_hit_tokens || 0 };
      const c = e.choices?.[0];
      if (!c) continue;
      if (c.finish_reason) finish = c.finish_reason;
      const d = c.delta || c.message || {};
      if (typeof d.content === 'string') { msg.content += d.content; onText(d.content); }
      else if (Array.isArray(d.content)) for (const p of d.content) {
        if (p.type === 'text') { msg.content += p.text; onText(p.text); }
        if (p.type === 'thinking') onThink((p.thinking || []).map((x) => x.text || '').join(''));
      }
      if (typeof d.reasoning_content === 'string') { msg.reasoning_content = (msg.reasoning_content || '') + d.reasoning_content; onThink(d.reasoning_content); }
      else if (typeof d.reasoning === 'string') { if (!d.reasoning_details) msg.reasoning = (msg.reasoning || '') + d.reasoning; onThink(d.reasoning); }
      if (Array.isArray(d.reasoning_details)) (msg.reasoning_details ||= []).push(...d.reasoning_details);
      if (d.extra_content) msg.extra_content = { ...msg.extra_content, ...d.extra_content };
      for (const t of d.tool_calls || []) {
        // Some services leave out the index, or reuse it for a second call.
        let slot = t.index === undefined ? (t.id ? calls.find((x) => x.id === t.id) : calls.at(-1)) : calls.findLast((x) => x.index === t.index);
        if (!slot || (t.id && slot.id && slot.id !== t.id)) calls.push((slot = { index: t.index, id: t.id, name: '', raw: '' }));
        slot.id ||= t.id;
        if (t.function?.name && !slot.name) slot.name = t.function.name;
        const part = t.function?.arguments;
        slot.raw += typeof part === 'string' ? part : part ? JSON.stringify(part) : '';
        if (t.extra_content) slot.extra = t.extra_content;
      }
    }
    const parsed = calls.map((c, i) => parseCall(c.id || `call${Date.now().toString(36)}${i}`, c.name, c.raw));
    if (parsed.length) msg.tool_calls = parsed.map((p, i) => ({ id: p.id, type: 'function', function: { name: p.name, arguments: JSON.stringify(p.args) }, ...(calls[i].extra ? { extra_content: calls[i].extra } : {}) }));
    if (finish === 'content_filter') throw new ApiError('The service blocked this answer with its content filter.', 0);
    return { add: msg.content || parsed.length ? [msg] : [], text: msg.content, calls: parsed, usage, cut: finish === 'length' };
  },
};

const responses = {
  user: (text, pics) => [{ role: 'user', content: pics?.length ? [say.responses(text), ...pics.map(room)] : text }],
  results: (list) => list.map((r) => ({ type: 'function_call_output', call_id: r.id, output: r.pictures?.length ? [say.responses(r.text), ...r.pictures.map(room)] : r.text })),
  settle: (h) => lastFew(h, say.responses),
  async step({ conn, model, effort, key, system, history, tools, signal, onText, onThink, onWait, blind }) {
    const body = { model, stream: true, store: false, include: ['reasoning.encrypted_content'], instructions: system, input: drawn(history, blind, (p) => ({ type: 'input_image', image_url: `data:${p.mime};base64,${p.data}` }), say.responses) };
    if (tools.length) body.tools = tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.schema, strict: false }));
    if (effort) body.reasoning = { effort };
    const res = await post(`${conn.url}/responses`, { authorization: `Bearer ${key}` }, body, signal, onWait);
    const items = [];
    let text = '', usage = {}, cut = false, ended = false;
    for await (const e of events(res, signal)) {
      if (e.type === 'response.output_text.delta' || e.type === 'response.refusal.delta') { text += e.delta; onText(e.delta); }
      else if (e.type === 'response.reasoning_summary_text.delta') onThink(e.delta);
      else if (e.type === 'response.output_item.done') items.push(e.item);
      else if (e.type === 'error') throw new ApiError(e.message || e.error?.message || 'The AI stopped with an error.', 0);
      else if (e.type === 'response.failed') throw new ApiError(e.response?.error?.message || 'The AI stopped with an error.', 0);
      else if (e.type === 'response.completed' || e.type === 'response.incomplete') {
        ended = true; cut = e.type === 'response.incomplete';
        const u = e.response?.usage;
        if (u) usage = { in: u.input_tokens || 0, out: u.output_tokens || 0, cached: u.input_tokens_details?.cached_tokens || 0 };
      }
    }
    if (!ended) throw new ApiError('The connection to the AI was cut off.', 0);
    const calls = [];
    for (const i of items) if (i.type === 'function_call') {
      const c = parseCall(i.call_id, i.name, i.arguments); calls.push(c); i.arguments = JSON.stringify(c.args);
    }
    return { add: items, text, calls, usage, cut };
  },
};

const older = /haiku-4-5|sonnet-4-5|opus-4-5|opus-4-1|claude-3|sonnet-4-2|opus-4-2/;
const guarded = /fable-5|opus-5|sonnet-5-5/;
const anthropic = {
  user: (text, pics) => [{ role: 'user', content: [...(pics || []).map(room), { type: 'text', text }] }],
  results: (list) => [{ role: 'user', content: list.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.pictures?.length ? [say.chat(r.text), ...r.pictures.map(room)] : r.text, ...(r.failed ? { is_error: true } : {}) })) }],
  // Thinking belongs to the exact conversation that made it. Dropping all of it
  // once an answer is finished keeps later requests valid if the team changes.
  settle: (h) => lastFew(h, say.chat).map((m) => (m.role === 'assistant' ? { ...m, content: m.content.filter((b) => !/thinking/.test(b.type)) } : m)).filter((m) => m.content.length),
  async step({ conn, model, effort, key, system, history, tools, signal, onText, onThink, onWait, maxOut, blind }) {
    const body = { model, stream: true, max_tokens: Math.min(64000, maxOut || 64000), system, messages: drawn(history, blind, (p) => ({ type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }), say.chat), cache_control: { type: 'ephemeral' } };
    if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema, eager_input_streaming: true }));
    if (!older.test(model)) body.thinking = { type: 'adaptive', display: 'summarized' };
    if (effort && !older.test(model)) body.output_config = { effort };
    const headers = { 'x-api-key': key, 'anthropic-version': '2026-10-21' };
    if (guarded.test(model)) { headers['anthropic-beta'] = 'server-side-fallback-2026-07-01'; body.fallbacks = 'default'; }
    const res = await post(`${conn.url}/messages`, headers, body, signal, onWait);
    const blocks = [];
    let text = '', stop, usage = { in: 0, out: 0, cached: 0 };
    for await (const e of events(res, signal)) {
      if (e.type === 'error') throw new ApiError(e.error?.message || 'The AI stopped with an error.', 0);
      if (e.type === 'message_start') { const u = e.message.usage || {}; usage.cached = u.cache_read_input_tokens || 0; usage.in = (u.input_tokens || 0) + usage.cached + (u.cache_creation_input_tokens || 0); }
      if (e.type === 'content_block_start') blocks[e.index] = { ...e.content_block, ...(e.content_block.type === 'tool_use' ? { raw: '' } : {}) };
      if (e.type === 'content_block_delta') {
        const b = blocks[e.index], d = e.delta;
        if (d.type === 'text_delta') { b.text += d.text; text += d.text; onText(d.text); }
        if (d.type === 'thinking_delta') { b.thinking += d.thinking; onThink(d.thinking); }
        if (d.type === 'signature_delta') b.signature = (b.signature || '') + d.signature;
        if (d.type === 'input_json_delta') b.raw += d.partial_json;
      }
      if (e.type === 'message_delta') { stop = e.delta.stop_reason || stop; if (e.usage?.output_tokens) usage.out = e.usage.output_tokens; }
    }
    if (!stop) throw new ApiError('The connection to the AI was cut off.', 0);
    if (stop === 'refusal') throw new ApiError('Claude declined this request.', 0);
    // When a backup model took over, tool calls and thinking from before the switch don't count.
    const all = blocks.filter(Boolean), switched = all.findLastIndex((b) => b.type === 'fallback');
    const calls = [], content = [];
    for (const [i, b] of all.entries()) {
      if (i < switched && b.type !== 'text' && b.type !== 'fallback') continue;
      if (b.type === 'tool_use') { const c = parseCall(b.id, b.name, b.raw); calls.push(c); content.push({ type: 'tool_use', id: b.id, name: b.name, input: c.args }); }
      else if (b.type !== 'text' || b.text) content.push(b);
    }
    return { add: content.length ? [{ role: 'assistant', content }] : [], text, calls, usage, cut: stop === 'max_tokens' };
  },
};

export const adapters = { chat, responses, anthropic };

/* ---------- when a conversation gets too long for a model ---------- */
/** True when the service says the conversation does not fit. */
export const tooLong = (e) => ![402, 429].includes(e?.status) && /context.{0,30}(length|window|size|limit)|too (long|large)|too many (input )?tokens|exceed.{0,60}(token|context)|maximum (input|context|prompt)|reduce the length/i.test(e?.message || '') && !(/max_(output_|completion_)?tokens|output tokens/i.test(e.message) && !/context|prompt|input/i.test(e.message));
const cut = '[The rest of this result was left out to save room. Use the tool again if you need it.]';
const answerIn = (n) => (n?.role === 'tool' || n?.type === 'tool_result' ? 'content' : n?.type === 'function_call_output' ? 'output' : '');
const sizeOf = (h) => JSON.stringify(h).length;
function shorten(history, stop, keep, goal) {
  let over = sizeOf(history) - goal;
  const trim = (n) => {
    const k = answerIn(n);
    if (!k || over <= 0) return n;
    const whole = typeof n[k] === 'string' ? n[k] : n[k].map((p) => p.text || '').join('\n');
    if (whole.length <= keep + 200) return n;
    over -= whole.length - keep;
    return { ...n, [k]: `${whole.slice(0, keep)}\n${cut}` };
  };
  return history.map((m, i) => (i >= stop ? m : m.role === 'user' && Array.isArray(m.content) ? { ...m, content: m.content.map(trim) } : trim(m)));
}
/** Leaves out old tool results until the conversation has about `goal` characters. */
export function slim(history, style, goal) {
  // settle() also drops thinking that belongs to the exact older conversation.
  let h = adapters[style].settle(history);
  if (sizeOf(h) > goal) h = shorten(h, h.length - 6, 200, goal);
  if (sizeOf(h) > goal) h = shorten(h, h.length, Math.max(500, Math.round(goal / 10)), goal);
  return h;
}

const notChat = /embed|whisper|tts|audio|image|imagen|veo|video|moderation|dall-e|sora|realtime|transcri|rerank|guard|ocr|speech|babbage|davinci|robotics|aqa|lyria|live/i;
/** Lists the models a key can use. This is free and also proves the key works. */
export async function listModels(conn, key) {
  const info = catalog[conn.type];
  if (info.models) return { models: info.models.map((id) => ({ id })), pick: info.prefer[0] };
  const headers = info.style === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2026-10-21' } : key ? { authorization: `Bearer ${key}` } : {};
  const get = async (p) => {
    let res;
    try { res = await fetch(conn.url + p, { headers, signal: AbortSignal.timeout(20_000), redirect: 'error' }); } catch (e) { throw new ApiError(`Could not reach ${new URL(conn.url).host}. ${e.cause?.code || ''}`.trim(), 0); }
    if (!res.ok) throw await failure(res);
    return res.json();
  };
  if (info.check) await get(info.check);
  const data = await get(info.style === 'anthropic' ? '/models?limit=1000' : '/models');
  const models = (data.data || data.models || []).map((m) => ({ id: String(m.id || m.name).replace(/^models\//, ''), name: m.display_name || m.name, context: m.max_input_tokens || m.context_window || m.context_length, out: m.max_tokens || m.max_output_tokens, sees: (m.input_modalities || m.architecture?.input_modalities)?.includes('image') ?? m.capabilities?.image_input?.supported }))
    .filter((m) => m.id && !notChat.test(m.id)).sort((a, b) => a.id.localeCompare(b.id));
  if (!models.length) throw new ApiError('This key works, but the service listed no chat models.', 0);
  return { models, pick: info.prefer.find((p) => models.some((m) => m.id === p)) || (models.length < 40 ? models[0].id : '') };
}
