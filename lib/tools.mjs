// What the AIs can do on this PC. Everything stays inside the chosen folder,
// and anything that changes something goes through an approval first.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Worker, isMainThread } from 'node:worker_threads';
import { redact } from './store.mjs';

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'integer', description });
const tool = (name, description, properties, required, kind) => ({ name, description, kind, schema: { type: 'object', properties, required, additionalProperties: false } });
export const toolset = [
  tool('list_files', 'List files in the project. Returns paths relative to the project folder, newest first when a pattern is given.', { path: str('Folder to list, relative to the project. Use "." for the top.'), pattern: str('Optional glob such as **/*.ts. Without it, only direct children are listed.') }, ['path'], 'read'),
  tool('search_files', 'Search file contents with a JavaScript regular expression. Returns path:line: text.', { query: str('Regular expression'), path: str('Folder or file to search. Defaults to the whole project.'), pattern: str('Optional glob to limit files, such as **/*.js') }, ['query'], 'read'),
  tool('read_file', 'Read a text file with line numbers, or look at a picture file. Read a file before editing it.', { path: str('File path'), offset: num('First line, starting at 1'), limit: num('How many lines, up to 2000') }, ['path'], 'read'),
  tool('read_web', 'Read a public web page as text. Use it to check current documentation instead of relying on memory. Many documentation sites list their pages in /llms.txt; for Roblox that is https://create.roblox.com/docs/llms.txt.', { url: str('Full address'), from: num('Character to continue from on a long page') }, ['url'], 'web'),
  tool('edit_file', 'Replace exact text in a file. old_text must match the file exactly, without line numbers, and appear once unless replace_all is true.', { path: str('File path'), old_text: str('Exact text to replace'), new_text: str('Replacement'), replace_all: { type: 'boolean', description: 'Replace every occurrence' } }, ['path', 'old_text', 'new_text'], 'edit'),
  tool('write_file', 'Create a file, or replace a whole file. Prefer edit_file for changes to an existing file.', { path: str('File path'), content: str('The complete file content') }, ['path', 'content'], 'edit'),
  tool('run_command', 'Run a Windows PowerShell 5.1 command in the project folder. No && or ||. It cannot answer prompts, and it is stopped at the time limit, so do not start servers that never exit.', { command: str('The command'), timeout_seconds: num('Time limit, default 120, up to 1200') }, ['command'], 'run'),
];
export const askTool = (names) => tool('ask_teammate', 'Give a teammate a job and get their answer back. They start fresh and cannot see this conversation, so include the goal, relevant file paths, limits and what to report. Call it several times in one step to have teammates work at the same time. Give each one separate files if they will edit.',
  { name: { type: 'string', enum: names, description: 'Which teammate' }, task: str('The complete assignment'), show_pictures: { type: 'boolean', description: 'Also show them the pictures the person just sent' } }, ['name', 'task'], 'team');

export const pictureTool = tool('save_picture', 'Save an image you made with your own image tool into the project. Without number it takes the newest one from this job.',
  { path: str('Where to save it, ending in .png, .jpg or .webp like the image itself'), number: num('Which image of this job, 1 is the first') }, ['path'], 'picture');

export const planTool = tool('update_plan', 'Show the person a short checklist of your work. Send the whole list each time. Use it for jobs with three or more steps, and keep exactly one step on doing while you work.',
  { steps: { type: 'array', items: { type: 'object', properties: { text: str('A few words'), state: { type: 'string', enum: ['todo', 'doing', 'done'] } }, required: ['text', 'state'] } } }, ['steps'], 'plan');

const skip = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', '.next', '.venv', 'venv', '__pycache__', '.cache', 'Library', 'graphify-out']);
const secret = /(^|[\\/])(\.env($|\.)|\.secret([\\/]|$)|\.ssh([\\/]|$)|id_(rsa|ed25519|ecdsa)|.*\.(pem|pfx|p12|key|keystore|jks)$|auth\.json$|credentials(\.|$)|secrets?(\.|[\\/]|$)|\.npmrc$|\.netrc$|\.git-credentials$)/i;
const guarded = /(^|[\\/])(\.git|\.claude|\.codex|\.vscode|\.idea|\.husky|\.github)([\\/]|$)/i;
export const isSecret = (rel) => secret.test(rel);
export const isGuarded = (rel) => guarded.test(rel);

/** Turns a path from an AI into a real path, and refuses anything outside the project. */
export function locate(project, given) {
  if (typeof given !== 'string' || given.includes('\0')) throw new Error('Give a file path.');
  const root = fs.realpathSync.native(project);
  const full = path.resolve(root, given);
  // Windows treats "file:stream" and names ending in a dot or space specially.
  const tail = full.slice(path.parse(full).root.length);
  if (/:/.test(tail) || /[. ]([\\/]|$)/.test(tail)) throw new Error('That path is not allowed.');
  // Follow links on the part that already exists, so a link cannot lead outside.
  let base = full; const rest = [];
  while (!fs.existsSync(base)) { rest.unshift(path.basename(base)); const up = path.dirname(base); if (up === base) break; base = up; }
  const real = path.join(fs.realpathSync.native(base), ...rest);
  const rel = path.relative(root, real);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('That path is outside the project folder.');
  return { full: real, rel: rel.replaceAll('\\', '/') || '.' };
}

function glob(pattern) {
  let r = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') { i++; if (pattern[i + 1] === '/') { i++; r += '(?:.*/)?'; } else r += '.*'; }
    else if (c === '*') r += '[^/]*';
    else if (c === '?') r += '[^/]';
    else if (c === '{') r += '(?:'; else if (c === '}') r += ')'; else if (c === ',') r += '|';
    else r += c.replace(/[.+^$()|[\]\\]/, '\\$&');
  }
  return new RegExp(`^${r}$`, 'i');
}
async function* walk(root, dir, budget = { n: 0 }) {
  let list; try { list = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of list) {
    if (budget.n++ > 60_000) return;
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) { if (!skip.has(e.name)) yield* walk(root, full, budget); }
    else yield { full, rel: path.relative(root, full).replaceAll('\\', '/') };
  }
}
export const clip = (s, max = 30_000) => (s.length <= max ? s : `${s.slice(0, max * 0.6)}\n\n[... ${s.length - max} characters left out ...]\n\n${s.slice(-max * 0.4)}`);
function readText(full) {
  const st = fs.statSync(full);
  if (st.isDirectory()) throw new Error('That is a folder. Use list_files.');
  if (st.size > 5_000_000) throw new Error('That file is over 5 MB.');
  const b = fs.readFileSync(full);
  if (b.subarray(0, 8000).includes(0)) throw new Error('That is not a text file.');
  return b.toString('utf8');
}

function lookAside(name, args, project, signal) {
  return new Promise((ok, no) => {
    const w = new Worker(new URL('./finder.mjs', import.meta.url), { workerData: { name, args, project } });
    const end = (f, v) => { clearTimeout(timer); signal?.removeEventListener('abort', stop); w.terminate(); f(v); };
    const stop = () => end(no, signal.reason);
    const timer = setTimeout(() => end(no, new Error('The search took too long. Use a simpler pattern or a smaller folder.')), 25_000);
    signal?.addEventListener('abort', stop, { once: true });
    w.on('message', (m) => (m.error ? end(no, new Error(m.error)) : end(ok, m.text)));
    w.on('error', (e) => end(no, e));
  });
}
/** Files whose path contains the typed text, newest first. For suggestions while you type. */
export async function suggest(project, typed) {
  const q = String(typed || '').replaceAll('\\', '/').replace(/[*?{},]/g, '').slice(0, 100);
  const text = await look('list_files', { path: '.', pattern: `**/*${q}*` }, project);
  return /^No files match/.test(text) ? [] : text.split('\n').filter((l) => !l.startsWith('[')).sort((x, y) => path.posix.basename(y).toLowerCase().startsWith(q.toLowerCase()) - path.posix.basename(x).toLowerCase().startsWith(q.toLowerCase())).slice(0, 8);
}
export async function look(name, a, project, signal) {
  if (isMainThread && (name === 'search_files' || a.pattern)) return lookAside(name, { ...a }, project, signal);
  if (name === 'read_file') {
    const { full } = locate(project, a.path);
    const lines = readText(full).split(/\r?\n/);
    const from = Math.max(1, a.offset || 1), many = Math.min(2000, a.limit || 2000);
    const part = lines.slice(from - 1, from - 1 + many).map((l, i) => `${from + i}\t${l.slice(0, 2000)}`).join('\n');
    const left = lines.length - (from - 1 + many);
    return clip(part, 120_000) + (left > 0 ? `\n[${left} more lines. Continue with offset ${from + many}.]` : '');
  }
  if (name === 'list_files') {
    const { full, rel } = locate(project, a.path || '.');
    if (!a.pattern) {
      const list = (await fs.promises.readdir(full, { withFileTypes: true })).sort((x, y) => y.isDirectory() - x.isDirectory() || x.name.localeCompare(y.name));
      return list.slice(0, 500).map((e) => e.name + (e.isDirectory() ? '/' : '')).join('\n') + (list.length > 500 ? `\n[${list.length - 500} more]` : '') || '(empty folder)';
    }
    const re = glob(a.pattern), root = locate(project, '.').full, hits = [];
    for await (const f of walk(root, full)) { signal?.throwIfAborted(); if (re.test(f.rel) || re.test(path.relative(full, f.full).replaceAll('\\', '/'))) hits.push(f); if (hits.length >= 3000) break; }
    const dated = hits.map((f) => ({ rel: f.rel, t: fs.statSync(f.full, { throwIfNoEntry: false })?.mtimeMs || 0 })).sort((x, y) => y.t - x.t);
    return dated.slice(0, 400).map((f) => f.rel).join('\n') + (dated.length > 400 ? `\n[${dated.length - 400} more. Use a narrower pattern.]` : '') || `No files match in ${rel}.`;
  }
  // search_files. A pattern from an AI could be slow by accident, so lines and time are capped.
  let re; try { re = new RegExp(a.query, 'i'); } catch (e) { throw new Error(`Bad search pattern: ${e.message}`); }
  const { full } = locate(project, a.path || '.'), root = locate(project, '.').full;
  const only = a.pattern ? glob(a.pattern) : null, hits = [], stop = Date.now() + 20_000;
  const files = fs.statSync(full).isFile() ? [{ full, rel: path.relative(root, full).replaceAll('\\', '/') }] : walk(root, full);
  for await (const f of files) {
    signal?.throwIfAborted();
    if (Date.now() > stop) { hits.push('[Stopped after 20 seconds. Search a smaller folder.]'); break; }
    if (isSecret(f.rel) || (only && !only.test(f.rel))) continue;
    let text; try { if (fs.statSync(f.full).size > 1_500_000) continue; text = readText(f.full); } catch { continue; }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && hits.length < 200; i++) if (re.test(lines[i].slice(0, 1000))) hits.push(`${f.rel}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
    if (hits.length >= 200) { hits.push('[More than 200 matches. Narrow the search.]'); break; }
  }
  return hits.join('\n') || 'No matches.';
}

/** Works out an edit without touching the disk, so it can be shown first. */
export function planEdit(name, a, project) {
  const { full, rel } = locate(project, a.path);
  const before = fs.existsSync(full) ? readText(full) : null;
  let after;
  if (name === 'write_file') {
    if (typeof a.content !== 'string') throw new Error('content is missing.');
    after = a.content;
  } else {
    if (before === null) throw new Error('That file does not exist. Use write_file to create it.');
    if (typeof a.old_text !== 'string' || !a.old_text || typeof a.new_text !== 'string') throw new Error('old_text and new_text are both needed.');
    const crlf = before.includes('\r\n');
    const fit = (s) => (crlf ? s.replace(/\r?\n/g, '\r\n') : s);
    const from = fit(a.old_text), to = fit(a.new_text), count = before.split(from).length - 1;
    if (!count) throw new Error('old_text was not found. Read the file again and copy it exactly.');
    if (count > 1 && !a.replace_all) throw new Error(`old_text appears ${count} times. Add more surrounding lines, or set replace_all.`);
    after = before.split(from).join(to);
  }
  if (after === before) throw new Error('That changes nothing.');
  return { full, rel, before, after, diff: diff(before ?? '', after) };
}
export function applyEdit(plan) {
  const now = fs.existsSync(plan.full) ? fs.readFileSync(plan.full, 'utf8') : null;
  if (now !== plan.before) throw new Error('The file changed in the meantime. Read it again and redo the edit.');
  fs.mkdirSync(path.dirname(plan.full), { recursive: true });
  fs.writeFileSync(plan.full, plan.after);
}
export function undoEdit(undo, project) {
  const { full } = locate(project, undo.path);
  const now = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
  if (now !== undo.after) throw new Error('This file was changed again later, so it cannot be undone automatically.');
  if (undo.before === null) fs.rmSync(full); else fs.writeFileSync(full, undo.before);
}

export function diff(a, b) {
  const x = a === '' ? [] : a.split(/\r?\n/), y = b === '' ? [] : b.split(/\r?\n/);
  // The newline at the very end is not a line of its own.
  if ((!x.length || x.at(-1) === '') && (!y.length || y.at(-1) === '')) { x.pop(); y.pop(); }
  let s = 0, ex = x.length, ey = y.length;
  while (s < ex && s < ey && x[s] === y[s]) s++;
  while (ex > s && ey > s && x[ex - 1] === y[ey - 1]) { ex--; ey--; }
  const p = x.slice(s, ex), q = y.slice(s, ey), rows = [];
  if (p.length * q.length > 4_000_000) { p.forEach((l) => rows.push(['-', l])); q.forEach((l) => rows.push(['+', l])); }
  else {
    const w = q.length + 1, t = new Uint32Array((p.length + 1) * w);
    for (let i = p.length - 1; i >= 0; i--) for (let j = q.length - 1; j >= 0; j--) t[i * w + j] = p[i] === q[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    let i = 0, j = 0;
    while (i < p.length || j < q.length) {
      if (i < p.length && j < q.length && p[i] === q[j]) { rows.push([' ', p[i]]); i++; j++; }
      else if (i < p.length && (j >= q.length || t[(i + 1) * w + j] >= t[i * w + j + 1])) rows.push(['-', p[i++]]);
      else rows.push(['+', q[j++]]);
    }
  }
  const added = rows.filter((r) => r[0] === '+').length, removed = rows.filter((r) => r[0] === '-').length;
  const all = [...x.slice(Math.max(0, s - 3), s).map((l) => [' ', l]), ...rows, ...x.slice(ex, ex + 3).map((l) => [' ', l])];
  // Keep three lines around each change and fold the rest.
  const keep = all.map((_, i) => all.slice(Math.max(0, i - 3), i + 4).some((r) => r[0] !== ' '));
  const lines = [];
  all.forEach((r, i) => { if (keep[i]) lines.push([r[0], r[1].slice(0, 400)]); else if (lines.at(-1)?.[0] !== '~') lines.push(['~', '']); });
  return { added, removed, lines: lines.slice(0, 600), more: Math.max(0, lines.length - 600) };
}

const harmless = [/^git status( --short| -s)?$/, /^git diff( --stat| --staged| --cached)?$/, /^git log --oneline( -n? ?\d+)?$/, /^git branch$/];
// What "Auto" still stops for. This catches the usual dangerous commands, not
// every possible one, because a command can hide what it does.
const risks = [
  [/\b(remove-item|ri|rm|del|erase|rd|rmdir|unlink|clear-content|clear-recyclebin|format-volume|diskpart|rimraf)\b|\.delete\(|rmSync|unlinkSync|rmtree/i, 'It can delete things.'],
  [/\bgit\s+(-\S+\s+)*(push|reset|clean|checkout|restore|rebase|stash|filter-branch|gc|config|remote)\b|\bgit\b.*(--force|\s-D\b)/i, 'It can change or throw away work in Git.'],
  [/\b(publish|deploy|release|upload)\b|\b(gh|ssh|scp|sftp|rsync|vercel|netlify|firebase|wrangler|aws|gcloud|az|docker)\s/i, 'It can put something online or reach another computer.'],
  [/\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|start-bitstransfer)\b|https?:\/\/|Net\.WebClient/i, 'It uses the internet.'],
  [/\b(install|npx|uvx|bunx|winget|choco|scoop|pipx?)\b|\b(pnpm|yarn|bun|cargo|uv|dotnet)\s+add\b|\bnpm\s+(i|ci|exec|x)\b/i, 'It can download and run new software.'],
  [/\b(iex|invoke-expression|start-process|saps|cmd|powershell|pwsh|wscript|cscript|mshta|rundll32|regsvr32)\b|encodedcommand|frombase64|add-type|\[(system\.)?reflection/i, 'It starts something else that is hard to check.'],
  [/\b(stop-process|kill|taskkill|spps|stop-computer|restart-computer|shutdown|schtasks|register-scheduledtask|new-service|set-service|sc\.exe|netsh|bcdedit|icacls|takeown|set-acl|set-executionpolicy|setx)\b|\breg(\.exe)?\s|\bHK(LM|CU|CR):?|set-itemproperty/i, 'It changes Windows or running programs.'],
  [/\.(env|ssh|secret|npmrc|netrc|pem|key|pfx)\b|credential|password|token|secret|\$env:|env:/i, 'It may touch keys or passwords.'],
  [/\.\.[\\/]|(^|[\s"'=(,>])([a-z]:[\\/]|\\\\|~[\\/]|\/\w)|\$home|%\w+%/i, 'It reaches outside the project folder.'],
];
export const commandRisk = (command) => risks.find(([r]) => r.test(command))?.[1] || '';
// A script an AI just wrote can do what a command would be stopped for.
const scriptRisks = /child_process|subprocess|os\.system|shutil\.|rmtree|rmSync|\brm\(|unlink|rmdir|os\.remove|Remove-Item|Start-Process|Invoke-(Expression|WebRequest|RestMethod)|\biex\b|https?:\/\/|\bfetch\(|requests\.|urllib|net\.connect|socket|\beval\(|\bexec\(|taskkill|\breg\s+(add|delete)/i;
export function scriptRisk(command, project, written) {
  const words = new Set(command.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u).flatMap((w) => [w, w.replace(/\.[^.]+$/, '')]));
  const all = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?\w|\bnode\s+--test|\bpytest\b|\bmake\b/i.test(command);
  for (const rel of written) {
    const name = path.basename(rel).toLowerCase(), code = /\.(m?js|cjs|m?ts|py|ps1|bat|cmd|sh|rb|php|lua)$/.test(name);
    // package.json decides what "npm run" does.
    if (!(code && (words.has(name) || words.has(name.replace(/\.[^.]+$/, '')))) && !(all && name === 'package.json')) continue;
    let text;
    try { text = readText(locate(project, rel).full); } catch { continue; }
    if (scriptRisks.test(text)) return `It may run ${rel}, which was written in this chat and can delete things, start programs or use the internet.`;
  }
  return '';
}
const toolRisk = /delete|remove|destroy|publish|upload|deploy|purchase|buy|pay|send|submit|permission|open_cloud|save_place|open_place|close_place|create_skill|edit_skill|open_plugin|generate|_to_3d|_to_image|image_to|text_to|retexture|remesh|creative/i;
export const kitRisk = (tool, reads) => (!reads && toolRisk.test(tool) ? 'It can spend credits, go online or be hard to undo.' : '');
export const isHarmless = (command) => harmless.some((r) => r.test(command.trim()));

const killTree = (pid) => spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
export function childEnv() {
  // Commands started by an AI should not inherit keys that happen to be in the environment.
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/(api_?key|token|secret|password|passwd|credential)/i.test(k) && !/^(CLAUDE|ANTHROPIC|AI_ROOM)/i.test(k)) env[k] = v;
  return env;
}
export function run(a, project, signal, onOutput) {
  if (typeof a.command !== 'string' || !a.command.trim()) throw new Error('command is missing.');
  const limit = Math.min(1200, Math.max(1, a.timeout_seconds || 120));
  // Base64 keeps quotes in the command from being reinterpreted on the way in.
  const code = Buffer.from(`$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8\n${a.command}\nif ($global:LASTEXITCODE) { exit $global:LASTEXITCODE } elseif (-not $?) { exit 1 }`, 'utf16le').toString('base64');
  return new Promise((done, fail) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', code], { cwd: project, windowsHide: true, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', shown = 0, late = false;
    const take = (d) => {
      if (out.length < 2_000_000) out += d;
      if (shown < 60_000) { const s = redact(d); shown += s.length; onOutput?.(s); }
    };
    p.stdout.setEncoding('utf8').on('data', take); p.stderr.setEncoding('utf8').on('data', take);
    const stop = () => killTree(p.pid);
    const timer = setTimeout(() => { late = true; stop(); }, limit * 1000);
    signal?.addEventListener('abort', stop, { once: true });
    p.on('error', fail);
    p.on('close', (exit) => {
      clearTimeout(timer); signal?.removeEventListener('abort', stop);
      if (signal?.aborted) return fail(signal.reason);
      const text = clip(redact(out).trimEnd()) || '(no output)';
      done({ exit: late ? 'timeout' : exit, text: late ? `${text}\n[Stopped after ${limit} seconds.]` : `${text}\n[exit code ${exit}]` });
    });
  });
}
