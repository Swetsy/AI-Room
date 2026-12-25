// Runs Codex through the ChatGPT sign-in already on this PC, so it uses that
// subscription and needs no API key. Its own shell is off and its sandbox stays
// read-only. Changes go through the shared tools, where you approve them.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { childEnv } from './tools.mjs';
import { openLink } from './claude.mjs';
import { ApiError } from './providers.mjs';
import { find } from './pictures.mjs';

export function findCodex() {
  if (process.env.AI_ROOM_TEST_CODEX) return process.env.AI_ROOM_TEST_CODEX;
  // The Codex app updates itself into a new folder each time, so take the newest.
  const bin = path.join(process.env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin');
  let dirs = [];
  try { dirs = fs.readdirSync(bin).map((d) => path.join(bin, d, 'codex.exe')); } catch { /* not installed */ }
  return dirs.filter((f) => fs.existsSync(f)).map((f) => ({ f, t: fs.statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]?.f || null;
}
export function codexSignedIn() {
  return new Promise((done) => {
    const p = spawn(findCodex(), ['login', 'status'], { windowsHide: true, env: childEnv() });
    let out = '';
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
    p.on('error', () => done(false));
    p.on('close', () => done(/logged in using chatgpt/i.test(out)));
  });
}

/** Images Codex made in one of its chats, oldest first. It keeps them in a folder per chat. */
function madeIn(session) {
  if (!/^[\w-]{8,64}$/.test(session || '')) return [];
  const dir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'generated_images', session);
  try { return fs.readdirSync(dir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).map((f) => ({ file: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => a.t - b.t).map((x) => x.file); } catch { return []; }
}

export function runCodex({ made, port, member, system, prompt, pictures, saved, tools, project, signal, exec, onText, onThink, onUsage }) {
  const exe = findCodex();
  if (!exe) throw new ApiError('Codex is not installed on this PC.', 0);
  const link = openLink(tools, exec);
  const set = (k, v) => ['-c', `${k}=${JSON.stringify(v)}`];
  const args = ['exec', '--json', '--ignore-user-config', '--skip-git-repo-check', '--color', 'never', '-s', 'read-only', '-C', project, '-m', member.model,
    ...['shell_tool', 'apps', 'multi_agent', 'hooks', 'browser_use', 'computer_use', 'goals', ...(made ? [] : ['image_generation'])].flatMap((f) => ['--disable', f]),
    ...set('approval_policy', 'never'), ...set('web_search', 'disabled'), ...set('agents.enabled', false), ...set('project_doc_max_bytes', 0),
    ...set('mcp_servers.room.url', `http://127.0.0.1:${port}/mcp/`), ...set('mcp_servers.room.bearer_token_env_var', 'ROOM_LINK'), ...set('mcp_servers.room.required', true),
    // The page itself asks you, so Codex should not refuse these calls on its own.
    ...set('mcp_servers.room.default_tools_approval_mode', 'approve'), ...set('mcp_servers.room.tool_timeout_sec', 21600)];
  if (member.effort) args.push(...set('model_reasoning_effort', member.effort));
  const shown = (pictures || []).map(find).filter(Boolean).flatMap((p) => ['-i', p.file]);
  if (saved?.session) args.push('resume', ...shown, '--', saved.session, '-');
  else args.push(...shown, '--', '-');
  // The briefing is sent once, and again only when the team or rules change.
  const brief = createHash('sha256').update(system).digest('hex');
  const input = saved?.session && saved.brief === brief ? prompt : `<room_briefing>\n${system}\nUse the "room" tools for all file work and commands.\n</room_briefing>\n\n${prompt}`;
  return new Promise((done, fail) => {
    const p = spawn(...(exe.endsWith('.mjs') ? [process.execPath, [exe, ...args]] : [exe, args]), { cwd: project, windowsHide: true, env: { ...childEnv(), ROOM_LINK: link.token }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '', errors = '', session = saved?.session || null, text = '', problem = '', finished = false, total = saved?.total || {};
    const old = new Set(madeIn(session));
    if (made) made.list = () => madeIn(session).filter((f) => !old.has(f));
    const stop = () => spawn('taskkill.exe', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    signal.addEventListener('abort', stop, { once: true });
    p.stderr.setEncoding('utf8').on('data', (d) => (errors = (errors + d).slice(-1500)));
    p.stdout.setEncoding('utf8').on('data', (d) => {
      buffer += d;
      let n;
      while ((n = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, n); buffer = buffer.slice(n + 1);
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'thread.started') session = e.thread_id;
        if (e.type === 'item.completed' && e.item.type === 'reasoning') onThink(`${e.item.text || ''}\n`);
        if (e.type === 'item.completed' && e.item.type === 'agent_message') { text = e.item.text || ''; onText(text); }
        if (e.type === 'turn.failed') problem = e.error?.message || 'the turn failed';
        if (e.type === 'error') problem ||= e.message || '';
        if (e.type === 'turn.completed') {
          finished = true;
          // Codex reports the whole chat so far, so count only what is new.
          const u = e.usage || {}, before = total;
          total = { in: u.input_tokens || 0, out: u.output_tokens || 0, cached: u.cached_input_tokens || 0 };
          onUsage(Object.fromEntries(Object.entries(total).map(([k, v]) => [k, Math.max(0, v - (before[k] || 0))])));
        }
      }
    });
    p.on('error', (e) => { link.close(); fail(e); });
    p.on('close', () => {
      signal.removeEventListener('abort', stop); link.close();
      const keep = session ? { session, brief, total } : null;
      if (signal.aborted) return fail(Object.assign(signal.reason, { keep }));
      if (!finished) return fail(Object.assign(new ApiError(`Codex stopped: ${problem || errors.trim() || 'no answer'}`, 0), { keep }));
      done({ text, keep });
    });
    p.stdin.on('error', () => {}).end(input);
  });
}
