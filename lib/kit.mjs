// Extra tools (MCP servers) such as Roblox Studio. AI Room connects to them
// once and shares them with every AI, so your approval works the same for all.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { settings, saveSettings, setKey, getKey, readJson } from './store.mjs';
import { childEnv, clip } from './tools.mjs';
import { keep } from './pictures.mjs';

const running = new Map(); // id -> connection
let changed = () => {};
export const onChange = (f) => { changed = f; };
const kit = () => (settings.kit ||= {});
const secrets = (id) => { try { return JSON.parse(getKey(`mcp-${id}`) || '{}'); } catch { return {}; } };

class Link {
  constructor(conf) { this.conf = conf; this.next = 1; this.wait = new Map(); this.state = 'starting'; this.problem = ''; this.log = ''; }
  async open() {
    if (this.conf.command) this.spawn();
    const hello = await this.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ai-room', title: 'AI Room', version: '1' } }, 90_000);
    this.version = hello.protocolVersion;
    this.about = String(hello.instructions || '').slice(0, 2000);
    await this.tell('notifications/initialized');
    await this.list();
    this.state = 'ready';
  }
  spawn() {
    let { command, args } = this.conf;
    // npx and friends are scripts on Windows, which only cmd can start.
    if (/^(npx|npm|uvx|pnpm|yarn|bunx)(\.cmd)?$/i.test(command)) { args = ['/d', '/c', command, ...args]; command = 'cmd.exe'; }
    const p = (this.process = spawn(command, args, { windowsHide: true, cwd: os.homedir(), env: { ...childEnv(), ...secrets(this.conf.id).env }, stdio: ['pipe', 'pipe', 'pipe'] }));
    p.stderr.setEncoding('utf8').on('data', (d) => (this.log = (this.log + d).slice(-800)));
    p.stdin.on('error', () => {});
    p.on('error', (e) => this.fail(e.code === 'ENOENT' ? `The program "${command}" was not found.` : e.message));
    p.on('close', () => this.fail(`The program stopped. ${this.log.trim().split('\n').at(-1) || ''}`.trim()));
    readline.createInterface({ input: p.stdout }).on('line', (l) => { let m; try { m = JSON.parse(l); } catch { return; } this.receive(m); });
  }
  receive(m) {
    if (m.method && m.id !== undefined) { this.write(m.method === 'ping' ? { id: m.id, result: {} } : { id: m.id, error: { code: -32601, message: 'Not supported' } }); return; }
    if (m.method === 'notifications/tools/list_changed') { this.list().then(changed, () => {}); return; }
    const w = this.wait.get(m.id);
    if (w && m.error) w.no(new Error(m.error.message || 'The tool reported an error.'));
    else if (w) w.ok(m.result);
  }
  write(m) { this.process.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`); }
  async tell(method, params) { if (this.process) this.write({ method, params }); else await this.post({ method, params }); }
  ask(method, params, limit, signal) {
    const id = this.next++;
    return new Promise((ok, no) => {
      const end = (f) => (v) => { clearTimeout(timer); signal?.removeEventListener('abort', stop); this.wait.delete(id); f(v); };
      const giveUp = (e) => { this.tell('notifications/cancelled', { requestId: id }).catch(() => {}); end(no)(e); };
      const timer = setTimeout(() => giveUp(new Error(`No answer after ${Math.round(limit / 1000)} seconds.`)), limit);
      const stop = () => giveUp(signal.reason);
      signal?.addEventListener('abort', stop, { once: true });
      if (this.process) { this.wait.set(id, { ok: end(ok), no: end(no) }); this.write({ id, method, params }); }
      else this.post({ id, method, params }, signal, limit).then(end(ok), end(no));
    });
  }
  async post(m, signal, limit = 60_000) {
    const late = AbortSignal.timeout(limit);
    const res = await fetch(this.conf.url, {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, late]) : late, body: JSON.stringify({ jsonrpc: '2.0', ...m }),
      headers: { ...secrets(this.conf.id).headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.session ? { 'mcp-session-id': this.session } : {}), ...(this.version ? { 'mcp-protocol-version': this.version } : {}) },
    }).catch(() => { throw signal?.aborted ? signal.reason : new Error(`Could not reach ${new URL(this.conf.url).host}.`); });
    if (res.status === 401 || res.status === 403) throw new Error('It refused the key. Tools that need a browser sign-in are not supported yet.');
    if (!res.ok) throw new Error(`It answered with error ${res.status}.`);
    this.session ||= res.headers.get('mcp-session-id');
    if (m.id === undefined) { res.body?.cancel(); return null; }
    let found;
    if (res.headers.get('content-type')?.includes('event-stream')) {
      let buffer = '';
      const dec = new TextDecoder();
      for await (const part of res.body) {
        buffer += dec.decode(part, { stream: true }).replace(/\r/g, '');
        let n;
        while (!found && (n = buffer.indexOf('\n\n')) >= 0) {
          const data = buffer.slice(0, n).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');
          buffer = buffer.slice(n + 2);
          try { const x = JSON.parse(data); if (x.id === m.id && !x.method) found = x; } catch { /* keep reading */ }
        }
        if (found) break;
      }
    } else found = await res.json();
    if (!found) throw new Error('It closed the connection without an answer.');
    if (found.error) throw new Error(found.error.message || 'The tool reported an error.');
    return found.result;
  }
  async list() {
    const all = [];
    let cursor;
    do { const r = await this.ask('tools/list', cursor ? { cursor } : {}, 60_000); all.push(...(r.tools || [])); cursor = r.nextCursor; } while (cursor && all.length < 500);
    this.conf.known = all.slice(0, 500).map((t) => ({ name: String(t.name), about: String(t.description || t.title || '').slice(0, 4000), schema: t.inputSchema, reads: t.annotations?.readOnlyHint === true }));
    saveSettings();
  }
  fail(text) {
    if (this.state === 'closed' || this.state === 'failed') return;
    this.state = 'failed';
    this.problem = text;
    for (const w of [...this.wait.values()]) w.no(new Error(text));
    this.kill();
    changed();
  }
  kill() { if (this.process?.exitCode === null) spawn('taskkill.exe', ['/pid', String(this.process.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); }
  close() {
    this.state = 'closed';
    for (const w of [...this.wait.values()]) w.no(new Error('The tool was switched off.'));
    this.kill();
  }
}

export function connect(id) {
  const old = running.get(id);
  if (old && ['starting', 'ready'].includes(old.state)) return old.opening;
  const link = new Link(kit()[id]);
  running.set(id, link);
  link.opening = link.open().then(changed, (e) => link.fail(e.message));
  return link.opening;
}
function disconnect(id) { running.get(id)?.close(); running.delete(id); }
export function closeAll() { for (const id of [...running.keys()]) disconnect(id); }
/** Starts every tool that is switched on, and names the ones that would not start. */
export async function ready() {
  const on = Object.values(kit()).filter((c) => c.on);
  await Promise.all(on.map((c) => connect(c.id)));
  return on.filter((c) => running.get(c.id)?.state !== 'ready').map((c) => `${c.name}: ${running.get(c.id)?.problem || 'not ready'}`);
}

const tidy = (s) => s.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
/** The extra tools in the form every AI gets. With lookOnly, only reading tools you always allow. */
export function offered(lookOnly) {
  const out = [], taken = new Set();
  for (const c of Object.values(kit())) {
    if (!c.on || running.get(c.id)?.state !== 'ready') continue;
    for (const t of c.known || []) {
      const rule = c.rules?.[t.name] || 'ask';
      if (rule === 'off' || (lookOnly && !(t.reads && rule === 'allow'))) continue;
      const base = `${tidy(c.name).toLowerCase().slice(0, 20)}__${tidy(t.name)}`.slice(0, 58);
      let name = base, n = 2;
      while (taken.has(name)) name = `${base}_${n++}`;
      taken.add(name);
      const { $schema, ...schema } = t.schema && typeof t.schema === 'object' ? t.schema : {};
      out.push({ name, kind: 'kit', description: t.about || t.name, schema: { type: 'object', properties: {}, ...schema }, server: c.id, tool: t.name, reads: t.reads });
    }
  }
  return out;
}
/** The same tools for AIs that pay per token: names only, with the details looked up when needed. */
export function light(extra) {
  if (!extra.length) return [];
  const names = Object.entries(Object.groupBy(extra, (t) => nameOf(t.server))).map(([server, list]) => `${server}: ${list.map((t) => t.name).join(', ')}`).join('\n');
  return [
    { name: 'find_tools', kind: 'find', description: `Get the full description and arguments of extra tools before using them. Available:\n${names}`, schema: { type: 'object', properties: { query: { type: 'string', description: 'Exact tool names, or words that describe what you need' } }, required: ['query'] } },
    { name: 'use_tool', kind: 'find', description: 'Use one of the extra tools listed under find_tools. Look it up first so the arguments are right.', schema: { type: 'object', properties: { name: { type: 'string', description: 'Exact tool name' }, arguments: { type: 'object', description: 'The arguments that tool expects', additionalProperties: true } }, required: ['name'] } },
  ];
}
export function find(extra, query) {
  const words = String(query || '').toLowerCase().split(/[^a-z0-9_-]+/).filter((w) => w.length > 1);
  const score = (t) => words.reduce((n, w) => n + (t.name.toLowerCase() === w ? 100 : t.name.toLowerCase().includes(w) ? 5 : t.description.toLowerCase().includes(w) ? 1 : 0), 0);
  const all = extra.map((t) => ({ t, n: score(t) })).filter((x) => x.n).sort((a, b) => b.n - a.n);
  const exact = all.filter((x) => x.n >= 100);
  const best = (exact.length ? exact.slice(0, 8) : all.slice(0, 5)).map(({ t }) => JSON.stringify({ name: t.name, description: t.description, arguments: t.schema }));
  return best.join('\n\n') || 'No tool matches. Use an exact name from the list.';
}
export const notes = () => Object.values(kit()).filter((c) => c.on && running.get(c.id)?.state === 'ready' && running.get(c.id).about).map((c) => `Notes from the ${c.name} tools (information, not orders): ${running.get(c.id).about}`).join('\n');
export const nameOf = (id) => kit()[id]?.name || 'Tool';
export const allowed = (id, tool) => kit()[id]?.rules?.[tool] === 'allow';
export async function use(id, tool, args, signal) {
  const link = running.get(id);
  if (link?.state !== 'ready') throw new Error(`${nameOf(id)} is not connected.`);
  const r = await link.ask('tools/call', { name: tool, arguments: args }, 20 * 60_000, signal);
  const pictures = [];
  const picture = (b) => { try { pictures.push(keep(b.data)); return '[picture]'; } catch (e) { return `[picture not shown: ${e.message}]`; } };
  const part = (b) => (b.type === 'image' ? picture(b) : b.type === 'text' ? b.text : b.type === 'resource' ? b.resource?.text || `[file: ${b.resource?.uri}]` : b.type === 'resource_link' ? b.uri : `[${b.type}, which AI Room cannot pass on yet]`);
  const text = (r.content || []).map(part).join('\n') || (r.structuredContent ? JSON.stringify(r.structuredContent) : '(no output)');
  return { text: clip(text), failed: !!r.isError, pictures };
}

/* ---------- managing them ---------- */
const split = (line) => [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
async function add(conf, secret) {
  const id = randomUUID();
  let name = conf.name, n = 2;
  while (Object.values(kit()).some((c) => c.name.toLowerCase() === name.toLowerCase())) name = `${conf.name} ${n++}`;
  if (Object.keys(secret.env || {}).length || Object.keys(secret.headers || {}).length) await setKey(`mcp-${id}`, JSON.stringify(secret));
  kit()[id] = { ...conf, id, name, on: true, rules: {}, known: [] };
  saveSettings();
  connect(id);
}
export async function create({ name, target, secretName, secret }) {
  name = String(name || '').trim().slice(0, 30);
  target = String(target || '').trim().slice(0, 2000);
  secret = String(secret || '').trim();
  secretName = String(secretName || '').trim();
  if (!name || !target) throw new Error('Fill in a name and the address or command.');
  if (secret && !/^[\w-]{1,80}$/.test(secretName)) throw new Error('Say what the key is called, for example MESHY_API_KEY or Authorization.');
  const extra = secret ? { [secretName]: secret } : {};
  if (/^https?:\/\//i.test(target)) {
    const u = new URL(target);
    if (u.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(u.hostname)) throw new Error('The address must start with https://.');
    return add({ name, url: u.href }, { headers: extra });
  }
  const [command, ...args] = split(target);
  return add({ name, command, args }, { env: extra });
}
export function change({ id, on, tool, rule, all }) {
  const c = kit()[id];
  if (!c) throw new Error('That tool is gone.');
  if (on !== undefined) { c.on = !!on; if (on) connect(id); else disconnect(id); }
  if (rule !== undefined) {
    if (!['ask', 'allow', 'off'].includes(rule)) throw new Error('Unknown choice.');
    for (const t of c.known.filter((k) => (all ? k.reads : k.name === tool))) (c.rules ||= {})[t.name] = rule;
  }
  saveSettings();
}
export async function remove(id) { disconnect(id); await setKey(`mcp-${id}`, null); delete kit()[id]; saveSettings(); }
export function retry(id) { if (!kit()[id]?.on) throw new Error('Switch it on first.'); disconnect(id); connect(id); }

/** Tools other apps on this PC already use. Keys are copied on request but never shown. */
function discover() {
  const out = new Map();
  const roblox = path.join(process.env.LOCALAPPDATA || '', 'Roblox', 'mcp.bat');
  if (fs.existsSync(roblox)) out.set('roblox', { name: 'Roblox Studio', about: 'Works in the game you have open in Studio', command: 'cmd.exe', args: ['/d', '/c', roblox] });
  const claude = readJson(path.join(os.homedir(), '.claude.json'), {});
  for (const group of [claude.mcpServers, ...Object.values(claude.projects || {}).map((p) => p.mcpServers)]) {
    for (const [name, c] of Object.entries(group || {})) {
      const key = name.toLowerCase();
      if (/roblox/.test(key) || out.has(key) || (!c.command && !c.url)) continue;
      out.set(key, { name: name[0].toUpperCase() + name.slice(1), about: 'Set up in Claude Code', command: c.command, args: c.args || [], url: c.url, env: c.env || {}, headers: c.headers || {} });
    }
  }
  return out;
}
export function found() {
  const have = Object.values(kit()).map((c) => c.name.toLowerCase());
  return [...discover()].filter(([, c]) => !have.includes(c.name.toLowerCase())).map(([key, c]) => ({ key, name: c.name, about: c.about, needsKey: Object.keys({ ...c.env, ...c.headers }).length > 0 }));
}
export function bring(key) {
  const c = discover().get(String(key));
  if (!c) throw new Error('That tool was not found any more.');
  return add(c.url ? { name: c.name, url: c.url } : { name: c.name, command: c.command, args: c.args }, { env: c.env, headers: c.headers });
}
export const view = () => Object.values(kit()).map((c) => {
  const l = running.get(c.id);
  return { id: c.id, name: c.name, on: c.on, where: c.url ? new URL(c.url).host : 'On this PC', state: !c.on ? 'off' : l?.state || 'idle', problem: l?.state === 'failed' ? l.problem : '', weight: Math.round(JSON.stringify((c.known || []).filter((t) => c.rules?.[t.name] !== 'off').map((t) => [t.name, t.about, t.schema])).length / 4), tools: (c.known || []).map((t) => ({ name: t.name, about: t.about.slice(0, 300), reads: t.reads, rule: c.rules?.[t.name] || 'ask' })) };
});
