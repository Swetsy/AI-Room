// A small web server that only this PC can reach, plus an optional second one
// for phones you let in yourself (lib/phone.mjs).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as store from './lib/store.mjs';
import * as room from './lib/engine.mjs';
import { catalog, listModels } from './lib/providers.mjs';
import { mcp, findClaude } from './lib/claude.mjs';
import { findCodex, codexSignedIn } from './lib/codex.mjs';
import { askCodex, refreshLimits, restingUntil, wake } from './lib/limits.mjs';
import * as kit from './lib/kit.mjs';
import { clockNow, due } from './lib/due.mjs';
import * as desktop from './lib/desktop.mjs';
import { locate, suggest } from './lib/tools.mjs';
import * as memory from './lib/memory.mjs';
import * as pictures from './lib/pictures.mjs';
import * as phone from './lib/phone.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const wanted = Number(process.env.AI_ROOM_PORT ?? 4777);
const pass = randomBytes(32).toString('hex');
const screens = new Set();
const S = store.settings;
let port = wanted;

// Read once, so the page always matches the program that is running.
const page = {};
const line = (e) => `data: ${JSON.stringify(e)}\n\n`;
const send = (e) => {
  const all = line(e), small = e.type === 'state' ? line({ type: 'state', state: forPhone() }) : all;
  for (const r of screens) r.write(r.phone ? small : all);
};
const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/text.js': ['text.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/icon.svg': ['icon.svg', 'image/svg+xml'], '/login.js': ['login.js', 'text/javascript'], '/login': ['login.html', 'text/html'] };
const safe = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'cross-origin-resource-policy': 'same-origin',
};

// Keys never leave the server. The page only learns which services are connected.
const state = () => ({
  connections: S.connections, members: S.members.map((m) => ({ ...m, ready: room.ready(m), out: restingUntil(m.connection), gone: !!m.model && !!S.connections[m.connection]?.models?.length && !S.connections[m.connection].models.some((x) => x.id === m.model) })), lead: S.lead, recent: S.recent, tokenLimit: S.tokenLimit, limits: S.limits || {}, kit: kit.view(), found: kit.found(), memory: memory.on(), notes: memory.all(), sites: S.sites, jobs: S.jobs, days: S.days || {}, awake: S.awake !== false, shortcuts: desktop.shortcuts(), today: clockNow().day, phone: phone.view(),
  catalog, installed: { claude: !!findClaude(), codex: !!findCodex() }, chats: room.listChats().map((c) => ({ ...c, busy: room.isBusy(c.id), needs: room.needsYou(c.id) })),
});
// A phone gets what it needs to chat, and nothing about keys, tools or notes.
const forPhone = () => {
  const s = state();
  return { ...s, connections: Object.fromEntries(Object.entries(s.connections).map(([id, c]) => [id, { type: c.type, name: c.name, models: [] }])), kit: [], found: [], notes: [], sites: [], phone: null, shortcuts: null };
};
const changed = () => { store.saveSettings(); send({ type: 'state', state: state() }); };
function cleanUrl(given) {
  let u; try { u = new URL(String(given)); } catch { throw new Error('That address is not valid.'); }
  if (u.username || u.password || u.search || u.hash) throw new Error('Use a plain address without extras.');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) throw new Error('The address must start with https:// so your key stays safe.');
  return u.href.replace(/\/+$/, '');
}
const short = (s, n) => String(s ?? '').trim().slice(0, n);
const freeName = (base) => { let name = base, n = 2; while (S.members.some((m) => m.name.toLowerCase() === name.toLowerCase())) name = `${base} ${n++}`; return name; };
const keepLead = () => { if (!S.members.some((m) => m.id === S.lead)) S.lead = S.members[0]?.id || null; };
const need = (id) => { const c = room.getChat(String(id)); if (!c) throw new Error('That chat no longer exists.'); return c; };

// Jobs with a set time. They run while AI Room is open, up to three hours late.
function onTime() {
  const now = clockNow();
  for (const j of S.jobs) {
    const what = due(j, now);
    if (!what) continue;
    j.last = now.day;
    if (what === 'run') {
      try {
        const chat = room.newChat(j.project);
        chat.access = j.access;
        room.say(chat, j.text, j.mode, [], `${j.name}, ${now.day.slice(8)}/${now.day.slice(5, 7)}`);
      } catch (e) { desktop.log(`The job "${j.name}" could not start.`, e); }
    }
    changed();
  }
}
setInterval(() => { if (S.phoneOn && phone.moved()) phone.start((q, a) => handle(q, a, true)).then(() => send({ type: 'state', state: state() })); }, 60_000).unref();
setInterval(onTime, Number(process.env.AI_ROOM_TICK) || 20_000).unref();

// Checks at most once a minute, and only while someone has the page open.
let checked = 0;
async function limits(now) {
  if (!now && (Date.now() - checked < 60_000 || !screens.size)) return;
  checked = Date.now();
  await refreshLimits();
  send({ type: 'state', state: state() });
}
setInterval(limits, 5 * 60_000).unref();

const codexList = async () => (await askCodex('model/list', {})).data.filter((m) => !m.hidden).map((m) => ({ id: m.id, name: m.displayName }));
// Services add and drop models all the time, so the lists are renewed once a day.
async function freshModels() {
  await Promise.all(Object.entries(S.connections).map(async ([id, c]) => {
    try { c.models = (c.type === 'codex' ? await codexList() : (await listModels(c, store.getKey(id))).models).slice(0, 1000); } catch { /* keep the old list */ }
  }));
  changed();
}
setInterval(freshModels, 24 * 3600_000).unref();

const api = {
  state,
  async connect({ type, key, url, name, id: again }) {
    // A new key for something already connected keeps its AIs as they are.
    const known = again !== undefined && Object.hasOwn(S.connections, String(again)) ? S.connections[again] : null;
    if (known) { type = known.type; url = known.url; name = known.name; }
    if (!Object.hasOwn(catalog, String(type))) throw new Error('Unknown service.');
    const info = catalog[type];
    if (info.local && !(type === 'codex' ? findCodex() : findClaude())) throw new Error(`${info.local} is not installed on this PC.`);
    if (type === 'codex' && !(await codexSignedIn())) throw new Error('Codex is not signed in with ChatGPT. Open the Codex app, sign in, and try again.');
    const id = known ? again : type === 'custom' ? `custom-${randomUUID().slice(0, 8)}` : type;
    const conn = { type, name: short(name, 30) || info.name, url: info.local ? '' : cleanUrl(type === 'custom' ? url : process.env.AI_ROOM_TEST_URL || info.url) };
    key = short(key, 1000);
    if (/[^\x21-\x7e]/.test(key)) throw new Error('That key has spaces or odd characters in it. Copy it again.');
    if (!key && !info.local && !(type === 'custom' && conn.url.startsWith('http://'))) throw new Error('Paste the API key first.');
    const own = type === 'codex' ? await codexList() : null;
    if (own && !own.length) throw new Error('Codex listed no models. Open the Codex app once, then try again.');
    const found = own ? { models: own, pick: info.prefer.find((p) => own.some((m) => m.id === p)) || own[0].id } : await listModels(conn, key);
    if (key) await store.setKey(id, key);
    wake(id);
    conn.models = found.models.slice(0, 1000);
    S.connections[id] = conn;
    if (!S.members.some((m) => m.connection === id)) {
      const m = { id: randomUUID(), connection: id, name: freeName(conn.name), model: found.pick || '', role: '', effort: '', color: info.color, on: true, maxOut: conn.models.find((x) => x.id === found.pick)?.out };
      S.members.push(m);
      S.lead ||= m.id;
    }
    changed();
    limits(true);
    return { pick: found.pick, count: found.models.length };
  },
  async disconnect({ id }) {
    if (!Object.hasOwn(S.connections, String(id))) return;
    await store.setKey(id, null);
    delete S.connections[id];
    if (S.limits) delete S.limits[id];
    S.members = S.members.filter((m) => m.connection !== id);
    keepLead();
    changed();
  },
  member({ id, connection, name, model, role, tags, never, effort, on, lead, remove }) {
    let m = S.members.find((x) => x.id === id);
    if (remove) { S.members = S.members.filter((x) => x !== m); keepLead(); changed(); return; }
    if (!m) {
      if (!Object.hasOwn(S.connections, String(connection))) throw new Error('Connect that service first.');
      const c = S.connections[connection];
      m = { id: randomUUID(), connection, name: freeName(c.name), model: '', role: '', effort: '', color: catalog[c.type].color, on: true };
      S.members.push(m);
    }
    if (name !== undefined) {
      const v = short(name, 30).replace(/[^\p{L}\p{N} ._-]/gu, '');
      if (!v) throw new Error('Give this AI a name.');
      if (S.members.some((x) => x !== m && x.name.toLowerCase() === v.toLowerCase())) throw new Error('Another AI already has that name.');
      m.name = v;
    }
    if (model !== undefined) { m.model = short(model, 200); m.maxOut = S.connections[m.connection]?.models?.find((x) => x.id === m.model)?.out; }
    if (role !== undefined) m.role = short(role, 1000);
    const clean = (tags) => {
      const all = (Array.isArray(tags) ? tags : []).map((t) => short(t, 100).replace(/[^\p{L}\p{N} .+#&/-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 30)).filter(Boolean);
      return all.filter((t, n) => all.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === n).slice(0, 10);
    };
    if (tags !== undefined) m.tags = clean(tags);
    if (never !== undefined) m.never = clean(never);
    // The same work can't be both wanted and forbidden. Never wins.
    if (m.never?.length && m.tags) m.tags = m.tags.filter((t) => !m.never.some((x) => x.toLowerCase() === t.toLowerCase()));
    if (effort !== undefined) m.effort = ['low', 'medium', 'high'].includes(effort) ? effort : '';
    if (on !== undefined) m.on = !!on;
    if (lead) { S.lead = m.id; m.on = true; }
    changed();
  },
  limit({ tokens }) {
    const n = Math.round(Number(tokens));
    if (!(n >= 10_000 && n <= 100_000_000)) throw new Error('Pick a limit between 10,000 and 100,000,000.');
    S.tokenLimit = n;
    changed();
  },
  folders({ at }) {
    const start = short(at, 1000) || (S.recent[0] ? path.dirname(S.recent[0]) : path.join(process.env.USERPROFILE || '', 'dev'));
    const real = fs.existsSync(start) ? path.resolve(start) : process.env.USERPROFILE || 'C:\\';
    const list = fs.readdirSync(real, { withFileTypes: true }).filter((e) => e.isDirectory() && !/^[.$]/.test(e.name)).map((e) => e.name).sort((a, b) => a.localeCompare(b));
    const up = path.dirname(real);
    return { at: real, up: up === real ? null : up, list };
  },
  create({ project }) { const c = room.newChat(short(project, 1000)); changed(); return room.view(c); },
  chat: ({ id }) => room.view(need(id)),
  remove({ id }) { need(id); room.removeChat(id); changed(); },
  say({ id, text, mode, pictures: p, title, files: f }) { room.say(need(id), text, mode, p, title && short(title, 80), f); },
  async shortcut({ kind, on }) { await desktop.shortcut(kind, !!on); changed(); },
  awake({ on }) { S.awake = !!on; desktop.busy(S.awake && room.listChats().some((c) => room.isBusy(c.id))); changed(); },
  findFiles: ({ id, text }) => suggest(need(id).project, text),
  makeFolder({ at, name }) {
    name = short(name, 80);
    if (!name || /[<>:"/\\|?*\x00-\x1f]|[. ]$|^\.+$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) throw new Error('Windows does not allow that folder name.');
    const full = path.join(path.resolve(short(at, 1000)), name);
    if (fs.existsSync(full)) throw new Error('That folder already exists.');
    fs.mkdirSync(full);
    return { at: full };
  },
  open({ id, path: file, data }) {
    if (data) return desktop.open(store.home);
    const c = need(id);
    if (!file) return desktop.open(c.project);
    const { full } = locate(c.project, file);
    desktop.open(fs.existsSync(full) ? full : path.dirname(full), fs.existsSync(full));
  },
  quit() { setTimeout(leave, 300); },
  check({ id, on }) { room.setCheck(need(id), on); store.saveSettings(); },
  restorePreview: ({ id, item }) => room.restorePreview(need(id), item),
  putBack: ({ id, item }) => room.putBack(need(id), item),
  unqueue({ id, message }) { room.unqueue(id, message); },
  upload: ({ data }) => ({ id: pictures.keep(data) }),
  changes: ({ id }) => room.changes(need(id)),
  undoFile({ id, path: file }) { room.undoFile(need(id), file); },
  describe({ id, title, pinned }) { room.describe(need(id), { title, pinned }); changed(); },
  find: ({ query }) => memory.search(query, { limit: 20 }),
  siteRemove({ host }) { S.sites = S.sites.filter((x) => x !== host); changed(); },
  jobSave({ id, name, text, mode, time, project, access }) {
    name = short(name, 40); text = short(text, 20_000);
    if (!name || !text) throw new Error('Give the job a name and say what to do.');
    const job = S.jobs.find((j) => j.id === id);
    if (!job && S.jobs.length >= 50) throw new Error('There are already 50 jobs. Remove one first.');
    time = short(time, 5);
    const data = { name, text, mode: mode === 'everyone' ? 'everyone' : 'team' };
    if (time) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Pick a time.');
      if (!S.recent.includes(project)) throw new Error('Pick the project for this job.');
      // A time that already passed today starts tomorrow.
      Object.assign(data, { time, project, access: access === 'auto' ? 'auto' : 'look', last: clockNow().time >= time ? clockNow().day : '' });
    } else if (job) for (const k of ['time', 'project', 'access', 'last']) delete job[k];
    if (job) Object.assign(job, data); else S.jobs.push({ id: randomUUID(), ...data });
    changed();
  },
  jobRemove({ id }) { S.jobs = S.jobs.filter((j) => j.id !== id); changed(); },
  async phoneOn({ on }) { S.phoneOn = !!on; if (on) await phone.start((q, a) => handle(q, a, true)); else phone.stop(); changed(); },
  phoneInvite() { phone.invite(); changed(); },
  phoneRemove({ id }) { phone.remove(String(id)); for (const r of [...screens]) if (r.phone === id) r.end(); changed(); },
  memoryOn({ on }) { S.memory = !!on; changed(); },
  noteAdd({ where, text }) { memory.add({ where: where === 'you' ? 'you' : need(where).project, text, by: 'You' }); changed(); },
  noteEdit({ id, text }) { memory.edit(String(id), text); changed(); },
  noteForget({ id }) { memory.forget(String(id)); changed(); },
  stop({ id }) { room.stop(id); },
  access({ id, access }) {
    if (!['ask', 'edits', 'auto', 'all', 'look'].includes(access)) throw new Error('Unknown setting.');
    room.setAccess(need(id), access);
    store.saveSettings();
  },
  decide({ item, choice, note }) { if (!['once', 'always', 'no'].includes(choice)) throw new Error('Unknown answer.'); room.decide(item, choice, note); },
  undo({ id, item }) { room.undo(need(id), item); },
  async kitAdd(d) { await kit.create(d); changed(); },
  async kitBring({ key }) { await kit.bring(key); changed(); },
  kitChange(d) { kit.change(d); changed(); },
  async kitRemove({ id }) { await kit.remove(String(id)); changed(); },
  kitRetry({ id }) { kit.retry(String(id)); changed(); },
};

function body(req, max = 4_000_000) {
  return new Promise((ok, no) => {
    const parts = [];
    let n = 0;
    req.on('data', (d) => { n += d.length; if (n > max) { no(new Error('Too much text.')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { ok(parts.length ? JSON.parse(Buffer.concat(parts)) : {}); } catch { no(new Error('Bad request.')); } });
    req.on('error', no);
  });
}
// Everything a phone may do. Keys, tools, memory, new folders and "Allow all" stay on the PC.
const fromPhone = {
  chat: api.chat, say: api.say, check: api.check, restorePreview: api.restorePreview, putBack: api.putBack, stop: api.stop, unqueue: api.unqueue, upload: api.upload, changes: api.changes, undo: api.undo, undoFile: api.undoFile, find: api.find, findFiles: api.findFiles,
  describe: api.describe, decide: ({ item, choice, note }) => { if (!['once', 'no'].includes(choice)) throw new Error('Do that on your PC.'); room.decide(item, choice, note); },
  access(d) { if (d.access === 'all') throw new Error('"Allow all" can only be switched on at your PC.'); return api.access(d); },
  create({ project }) { if (!S.recent.includes(project)) throw new Error('Open a new project on your PC first.'); return api.create({ project }); },
  member({ id, on, lead }) { if (!S.members.some((m) => m.id === id)) throw new Error('That AI is gone.'); api.member({ id, on, lead }); },
};
const same = (a) => { const x = Buffer.from(String(a || '')), y = Buffer.from(pass); return x.length === y.length && timingSafeEqual(x, y); };

async function handle(req, res, far) {
  // Other websites must not be able to reach this page through your browser.
  const hosts = far ? [phone.host()] : [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(req.headers.host)) { res.writeHead(403).end(); return; }
  const url = req.url.split('?')[0];
  try {
    const guest = far && phone.who(req);
    if (far && !guest) {
      if (req.method === 'POST' && url === '/api/pair' && req.headers.origin === `https://${phone.host()}`) {
        const { code, name } = await body(req, 2000);
        const cookie = phone.pair(code, name);
        res.writeHead(200, { ...safe, 'content-type': 'application/json', 'set-cookie': cookie }).end('{}');
        return;
      }
      const open = { '/': '/login', '/login.js': '/login.js', '/style.css': '/style.css', '/icon.svg': '/icon.svg' }[url];
      if (req.method !== 'GET' || !open) { res.writeHead(403, safe).end(); return; }
      const [name, type] = files[open];
      res.writeHead(200, { ...safe, 'content-type': `${type}; charset=utf-8` }).end(page[name]);
      return;
    }
    if (!far && url.startsWith('/mcp/')) return await mcp(url.slice(5), req, res, req.method === 'POST' ? await body(req, 20_000_000) : null);
    if (req.method === 'GET' && Object.hasOwn(files, url)) {
      const [name, type] = files[url];
      let data = (page[name] ||= fs.readFileSync(path.join(here, 'public', name), 'utf8'));
      if (url === '/') data = data.replace('%PASS%', pass).replace('%WHERE%', far ? 'phone' : 'pc');
      res.writeHead(200, { ...safe, 'content-type': `${type}; charset=utf-8`, ...(guest && url === '/' ? { 'set-cookie': phone.renew(req) } : {}) }).end(data);
      return;
    }
    if (req.method === 'GET' && url.startsWith('/picture/')) {
      const p = pictures.find(url.slice(9));
      if (!p) { res.writeHead(404, safe).end(); return; }
      res.writeHead(200, { ...safe, 'content-type': p.mime }).end(fs.readFileSync(p.file));
      return;
    }
    if (!url.startsWith('/api/')) { res.writeHead(404, safe).end(); return; }
    const origin = req.headers.origin;
    if (req.method !== 'POST' || !same(req.headers['x-room']) || (origin && !hosts.some((h) => origin === `${far ? 'https' : 'http'}://${h}`))) { res.writeHead(403, safe).end(); return; }
    const name = url.slice(5);
    if (name === 'live') {
      res.writeHead(200, { ...safe, 'content-type': 'text/event-stream' });
      res.phone = guest ? guest.id : null;
      res.write(line({ type: 'state', state: far ? forPhone() : state() }));
      screens.add(res);
      limits();
      const beat = setInterval(() => res.write(': hi\n\n'), 20_000);
      res.on('close', () => { clearInterval(beat); screens.delete(res); });
      return;
    }
    const can = far ? fromPhone : api;
    if (!Object.hasOwn(can, name)) { res.writeHead(404, safe).end(); return; }
    const out = await can[name](await body(req, name === 'upload' ? 8_000_000 : undefined));
    res.writeHead(200, { ...safe, 'content-type': 'application/json' }).end(JSON.stringify(out ?? {}));
  } catch (e) {
    if (res.headersSent) { res.end(); return; }
    res.writeHead(400, { ...safe, 'content-type': 'application/json' }).end(JSON.stringify({ error: store.redact(e.message || 'Something went wrong.') }));
  }
}
const server = http.createServer((q, a) => handle(q, a, false));
server.requestTimeout = 0;

const show = () => {
  if (process.env.AI_ROOM_QUIET || process.argv.includes('quiet')) return;
  spawn('explorer.exe', [`http://127.0.0.1:${port}/`], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
};
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') { desktop.log('Could not start.', e); process.exit(1); }
  console.log('AI Room is already running. Opening it.');
  show();
  setTimeout(() => process.exit(0), 500);
});
for (const [name] of Object.values(files)) page[name] = fs.readFileSync(path.join(here, 'public', name), 'utf8');
// One mistake somewhere must not close the whole room. It goes in the log.
process.on('unhandledRejection', (e) => desktop.log('Problem:', e));
process.on('uncaughtException', (e) => desktop.log('Problem:', e));
let leaving = false;
function leave() {
  if (leaving) return;
  leaving = true;
  room.shutdown();
  kit.closeAll();
  desktop.busy(false);
  setTimeout(() => process.exit(0), 700);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, leave);
kit.onChange(() => send({ type: 'state', state: state() }));
phone.onChange(() => send({ type: 'state', state: state() }));
try { await store.loadKeys(); } catch (e) { console.error(`Saved keys could not be opened. ${e.message} Add them again on the page.`); }
server.listen(wanted, '127.0.0.1', () => {
  port = server.address().port;
  room.setup({ send, port, afterJob: () => { send({ type: 'state', state: state() }); limits(); }, onBusy: (on) => desktop.busy(on && S.awake !== false) });
  desktop.look().then(() => send({ type: 'state', state: state() }));
  setTimeout(freshModels, 5000).unref();
  console.log(`AI Room is open at http://127.0.0.1:${port}\nKeep this window open while you use it. Close it to stop.`);
  show();
  if (S.phoneOn) phone.start((q, a) => handle(q, a, true)).then(() => send({ type: 'state', state: state() }));
});
