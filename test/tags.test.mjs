// Tags, and images made by Codex, with a pretend Codex and a pretend service.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airoom-tags-')), project = path.join(tmp, 'project'), home = path.join(tmp, 'home');
fs.mkdirSync(project); fs.mkdirSync(home);
fs.writeFileSync(path.join(tmp, 'codex.mjs'), `
import fs from 'node:fs'; import path from 'node:path';
const args = process.argv.slice(2), say = (o) => console.log(JSON.stringify(o)), session = '33333333-aaaa-4bbb-8ccc-444444444444';
if (args[0] !== 'exec') process.exit(1);
let input = ''; for await (const c of process.stdin) input += c;
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'last.json'), JSON.stringify({ args, input }));
say({ type: 'thread.started', thread_id: session });
const dir = path.join(process.env.CODEX_HOME, 'generated_images', session); fs.mkdirSync(dir, { recursive: true });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const url = args.map((a) => /^mcp_servers\.room\.url="(.+)"$/.exec(a)?.[1]).find(Boolean);
const save = async (a) => { const t = await (await fetch(url, { method: 'POST', headers: { authorization: 'Bearer ' + process.env.ROOM_LINK, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'save_picture', arguments: a } }) })).text(); return t; };
let told = '';
if (!args.some((a, n) => a === 'image_generation' && args[n - 1] === '--disable')) {
  told += await save({ path: 'art/none.png' });
  fs.writeFileSync(path.join(dir, 'one' + Date.now() + '.png'), png);
  told += await save({ path: 'art/wrong.jpg' });
  told += await save({ path: '../out.png' });
  told += await save({ path: 'art/icon.png' });
  fs.writeFileSync(path.join(dir, 'two' + Date.now() + '.png'), png);
}
say({ type: 'item.completed', item: { type: 'agent_message', text: 'Icon made. ' + told } });
say({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
`);
let last, script, decide = () => ({ text: 'not JSON' });
const fake = http.createServer(async (q, s) => {
  let raw = ''; for await (const c of q) raw += c;
  if (q.method === 'GET') return s.end('{"data":[{"id":"m"}]}');
  const body = JSON.parse(raw), deciding = /You only decide who does what/.test(body.messages[0].content);
  if (!deciding) last = body;
  const r = deciding ? decide() : script(body), delta = r.task ? { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ask_teammate', arguments: JSON.stringify(r.task) } }] } : r.write ? { tool_calls: [{ index: 0, id: 'c2', function: { name: 'write_file', arguments: JSON.stringify(r.write) } }] } : { content: r.text };
  s.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
});
let server, base, pass;
const call = async (name, data = {}) => { const r = await fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'x-room': pass }, body: JSON.stringify(data) }), j = await r.json(); if (!r.ok) throw new Error(j.error); return j; };
const settled = async (id, on) => { for (let i = 0; i < 300; i++) { const c = await call('chat', { id }); const w = c.items.find((x) => x.status === 'waiting'); if (w && on) await on(w); if (!c.busy) return c; await new Promise((r) => setTimeout(r, 50)); } throw new Error('Waited too long'); };
before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${fake.address().port}`;
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ lead: 'a', members: [{ id: 'a', connection: 'custom-a', name: 'Boss', model: 'm', on: true }, { id: 'b', connection: 'codex', name: 'Codex', model: 'm', on: true }, { id: 'c', connection: 'custom-a', name: 'Third', model: 'm', on: true }], connections: { 'custom-a': { type: 'custom', name: 'A', url, models: [{ id: 'm' }] }, codex: { type: 'codex', name: 'Codex', url: '', models: [{ id: 'm' }] } } }));
  server = spawn(process.execPath, ['server.mjs'], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, AI_ROOM_HOME: home, CODEX_HOME: tmp, AI_ROOM_TEST_CODEX: path.join(tmp, 'codex.mjs'), AI_ROOM_PORT: '0', AI_ROOM_QUIET: '1', AI_ROOM_SHORTCUTS: path.join(tmp, 'links') } });
  server.stderr.resume();
  base = await new Promise((r) => { let s = ''; server.stdout.on('data', (d) => { s += d; const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(s); if (m) r(m[1]); }); });
  pass = /name="room" content="(\w+)"/.exec(await (await fetch(base)).text())[1];
});
after(() => { server.kill(); fake.close(); fake.closeAllConnections(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

test('tags are cleaned, kept, and told to the lead', async () => {
  const { id } = await call('create', { project });
  script = () => ({ text: 'ok' });
  await call('say', { id, text: 'hi' });
  await settled(id);
  assert.doesNotMatch(last.messages[0].content, /with tags/, 'no tags, no extra text');
  await call('member', { id: 'b', tags: ['Image gen', 'image GEN', '<b>', '', 'Art'] });
  await call('member', { id: 'a', tags: ['Coding'] });
  assert.deepEqual((await call('state')).members.find((m) => m.id === 'b').tags, ['Image gen', 'b', 'Art']);
  await call('say', { id, text: 'hi' });
  await settled(id);
  assert.match(last.messages[0].content, /Your tags: Coding[\s\S]*- Codex \(m\) \[tags: Image gen, b, Art\] \(can make images\)[\s\S]*with tags[\s\S]*- Coding: you\n- Image gen: Codex\n/);
  assert.match(last.messages.at(-1).content, /^hi\n\n<room_note>.*Image gen, b, Art is work for Codex/, 'without a clear decision the tags are still named');
  await call('member', { id: 'c', tags: ['image gen'] });
  await call('say', { id, text: 'hi' });
  await settled(id);
  assert.match(last.messages[0].content, /- Image gen: Codex or Third, you choose/);
});

test('the lead decides who does what first, and is held to it', async () => {
  await call('member', { id: 'c', tags: ['Writing'] });
  const { id } = await call('create', { project });
  await call('access', { id, access: 'all' });
  let turn = 0, asked = 0, told = '';
  decide = () => { asked++; return { text: '```json\n{"parts":[{"to":"Third","work":"write the readme","files":["docs/README.md"]},{"to":"Boss","work":"code"},{"to":"Nobody","work":"x"}]}\n```' }; };
  script = ({ messages }) => {
    if (/You are Third/.test(messages[0].content)) return { text: 'written' };
    if (turn === 1) told = messages.at(-1).content;
    return [{ write: { path: 'README.md', content: 'mine' } }, { task: { name: 'Third', task: 'write the readme' } }, { write: { path: 'README.md', content: 'fixed a typo' } }][turn++] || { text: 'done' };
  };
  await call('say', { id, text: 'code and readme' });
  const c = await settled(id);
  assert.equal(asked, 1);
  assert.match(told, /Not saved\. You decided that Third/);
  assert.equal(c.items.filter((i) => i.type === 'task').length, 1);
  assert.equal(c.items.filter((i) => i.kind === 'edit').length, 1, 'after Third had its turn, the lead may touch it');
  await call('member', { id: 'c', tags: [] });
  decide = () => ({ text: '{"parts":[]}' });
});

test('work an AI must never do is told, and a tag cannot be both', async () => {
  const { id } = await call('create', { project });
  await call('member', { id: 'a', tags: ['Coding', 'Writing'] });
  await call('member', { id: 'a', never: ['writing'] });
  assert.deepEqual((await call('state')).members.find((m) => m.id === 'a').tags, ['Coding']);
  script = () => ({ text: 'ok' });
  await call('say', { id, text: 'hi' });
  await settled(id);
  assert.match(last.messages[0].content, /does not want you to do this kind of work: writing[\s\S]*- Never for you: writing/);
  await call('member', { id: 'a', never: [] });
  await call('say', { id, text: 'hi' });
  await settled(id);
  assert.doesNotMatch(last.messages[0].content, /Never for/);
});

test('Codex makes an image, asks before saving it, and the rest shows in the chat', async () => {
  const { id } = await call('create', { project });
  await call('access', { id, access: 'ask' });
  let turn = 0, asked = [];
  script = () => (turn++ ? { text: 'done' } : { task: { name: 'Codex', task: 'Make an icon' } });
  await call('say', { id, text: 'an icon please' });
  const c = await settled(id, async (w) => { asked.push(w); await call('decide', { item: w.id, choice: 'once' }); });
  assert.deepEqual(asked.map((w) => [w.kind, w.detail, w.fresh, w.pictures.length]), [['picture', 'art/icon.png', true, 1]]);
  assert.ok(fs.statSync(path.join(project, 'art', 'icon.png')).size > 50);
  assert.deepEqual(fs.readdirSync(path.join(project, 'art')), ['icon.png']);
  assert.ok(!fs.existsSync(path.join(tmp, 'out.png')));
  assert.equal(c.items.find((i) => i.name === 'make_image').pictures.length, 1, 'the unsaved image is shown once');
  assert.match(c.items.find((i) => i.type === 'text' && i.parent).text, /not made an image[\s\S]*must end in \.png[\s\S]*outside the project/);
});

test('look only: Codex gets no image tool', async () => {
  const { id } = await call('create', { project });
  await call('access', { id, access: 'look' });
  let turn = 0;
  script = () => (turn++ ? { text: 'done' } : { task: { name: 'Codex', task: 'Look' } });
  await call('say', { id, text: 'look' });
  await settled(id);
  const { args, input } = JSON.parse(fs.readFileSync(path.join(tmp, 'last.json'), 'utf8'));
  assert.equal(args[args.indexOf('image_generation') - 1], '--disable');
  assert.doesNotMatch(input, /save_picture/);
});
