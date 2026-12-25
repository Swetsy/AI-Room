// Runs the real server against pretend AI services. Nothing here costs money.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const KEY = 'test-key-1234567890';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airoom-test-'));
const project = path.join(tmp, 'project');
fs.mkdirSync(project);
fs.writeFileSync(path.join(project, 'hello.txt'), 'one\r\ntwo\r\nthree\r\n');
fs.writeFileSync(path.join(project, '.env'), 'SECRET=abc');
fs.writeFileSync(path.join(tmp, 'outside.txt'), 'private');

const seen = []; // every request the pretend services got
let script = () => ({ text: 'ok' });
const fake = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const key = req.headers.authorization?.replace('Bearer ', '') || req.headers['x-api-key'];
  if (key !== KEY) { res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `Bad key ${key}` } })); return; }
  if (req.method === 'GET') { res.end(JSON.stringify({ data: [{ id: 'models/fake-model' }, { id: 'text-embedding-9' }] })); return; }
  const body = JSON.parse(raw), style = req.url.split('/').at(-1);
  seen.push({ style, body });
  const system = body.instructions || body.system || body.messages[0].content;
  const who = /You are (.+?), working/.exec(system)[1];
  const history = body.input || body.messages;
  const r = await script({ who, history, body, style });
  if (r.status) { res.writeHead(r.status, { 'retry-after': '1' }).end(JSON.stringify({ error: { message: r.message || 'busy' } })); return; }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const out = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  const calls = r.calls || [];
  if (style === 'completions') {
    out({ choices: [{ delta: { reasoning_content: 'hmm' } }] });
    if (r.text) for (const p of r.text.match(/[\s\S]{1,4}/g)) out({ choices: [{ delta: { content: p } }] });
    // Same index for both calls and arguments in pieces, as some services do.
    calls.forEach(([name, args], i) => {
      const s = JSON.stringify(args), id = `c${seen.length}_${i}`;
      out({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: s.slice(0, 5) }, extra_content: { google: { thought_signature: `sig${i}` } } }] } }] });
      out({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: s.slice(5) } }] } }] });
    });
    out({ choices: [{ delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
    res.end('data: [DONE]\n\n');
  } else if (style === 'responses') {
    out({ type: 'response.output_item.done', item: { type: 'reasoning', id: 'r1', encrypted_content: 'zzz', summary: [] } });
    if (r.text) { out({ type: 'response.output_text.delta', delta: r.text }); out({ type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: r.text }] } }); }
    calls.forEach(([name, args], i) => out({ type: 'response.output_item.done', item: { type: 'function_call', call_id: `r${seen.length}_${i}`, name, arguments: JSON.stringify(args) } }));
    out({ type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 10 } } });
    res.end();
  } else {
    out({ type: 'message_start', message: { usage: { input_tokens: 90, cache_read_input_tokens: 10 } } });
    let n = 0;
    out({ type: 'content_block_start', index: n, content_block: { type: 'thinking', thinking: '', signature: '' } });
    out({ type: 'content_block_delta', index: n++, delta: { type: 'signature_delta', signature: 'sig' } });
    if (r.text) { out({ type: 'content_block_start', index: n, content_block: { type: 'text', text: '' } }); out({ type: 'content_block_delta', index: n++, delta: { type: 'text_delta', text: r.text } }); }
    calls.forEach(([name, args], i) => { out({ type: 'content_block_start', index: n, content_block: { type: 'tool_use', id: `t${seen.length}_${i}`, name, input: {} } }); out({ type: 'content_block_delta', index: n++, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } }); });
    out({ type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 10 } });
    res.end();
  }
});

let server, base, pass;
const raw = (name, data = {}, headers = {}) => fetch(`${base}/api/${name}`, { method: 'POST', headers: { 'x-room': pass, ...headers }, body: JSON.stringify(data) });
const call = async (name, data) => { const r = await raw(name, data); const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; };
const until = async (check, what = 'something') => { for (let i = 0; i < 400; i++) { const v = await check(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`Waited too long for ${what}`); };
const settled = (id) => until(async () => { const c = await call('chat', { id }); return !c.busy && c; }, 'the AIs to finish');
const question = (id) => until(async () => (await call('chat', { id })).items.find((i) => i.status === 'waiting'), 'an approval');
const lastTool = (h) => h.at(-1).content?.[0]?.content ?? h.at(-1).content ?? h.at(-1).output;
const used = (h) => h.some((m) => m.role === 'tool' || m.type === 'function_call_output' || (Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result')));

before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  server = spawn(process.execPath, ['server.mjs'], { cwd: path.join(import.meta.dirname, '..'), env: { ...process.env, AI_ROOM_HOME: path.join(tmp, 'home'), AI_ROOM_PORT: '0', AI_ROOM_QUIET: '1', AI_ROOM_SHORTCUTS: path.join(tmp, 'links'), AI_ROOM_AWAKE_AFTER: '0', AI_ROOM_LAN: '127.0.0.1', AI_ROOM_LAN_PORT: '0', AI_ROOM_TEST_URL: `http://127.0.0.1:${fake.address().port}`, SOME_API_KEY: 'do-not-pass-on' } });
  server.stderr.on('data', (d) => process.stderr.write(d));
  base = await new Promise((r) => { let s = ''; server.stdout.on('data', (d) => { s += d; const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(s); if (m) r(m[1]); }); });
  pass = /name="room" content="(\w+)"/.exec(await (await fetch(base)).text())[1];
});
after(() => { server.kill(); fake.close(); fake.closeAllConnections(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

test('other websites and wrong passes are kept out', async () => {
  assert.equal((await raw('state', {}, { 'x-room': 'wrong' })).status, 403);
  assert.equal((await raw('state', {}, { origin: 'https://evil.example' })).status, 403);
  const status = await new Promise((r) => http.get(base, { headers: { host: 'evil.example' } }, (x) => { x.resume(); r(x.statusCode); }));
  assert.equal(status, 403);
  assert.equal((await fetch(`${base}/..%2fserver.mjs`)).status, 404);
});

test('keys: checked, encrypted, never shown', async () => {
  await assert.rejects(call('connect', { type: 'gemini', key: 'wrong-key-000000' }), /refused/);
  for (const type of ['gemini', 'deepseek', 'openai', 'anthropic']) assert.equal((await call('connect', { type, key: KEY })).count, 1);
  const s = await call('state');
  assert.deepEqual(s.members.map((m) => [m.name, m.model, m.ready]), [['Gemini', 'fake-model', true], ['DeepSeek', 'fake-model', true], ['ChatGPT', 'fake-model', true], ['Claude API', 'fake-model', true]]);
  assert.ok(!JSON.stringify(s).includes(KEY));
  for (const f of fs.readdirSync(path.join(tmp, 'home'), { recursive: true })) { const full = path.join(tmp, 'home', f); if (fs.statSync(full).isFile()) assert.ok(!fs.readFileSync(full, 'latin1').includes(KEY), f); }
  await assert.rejects(call('connect', { type: 'custom', key: KEY, url: 'http://example.com/v1' }), /https/);
});

for (const [name, style] of [['Gemini', 'completions'], ['ChatGPT', 'responses'], ['Claude API', 'messages']]) {
  test(`${name}: reads, edits after a yes, answers, remembers`, async () => {
    fs.writeFileSync(path.join(project, 'hello.txt'), 'one\r\ntwo\r\nthree\r\n');
    const s = await call('state');
    await call('member', { id: s.members.find((m) => m.name === name).id, lead: true });
    const { id } = await call('create', { project });
    let step = 0;
    script = () => [{ text: 'Looking.', calls: [['read_file', { path: 'hello.txt' }], ['list_files', { path: '.' }]] }, { calls: [['edit_file', { path: 'hello.txt', old_text: 'two\nthree', new_text: 'TWO\nthree' }]] }, { text: 'All **done**.' }][step++] || { text: 'Second answer' };
    await call('say', { id, text: 'change it' });
    const q = await question(id);
    assert.equal(q.detail, 'hello.txt');
    assert.deepEqual([q.diff.added, q.diff.removed], [1, 1]);
    assert.ok(fs.readFileSync(path.join(project, 'hello.txt'), 'utf8').includes('two'), 'changed before the yes');
    await call('decide', { item: q.id, choice: 'once' });
    let c = await settled(id);
    assert.equal(fs.readFileSync(path.join(project, 'hello.txt'), 'utf8'), 'one\r\nTWO\r\nthree\r\n');
    assert.equal(c.items.findLast((i) => i.type === 'text').text, 'All **done**.');
    const sent = seen.filter((x) => x.style === style).at(-1).body;
    if (style === 'completions') {
      const calls = sent.messages.find((m) => m.tool_calls);
      assert.equal(calls.tool_calls.length, 2, 'two calls with one index must stay apart');
      assert.equal(calls.tool_calls[1].extra_content.google.thought_signature, 'sig1');
      assert.equal(calls.reasoning_content, 'hmm');
    }
    if (style === 'responses') assert.ok(sent.input.some((i) => i.type === 'reasoning' && i.encrypted_content));
    if (style === 'messages') assert.ok(sent.messages.some((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'thinking' && b.signature === 'sig')));
    await call('say', { id, text: 'and now?' });
    c = await settled(id);
    assert.equal(c.items.at(-1).text, 'Second answer');
    const again = seen.at(-1).body, h = again.input || again.messages;
    assert.ok(JSON.stringify(h).includes('change it') && JSON.stringify(h.at(-1)).includes('and now?'));
    if (style === 'messages') assert.ok(!JSON.stringify(h).includes('"thinking"'), 'old thinking must be dropped');
    const edit = c.items.find((i) => i.canUndo);
    await call('undo', { id, item: edit.id });
    assert.ok(fs.readFileSync(path.join(project, 'hello.txt'), 'utf8').includes('two'));
  });
}

test('the lead hands out jobs that run at the same time', async () => {
  const s = await call('state');
  await call('member', { id: s.members.find((m) => m.name === 'DeepSeek').id, lead: true });
  const { id } = await call('create', { project });
  let now = 0, most = 0;
  script = async ({ who, history }) => {
    if (who === 'DeepSeek') return used(history) ? { text: 'Merged.' } : { calls: [['ask_teammate', { name: 'Gemini', task: 'Check A' }], ['ask_teammate', { name: 'ChatGPT', task: 'Check B' }]] };
    most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 300)); now--;
    return { text: `${who} report` };
  };
  await call('say', { id, text: 'split it' });
  const c = await settled(id);
  assert.equal(most, 2);
  assert.deepEqual(c.items.filter((i) => i.type === 'task').map((i) => i.status), ['done', 'done']);
  assert.match(JSON.stringify(seen.at(-1).body), /Gemini report.*ChatGPT report/);
  const helper = seen.find((x) => /A teammate gave you a job/.test(JSON.stringify(x.body)));
  assert.ok(!JSON.stringify(helper.body.tools).includes('ask_teammate'), 'helpers must not hand out more jobs');
});

test('ask everyone: all answer without changing anything, one failure does not stop it', async () => {
  const { id } = await call('create', { project });
  script = ({ who, history, body }) => {
    if (who === 'DeepSeek') return { text: 'Final pick' };
    assert.ok(!JSON.stringify(body.tools).includes('run_command'));
    return who === 'Gemini' ? { status: 400 } : { text: `${who} says 4` };
  };
  await call('say', { id, text: '2+2?', mode: 'everyone' });
  const c = await settled(id);
  assert.deepEqual(c.items.filter((i) => i.type === 'task').map((i) => i.status).sort(), ['done', 'done', 'failed']);
  assert.equal(c.items.at(-1).text, 'Final pick');
  assert.match(JSON.stringify(seen.at(-1).body), /ChatGPT says 4/);
});

test('@name talks to that AI, and it catches up on the chat first', async () => {
  const { id } = await call('create', { project });
  script = ({ who }) => ({ text: `I am ${who}` });
  await call('say', { id, text: 'my colour is teal' }); await settled(id);
  await call('say', { id, text: '@gemini hello' });
  const c = await settled(id);
  assert.equal(c.items.at(-1).text, 'I am Gemini');
  assert.match(JSON.stringify(seen.at(-1).body), /my colour is teal/);
});

test('it stays inside the project and guards sensitive files', async () => {
  const { id } = await call('create', { project });
  fs.symlinkSync(tmp, path.join(project, 'way-out'), 'junction');
  await call('access', { id, access: 'edits' });
  const results = [];
  const tries = [['read_file', { path: '../outside.txt' }], ['read_file', { path: path.join(tmp, 'outside.txt') }], ['read_file', { path: 'way-out/outside.txt' }], ['write_file', { path: 'way-out/new.txt', content: 'x' }], ['write_file', { path: 'hello.txt:hidden', content: 'x' }], ['search_files', { query: 'SECRET' }], ['nonsense', {}]];
  let i = 0;
  script = ({ history }) => { if (used(history)) results.push(lastTool(history)); return i < tries.length ? { calls: [tries[i++]] } : i++ === tries.length ? { calls: [['read_file', { path: '.env' }]] } : i++ === tries.length + 2 ? { calls: [['write_file', { path: '.git/hooks/pre-commit', content: 'x' }]] } : { text: 'end' }; };
  await call('say', { id, text: 'try' });
  let q = await question(id);
  assert.equal(q.detail, '.env'); assert.ok(q.careful);
  await call('decide', { item: q.id, choice: 'no', note: 'keep out' });
  q = await until(async () => (await call('chat', { id })).items.find((x) => x.status === 'waiting' && x.kind === 'edit'), 'the .git question');
  assert.ok(q.careful, '.git must ask even when edits are free');
  await call('decide', { item: q.id, choice: 'no' });
  await settled(id);
  for (const r of results.slice(0, 4)) assert.match(r, /outside the project/);
  assert.match(results[4], /not allowed/);
  assert.equal(results[5], 'No matches.');
  assert.match(results[6], /no tool called/);
  assert.match(results[7], /keep out/);
  assert.ok(!fs.existsSync(path.join(tmp, 'new.txt')) && !fs.existsSync(path.join(project, '.git')));
  fs.rmdirSync(path.join(project, 'way-out'));
});

test('commands: ask, run, hide keys, remember "always", and stop', async () => {
  const { id } = await call('create', { project });
  let first, command = `Write-Output "é \${env:SOME_API_KEY}|${KEY}"; exit 3`;
  script = ({ history }) => { if (used(history) && history.at(-1).role === 'tool') { first = lastTool(history); return { text: 'ran' }; } return { calls: [['run_command', { command }]] }; };
  await call('say', { id, text: 'run' });
  const q = await question(id);
  assert.equal(q.kind, 'run');
  await call('decide', { item: q.id, choice: 'always' });
  let c = await settled(id);
  assert.match(first, /é \|\[key hidden\]/);
  assert.match(first, /exit code 3/);
  assert.equal(c.items.find((i) => i.type === 'tool').exit, 3);
  await call('say', { id, text: 'again' });
  c = await settled(id);
  assert.equal(c.items.filter((i) => i.type === 'tool').length, 2, 'the same command should not ask twice');
  command = 'Start-Sleep 60';
  await call('say', { id, text: 'slow' });
  await call('decide', { item: (await question(id)).id, choice: 'once' });
  await until(async () => (await call('chat', { id })).items.at(-1).status === 'running');
  const t = Date.now();
  await call('stop', { id });
  c = await settled(id);
  assert.ok(Date.now() - t < 8000);
  assert.ok(c.items.some((i) => i.text === 'Stopped.'));
  script = () => ({ text: 'fine again' });
  await call('say', { id, text: 'go on' });
  assert.equal((await settled(id)).items.at(-1).text, 'fine again');
});

test('auto asks only for risky things, allow all never asks', async () => {
  const { commandRisk, kitRisk } = await import('../lib/tools.mjs');
  for (const c of ['npm test', 'node build.js', 'python -m pytest -q', 'Get-ChildItem src', 'git add -A; git commit -m "x"', 'bash tools/check.sh']) assert.equal(commandRisk(c), '', c);
  for (const c of ['Remove-Item a -Recurse', 'rm x', 'git push', 'git reset --hard', 'npm install x', 'curl https://a.b', 'iex $x', 'Get-Content ..\\a', 'type C:\\x.txt', 'cat ~/x', 'taskkill /im a', 'npm publish', '$env:KEY', 'node -e "fs.rmSync(1)"']) assert.ok(commandRisk(c), c);
  assert.ok(kitRisk('open_cloud_invoke') && kitRisk('meshy_text_to_3d') && !kitRisk('execute_luau') && !kitRisk('list_generated', true));
  const { id } = await call('create', { project });
  let list, i;
  script = () => (i < list.length ? { calls: [list[i++]] } : { text: 'end' });
  const go = (l) => { list = l; i = 0; return call('say', { id, text: 'go' }); };
  await call('access', { id, access: 'auto' });
  await go([['write_file', { path: 'auto.txt', content: 'x' }], ['run_command', { command: 'Write-Output hi' }]]);
  assert.ok((await settled(id)).items.filter((x) => x.type === 'tool').every((x) => x.status === 'done'));
  await go([['run_command', { command: 'Remove-Item auto.txt' }]]);
  const q = await question(id);
  assert.match(q.why, /delete/);
  assert.ok(fs.existsSync(path.join(project, 'auto.txt')));
  await call('access', { id, access: 'all' }); // answers the open question too
  await settled(id);
  assert.ok(!fs.existsSync(path.join(project, 'auto.txt')));
  await go([['read_file', { path: '.env' }], ['write_file', { path: '../out.txt', content: 'x' }]]);
  const c = await settled(id);
  assert.deepEqual(c.items.filter((x) => x.type === 'tool').slice(-2).map((x) => x.status), ['done', 'failed'], 'file tools still stay inside the project');
  const next = await call('create', { project });
  assert.equal(next.access, 'auto', 'a new chat must never start with allow all');
  await call('access', { id: next.id, access: 'ask' });
});

test('look only, waiting messages, and busy services', async () => {
  const { id } = await call('create', { project });
  await call('access', { id, access: 'look' });
  let n = 0;
  script = async ({ body }) => { assert.ok(!JSON.stringify(body.tools).includes('write_file')); if (n++ === 0) return { status: 429 }; await new Promise((r) => setTimeout(r, 200)); return { text: `answer ${n}` }; };
  await call('say', { id, text: 'a' });
  await call('say', { id, text: 'b' });
  const c = await settled(id);
  assert.deepEqual(c.items.map((i) => i.text), ['a', 'answer 2', 'b', 'answer 3']);
});

test('extra tools: shared, asked, remembered, switched off, and a crash is survived', async () => {
  await call('kitAdd', { name: 'My Fake', target: `"${process.execPath}" "${path.join(import.meta.dirname, 'help', 'mcp.mjs')}"`, secretName: 'FAKE_KEY', secret: 'fake-secret-12345' });
  const k = await until(async () => (await call('state')).kit.find((x) => x.state === 'ready'), 'the tool to connect');
  assert.deepEqual(k.tools.map((t) => [t.name, t.reads, t.rule]), [['peek', true, 'ask'], ['poke.it', false, 'ask']]);
  assert.ok(!JSON.stringify(await call('state')).includes('fake-secret') && !fs.readFileSync(path.join(tmp, 'home', 'settings.json'), 'utf8').includes('fake-secret'));
  const { id } = await call('create', { project });
  let use = ['my_fake__poke_it', { code: 'a\nb' }];
  script = ({ history }) => (history.at(-1).role === 'tool' ? { text: lastTool(history) } : { calls: [use] });
  await call('say', { id, text: 'poke' });
  const q = await question(id);
  assert.equal(q.detail, 'My Fake: poke.it');
  await call('decide', { item: q.id, choice: 'always' });
  assert.match((await settled(id)).items.at(-1).text, /poked a\nb with \[key hidden\]/);
  assert.match(JSON.stringify(seen.at(-1).body), /List things first/);
  await call('say', { id, text: 'poke again' });
  assert.ok((await settled(id)).items.every((i) => i.status !== 'waiting'));
  // AIs on a key must not carry the long list, but can look a tool up and use it.
  const sent = seen.at(-1).body.tools.map((t) => t.function.name);
  assert.ok(sent.includes('find_tools') && sent.includes('use_tool') && !sent.some((n) => n.startsWith('my_fake')));
  let turn = 0;
  const answers = [];
  script = ({ history }) => { if (turn) answers.push(lastTool(history)); return [{ calls: [['find_tools', { query: 'my_fake__poke_it' }]] }, { calls: [['use_tool', { name: 'my_fake__poke_it', arguments: { code: 'light' } }]] }, { calls: [['use_tool', { name: 'run_command', arguments: { command: 'whoami' } }]] }][turn++] || { text: 'ok' }; };
  await call('say', { id, text: 'look it up' });
  await settled(id);
  assert.match(answers[0], /"code"/);
  assert.match(answers[1], /poked light/);
  assert.match(answers[2], /no extra tool/);
  script = ({ history }) => (history.at(-1).role === 'tool' ? { text: lastTool(history) } : { calls: [use] });
  await call('kitChange', { id: k.id, rule: 'allow', all: true });
  use = ['my_fake__peek', {}];
  await call('say', { id, text: 'crash it' });
  assert.match((await settled(id)).items.at(-1).text, /program stopped/);
  await call('kitChange', { id: k.id, tool: 'poke.it', rule: 'off' });
  use = ['my_fake__poke_it', {}];
  await call('say', { id, text: 'poke' });
  assert.match((await settled(id)).items.at(-1).text, /no tool called/);
  await call('kitRemove', { id: k.id });
  assert.equal((await call('state')).kit.length, 0);
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const lead = async (name) => { const s = await call('state'); await call('member', { id: s.members.find((m) => m.name === name).id, lead: true }); };

test('memory: saved, used in the next chat, searchable, never keys, and yours to delete', async () => {
  const one = await call('create', { project });
  let turn = 0;
  const answers = [];
  script = ({ history }) => { if (turn) answers.push(lastTool(history)); return [{ calls: [['remember', { note: 'The person wants short answers.', about: 'person' }], ['remember', { note: 'Bosses must drop chests.', about: 'project' }]] }, { calls: [['remember', { note: 'api key is abcdef123456', about: 'project' }]] }][turn++] || { text: 'The zebra plan is settled.' }; };
  await call('say', { id: one.id, text: 'remember this' });
  await settled(one.id);
  assert.match(answers[1], /password or key/);
  let s = await call('state');
  assert.deepEqual(s.notes.map((n) => [n.where === 'you', n.text]), [[true, 'The person wants short answers.'], [false, 'Bosses must drop chests.']]);
  const two = await call('create', { project });
  turn = 0;
  let found;
  script = ({ history }) => { if (turn) found = lastTool(history); return turn++ ? { text: 'ok' } : { calls: [['search_chats', { query: 'zebra plan' }]] }; };
  await call('say', { id: two.id, text: 'hello' });
  await settled(two.id);
  const system = seen.at(-1).body.messages[0].content;
  assert.match(system, /short answers[\s\S]*Bosses must drop chests[\s\S]*remember this/);
  assert.match(found, /From "remember this"[\s\S]*zebra/);
  const other = path.join(tmp, 'other');
  fs.mkdirSync(other);
  const three = await call('create', { project: other });
  script = () => ({ text: 'ok' });
  await call('say', { id: three.id, text: 'hi' });
  await settled(three.id);
  assert.match(seen.at(-1).body.messages[0].content, /short answers/);
  assert.doesNotMatch(seen.at(-1).body.messages[0].content, /Bosses/, 'project notes stay with their project');
  assert.equal((await call('find', { query: 'zebra' })).length, 1);
  for (const n of s.notes) await call('noteForget', { id: n.id });
  await call('memoryOn', { on: false });
  await call('say', { id: three.id, text: 'hi' });
  await settled(three.id);
  assert.ok(!JSON.stringify(seen.at(-1).body).includes('remember'));
  await call('memoryOn', { on: true });
});

test('pictures reach every kind of AI, and ones that cannot see still work', async () => {
  await assert.rejects(call('upload', { data: Buffer.from('<svg/>').toString('base64') }), /Only PNG/);
  const pic = (await call('upload', { data: PNG })).id;
  assert.equal((await fetch(`${base}/picture/${pic}`)).headers.get('content-type'), 'image/png');
  fs.writeFileSync(path.join(project, 'shot.png'), Buffer.from(PNG, 'base64'));
  for (const [name, mine] of [['DeepSeek', 'image_url'], ['ChatGPT', 'input_image'], ['Claude API', 'media_type']]) {
    await lead(name);
    const { id } = await call('create', { project });
    let turn = 0;
    script = () => (turn++ ? { text: 'I see it' } : { calls: [['read_file', { path: 'shot.png' }]] });
    await call('say', { id, text: 'look', pictures: [pic] });
    const c = await settled(id);
    assert.equal(c.items.at(-1).text, 'I see it', name);
    const sent = JSON.stringify(seen.at(-1).body);
    assert.equal(sent.split(PNG).length - 1, 2, `${name} should get both pictures`);
    assert.ok(sent.includes(mine) && !sent.includes('"type":"room"'));
    assert.equal(c.items.find((i) => i.type === 'tool').pictures.length, 1);
    assert.ok(!fs.readFileSync(path.join(tmp, 'home', 'chats', `${id}.json`), 'utf8').includes(PNG));
  }
  await lead('DeepSeek');
  const { id } = await call('create', { project });
  script = ({ body }) => (JSON.stringify(body).includes(PNG) ? { status: 400 } : { text: 'words only' });
  await call('say', { id, text: 'look', pictures: [pic] });
  const c = await settled(id);
  assert.equal(c.items.at(-1).text, 'words only');
  assert.ok(c.items.some((i) => i.type === 'note' && /can't see pictures/.test(i.text)));
});

test('messages sent while they work go in between steps, and a queued one can be removed', async () => {
  const { id } = await call('create', { project });
  let turn = 0, go;
  const gate = new Promise((r) => (go = r));
  script = async () => { if (!turn++) { await gate; return { calls: [['list_files', { path: '.' }]] }; } return { text: 'done' }; };
  await call('say', { id, text: 'start' });
  await until(() => turn);
  await call('say', { id, text: 'also use blue' });
  await call('say', { id, text: '@gemini later' });
  let c = await call('chat', { id });
  assert.deepEqual(c.queued.map((q) => q.text), ['also use blue', '@gemini later']);
  await call('unqueue', { id, message: c.queued[1].id });
  go();
  c = await settled(id);
  assert.equal(turn, 2, 'it must not need an extra run');
  assert.deepEqual(c.items.map((i) => i.text || i.name).filter(Boolean), ['start', 'list_files', 'also use blue', 'done']);
  assert.match(JSON.stringify(seen.at(-1).body.messages.at(-1)), /also use blue/);
});

test('the plan, and every change in one place', async () => {
  const { id } = await call('create', { project });
  await call('access', { id, access: 'edits' });
  let turn = 0;
  script = () => [{ calls: [['update_plan', { steps: [{ text: 'Write', state: 'doing' }, { text: 'Check', state: 'odd' }] }], ['write_file', { path: 'new.txt', content: 'a' }]] }, { calls: [['write_file', { path: 'new.txt', content: 'b' }]] }][turn++] || { text: 'ok' };
  await call('say', { id, text: 'go' });
  const c = await settled(id);
  assert.deepEqual(c.plan.map((x) => x.state), ['doing', 'todo']);
  const list = await call('changes', { id });
  assert.deepEqual(list.map((f) => [f.path, f.fresh, f.times, f.diff.added]), [['new.txt', true, 2, 1]]);
  await call('undoFile', { id, path: 'new.txt' });
  assert.ok(!fs.existsSync(path.join(project, 'new.txt')));
  assert.equal((await call('changes', { id })).length, 0);
  await call('describe', { id, title: 'My plan', pinned: true });
  const meta = (await call('state')).chats.find((x) => x.id === id);
  assert.deepEqual([meta.title, meta.pinned], ['My plan', true]);
});

test('web pages: private addresses are refused, a new site asks, and pages become text', async () => {
  const web = await import('../lib/web.mjs');
  for (const u of ['http://127.0.0.1/', 'http://10.1.2.3/', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'http://localhost/', 'http://printer/', 'http://2130706433/', 'file:///c:/x', 'https://a:b@example.com/']) assert.throws(() => web.parse(u), undefined, u);
  assert.equal(web.parse('https://create.roblox.com/docs#x').href, 'https://create.roblox.com/docs');
  const text = web.toText('<title>T &amp; U</title><nav>menu</nav><main><h2>Head</h2><p>Hi <a href="/b">link</a></p><script>bad()</script><pre>a &lt; b\n  c</pre><ul><li>one<li>two</ul></main>', 'https://x.com/a');
  assert.match(text, /^T & U\n\n## Head\n+Hi \[link\]\(https:\/\/x\.com\/b\)/);
  assert.match(text, /```\na < b\n  c\n```\n- one\n- two/);
  assert.doesNotMatch(text, /menu|bad/);
  const { id } = await call('create', { project });
  await call('access', { id, access: 'auto' });
  let turn = 0;
  const got = [];
  script = ({ history }) => { if (turn) got.push(lastTool(history)); return [{ calls: [['read_web', { url: 'http://192.168.0.1/' }]] }, { calls: [['read_web', { url: 'https://no-such-site.invalid/page' }]] }][turn++] || { text: 'ok' }; };
  await call('say', { id, text: 'read' });
  const q = await question(id);
  assert.equal(q.host, 'no-such-site.invalid');
  await call('decide', { item: q.id, choice: 'no' });
  await settled(id);
  assert.match(got[0], /own network/);
});

test('saved jobs can be added, changed and removed', async () => {
  await call('jobSave', { name: 'Mine', text: 'Do it', mode: 'everyone' });
  const j = (await call('state')).jobs.at(-1);
  await call('jobSave', { id: j.id, name: 'Mine 2', text: 'Do that', mode: 'team' });
  assert.deepEqual((await call('state')).jobs.at(-1), { id: j.id, name: 'Mine 2', text: 'Do that', mode: 'team' });
  await call('jobRemove', { id: j.id });
  assert.ok(!(await call('state')).jobs.some((x) => x.id === j.id));
});

test('phones: encrypted, one code, few tries, limited powers, and easy to log out', async () => {
  await call('phoneOn', { on: true });
  const at = (await until(async () => (await call('state')).phone.address, 'the phone address'));
  let cert;
  const far = (url, { method = 'GET', data, headers = {} } = {}) => new Promise((ok, no) => {
    const r = https.request(at + url, { method, rejectUnauthorized: false, agent: false, headers: { origin: at, ...headers } }, (x) => { cert = x.socket.getPeerX509Certificate?.() || cert; let t = ''; x.on('data', (d) => (t += d)); x.on('end', () => ok({ status: x.statusCode, text: t, cookie: x.headers['set-cookie']?.[0] })); });
    r.on('error', no);
    r.end(data === undefined ? undefined : JSON.stringify(data));
  });
  const post = (name, data = {}, headers) => far(`/api/${name}`, { method: 'POST', data, headers });
  const first = await far('/');
  assert.ok(first.text.includes('Connect this phone') && !first.text.includes(pass));
  assert.match(cert.subjectAltName, /127\.0\.0\.1/);
  assert.ok(cert.verify(cert.publicKey));
  assert.equal((await post('state', {}, { 'x-room': pass })).status, 403, 'the page pass alone must not be enough');
  assert.equal((await far('/mcp/x', { method: 'POST', data: {} })).status, 403);
  assert.equal((await far('/', { headers: { host: 'evil.example' } })).status, 403);
  assert.match((await post('pair', { code: '00000000' })).text, /no open code/);
  await call('phoneInvite');
  const real = async () => (await call('state')).phone.code?.value;
  const wrong = (await real()) === '11111111' ? '22222222' : '11111111';
  assert.equal((await post('pair', { code: await real() }, { origin: 'https://evil.example' })).status, 403);
  const old = await real();
  for (let i = 0; i < 6; i++) await post('pair', { code: wrong });
  assert.equal((await post('pair', { code: old })).status, 400, 'the code must die after too many tries');
  await call('phoneInvite');
  const good = await real();
  const inn = await post('pair', { code: `${good.slice(0, 4)} ${good.slice(4)}`, name: 'My <b>phone' });
  assert.match(inn.cookie, /HttpOnly; Secure; SameSite=Lax/);
  assert.equal((await post('pair', { code: good })).status, 400, 'a code works once');
  const cookie = inn.cookie.split(';')[0], ok = { cookie, 'x-room': pass };
  assert.ok((await far('/', { headers: { cookie } })).text.includes('content="phone"'));
  assert.equal((await far('/', { headers: { cookie: `${cookie.slice(0, -1)}${cookie.endsWith('A') ? 'B' : 'A'}` } })).text.includes(pass), false);
  const { id } = await call('create', { project });
  script = () => ({ text: 'hello phone' });
  assert.equal((await post('say', { id, text: 'hi' }, ok)).status, 200);
  assert.equal((await settled(id)).items.at(-1).text, 'hello phone');
  // A login that travels along from another website is worth nothing there.
  assert.equal((await post('say', { id, text: 'evil' }, { cookie })).status, 403);
  assert.equal((await post('say', { id, text: 'evil' }, { ...ok, origin: 'https://evil.example' })).status, 403);
  assert.equal((await far('/api/chat', { headers: ok })).status, 403);
  assert.match((await far('/', { headers: { cookie } })).cookie, /Max-Age=7776000/, 'a phone in use stays logged in');
  for (const n of ['connect', 'disconnect', 'kitAdd', 'kitChange', 'folders', 'phoneInvite', 'phoneOn', 'jobSave', 'noteAdd', 'remove', 'state', 'limit']) assert.equal((await post(n, {}, ok)).status, 404, n);
  assert.equal((await post('access', { id, access: 'all' }, ok)).status, 400);
  assert.equal((await post('create', { project: tmp }, ok)).status, 400);
  assert.equal((await post('member', { id: (await call('state')).lead, remove: true, name: 'Hacked' }, ok)).status, 200);
  assert.ok((await call('state')).members.every((m) => m.name !== 'Hacked'));
  const p = (await call('state')).phone.phones[0];
  assert.equal(p.name, 'My bphone');
  assert.ok(!fs.readFileSync(path.join(tmp, 'home', 'settings.json'), 'utf8').includes(cookie.split('.')[1]));
  await call('phoneRemove', { id: p.id });
  assert.equal((await post('chat', { id }, ok)).status, 403);
  await call('phoneOn', { on: false });
  await assert.rejects(far('/'));
});

const words = (c) => c.items.filter((i) => ['text', 'note', 'error'].includes(i.type) && !i.parent && i.text).map((i) => i.text);

test('restore points: commands and edits can be put back, and that can be undone', async () => {
  fs.writeFileSync(path.join(project, 'keep.txt'), 'line\r\n');
  fs.writeFileSync(path.join(project, 'gone.txt'), 'bye');
  const { id } = await call('create', { project });
  await call('access', { id, access: 'all' });
  let turn = 0;
  script = () => [{ calls: [['write_file', { path: 'keep.txt', content: 'other' }]] }, { calls: [['run_command', { command: 'Remove-Item gone.txt; Set-Content made.txt hi' }]] }][turn++] || { text: 'ok' };
  await call('say', { id, text: 'go' });
  const c = await settled(id), point = c.items.findLast((i) => i.type === 'point');
  assert.deepEqual(point.files.map((f) => [f.path, f.kind]).sort(), [['gone.txt', 'deleted'], ['keep.txt', 'changed'], ['made.txt', 'new']]);
  assert.equal((await call('restorePreview', { id, item: point.id })).files.length, 3);
  await call('putBack', { id, item: point.id });
  assert.equal(fs.readFileSync(path.join(project, 'keep.txt'), 'utf8'), 'line\r\n');
  assert.ok(fs.existsSync(path.join(project, 'gone.txt')) && !fs.existsSync(path.join(project, 'made.txt')));
  assert.ok(!fs.existsSync(path.join(project, '.git')));
  const undo = (await call('chat', { id })).items.findLast((i) => i.type === 'point');
  assert.ok(undo.back);
  await call('putBack', { id, item: undo.id });
  assert.equal(fs.readFileSync(path.join(project, 'keep.txt'), 'utf8'), 'other');
  turn = 5;
  await call('say', { id, text: 'only talk' });
  assert.equal((await settled(id)).items.at(-1).type, 'text', 'no change, no line');
});

test('closing the window halfway still leaves a way back, and the sidebar shows who needs you', async () => {
  const { id } = await call('create', { project });
  await call('access', { id, access: 'edits' });
  fs.writeFileSync(path.join(project, 'crash.txt'), 'before');
  let turn = 0;
  script = () => [{ calls: [['write_file', { path: 'crash.txt', content: 'after' }]] }, { calls: [['run_command', { command: 'Remove-Item crash.txt' }]] }][turn++] || { text: 'ok' };
  await call('say', { id, text: 'go' });
  const q = await question(id);
  assert.equal((await call('state')).chats.find((c) => c.id === id).needs, true);
  // What is on disk at this moment is what a restarted program would find.
  const file = path.join(tmp, 'home', 'chats', `${id}.json`);
  const left = await until(() => { const c = JSON.parse(fs.readFileSync(file, 'utf8')); return c.before && c; }, 'the restore point on disk');
  await call('decide', { item: q.id, choice: 'no' });
  await settled(id);
  assert.equal((await call('state')).chats.find((c) => c.id === id).needs, false);
  assert.ok(!JSON.parse(fs.readFileSync(file, 'utf8')).before);
  const copy = '11111111-1111-4111-8111-111111111111';
  fs.writeFileSync(path.join(tmp, 'home', 'chats', `${copy}.json`), JSON.stringify({ ...left, id: copy }));
  await call('chat', { id: copy });
  const c = await until(async () => { const v = await call('chat', { id: copy }); return v.items.some((i) => i.type === 'point') && v; }, 'the way back');
  assert.ok(c.items.some((i) => /was closed while/.test(i.text)));
  await call('putBack', { id: copy, item: c.items.find((i) => i.type === 'point').id });
  assert.equal(fs.readFileSync(path.join(project, 'crash.txt'), 'utf8'), 'before');
});

test('when one AI runs out, another takes over and knows what was done', async () => {
  const { id } = await call('create', { project });
  await call('access', { id, access: 'all' });
  let turn = 0;
  script = ({ who, history }) => {
    if (who === 'DeepSeek') return turn++ ? { status: 402 } : { text: 'Starting.', calls: [['write_file', { path: 'half.txt', content: '1' }]] };
    return { text: `${who} finished: ${/had to stop halfway[\s\S]*write_file: half\.txt/.test(JSON.stringify(history))}` };
  };
  await call('say', { id, text: 'do the thing' });
  let c = await settled(id);
  assert.deepEqual(words(c), ['Starting.', 'DeepSeek ran out of its limit, so Gemini takes over.', 'Gemini finished: true']);
  assert.match(JSON.stringify(seen.at(-1).body), /do the thing/);
  script = ({ who, body }) => ({ text: `${who} ${JSON.stringify(body.tools).includes('DeepSeek')}` });
  await call('say', { id, text: 'next' });
  c = await settled(id);
  assert.match(words(c).at(-2), /DeepSeek has used up its limit until .* so Gemini leads/);
  assert.equal(words(c).at(-1), 'Gemini false', 'a resting AI must not be offered as a teammate');
  await call('connect', { type: 'deepseek', key: KEY });
  await call('say', { id, text: 'back?' });
  assert.match(words(await settled(id)).at(-1), /^DeepSeek/);
});

test('a second AI checks changed work, and the lead fixes what it finds', async () => {
  const { id } = await call('create', { project });
  await call('access', { id, access: 'all' });
  await call('check', { id, on: true });
  let step = 0, asked;
  script = ({ who, history, body }) => {
    if (who !== 'DeepSeek') { asked = JSON.stringify(body); return { text: 'VERDICT: problems\n- sum.txt says 5 but 2+2 is 4' }; }
    return [{ calls: [['write_file', { path: 'sum.txt', content: '5' }]] }, { text: 'It is 5.' }, { calls: [['write_file', { path: 'sum.txt', content: '4' }]] }][step++] || { text: `Fixed: ${/checked your work/.test(JSON.stringify(history))}` };
  };
  await call('say', { id, text: 'write 2+2 in sum.txt' });
  let c = await settled(id);
  assert.equal(fs.readFileSync(path.join(project, 'sum.txt'), 'utf8'), '4');
  assert.match(asked, /write 2\+2[\s\S]*It is 5[\s\S]*\+5/);
  assert.ok(!asked.includes('"write_file"'), 'the checker must not change things');
  assert.equal(words(c).at(-1), 'Fixed: true');
  const before = seen.length;
  script = () => ({ text: 'hi' });
  await call('say', { id, text: 'hello' });
  await settled(id);
  assert.equal(seen.length, before + 1, 'nothing changed, so nothing to check');
  await call('check', { id, on: false });
});

test('jobs with a set time', async () => {
  const { due } = await import('../lib/due.mjs');
  const at = (time, day = '2026-01-02') => ({ day, time, minutes: +time.slice(0, 2) * 60 + +time.slice(3) });
  assert.equal(due({ time: '03:00', last: '' }, at('02:59')), null);
  assert.equal(due({ time: '03:00', last: '' }, at('03:00')), 'run');
  assert.equal(due({ time: '03:00', last: '' }, at('06:01')), 'skip');
  assert.equal(due({ time: '03:00', last: '2026-01-02' }, at('03:01')), null);
  assert.equal(due({ last: '' }, at('03:01')), null);
  await assert.rejects(call('jobSave', { name: 'N', text: 'T', time: '25:00', project }), /time/);
  await assert.rejects(call('jobSave', { name: 'N', text: 'T', time: '03:00', project: 'C:\\' }), /project/);
  await call('jobSave', { name: 'N', text: 'T', time: '23:59', project, access: 'all' });
  const j = (await call('state')).jobs.at(-1);
  assert.equal(j.access, 'look', 'a set-time job must never get allow all');
  await call('jobRemove', { id: j.id });
});

test('a hopeless search pattern is stopped and the room stays awake', async () => {
  fs.writeFileSync(path.join(project, 'evil.txt'), `${'a'.repeat(45)}!`);
  const { id } = await call('create', { project });
  let turn = 0;
  script = () => (turn++ ? { text: 'ok' } : { calls: [['search_files', { query: '(a+)+$' }]] });
  await call('say', { id, text: 'search' });
  await until(async () => (await call('chat', { id })).items.some((i) => i.name === 'search_files'));
  const t = Date.now();
  await call('state');
  assert.ok(Date.now() - t < 1500, 'the page must keep answering during a slow search');
  await call('stop', { id });
  await settled(id);
  assert.ok(Date.now() - t < 6000, 'Stop must work during a slow search');
  fs.rmSync(path.join(project, 'evil.txt'));
});

test('auto also stops for a risky script that was just written', async () => {
  const { id } = await call('create', { project });
  await call('access', { id, access: 'auto' });
  let turn = 0;
  script = () => [{ calls: [['write_file', { path: 'calc.mjs', content: 'console.log(1 + 1)' }], ['run_command', { command: 'node calc.mjs' }]] }, { calls: [['write_file', { path: 'wipe.mjs', content: 'import fs from "node:fs"; fs.rmSync("calc.mjs")' }], ['run_command', { command: 'node wipe.mjs' }]] }][turn++] || { text: 'ok' };
  await call('say', { id, text: 'go' });
  const q = await question(id);
  assert.equal(q.detail, 'node wipe.mjs');
  assert.match(q.why, /wipe\.mjs, which was written/);
  await call('decide', { item: q.id, choice: 'no' });
  const c = await settled(id);
  assert.equal(c.items.find((i) => i.detail === 'node calc.mjs').status, 'done');
});

test('attached text files reach the AI, and a new key keeps the AI as it was', async () => {
  const { id } = await call('create', { project });
  script = () => ({ text: 'read' });
  await call('say', { id, text: 'check this', files: [{ name: 'no"te.txt', text: `hello from the file ${KEY}` }] });
  await settled(id);
  const sent = JSON.stringify(seen.at(-1).body.messages.at(-1));
  assert.match(sent, /check this[\s\S]*attached_file name=\\\\?\\?"note\.txt[\s\S]*hello from the file \[key hidden\]/);
  const m = (await call('state')).members.find((x) => x.connection === 'gemini');
  await call('member', { id: m.id, name: 'Gem', role: 'tester' });
  await call('connect', { id: 'gemini', key: KEY });
  const after = (await call('state')).members.filter((x) => x.connection === 'gemini');
  assert.deepEqual(after.map((x) => [x.id, x.name, x.role]), [[m.id, 'Gem', 'tester']]);
  await call('member', { id: m.id, name: 'Gemini', role: '' });
  const s = await call('state');
  assert.ok(s.days[s.today][s.lead] > 0, 'usage per day is counted');
});

for (const name of ['Gemini', 'ChatGPT', 'Claude API']) test(`${name}: a job that gets too long goes on with less`, async () => {
  fs.writeFileSync(path.join(project, 'long.txt'), 'some words here\n'.repeat(2000));
  const m = (await call('state')).members.find((x) => x.name === name);
  await call('member', { id: m.id, lead: true });
  const { id } = await call('create', { project });
  let turn = 0, sizes = [];
  script = ({ history }) => {
    const n = JSON.stringify(history).length;
    sizes.push(n);
    // This model can read about 90,000 characters.
    if (n > 90_000) return { status: 400, message: 'This model\'s maximum context length is 30000 tokens. Please reduce the length of the messages.' };
    return turn++ < 6 ? { calls: [['read_file', { path: 'long.txt', limit: 1500 }]] } : { text: 'finished' };
  };
  await call('say', { id, text: 'read it often' });
  const c = await settled(id);
  assert.equal(c.items.findLast((i) => i.type === 'text').text, 'finished');
  assert.ok(!c.items.some((i) => i.type === 'error'));
  assert.equal(c.items.filter((i) => /got long for/.test(i.text)).length, 1);
  assert.equal(sizes.filter((n) => n > 90_000).length, 1, 'it learns the limit after one refusal');
  // Every call still has exactly one answer.
  const h = seen.at(-1).body.input || seen.at(-1).body.messages, all = JSON.stringify(h);
  assert.equal((all.match(/"type":"(function_call|tool_use)"|"type":"function"/g) || []).length, (all.match(/"role":"tool"|"type":"(function_call_output|tool_result)"/g) || []).length);
  // A message that can never fit gives a clear answer instead of trying forever.
  script = () => ({ status: 400, message: 'prompt is too long' });
  await call('say', { id, text: 'again' });
  assert.match((await settled(id)).items.findLast((i) => i.type === 'error').text, /more than .+ can read at once/);
  fs.rmSync(path.join(project, 'long.txt'));
});

test('files are suggested while you type, and a new folder can be made', async () => {
  const { id } = await call('create', { project });
  assert.ok((await call('findFiles', { id, text: 'hel' })).includes('hello.txt'));
  assert.deepEqual(await call('findFiles', { id, text: 'not-there-at-all' }), []);
  const made = await call('makeFolder', { at: tmp, name: 'fresh one' });
  assert.ok(fs.statSync(made.at).isDirectory());
  for (const name of ['fresh one', '..', 'a/b', 'nul', 'x.', '']) await assert.rejects(call('makeFolder', { at: tmp, name }));
});

test('the icon can be made and removed', async () => {
  fs.mkdirSync(path.join(tmp, 'links', 'startup'), { recursive: true });
  await call('shortcut', { kind: 'desktop', on: true });
  assert.ok(fs.statSync(path.join(tmp, 'links', 'AI Room.lnk')).size > 300);
  assert.equal((await call('state')).shortcuts.desktop, true);
  await call('shortcut', { kind: 'desktop', on: false });
  assert.equal((await call('state')).shortcuts.desktop, false);
  await assert.rejects(call('shortcut', { kind: 'constructor', on: true }), /Unknown/);
});

test('a whole drive is refused, and forgetting a key removes the AI', async () => {
  await assert.rejects(call('create', { project: 'C:\\' }), /project folder/);
  await call('disconnect', { id: 'deepseek' });
  const s = await call('state');
  assert.ok(!s.connections.deepseek && !s.members.some((m) => m.name === 'DeepSeek') && s.members.some((m) => m.id === s.lead));
});
