import { el, markdown } from './text.js';

const $ = (id) => document.getElementById(id);
const pass = document.querySelector('meta[name=room]').content;
const onPhone = document.querySelector('meta[name=where]').content === 'phone';
document.body.classList.toggle('phone', onPhone);
if (onPhone) document.querySelector('#access [value=all]').remove();
let S = { members: [], connections: {}, catalog: {}, chats: [], recent: [] };
let chat = null;             // the open chat
let mode = 'team';
const items = new Map();     // item id -> { data, node }, for what is drawn
const place = new Map();     // item id -> its position in chat.items
let from = 0;                // items before this position are not drawn yet

async function call(name, data = {}) {
  const res = await fetch(`/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-room': pass }, body: JSON.stringify(data) }).catch(() => { throw new Error('AI Room is not running. Start it again on your PC.'); });
  // The program was restarted, so this page belongs to the old one.
  if (res.status === 403) { setTimeout(() => location.reload(), 1200); throw new Error('AI Room was restarted. Loading the page again, then please try once more.'); }
  const out = await res.json().catch(() => ({ error: 'Something went wrong.' }));
  if (!res.ok) throw new Error(out.error || 'Something went wrong.');
  return out;
}
let toastTimer;
function toast(text) { const t = $('toast'); t.textContent = text; if (t.matches(':popover-open')) t.hidePopover(); t.showPopover(); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidePopover(), 5000); }
const attempt = async (work) => { try { return await work(); } catch (e) { toast(e.message); } };

const member = (id) => S.members.find((m) => m.id === id) || { name: 'Removed AI', color: '#8fa39a' };
const seat = (m) => el('span', { class: 'seat', color: m.color, 'aria-hidden': 'true' }, [...m.name][0]?.toUpperCase() || '?');
const folderName = (p) => p.split(/[\\/]/).filter(Boolean).at(-1) || p;
const amount = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const active = () => S.members.filter((m) => m.on !== false && m.ready);

/* ---------- live updates ---------- */
let closed = false;
async function live() {
  for (let first = true; ; first = false) {
    try {
      const res = await fetch('/api/live', { method: 'POST', headers: { 'x-room': pass } });
      if (res.status === 403) { toast('AI Room was restarted. Reloading.'); setTimeout(() => location.reload(), 900); return; }
      if (!first && chat) await openChat(chat.id);
      const reader = res.body.getReader(), dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let n;
        while ((n = buf.indexOf('\n\n')) >= 0) { const s = buf.slice(0, n); buf = buf.slice(n + 2); if (s.startsWith('data: ')) receive(JSON.parse(s.slice(6))); }
      }
    } catch { /* server is off for a moment */ }
    if (closed) return;
    $('hint').textContent = 'AI Room is not running. Start it again to go on.';
    await new Promise((r) => setTimeout(r, 1500));
  }
}
function receive(e) {
  if (e.type === 'state') { const done = new Set(S.chats.filter((c) => c.fresh).map((c) => c.id)); S = e.state; for (const c of S.chats) c.fresh = done.has(c.id); drawChats(); drawSeats(); hint(); if ($('people').open) drawPeople(); if ($('options').open) { drawPc(); drawUsage(); } drawKit(); drawMemory(); drawJobs(); drawSites(); drawPhone(); if (!chat) welcome(); return; }
  if (e.type === 'status' || e.type === 'finished') {
    const c = S.chats.find((x) => x.id === e.chat);
    if (c) { c.busy = e.type === 'status' && e.busy; c.needs = !!e.needs; if (e.type === 'finished' && e.chat !== chat?.id) c.fresh = true; c.title = e.title; }
    drawChats();
  }
  if (e.type === 'finished') ping(`${e.title}`, 'Your AIs are done.');
  if (e.type === 'item' && e.item.status === 'waiting') { document.title = '● Needs you · AI Room'; ping('Your AIs need you', `${member(e.item.who).name}: ${e.item.detail || 'has a question'}`); }
  // A chat that is just being opened: keep what arrives until it is on screen.
  if (early?.id === e.chat && chat?.id !== e.chat && ['item', 'status', 'access'].includes(e.type)) early.list.push(e);
  if (!chat || e.chat !== chat.id) return;
  if (e.type === 'item') show(e.item);
  if (e.type === 'delta') { const i = items.get(e.id); if (i) { i.data[e.field] = (i.data[e.field] || '') + e.text; later(i); } }
  if (e.type === 'status') { Object.assign(chat, { busy: e.busy, queued: e.queued, usage: e.usage, title: e.title, plan: e.plan, check: e.check }); chrome(); }
  if (e.type === 'access') { chat.access = e.access; chrome(); }
  if (e.type === 'wait') $('hint').textContent = e.text;
}

/* ---------- drawing the conversation ---------- */
const dirty = new Set();
let speaking = null, loading = false;
function later(i) {
  if (!dirty.size) requestAnimationFrame(() => { const stick = atEnd(); for (const d of dirty) paint(d); dirty.clear(); if (stick) toEnd(); else $('down').hidden = false; drawSeats(); });
  dirty.add(i);
}
const atEnd = () => { const s = $('scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight < 90; };
const toEnd = () => { $('scroll').scrollTop = $('scroll').scrollHeight; $('down').hidden = true; };

/** Something new or changed in the open chat. */
function show(data) {
  const at = place.get(data.id), before = chat.items[at], i = items.get(data.id);
  if (at === undefined) place.set(data.id, chat.items.push(data) - 1); else chat.items[at] = data;
  if (i) { i.data = data; bare(i); later(i); } else if (at === undefined) add(data);
  drawDock();
  if (!!data.canUndo !== !!before?.canUndo) chrome();
}
function add(data) {
  if (data.parent && !items.has(data.parent)) return; // its job is in the part that is not drawn
  if (!loading) $('talk').querySelector('.hello')?.remove();
  // One name at the top is enough until someone else speaks.
  const repeat = data.type === 'text' && !data.parent && data.who === speaking;
  if (!data.parent && ['text', 'user', 'error'].includes(data.type)) speaking = data.type === 'text' ? data.who : null;
  const i = { data, node: build(data, repeat) };
  items.set(data.id, i);
  const stick = !loading && (atEnd() || data.type === 'user');
  const lane = data.parent && items.get(data.parent);
  const box = lane ? lane.steps : $('talk');
  if (data.type === 'tool' && !['edit', 'picture', 'image'].includes(data.kind) && data.name !== 'remember') { i.group = fold(box); i.group.list.push(i); i.group.node.append(i.node); }
  else if (lane) lane.steps.append(i.node);
  else if (data.type === 'task') {
    // Jobs handed out together sit next to each other.
    let row = $('talk').lastElementChild;
    if (!row?.classList.contains('lanes')) $('talk').append((row = el('div', { class: 'lanes' })));
    row.append(i.node);
    i.steps = i.node.querySelector('.steps');
  } else $('talk').append(i.node);
  bare(i);
  paint(i);
  if (loading) return;
  if (stick) toEnd(); else $('down').hidden = false;
  drawSeats();
}
// Long chats open at the end, because drawing thousands of steps is slow. A
// request and its answer stay together.
function begin(list, most, reach = most * 3) {
  let n = Math.max(0, list.length - most);
  while (n > 0 && list[n].type !== 'user' && list.length - n < reach) n--;
  return n;
}
const stale = new Set(); // folded steps to sum up once, after drawing
function draw(start) {
  from = start; items.clear(); dirty.clear(); asked = ''; speaking = null;
  $('dock').replaceChildren(); $('talk').replaceChildren();
  if (!chat.items.length) welcome();
  if (from) $('talk').append(el('button', { class: 'earlier', onclick: earlier }, 'Show what came before'));
  loading = true;
  try { for (const d of chat.items.slice(from)) add(d); } finally { loading = false; }
  for (const g of stale) sum(g);
  stale.clear();
}
function earlier() {
  const s = $('scroll'), below = s.scrollHeight - s.scrollTop;
  draw(begin(chat.items.slice(0, from), 400));
  chrome(); drawDock();
  s.scrollTop = s.scrollHeight - below;
}
// Steps in a row fold into one line, so long jobs stay readable. An AI that only
// thought in between, without saying anything, doesn't break the line.
const groups = new WeakMap();
const bare = (i) => { if (i.data.type === 'text') i.node.classList.toggle('bare', !i.data.text && i.data.status !== 'running'); };
function fold(box) {
  const loose = [];
  let at = box.lastElementChild;
  while (at?.classList.contains('bare')) { loose.unshift(at); at = at.previousElementSibling; }
  let g = groups.get(at);
  if (g) g.node.append(...loose);
  else {
    const line = el('span');
    const node = el('div', { class: 'group' }, el('button', { 'aria-expanded': 'false', onclick: (e) => e.currentTarget.setAttribute('aria-expanded', String(node.classList.toggle('open'))) }, line));
    g = { node, line, list: [] };
    groups.set(node, g);
    box.append(node);
  }
  return g;
}
function sum(g) {
  g.node.classList.toggle('many', g.list.length > 1);
  const now = g.list.findLast((i) => ['running', 'waiting'].includes(i.data.status))?.data;
  const n = (f) => new Set(g.list.filter((i) => f(i.data)).map((i) => i.data.detail)).size, all = (f) => g.list.filter((i) => f(i.data)).length;
  const some = (k, one, many) => (k ? `${k} ${k === 1 ? one : many}` : '');
  const used = Object.entries(Object.groupBy(g.list.filter((i) => i.data.kind === 'kit'), (i) => i.data.detail.split(':')[0])).map(([name, l]) => `used ${name} ${l.length === 1 ? 'once' : `${l.length} times`}`);
  const read = n((d) => d.name === 'read_file'), looked = all((d) => ['list_files', 'search_files', 'search_chats'].includes(d.name)), ran = all((d) => d.kind === 'run'), pages = n((d) => d.kind === 'web'), asks = all((d) => d.kind === 'search'), bad = all((d) => ['failed', 'denied'].includes(d.status));
  const parts = [read && `read ${some(read, 'file', 'files')}`, asks && `searched the web ${asks === 1 ? 'once' : `${asks} times`}`, pages && `read ${some(pages, 'web page', 'web pages')}`, looked && `searched ${looked === 1 ? 'once' : `${looked} times`}`, ran && `ran ${some(ran, 'command', 'commands')}`, ...used].filter(Boolean).join(', ');
  g.line.textContent = (now ? `${acting(now)} · step ${g.list.length}` : parts.charAt(0).toUpperCase() + parts.slice(1)) + (bad ? ` · ${some(bad, 'problem', 'problems')}` : '');
}
const acting = (d) => (d.status === 'waiting' ? 'Waiting for you' : d.kind === 'kit' ? `Using ${d.detail}` : `${doing[d.name]} ${d.kind === 'run' ? 'a command' : d.detail}`);
const inFolder = (path, face) => el('button', { class: 'link file', title: 'Show it in its folder', onclick: () => attempt(() => call('open', { id: chat.id, path })) }, face);
const fileRows = (list, total) => [...list.map((f) => el('div', {}, onPhone ? el('code', {}, f.path) : inFolder(f.path, el('code', {}, f.path)), el('span', { class: 'soft' }, f.kind === 'changed' ? '' : f.kind), el('span', { class: 'plus' }, `+${f.added}`), el('span', { class: 'minus' }, `-${f.removed}`))), total > list.length ? el('p', { class: 'soft' }, `and ${total - list.length} more`) : ''];
async function askBack(d) {
  const r = await attempt(() => call('restorePreview', { id: chat.id, item: d.id }));
  if (!r) return;
  if (!r.files.length) { toast('The files are already like that.'); return; }
  $('putbackText').textContent = `${r.files.length === 1 ? 'This file goes' : `These ${r.files.length} files go`} back to how ${r.files.length === 1 ? 'it was' : 'they were'} before ${d.back ? 'you put them back' : 'this job'}:`;
  const word = { new: 'comes back', deleted: 'is removed', changed: '' };
  $('putbackList').replaceChildren(...r.files.map((f) => el('div', {}, el('code', {}, f.path), el('span', { class: 'soft' }, word[f.kind]))));
  $('putbackGo').onclick = () => attempt(async () => { $('putbackGo').disabled = true; try { await call('putBack', { id: chat.id, item: d.id }); $('putback').close(); } finally { $('putbackGo').disabled = false; } });
  $('putback').showModal();
}
const shots = (ids) => el('div', { class: 'shots' }, ids.map((id) => el('img', { src: `/picture/${id}`, alt: 'Picture', loading: 'lazy', onclick: () => { $('big').firstElementChild.src = `/picture/${id}`; $('big').showModal(); } })));
const copy = (text) => el('button', { class: 'link', onclick: async (e) => { const b = e.currentTarget; await navigator.clipboard.writeText(text); b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1500); } }, 'Copy');
function build(d, repeat) {
  const m = member(d.who);
  if (d.type === 'user') return el('div', { class: `you${d.quiet ? ' quiet' : ''}` });
  if (d.type === 'note') return el('p', { class: 'note' });
  if (d.type === 'error') return el('div', { class: 'error', role: 'alert' });
  if (d.type === 'point') return el('details', { class: 'point' }, el('summary', {}, el('span'), el('button', { onclick: (e) => { e.preventDefault(); askBack(d); } }, d.back ? 'Undo that' : 'Put them back')), el('div', { class: 'files' }));
  if (d.type === 'task') return el('section', { class: 'lane', color: m.color, 'aria-label': `${m.name}'s job` },
    el('header', {}, seat(m), el('strong', { class: 'name' }, m.name), el('span', { class: 'state' })), el('details', { class: 'job' }, el('summary', {}, d.task.split('\n')[0]), el('div', {}, d.task)), el('div', { class: 'steps' }));
  if (d.type === 'tool') return el('details', { class: 'tool', ontoggle: () => fill(items.get(d.id)) }, el('summary', {}, el('span', { class: 'verb' }), el('span', { class: 'what' }), el('span', { class: 'end' })), el('div', { class: 'more' }));
  return el('article', { class: 'said' }, !d.parent && !repeat && el('header', {}, seat(m), el('strong', { class: 'name' }, m.name)), el('details', { class: 'think', hidden: true }, el('summary', {}, 'Thinking'), el('div')), el('div', { class: 'md' }));
}
const verbs = { read_file: 'Read', list_files: 'Listed', search_files: 'Searched', edit_file: 'Edited', write_file: 'Wrote', run_command: 'Ran', remember: 'Remembered', search_chats: 'Searched older chats for', read_web: 'Read', search_web: 'Searched the web for', save_picture: 'Saved', make_image: 'Made' };
const doing = { read_file: 'Reading', list_files: 'Listing', search_files: 'Searching', edit_file: 'Editing', write_file: 'Writing', run_command: 'Running', remember: 'Remembering', search_chats: 'Searching older chats for', read_web: 'Opening', search_web: 'Searching the web for', save_picture: 'Saving', make_image: 'Making' };
const states = { running: 'Working', done: 'Done', failed: 'Could not finish', stopped: 'Stopped' };

function paint(i) {
  const { data: d, node: n } = i;
  if (d.type === 'note' || d.type === 'error') {
    const word = d.type === 'error' ? 'Try again' : /^Stopped\.$|was closed while/.test(d.text) ? 'Go on' : '';
    n.replaceChildren(d.text, word && el('button', { class: 'again', 'data-of': d.id, hidden: true, onclick: goOn }, word));
    return;
  }
  if (d.type === 'point') { const many = d.total === 1 ? 'one file' : `${d.total} files`; n.querySelector('span').textContent = d.back ? `You put ${many} back` : `Changed ${many}`; n.lastElementChild.replaceChildren(...fileRows(d.files, d.total)); return; }
  if (d.type === 'user') {
    const again = () => { write({ text: d.text, added: d.pictures || [], attached: d.files || [] }); $('text').focus(); };
    const tall = d.text.length > 1800 || d.text.split('\n').length > 28, words = el('div', { class: tall ? 'tall' : '' }, d.text);
    n.replaceChildren(...[words, tall && el('button', { class: 'link', onclick: (e) => { e.currentTarget.textContent = words.classList.toggle('tall') ? 'Show all' : 'Show less'; } }, 'Show all'), d.pictures?.length && shots(d.pictures), ...(d.files || []).map((f) => el('details', { class: 'sent', ontoggle: (e) => { if (e.target.open) e.target.lastElementChild.textContent = f.text; } }, el('summary', {}, f.name), el('pre', { class: 'wrap' }))), !d.quiet && el('div', { class: 'acts' }, el('button', { class: 'link', onclick: again }, 'Edit and send again'), !onPhone && el('button', { class: 'link', onclick: () => { editing = 'new'; draft = { name: '', text: d.text, mode }; drawJobs(true); $('jobs').showModal(); } }, 'Save as a job'), copy(d.text))].filter(Boolean));
    return;
  }
  if (d.type === 'task') { n.querySelector('.state').textContent = states[d.status]; if (d.error && !n.querySelector('.error')) n.append(el('div', { class: 'error' }, d.error)); return; }
  if (d.type === 'text') {
    const think = n.querySelector('.think');
    think.hidden = !d.thinking;
    think.lastElementChild.textContent = d.thinking;
    think.firstElementChild.textContent = d.status === 'running' && !d.text ? 'Thinking…' : 'Thought about it';
    n.querySelector('.md').replaceChildren(...markdown(d.text || ''));
    if (d.status !== 'running' && d.text && !d.parent && !n.querySelector('.acts')) n.append(el('div', { class: 'acts' }, copy(d.text)));
    const pane = i.data.parent && items.get(i.data.parent)?.steps;
    if (pane && d.status === 'running') pane.scrollTop = pane.scrollHeight;
    return;
  }
  const [verb, what, end] = n.firstElementChild.children, live = ['running', 'waiting'].includes(d.status);
  verb.textContent = d.kind === 'kit' ? (live ? 'Using' : 'Used') : live ? doing[d.name] : d.name === 'write_file' && d.fresh ? 'Created' : verbs[d.name];
  what.textContent = d.detail; what.title = d.detail;
  const say = (text, kind = '') => { end.className = `end ${kind}`; end.replaceChildren(...[text].flat()); };
  if (d.status === 'waiting') say('Waiting for you', 'wait');
  else if (d.status === 'running') say('…');
  else if (d.status === 'denied') say('You said no', 'bad');
  else if (d.status === 'stopped') say('Stopped');
  else if (d.undone) say('Undone');
  else if (d.diff && d.status === 'done') say([el('span', { class: 'plus' }, `+${d.diff.added}`), ' ', el('span', { class: 'minus' }, `-${d.diff.removed}`)]);
  else if (d.status === 'failed') say(d.error || !('exit' in d) ? 'Did not work' : d.exit === 'timeout' ? 'Too slow, stopped' : `Error ${d.exit}`, 'bad');
  else if (d.kind === 'run' || d.kind === 'kit') say('OK', 'good');
  else if (d.name === 'remember') say(`about ${d.about}`);
  else if (d.name === 'search_chats') say(d.found ? `${d.found} found` : 'Nothing found');
  else say('');
  fill(i);
  if (d.pictures?.length && !i.shots) n.after((i.shots = shots(d.pictures)));
  if (i.group) { if (loading) stale.add(i.group); else sum(i.group); }
}
// What is inside a step is only made when you open it. That keeps long chats fast.
function fill(i) {
  if (!i) return;
  const { data: d, node: n } = i, more = n.lastElementChild;
  if (!n.open) { more.replaceChildren(); return; }
  more.replaceChildren(...[
    d.kind === 'run' && el('pre', { class: 'wrap' }, `> ${d.detail}${d.output ? `\n\n${d.output}` : ''}`),
    d.kind === 'kit' && d.input && el('pre', { class: 'wrap' }, d.input),
    d.kind === 'kit' && d.output && el('pre', { class: 'wrap' }, d.output),
    d.diff && diff(d.diff),
    d.error && el('p', { class: 'soft' }, d.error),
    d.note && d.kind !== 'memory' && el('p', { class: 'soft' }, `You wrote: ${d.note}`),
    d.name === 'remember' && d.note && S.notes?.some((x) => x.id === d.note) && el('button', { onclick: (e) => { e.currentTarget.remove(); attempt(() => call('noteForget', { id: d.note })); } }, 'Forget this'),
    d.canUndo && d.status === 'done' && el('button', { onclick: () => attempt(() => call('undo', { id: chat.id, item: d.id })) }, 'Undo this edit'),
    d.kind === 'read' && d.lines && !d.error && el('p', { class: 'soft' }, `${d.lines} lines given to ${member(d.who).name}`),
  ].filter(Boolean));
}
const goOn = () => attempt(() => call('say', { id: chat.id, text: 'Continue where you stopped.', mode: 'team' }));
const diff = (d) => el('pre', { class: 'diff' }, d.lines.map(([k, l]) => el('div', { class: { '+': 'a', '-': 'd', '~': 'g' }[k] }, k === '~' ? '⋯' : `${k} ${l}`)), d.more ? el('div', { class: 'g' }, `${d.more} more lines`) : null);

/* ---------- questions for you ---------- */
let asked = '';
let answerNow = null;
function drawDock() {
  const list = (chat?.items || []).filter((d) => d.status === 'waiting');
  if (!list.length && document.title.startsWith('●') && !S.chats.some((c) => c.needs && c.id !== chat?.id)) document.title = 'AI Room';
  answerNow = null;
  const now = list[0], key = now ? `${now.id}|${list.length}` : '';
  if (now) answerNow = (choice) => attempt(() => call('decide', { item: now.id, choice }));
  if (key === asked) return;
  asked = key;
  const stick = atEnd();
  if (!now) { $('dock').replaceChildren(); return; }
  document.title = '● Needs you · AI Room';
  const m = member(now.who), note = el('input', { placeholder: 'Or say no, and what to do instead', 'aria-label': 'What to do instead' });
  const answer = (choice) => attempt(() => call('decide', { item: now.id, choice, note: note.value }));
  note.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) answer('no'); });
  const wants = now.kind === 'run' ? 'wants to run a command' : now.kind === 'kit' ? `wants to use ${now.detail}` : now.kind === 'read' ? `wants to read ${now.detail}` : now.kind === 'web' ? `wants to open ${now.host}` : now.kind === 'search' ? 'wants to search the web' : `wants to ${now.fresh ? 'create' : 'change'} ${now.detail}`;
  const always = now.careful || onPhone ? null : now.kind === 'run' ? 'Always allow this exact command' : now.kind === 'kit' ? 'Always allow this tool' : now.kind === 'web' ? `Always allow ${now.host}` : now.kind === 'search' ? 'Always allow web searches' : ['edit', 'picture'].includes(now.kind) ? 'Allow all edits in this chat' : null;
  $('dock').replaceChildren(el('div', { class: 'ask', role: 'group', 'aria-label': 'Approval' },
    el('header', {}, seat(m), el('span', {}, el('strong', {}, m.name), ` ${wants}`), list.length > 1 && el('span', { class: 'left' }, `${list.length - 1} more after this`)),
    (now.careful || now.why) && el('p', { class: 'warn' }, now.careful || now.why),
    ['run', 'web', 'search'].includes(now.kind) ? el('pre', { class: 'wrap' }, now.detail) : now.kind === 'kit' ? now.input && el('pre', { class: 'wrap' }, now.input) : now.diff && diff(now.diff),
    el('div', { class: 'choices' }, el('button', { class: 'main', onclick: () => answer('once') }, 'Allow'), always && el('button', { onclick: () => answer('always') }, always), note, el('button', { onclick: () => answer('no') }, 'No'))));
  if (stick) toEnd();
}

/* ---------- around the conversation ---------- */
function drawChats() {
  const sets = new Map(), pinned = S.chats.filter((c) => c.pinned);
  for (const c of S.chats) if (!c.pinned) sets.set(c.project, [...(sets.get(c.project) || []), c]);
  const row = (c) => el('div', { class: `chat${chat?.id === c.id ? ' on' : ''}` },
    el('button', { class: c.needs ? 'needs' : c.busy ? 'busy' : c.fresh ? 'fresh' : '', title: `${c.title}${c.needs ? ' (needs you)' : c.fresh ? ' (finished)' : ''}`, 'aria-current': chat?.id === c.id ? 'true' : null, onclick: () => openChat(c.id) }, c.title),
    el('button', { class: `pin${c.pinned ? ' on' : ''}`, 'aria-label': c.pinned ? `Unpin ${c.title}` : `Pin ${c.title}`, title: c.pinned ? 'Unpin' : 'Keep at the top', onclick: () => attempt(() => call('describe', { id: c.id, pinned: !c.pinned })) }, c.pinned ? '★' : '☆'),
    el('button', { class: 'drop', 'aria-label': `Delete ${c.title}`, onclick: (e) => dropChat(c, e.currentTarget) }, '✕'));
  $('chats').replaceChildren(...(pinned.length ? [el('h3', {}, 'Pinned'), ...pinned.map(row)] : []), ...[...sets].flatMap(([project, list]) => [el('h3', { title: project }, folderName(project)), ...list.map(row)]));
  document.title = S.chats.some((c) => c.needs) ? '● Needs you · AI Room' : 'AI Room';
}
function dropChat(c, button) {
  if (button.textContent === '✕') { button.textContent = 'Delete?'; button.style.opacity = 1; setTimeout(() => { button.textContent = '✕'; button.style.opacity = ''; }, 3000); return; }
  attempt(async () => { await call('remove', { id: c.id }); drafts.delete(c.id); if (chat?.id === c.id) { chat = null; items.clear(); place.clear(); $('dock').replaceChildren(); asked = ''; welcome(); chrome(); } });
}
function busyNow(id) {
  if (!chat?.busy) return '';
  const mine = chat.items.filter((d) => d.who === id && ['running', 'waiting'].includes(d.status) && d.type !== 'task');
  const now = mine.find((d) => d.status === 'waiting') || mine.at(-1);
  if (!now) return chat.items.some((d) => d.type === 'task' && d.who === id && d.status === 'running') ? 'Thinking' : '';
  if (now.status === 'waiting') return 'Waiting for you';
  return now.type === 'tool' ? acting(now) : now.text ? 'Writing' : 'Thinking';
}
function when(seconds) {
  const d = new Date(seconds * 1000), today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString('en-GB', today ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
function limitsOf(m) {
  const l = S.limits?.[m.connection], type = S.connections[m.connection]?.type;
  if (!l) return el('p', { class: 'left' }, type === 'claude' ? 'Limits show after its first answer' : type === 'codex' ? 'Checking limits…' : 'Limit not shared by this service');
  return el('div', { class: 'left', title: `Checked ${new Date(l.at).toLocaleString('en-GB')}` }, l.note, (l.bars || []).map((b) => {
    const over = b.resets * 1000 < Date.now(), used = over ? 0 : Math.min(100, b.used);
    const bar = el('i'); bar.style.width = `${used}%`;
    return el('div', { class: `limitbar${used >= 90 ? ' full' : ''}` }, el('span', {}, b.name), el('span', {}, over ? 'Reset since last check' : `${used}% used`), el('div', { class: 'track' }, bar), !over && el('small', {}, `Resets ${when(b.resets)}`));
  }));
}
function drawSeats() {
  $('seats').replaceChildren(...S.members.map((m) => {
    const now = busyNow(m.id), u = chat?.usage?.[m.id], off = m.on === false || !m.ready || m.out > Date.now();
    return el('div', { class: `player${off ? ' off' : ''}${now ? ' busy' : ''}`, color: m.color },
      seat(m), el('strong', { class: 'name' }, m.name), m.id === S.lead ? el('span', { class: 'badge' }, 'Lead') : el('span'),
      el('span', { class: 'model', title: m.model }, !m.model ? 'Pick a model first' : !m.ready ? 'Not connected' : m.out > Date.now() ? `Used up until ${when(m.out / 1000)}` : m.gone ? `${m.model} is no longer offered` : m.model), el('span'),
      now && el('span', { class: 'doing', title: now }, now),
      (m.tags?.length || m.never?.length) && el('div', { class: 'tags' }, (m.tags || []).map((t) => el('span', {}, t)), (m.never || []).map((t) => el('span', { class: 'never' }, `Never: ${t}`))),
      limitsOf(m),
      el('div', { class: 'foot' },
        el('button', { class: 'link', onclick: () => attempt(() => call('member', { id: m.id, on: m.on === false })) }, m.on === false ? 'Bring back' : 'Sit out'),
        m.id !== S.lead && m.ready && el('button', { class: 'link', onclick: () => attempt(() => call('member', { id: m.id, lead: true })) }, 'Make lead'),
        u && el('span', { class: 'cost', title: `${u.in.toLocaleString()} read (${u.cached.toLocaleString()} of it cheaper, from memory), ${u.out.toLocaleString()} written` }, `${amount(u.in + u.out)} tokens`)));
  }));
  const all = Object.values(chat?.usage || {}), sum = (k) => all.reduce((n, u) => n + (u[k] || 0), 0);
  $('spent').hidden = !all.length;
  $('spent').replaceChildren(el('strong', {}, 'This chat'), el('p', {}, `${amount(sum('in') + sum('out'))} tokens in total`), el('p', { class: 'soft' }, `${amount(sum('in'))} read, ${amount(sum('out'))} written`), sum('cached') ? el('p', { class: 'soft' }, `${amount(sum('cached'))} of the reading was reused, which costs less`) : '');
  $('manage').textContent = S.members.length ? 'Your AIs' : 'Connect AIs';
}
function hint() {
  const a = active().filter((m) => !(m.out > Date.now())), boss = a.find((m) => m.id === S.lead) || a[0];
  const near = (S.limits?.[boss?.connection]?.bars || []).find((b) => b.used >= 90 && b.resets * 1000 > Date.now());
  $('hint').textContent = !boss ? 'Connect an AI to start' : a.length < 2 ? `${boss.name} will answer` : mode === 'team' ? `${boss.name} leads. Type @ for others or files` : `${a.length} AIs answer, then ${boss.name} decides`;
  if (near && !chat?.busy) $('hint').textContent = `${boss.name} has used ${near.used}% of its ${near.name.toLowerCase()}.${a.length > 1 ? ' Another AI takes over if it runs out.' : ''}`;
  if (chat?.busy && boss) $('hint').textContent = S.connections[boss.connection]?.type === 'codex' ? 'New messages go in after this answer' : 'You can add something while they work';
  document.querySelector('[data-mode=everyone]').disabled = a.length < 2;
}
function chrome() {
  $('title').textContent = chat?.title || 'AI Room';
  $('folder').textContent = chat?.project || '';
  $('folder').title = onPhone || !chat ? '' : `Open ${chat.project}`;
  $('accessBox').hidden = $('compose').hidden = !chat;
  if (chat) $('access').value = chat.access;
  $('access').classList.toggle('open', chat?.access === 'all');
  $('stop').hidden = !chat?.busy;
  $('check').setAttribute('aria-pressed', String(!!chat?.check));
  const files = new Set((chat?.items || []).filter((d) => d.canUndo).map((d) => d.detail)).size, last = chat?.items.findLast((d) => d.type !== 'point')?.id;
  for (const b of $('talk').querySelectorAll('.again')) b.hidden = !!chat?.busy || b.dataset.of !== last;
  $('changes').hidden = !files;
  $('changes').textContent = `Changes (${files})`;
  const plan = chat?.plan || [], done = plan.filter((p) => p.state === 'done').length, now = plan.find((p) => p.state === 'doing');
  $('plan').hidden = !plan.length;
  if (plan.length) {
    $('plan').firstElementChild.replaceChildren(el('b', {}, `Plan: ${done} of ${plan.length} done`), now ? ` · ${now.text}` : '');
    $('plan').lastElementChild.replaceChildren(...plan.map((p) => el('li', { class: p.state }, p.text)));
  }
  $('queue').hidden = !chat?.queued?.length;
  $('queue').replaceChildren(...(chat?.queued || []).map((q) => el('div', {}, el('span', {}, `Waiting to go in: ${q.text}`), el('button', { class: 'link', onclick: () => attempt(() => call('unqueue', { id: chat.id, message: q.id })) }, 'Remove'))));
  for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  hint(); drawSeats(); drawChats();
}
function welcome() {
  const some = active().length;
  $('talk').replaceChildren(el('div', { class: 'hello' },
    !some && onPhone ? [el('h2', {}, 'No AI is connected'), el('p', {}, 'Connect one on your PC first.')] : !some ? [el('h2', {}, 'Put your AIs at one table'), el('p', {}, 'Paste an API key from Gemini, DeepSeek, ChatGPT or another service. One AI leads, the others help, and you approve what they change.'), el('button', { class: 'main', onclick: openPeople }, 'Connect your first AI')]
      : !chat ? [el('h2', {}, 'What are we working on?'), el('p', {}, 'Pick a project folder. Your AIs can only see and change files inside it.'), el('button', { class: 'main', onclick: openFolders }, 'Choose a project')]
        : [el('h2', {}, `${active().length > 1 ? 'The table is set' : `${active()[0].name} is ready`}`), el('p', {}, `They work in ${folderName(chat.project)}. What they read there is sent to the AI services you connected.`), el('div', { class: 'ideas' }, (S.jobs || []).slice(0, 5).map((j) => el('button', { title: j.text, onclick: () => runJob(j) }, j.name)))]));
}
let opening = 0, early = null;
async function openChat(id) {
  const turn = ++opening;
  early = { id, list: [] };
  const c = await attempt(() => call('chat', { id }));
  if (turn !== opening) return;
  const missed = early.list;
  early = null;
  if (!c) return;
  load(c);
  for (const e of missed) receive(e);
}
function load(c) {
  const row = S.chats.find((x) => x.id === c.id);
  if (row) row.fresh = false;
  const same = chat?.id === c.id, stay = same && !atEnd() ? $('scroll').scrollTop : null;
  if (!same) keepDraft();
  chat = c;
  place.clear();
  c.items.forEach((d, n) => place.set(d.id, n));
  if (!same) { mode = c.mode; takeDraft(); $('side').classList.remove('open'); }
  draw(same && from < c.items.length ? from : begin(c.items, 250));
  chrome(); drawDock(); grow();
  if (stay === null) toEnd(); else $('scroll').scrollTop = stay;
  if (!onPhone && !document.querySelector('dialog[open]')) $('text').focus();
}

/* ---------- writing ---------- */
function grow() { const t = $('text'); t.style.height = 'auto'; t.style.height = `${t.scrollHeight}px`; }
// What you typed but did not send stays with its chat. The text also survives
// closing the page.
const drafts = new Map();
let keeping;
function keepDraft() {
  clearTimeout(keeping);
  if (!chat) return;
  drafts.delete(chat.id);
  if ($('text').value.trim() || added.length || attached.length) drafts.set(chat.id, { text: $('text').value, added, attached });
  saved('drafts', JSON.stringify([...drafts].slice(-20).map(([id, d]) => [id, d.text.slice(0, 20_000)])));
}
const keepSoon = () => { clearTimeout(keeping); keeping = setTimeout(keepDraft, 300); };
function takeDraft() {
  if (!drafts.size) try { for (const [id, text] of JSON.parse(saved('drafts') || '[]')) drafts.set(id, { text, added: [], attached: [] }); } catch { /* start empty */ }
  write(drafts.get(chat.id) || { text: '', added: [], attached: [] });
}
function write(d) { $('text').value = d.text; added = [...d.added]; attached = [...d.attached]; drawShots(); grow(); offer([]); keepSoon(); }
let sending = false;
async function submit() {
  const text = $('text').value.trim(), id = chat?.id;
  if (sending || !chat || (!text && !added.length && !attached.length)) return;
  if (!active().length) { if (onPhone) toast('Connect an AI on your PC first.'); else openPeople(); return; }
  sending = true;
  const was = { text: $('text').value, added, attached };
  write({ text: '', added: [], attached: [] });
  try { await call('say', { id, text, mode, pictures: was.added, files: was.attached, title: jobName }); } catch (e) {
    toast(e.message);
    // Nothing you wrote may get lost.
    if (chat?.id === id && !$('text').value) write(was); else drafts.set(id, was);
  } finally { sending = false; }
}
$('text').addEventListener('input', () => { grow(); menu(); keepSoon(); });
window.addEventListener('pagehide', keepDraft);
$('text').addEventListener('keydown', (e) => {
  if (!offered.length || e.isComposing) return;
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step) { e.preventDefault(); chosen = (Math.max(0, chosen) + (moved || step < 0 ? step : 1) + offered.length) % offered.length; moved = true; markOffer(); }
  else if (e.key === 'Tab' || (e.key === 'Enter' && moved)) { e.preventDefault(); e.stopImmediatePropagation(); offered[chosen].go(); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); offer([]); }
});
$('text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } });
$('send').onclick = submit;
$('stop').onclick = () => attempt(() => call('stop', { id: chat.id }));
const setAccess = (access) => attempt(() => call('access', { id: chat.id, access }));
$('access').onchange = (e) => {
  if (e.target.value !== 'all') { setAccess(e.target.value); return; }
  e.target.value = chat.access;
  $('sure').showModal();
};
$('sureAuto').onclick = () => { $('sure').close(); setAccess('auto'); };
$('sureAll').onclick = () => { $('sure').close(); setAccess('all'); };
for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => { mode = b.dataset.mode; chrome(); };
$('check').onclick = () => attempt(() => call('check', { id: chat.id, on: !chat.check }));
$('down').onclick = toEnd;
$('scroll').onscroll = () => { if (atEnd()) $('down').hidden = true; };
$('menu').onclick = () => $('side').classList.toggle('open');
$('tableButton').onclick = () => $('table').classList.toggle('open');
document.querySelector('main').addEventListener('pointerdown', (e) => { if (!e.target.closest('#top')) { $('side').classList.remove('open'); $('table').classList.remove('open'); } });
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();
for (const d of document.querySelectorAll('dialog')) d.onclick = (e) => { if (e.target === d) d.close(); };

/* ---------- your AIs ---------- */
/* ---------- pictures ---------- */
let added = [], attached = []; // pictures by id, and text files
function drawShots() {
  $('shots').hidden = !added.length && !attached.length;
  $('shots').replaceChildren(...added.map((id) => el('div', {}, el('img', { src: `/picture/${id}`, alt: 'Picture to send' }), el('button', { 'aria-label': 'Remove picture', onclick: () => { added = added.filter((x) => x !== id); drawShots(); keepSoon(); } }, '✕'))), ...attached.map((f) => el('div', { class: 'chip', title: f.name }, el('span', {}, f.name), el('button', { 'aria-label': `Remove ${f.name}`, onclick: () => { attached = attached.filter((x) => x !== f); drawShots(); keepSoon(); } }, '✕'))));
}
// Large pictures cost more and add little, so they are made smaller first.
async function shrink(file) {
  const pic = await createImageBitmap(file), scale = Math.min(1, 1568 / Math.max(pic.width, pic.height));
  if (scale === 1 && file.size < 1_500_000) return file;
  const c = new OffscreenCanvas(Math.round(pic.width * scale), Math.round(pic.height * scale));
  c.getContext('2d').drawImage(pic, 0, 0, c.width, c.height);
  const png = await c.convertToBlob({ type: 'image/png' });
  return png.size < 1_500_000 ? png : c.convertToBlob({ type: 'image/jpeg', quality: 0.88 });
}
function attachText(name, text) {
  if (attached.length >= 6) throw new Error('Six files fit in one message.');
  if (text.length > 200_000) throw new Error(`${name} is too long to send along. Put it in the project folder and name it with @ instead.`);
  attached.push({ name, text });
  drawShots(); keepSoon();
}
const isPicture = (f) => f.type.startsWith('image/') && f.type !== 'image/svg+xml';
const addFiles = (list) => attempt(async () => {
  for (const f of [...list]) {
    if (!isPicture(f)) {
      if (f.size > 800_000) throw new Error(`${f.name} is too big to send along. Put it in the project folder and name it with @ instead.`);
      const text = new TextDecoder().decode(await f.arrayBuffer().catch(() => { throw new Error(`${f.name} could not be opened. Folders can't be added.`); }));
      if (text.includes('\0') || text.startsWith('%PDF')) throw new Error(`${f.name} is not a text file or a picture.`);
      attachText(f.name, text);
      continue;
    }
    if (added.length >= 8) throw new Error('Eight pictures fit in one message.');
    const bytes = new Uint8Array(await (await shrink(f).catch(() => { throw new Error('That picture could not be opened.'); })).arrayBuffer());
    let raw = '';
    for (let i = 0; i < bytes.length; i += 32768) raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
    added.push((await call('upload', { data: btoa(raw) })).id);
    drawShots(); keepSoon();
  }
});
$('attach').onclick = () => $('files').click();
$('files').onchange = (e) => { const list = [...e.target.files]; e.target.value = ''; addFiles(list); };
$('text').addEventListener('paste', (e) => {
  const words = e.clipboardData.getData('text/plain');
  // Word and Excel put a picture next to the text. The text is what you want then.
  if (e.clipboardData.files.length && !words) { e.preventDefault(); addFiles([...e.clipboardData.files]); }
  else if (words.length > 10_000) { e.preventDefault(); attempt(async () => { const n = attached.filter((f) => f.name.startsWith('Pasted text')).length; attachText(`Pasted text${n ? ` ${n + 1}` : ''}.txt`, words); toast('Long text, so it was added as a file.'); }); }
});
const middle = document.querySelector('main'), dropBox = document.querySelector('.box');
middle.addEventListener('dragover', (e) => { if (chat && e.dataTransfer.types.includes('Files')) { e.preventDefault(); dropBox.classList.add('drop'); } });
middle.addEventListener('dragleave', (e) => { if (!middle.contains(e.relatedTarget)) dropBox.classList.remove('drop'); });
middle.addEventListener('drop', (e) => { dropBox.classList.remove('drop'); if (chat && e.dataTransfer.files.length) { e.preventDefault(); addFiles([...e.dataTransfer.files]); } });

/* ---------- talking to one AI ---------- */
let offered = [], chosen = 0, moved = false, asking = 0;
const markOffer = () => [...$('names').children].forEach((b, n) => b.classList.toggle('now', n === chosen));
function offer(list) {
  asking++;
  offered = list; chosen = 0; moved = false;
  $('names').hidden = !list.length;
  $('names').replaceChildren(...list.map((s) => el('button', { class: s.file ? 'mono' : '', onclick: s.go }, s.name)));
  markOffer();
}
/** Typing @ offers the AIs at the start of a message, and files everywhere. */
function menu() {
  const box = $('text'), typed = /(^|\s)@([^\s@]*)$/.exec(box.value.slice(0, box.selectionStart));
  if (!typed || !chat) { offer([]); return; }
  const word = typed[2], start = box.selectionStart - word.length - 1, id = chat.id;
  const put = (text) => { box.setRangeText(text, start, start + 1 + word.length, 'end'); offer([]); grow(); keepSoon(); box.focus(); };
  const names = start ? [] : active().filter((m) => m.name.toLowerCase().replace(/\s+/g, '-').startsWith(word.toLowerCase())).map((m) => ({ name: m.name, go: () => put(`@${m.name.replace(/\s+/g, '-')} `) }));
  offer(names);
  if (word.length < 2) return;
  const turn = asking;
  setTimeout(async () => {
    if (turn !== asking) return;
    const files = await call('findFiles', { id, text: word }).catch(() => []);
    if (turn === asking && files.length) offer([...names, ...files.map((f) => ({ name: f, file: true, go: () => put(/\s/.test(f) ? `"${f}" ` : `${f} `) }))]);
  }, 160);
}

/* ---------- memory ---------- */
$('memoryButton').onclick = () => { $('table').classList.remove('open'); drawMemory(true); $('memory').showModal(); };
$('memoryOn').onchange = (e) => attempt(() => call('memoryOn', { on: e.target.checked }));
function drawMemory(force) {
  $('memoryButton').textContent = S.memory === false ? 'Memory (off)' : S.notes?.length ? `Memory (${S.notes.length})` : 'Memory';
  $('memoryOn').checked = S.memory !== false;
  if (!force && (!$('memory').open || $('notes').contains(document.activeElement) && document.activeElement.matches('textarea, input'))) return;
  const by = Object.groupBy(S.notes || [], (n) => n.where), here = chat?.project;
  const part = (title, list = [], where) => {
    const fresh = where && el('input', { placeholder: 'Add a note', 'aria-label': `Add a note: ${title}`, maxlength: '600' });
    const add = () => attempt(async () => { if (!fresh.value.trim()) return; const text = fresh.value; fresh.value = ''; fresh.blur(); await call('noteAdd', { where, text }); });
    if (fresh) fresh.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
    return [el('h3', {}, title), el('div', { class: 'notes' },
      list.toSorted((a, b) => b.at - a.at).map((n) => el('div', { class: 'memo' },
        el('textarea', { rows: '1', 'aria-label': 'Note', maxlength: '600', onchange: (e) => attempt(() => call('noteEdit', { id: n.id, text: e.target.value })) }, n.text),
        el('button', { class: 'link', onclick: () => attempt(() => call('noteForget', { id: n.id })) }, 'Forget'),
        el('small', {}, `${n.by === 'You' ? 'You wrote this' : `Saved by ${n.by}`}, ${new Date(n.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`))),
      !list.length && el('p', { class: 'soft' }, 'Nothing yet.'), fresh && el('div', { class: 'path' }, fresh, el('button', { onclick: add }, 'Add')))];
  };
  $('notes').replaceChildren(...part('About you', by.you, 'you'), ...(here ? part(`About ${folderName(here)}`, by[here], chat.id) : []), ...Object.keys(by).filter((w) => w !== 'you' && w !== here).flatMap((w) => part(`About ${folderName(w)}`, by[w])));
}

/* ---------- saved jobs ---------- */
let editing = null, draft = null, jobName;
function runJob(j) {
  $('jobs').close();
  if (!chat) { toast('Open a chat first.'); return; }
  mode = j.mode === 'everyone' && active().length > 1 ? 'everyone' : 'team';
  chrome();
  write({ text: j.text, added: [], attached: [] });
  const gap = /\[[^\]\n]+\]/.exec(j.text);
  if (gap) { $('text').focus(); $('text').setSelectionRange(gap.index, gap.index + gap[0].length); } else { jobName = j.name; submit().finally(() => (jobName = undefined)); }
}
$('jobsButton').onclick = () => { editing = null; drawJobs(true); $('jobs').showModal(); };
$('jobNew').onclick = () => { editing = 'new'; draft = { name: '', text: '', mode: 'team' }; drawJobs(true); };
function jobForm(j) {
  const name = el('input', { value: j.name, maxlength: '40', placeholder: 'Check for bugs' }), text = el('textarea', { rows: '5', placeholder: 'What should they do?' }, j.text), how = el('select', {}, el('option', { value: 'team' }, 'Lead and team'), el('option', { value: 'everyone' }, 'Ask everyone'));
  how.value = j.mode || 'team';
  const time = el('input', { type: 'time', value: j.time || '' }), where = el('select', {}, S.recent.map((r) => el('option', { value: r }, folderName(r)))), may = el('select', {}, el('option', { value: 'look' }, 'Look only'), el('option', { value: 'auto' }, 'Auto: ask only for risky things'));
  where.value = j.project || chat?.project || S.recent[0] || '';
  may.value = j.access || 'look';
  const more = el('div', { class: 'fields', hidden: !j.time }, el('label', {}, 'In which project', where), el('label', {}, 'What may they do?', may));
  time.oninput = () => { more.hidden = !time.value; };
  return el('div', { class: 'member' }, el('label', {}, 'Name', name), el('label', {}, 'The job', text), el('label', {}, 'How they work', how), el('label', {}, 'Start by itself every day at (optional). Your PC and AI Room must be on.', time), more, el('div', { class: 'choices' },
    el('button', { class: 'main', onclick: () => attempt(async () => { await call('jobSave', { id: j.id, name: name.value, text: text.value, mode: how.value, time: time.value, project: where.value, access: may.value }); editing = null; drawJobs(true); }) }, 'Save'), el('button', { onclick: () => { editing = null; drawJobs(true); } }, 'Cancel')));
}
function drawJobs(force) {
  if (!force && (editing || !$('jobs').open)) return;
  $('jobNew').hidden = !!editing || onPhone;
  $('jobList').replaceChildren(...(editing === 'new' ? [jobForm(draft)] : []), ...(S.jobs || []).map((j) => (editing === j.id ? jobForm(j) : el('div', { class: 'job' },
    el('div', {}, el('strong', {}, j.name), j.time && el('span', { class: 'when' }, `every day at ${j.time} in ${folderName(j.project)}, ${j.access === 'auto' ? 'Auto' : 'look only'}`), el('p', { class: 'soft' }, j.text)),
    !onPhone && el('button', { class: 'link', onclick: () => { editing = j.id; drawJobs(true); } }, 'Change'),
    !onPhone && el('button', { class: 'link', onclick: () => attempt(async () => { await call('jobRemove', { id: j.id }); drawJobs(true); }) }, 'Remove'),
    el('button', { class: 'main', disabled: !chat, onclick: () => runJob(j) }, 'Run')))));
}
function drawSites() {
  $('sites').replaceChildren(...(S.sites?.length ? [el('h3', {}, 'Websites they may open without asking'), el('div', { class: 'choices' }, S.sites.map((h) => el('button', { title: 'Ask me again for this site', onclick: () => attempt(() => call('siteRemove', { host: h })) }, `${h}  ✕`)))] : []));
}

/* ---------- phone ---------- */
function drawPhone() {
  const p = S.phone;
  if (!p) return;
  const row = (x) => el('div', { class: 'memo' }, el('span', {}, x.name), el('button', { class: 'link', onclick: () => attempt(() => call('phoneRemove', { id: x.id })) }, 'Log out'), el('small', {}, `Last used ${new Date(x.seen).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`));
  $('phone').replaceChildren(...[
    el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked: p.on, onchange: async (e) => {
      const box = e.target, words = box.nextSibling, on = box.checked;
      box.disabled = true;
      words.textContent = on ? 'Switching on…' : 'Switching off…';
      await attempt(() => call('phoneOn', { on }).catch((x) => { box.checked = !on; throw x; }));
      box.disabled = false;
      words.textContent = 'Let my phone use AI Room on this Wi-Fi';
    } }), 'Let my phone use AI Room on this Wi-Fi'),
    p.on && p.problem && el('p', { class: 'fault' }, p.problem),
    p.on && p.address && el('ol', { class: 'steps' },
      el('li', {}, 'On your phone, open ', el('code', {}, p.address)),
      el('li', {}, 'It warns that the connection is not private, because AI Room made its own certificate. Choose Advanced, then continue. Only do this for this address.'),
      el('li', {}, p.code ? ['Type this code within 5 minutes: ', el('b', { class: 'code' }, `${p.code.value.slice(0, 4)} ${p.code.value.slice(4)}`)] : [el('button', { onclick: () => attempt(() => call('phoneInvite')) }, 'Add a phone'), ' to get a code'])),
    p.on && el('p', { class: 'soft' }, 'If the page does not open: check that your phone is on the same Wi-Fi and not on mobile data. If Windows asks whether Node.js may use the network, allow it. Only use this on your own Wi-Fi.'),
    p.phones.length && el('div', { class: 'notes' }, p.phones.map(row)),
  ].filter(Boolean));
}

/* ---------- everything that changed ---------- */
$('changes').onclick = async () => { await drawChanges(); $('diffs').showModal(); };
async function drawChanges() {
  const list = await attempt(() => call('changes', { id: chat.id }));
  $('diffList').replaceChildren(...(list?.length ? list : []).map((f) => {
    const back = el('button', { onclick: () => { if (back.textContent !== 'Really undo?') { back.textContent = 'Really undo?'; setTimeout(() => (back.textContent = 'Undo this file'), 3000); } else attempt(async () => { await call('undoFile', { id: chat.id, path: f.path }); await drawChanges(); }); } }, 'Undo this file');
    return el('details', { class: 'change' }, el('summary', {}, el('code', {}, f.path), f.fresh && el('span', { class: 'soft' }, 'new'), el('span', { class: 'plus' }, `+${f.diff.added}`), el('span', { class: 'minus' }, `-${f.diff.removed}`)), diff(f.diff), el('p', { class: 'soft' }, `By ${f.who.map((w) => member(w).name).join(' and ')}, in ${f.times === 1 ? 'one edit' : `${f.times} edits`}`), el('div', { class: 'choices' }, back, !onPhone && el('button', { onclick: () => attempt(() => call('open', { id: chat.id, path: f.path })) }, 'Show in folder')));
  }), list?.length ? '' : el('p', {}, 'No file edits left in this chat.'));
}

/* ---------- settings ---------- */
const saved = (k, v) => { try { if (v === undefined) return localStorage.getItem(k) || ''; localStorage.setItem(k, v); } catch { /* private window */ } return ''; };
const paintTheme = () => { const t = saved('theme'); if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; };
paintTheme();
$('settings').onclick = () => { $('table').classList.remove('open'); $('theme').value = saved('theme'); $('notify').checked = saved('notify') === 'yes' && window.Notification?.permission === 'granted'; $('limit').value = S.tokenLimit?.toLocaleString('en') ?? ''; drawPc(); drawUsage(); drawPhone(); $('options').showModal(); };
function drawPc() {
  if (onPhone) return;
  const flip = (text, on, name, data) => el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked: !!on, onchange: async (e) => {
    const box = e.target;
    box.disabled = true;
    await attempt(() => call(name, { ...data, on: box.checked }).catch((x) => { box.checked = !box.checked; throw x; }));
    box.disabled = false;
  } }), text);
  const quit = el('button', { onclick: () => {
    if (S.chats.some((c) => c.busy) && quit.textContent === 'Close AI Room') { quit.textContent = 'They are still working. Close anyway?'; setTimeout(() => (quit.textContent = 'Close AI Room'), 4000); return; }
    attempt(async () => {
      keepDraft();
      await call('quit');
      closed = true;
      document.body.className = 'closed';
      document.body.replaceChildren(el('main', {}, el('h1', {}, 'AI Room is closed'), el('p', { class: 'soft' }, 'You can close this tab. To use it again, start it with its icon or with "Start AI Room.cmd".')));
    });
  } }, 'Close AI Room');
  $('thisPc').replaceChildren(
    flip('AI Room icon on my desktop', S.shortcuts?.desktop, 'shortcut', { kind: 'desktop' }),
    flip('Start AI Room when Windows starts', S.shortcuts?.startup, 'shortcut', { kind: 'startup' }),
    flip('Keep this PC awake while they work', S.awake, 'awake'),
    el('div', { class: 'choices' }, el('button', { onclick: () => attempt(() => call('open', { data: true })) }, 'Open my data folder'), quit),
    el('p', { class: 'soft' }, 'Your chats, notes and settings are in the data folder. Copy it to keep a backup. The keys in it only work with your Windows account.'));
}
function drawUsage() {
  const days = S.days || {}, day = (back) => { const d = new Date(`${S.today}T12:00`); d.setDate(d.getDate() - back); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const spans = [['Today', day(0)], ['7 days', day(6)], ['30 days', day(29)]], ids = [...new Set(Object.values(days).flatMap(Object.keys))];
  const sum = (since, which) => Object.entries(days).filter(([d]) => d >= since).flatMap(([, u]) => Object.entries(u)).filter(([id]) => which.includes(id)).reduce((n, [, v]) => n + v, 0);
  const here = S.members.map((m) => m.id), gone = ids.filter((id) => !here.includes(id));
  const row = (name, which) => el('tr', {}, el('th', { scope: 'row' }, name), spans.map(([, since]) => el('td', {}, amount(sum(since, which)))));
  $('usage').replaceChildren(...(ids.length ? [
    el('table', {}, el('thead', {}, el('tr', {}, el('td'), spans.map(([name]) => el('th', { scope: 'col' }, name)))), el('tbody', {}, S.members.filter((m) => ids.includes(m.id)).map((m) => row(m.name, [m.id])), gone.length ? row('Removed AIs', gone) : null, ids.length > 1 ? row('Together', ids) : null)),
    el('p', { class: 'soft' }, 'Everything they read and wrote. For Claude and Codex, the limits next to the chat tell you more.')] : [el('p', { class: 'soft' }, 'Nothing yet.')]));
}
$('folder').onclick = () => { if (chat && !onPhone) attempt(() => call('open', { id: chat.id })); };
$('theme').onchange = (e) => { saved('theme', e.target.value); paintTheme(); };
$('notify').onchange = async (e) => {
  if (e.target.checked && (await window.Notification?.requestPermission()) !== 'granted') { e.target.checked = false; toast('Your browser blocks notifications for this page. Allow them in the address bar first.'); }
  saved('notify', e.target.checked ? 'yes' : 'no');
};
function ping(title, text) {
  if (!document.hidden || saved('notify') !== 'yes' || window.Notification?.permission !== 'granted') return;
  const n = new Notification(title, { body: text.slice(0, 140), tag: 'ai-room', icon: '/icon.svg' });
  n.onclick = () => { window.focus(); n.close(); };
}

/* ---------- search and shortcuts ---------- */
let picks = [], at = 0, seeking = 0;
function openPalette() { if (document.querySelector('dialog[open]')) return; $('seek').value = ''; $('palette').showModal(); seek(); }
$('look').onclick = openPalette;
async function seek() {
  const q = $('seek').value.trim().toLowerCase(), turn = ++seeking, fits = (t) => q.split(/\s+/).every((w) => t.toLowerCase().includes(w));
  const acts = [['New chat', openFolders], chat && ['See what changed in this chat', () => $('changes').click()], ['Your AIs and their keys', openPeople], ['Tools', () => $('tools').click()], ['Memory', () => $('memoryButton').click()], ['Settings, colours and notifications', () => $('settings').click()], ['Saved jobs', () => $('jobsButton').click()], ...(chat ? S.jobs || [] : []).map((j) => [`Run: ${j.name}`, () => runJob(j)]), chat && ['Copy this whole chat', copyChat], chat && ['Save this chat as a file', saveChat], chat && !onPhone && ['Open the project folder', () => $('folder').click()], ...S.members.filter((m) => m.id !== S.lead && m.ready).map((m) => [`Make ${m.name} the lead`, () => attempt(() => call('member', { id: m.id, lead: true }))])].filter(Boolean).filter(([t]) => fits(t) && !(onPhone && /keys|^Tools|^Memory|^Saved/.test(t))).map(([title, go]) => ({ title, go }));
  const chats = S.chats.filter((c) => fits(`${c.title} ${folderName(c.project)}`)).slice(0, q ? 8 : 5).map((c) => ({ title: c.title, small: folderName(c.project), go: () => openChat(c.id) }));
  drawHits([['Chats', chats], ['Do', q ? acts : acts.slice(0, 7)]]);
  if (q.length < 3) return;
  await new Promise((r) => setTimeout(r, 200));
  if (turn !== seeking) return;
  const inside = (await attempt(() => call('find', { query: q })) || []).map((h) => ({ title: h.title, small: h.text, go: async () => {
    await openChat(h.chat);
    const at = place.get(h.item);
    if (at !== undefined && !items.has(h.item)) { draw(begin(chat.items.slice(0, at + 1), 1, 500)); chrome(); drawDock(); }
    items.get(h.item)?.node.scrollIntoView({ block: 'center' });
  } }));
  if (turn === seeking) drawHits([['Chats', chats], ['Do', acts], ['Said in a chat', inside]]);
}
function drawHits(parts) {
  picks = []; at = 0;
  $('hits').replaceChildren(...parts.filter(([, l]) => l.length).flatMap(([name, l]) => [el('h3', {}, name), ...l.map((h) => { const b = el('button', { role: 'option', onclick: () => { $('palette').close(); h.go(); } }, el('span', {}, h.title), h.small && el('small', {}, h.small)); picks.push(b); return b; })]));
  if (!picks.length) $('hits').append(el('p', { class: 'soft' }, 'Nothing found.'));
  mark(0);
}
function mark(n) { at = picks.length ? (n + picks.length) % picks.length : 0; picks.forEach((b, i) => b.setAttribute('aria-selected', String(i === at))); picks[at]?.scrollIntoView({ block: 'nearest' }); }
$('seek').addEventListener('input', seek);
$('seek').addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); mark(at + (e.key === 'ArrowDown' ? 1 : -1)); } if (e.key === 'Enter') { e.preventDefault(); picks[at]?.click(); } });
const asText = () => chat.items.filter((d) => d.type === 'user' || (d.type === 'text' && !d.parent && d.text)).map((d) => `**${d.type === 'user' ? 'Me' : member(d.who).name}:** ${d.text}`).join('\n\n');
const copyChat = () => attempt(async () => { await navigator.clipboard.writeText(asText()); toast('Copied.'); });
function saveChat() {
  const a = el('a', { href: URL.createObjectURL(new Blob([`# ${chat.title}\n\n${asText()}\n`], { type: 'text/markdown' })), download: `${chat.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim() || 'Chat'}.md` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
let escaped = 0;
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if ($('palette').open) $('palette').close(); else openPalette(); return; }
  if (document.querySelector('dialog[open]')) return;
  if (e.altKey && answerNow && ['KeyY', 'KeyN'].includes(e.code)) { e.preventDefault(); answerNow(e.code === 'KeyY' ? 'once' : 'no'); return; }
  if (e.key === 'Escape' && chat?.busy) { if (Date.now() - escaped < 2000) { escaped = 0; $('stop').click(); } else { escaped = Date.now(); toast('Press Esc again to stop the AIs.'); } }
});
$('title').onclick = () => {
  if (!chat) return;
  const box = $('title').parentElement, input = el('input', { value: chat.title, 'aria-label': 'Chat name', maxlength: '80' });
  let done = false;
  const end = (keep) => { if (done) return; done = true; input.replaceWith($title); if (keep && input.value.trim() && input.value !== chat.title) attempt(() => call('describe', { id: chat.id, title: input.value })); };
  const $title = $('title');
  $title.replaceWith(input);
  input.onblur = () => end(true);
  input.onkeydown = (e) => { if (e.key === 'Enter') end(true); if (e.key === 'Escape') { e.stopPropagation(); end(false); } };
  box.contains(input) && input.select();
};
$('big').onclick = () => $('big').close();

const usualTags = ['Coding', 'Finding bugs', 'Checking work', 'Image gen', 'Design', 'Research', 'Writing', 'Quick jobs'];
function tagRow(m, change) {
  const mine = m.tags || [], never = m.never || [], not = (t) => never.some((x) => x.toLowerCase() === t.toLowerCase()), without = (l, t) => l.filter((x) => x.toLowerCase() !== t.toLowerCase()), has = (t) => mine.some((x) => x.toLowerCase() === t.toLowerCase());
  const all = [...usualTags, ...S.members.flatMap((x) => [...(x.tags || []), ...(x.never || [])])].filter((t, n, l) => l.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === n);
  const own = el('input', { placeholder: 'Own tag, then Enter', maxlength: '30', 'aria-label': `Own tag for ${m.name}` });
  own.addEventListener('keydown', (e) => { if (e.key !== 'Enter' || e.isComposing || !own.value.trim()) return; const t = own.value; own.value = ''; own.blur(); change(m, { tags: [...mine, t], never: without(never, t.trim()) }); });
  return el('div', { class: 'tagrow', role: 'group', 'aria-label': `Tags for ${m.name}` }, el('span', { class: 'soft' }, 'Tags. Click once: gets this work. Again: never gets it. Again: no tag.'),
    el('div', {}, all.map((t) => el('button', { class: has(t) ? 'yes' : not(t) ? 'never' : '', 'aria-label': `${t}: ${has(t) ? 'gets this work' : not(t) ? 'never gets this work' : 'no tag'}`, onclick: () => change(m, has(t) ? { tags: without(mine, t), never: [...never, t] } : not(t) ? { never: without(never, t) } : { tags: [...mine, t] }) }, has(t) ? `✓ ${t}` : not(t) ? `Never: ${t}` : t)), own));
}
function openPeople() { $('table').classList.remove('open'); drawPeople(true); $('people').showModal(); }
$('manage').onclick = openPeople;
const typing = new Map(); // half-typed keys survive a redraw
const faults = new Map();
function drawPeople(force) {
  // Don't pull a field away while you are typing in it.
  if (!force && $('people').contains(document.activeElement) && document.activeElement.matches('input:not([type=password])')) { document.activeElement.addEventListener('blur', () => setTimeout(() => drawPeople(true)), { once: true }); return; }
  const change = (m, data) => attempt(() => call('member', { id: m.id, ...data }));
  $('members').replaceChildren(...S.members.map((m) => {
    const c = S.connections[m.connection], listId = `models-${m.id}`;
    const effort = el('select', { onchange: (e) => change(m, { effort: e.target.value }) }, [['', 'Normal'], ['low', 'Fast'], ['medium', 'Medium'], ['high', 'Deep']].map(([v, t]) => el('option', { value: v }, t)));
    effort.value = m.effort || '';
    const model = c.models.length > 60
      ? [el('input', { value: m.model, list: listId, placeholder: 'Type to search', spellcheck: 'false', onchange: (e) => change(m, { model: e.target.value }) }), el('datalist', { id: listId }, c.models.map((x) => el('option', { value: x.id })))]
      : el('select', { onchange: (e) => change(m, { model: e.target.value }) }, !m.model && el('option', { value: '' }, 'Pick a model'), m.gone && el('option', { value: m.model }, `${m.model} (no longer offered)`), c.models.map((x) => el('option', { value: x.id }, x.id)));
    if (!Array.isArray(model)) model.value = m.model;
    return el('div', { class: 'member' },
      el('header', {}, seat(m), el('strong', { class: 'name' }, m.name), m.id === S.lead && el('span', { class: 'badge' }, 'Lead'), el('div', { class: 'right' }, m.id !== S.lead && el('button', { class: 'link', onclick: () => change(m, { lead: true }) }, 'Make lead'), el('button', { class: 'link', onclick: () => change(m, { remove: true }) }, 'Remove'))),
      el('div', { class: 'fields' }, el('label', {}, 'Name', el('input', { value: m.name, maxlength: '30', onchange: (e) => change(m, { name: e.target.value }) })), el('label', {}, 'Model', model), el('label', {}, 'Thinking', effort)),
      tagRow(m, change),
      el('label', {}, 'What is this one good at? (optional)', el('input', { value: m.role || '', maxlength: '1000', placeholder: 'For example: checks code for bugs', onchange: (e) => change(m, { role: e.target.value }) })));
  }));
  $('services').replaceChildren(...Object.entries(S.catalog).filter(([t, c]) => !c.local || S.installed[t]).flatMap(([type, info]) => {
    const mine = Object.entries(S.connections).filter(([, c]) => c.type === type);
    return type === 'custom' ? [...mine.map((x) => service(type, info, x)), service(type, info)] : [service(type, info, mine[0])];
  }));
}
let rekey = null; // the connection that is getting a new key
function service(type, info, have) {
  const face = seat({ name: have?.[1].name || info.name, color: info.color });
  const renew = have && rekey === have[0], slot = renew ? have[0] : type;
  if (have && !renew) {
    const [id, c] = have;
    return el('div', { class: 'service' }, face, el('strong', {}, c.name), el('span', { class: 'soft' }, info.local ? `Connected through ${info.local}` : `Connected, ${c.models.length} models`),
      el('div', { class: 'act' }, el('button', { onclick: () => attempt(() => call('member', { connection: id })) }, 'Add another'), ' ', !info.local && el('button', { onclick: () => { rekey = id; drawPeople(true); } }, 'New key'), ' ', el('button', { onclick: (e) => { const b = e.currentTarget; if (b.textContent === 'Disconnect') { b.textContent = 'Forget this key?'; setTimeout(() => (b.textContent = 'Disconnect'), 3000); } else attempt(() => call('disconnect', { id })); } }, 'Disconnect')));
  }
  const key = el('input', { type: 'password', autocomplete: 'off', placeholder: type === 'custom' ? 'API key (empty for Ollama)' : 'API key', 'aria-label': `${info.name} API key`, oninput: (e) => typing.set(slot, e.target.value) });
  key.value = typing.get(slot) || '';
  const name = type === 'custom' && !renew && el('input', { placeholder: 'Name', 'aria-label': 'Service name', maxlength: '30' });
  const url = type === 'custom' && !renew && el('input', { placeholder: 'http://localhost:11434/v1', 'aria-label': 'Service address', spellcheck: 'false' });
  const go = el('button', { class: 'main' }, 'Connect');
  const connect = async () => {
    go.disabled = true; go.textContent = 'Checking…'; faults.delete(slot);
    try {
      typing.delete(slot);
      const r = await call('connect', { type, id: renew ? have[0] : undefined, key: key.value, name: name ? name.value : undefined, url: url ? url.value : undefined });
      if (renew) rekey = null;
      toast(renew ? 'The new key works.' : r.pick ? `${info.name} is at the table.` : `${info.name} is connected. Pick a model for it above.`);
    } catch (e) { typing.set(slot, key.value); faults.set(slot, e.message); }
    drawPeople(true);
  };
  go.onclick = connect;
  key.addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
  return el('div', { class: 'service' }, face, el('strong', {}, info.name),
    info.local ? el('span', { class: 'soft' }, type === 'codex' ? 'No key needed. Uses your ChatGPT subscription and counts toward its Codex limits.' : 'No key needed. Uses the Claude Code sign-in on this PC and counts toward its limits.') : el('div', { class: 'in' }, name, url, key),
    el('div', { class: 'act' }, info.keyPage && el('a', { href: info.keyPage, target: '_blank', rel: 'noopener noreferrer', class: 'soft' }, 'Get a key'), ' ', go, renew && ' ', renew && el('button', { onclick: () => { rekey = null; typing.delete(slot); faults.delete(slot); drawPeople(true); } }, 'Cancel')),
    faults.has(slot) && el('p', { class: 'fault', role: 'alert' }, faults.get(slot)));
}
$('limit').onchange = (e) => attempt(() => call('limit', { tokens: e.target.value.replace(/[^\d]/g, '') }));

/* ---------- tools ---------- */
const opened = new Set();
$('tools').onclick = () => { $('table').classList.remove('open'); drawKit(); $('kit').showModal(); };
$('kitAdd').onclick = () => attempt(async () => {
  await call('kitAdd', { name: $('kitName').value, target: $('kitTarget').value, secretName: $('kitKeyName').value, secret: $('kitKey').value });
  for (const i of ['kitName', 'kitTarget', 'kitKeyName', 'kitKey']) $(i).value = '';
});
const kitWords = { ready: 'Connected', starting: 'Connecting…', failed: 'Not working', off: 'Off', idle: 'Starts with your next message' };
function drawKit() {
  const list = S.kit || [], on = list.filter((k) => k.on).length;
  $('tools').textContent = on ? `Tools (${on} on)` : 'Tools';
  const set = (data) => attempt(() => call('kitChange', data));
  $('kitList').replaceChildren(...list.map((k) => {
    const reads = k.tools.filter((t) => t.reads && t.rule === 'ask').length;
    const rows = el('details', { class: 'rules', open: opened.has(k.id), ontoggle: (e) => (e.target.open ? opened.add(k.id) : opened.delete(k.id)) },
      el('summary', {}, `${k.tools.filter((t) => t.rule !== 'off').length} of ${k.tools.length} tools in use`),
      el('p', { class: 'soft' }, `The full list is about ${amount(k.weight)} tokens. Claude and Codex carry it on your subscription. AIs on a key only get the names and look up what they need.`),
      reads ? el('button', { onclick: () => set({ id: k.id, rule: 'allow', all: true }) }, `Always allow the ${reads} that only look`) : null,
      k.tools.map((t) => {
        const pick = el('select', { 'aria-label': `${t.name} permission`, onchange: (e) => set({ id: k.id, tool: t.name, rule: e.target.value }) }, [['ask', 'Ask me'], ['allow', 'Always allow'], ['off', 'Off']].map(([v, x]) => el('option', { value: v }, x)));
        pick.value = t.rule;
        return el('div', { class: 'rule' }, el('div', {}, el('code', {}, t.name), t.reads && el('small', {}, ' only looks'), el('p', { class: 'soft', title: t.about }, t.about.split('\n')[0])), pick);
      }));
    const forget = el('button', { class: 'link', onclick: () => {
      if (forget.textContent === 'Remove') { forget.textContent = 'Really remove?'; setTimeout(() => (forget.textContent = 'Remove'), 3000); } else attempt(() => call('kitRemove', { id: k.id }));
    } }, 'Remove');
    return el('div', { class: 'member' },
      el('header', {}, el('strong', { class: 'name' }, k.name), el('span', { class: 'soft' }, `${kitWords[k.state] || k.state} · ${k.where}`), el('div', { class: 'right' },
        k.state === 'failed' && el('button', { class: 'link', onclick: () => attempt(() => call('kitRetry', { id: k.id })) }, 'Try again'),
        el('button', { class: 'link', onclick: () => set({ id: k.id, on: !k.on }) }, k.on ? 'Switch off' : 'Switch on'), forget)),
      k.problem && el('p', { class: 'fault' }, k.problem), k.tools.length ? rows : null);
  }));
  $('kitFound').replaceChildren(...(S.found?.length ? [el('h3', {}, 'Found on this PC'), ...S.found.map((f) => el('div', { class: 'service found' }, el('strong', {}, f.name), el('span', { class: 'soft' }, f.about + (f.needsKey ? ', including its key' : '')), el('button', { class: 'main', onclick: () => attempt(() => call('kitBring', { key: f.key })) }, 'Use this')))] : []));
}

/* ---------- choosing a project ---------- */
async function openFolders() { $('folders').showModal(); if (onPhone) drawRecent(); else await browse(); }
const drawRecent = () => $('recent').replaceChildren(...S.recent.map((r) => el('button', { title: r, onclick: () => use(r) }, folderName(r))));
$('new').onclick = openFolders;
async function browse(at) {
  const f = await attempt(() => call('folders', { at }));
  if (!f) return;
  $('at').value = f.at;
  drawRecent();
  const join = (n) => `${f.at.replace(/\\$/, '')}\\${n}`;
  $('list').replaceChildren(f.up ? el('button', { onclick: () => browse(f.up) }, '↑ Up') : '', ...f.list.map((n) => el('button', { onclick: () => browse(join(n)) }, n)));
}
async function use(project) { const c = await attempt(() => call('create', { project })); if (c) { $('folders').close(); load(c); } }
$('use').onclick = () => use($('at').value);
$('fresh').onclick = () => { $('freshName').hidden = false; $('freshName').focus(); };
$('freshName').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  attempt(async () => { const f = await call('makeFolder', { at: $('at').value, name: $('freshName').value }); $('freshName').value = ''; $('freshName').hidden = true; await browse(f.at); $('use').focus(); });
});
$('at').addEventListener('keydown', (e) => { if (e.key === 'Enter') browse($('at').value); });

// A page brought back by the browser can be older than the running program.
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
welcome();
live();
