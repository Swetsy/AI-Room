// Restore points. Before a job changes anything, the project's files are saved
// in a separate, hidden Git store in your profile. The project's own Git is
// never touched, and it also works for projects without Git.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { home } from './store.mjs';
import { childEnv, isSecret } from './tools.mjs';

const root = path.join(home, 'restore');
const lines = new Map(); // one job at a time per project
const keepLast = 60;

const folder = (project) => path.join(root, createHash('sha256').update(project.toLowerCase()).digest('hex').slice(0, 24));
function git(project, args, { input, limit = 90_000 } = {}) {
  const dir = folder(project);
  const env = { ...childEnv(), GIT_DIR: dir, GIT_WORK_TREE: project, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty'), GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'AI Room', GIT_AUTHOR_EMAIL: 'room@localhost', GIT_COMMITTER_NAME: 'AI Room', GIT_COMMITTER_EMAIL: 'room@localhost' };
  for (const k of ['GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[k];
  return new Promise((ok, no) => {
    const p = spawn('git', args, { cwd: project, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '', late = false;
    const timer = setTimeout(() => { late = true; p.kill(); }, limit);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.setEncoding('utf8').on('data', (d) => (err = (err + d).slice(-500)));
    p.on('error', (e) => { clearTimeout(timer); no(new Error(e.code === 'ENOENT' ? 'Git is not installed. Get it from https://git-scm.com to have restore points.' : e.message)); });
    p.on('close', (c) => { clearTimeout(timer); if (c === 0) ok(Buffer.concat(out).toString('utf8')); else no(new Error(late ? 'This project is too large to save quickly.' : `Git could not save the files. ${err.trim().split('\n').at(-1) || ''}`.trim())); });
    p.stdin.on('error', () => {}).end(input ?? '');
  });
}
function inLine(project, work) {
  const next = (lines.get(project) || Promise.resolve()).catch(() => {}).then(work);
  lines.set(project, next);
  return next;
}
async function prepare(project) {
  fs.mkdirSync(root, { recursive: true });
  const empty = path.join(root, 'empty');
  if (!fs.existsSync(empty)) fs.writeFileSync(empty, '');
  const dir = folder(project);
  if (fs.existsSync(path.join(dir, 'ready'))) { fs.rmSync(path.join(dir, 'index.lock'), { force: true }); return; }
  fs.rmSync(dir, { recursive: true, force: true });
  await git(project, ['init', '-q']);
  for (const [k, v] of [['core.autocrlf', 'false'], ['core.longpaths', 'true'], ['core.fileMode', 'false'], ['core.quotepath', 'false'], ['gc.auto', '0'], ['core.looseCompression', '1'], ['core.bare', 'false']]) await git(project, ['config', k, v]);
  fs.mkdirSync(path.join(dir, 'info'), { recursive: true });
  // Files must come back byte for byte, so nothing may translate them.
  fs.writeFileSync(path.join(dir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n');
  fs.writeFileSync(path.join(dir, 'info', 'exclude'), ['node_modules/', '.venv/', 'venv/', '__pycache__/', '.git/', 'Library/', 'Temp/', '.next/', '.cache/', '*.tmp', '*.lock.tmp'].join('\n'));
  fs.writeFileSync(path.join(dir, 'ready'), project);
}
// Videos and other big files would make every first save slow, so they stay out.
export const largest = 2_000_000;
async function skipLarge(project) {
  const fresh = (await git(project, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean);
  const large = fresh.filter((f) => (fs.statSync(path.join(project, f), { throwIfNoEntry: false })?.size || 0) > largest);
  if (large.length) fs.appendFileSync(path.join(folder(project), 'info', 'exclude'), `\n${large.map((f) => `/${f.replace(/[\*?[\]!# ]/g, '\$&')}`).join('\n')}\n`);
}
async function snapshot(project) {
  await prepare(project);
  await skipLarge(project);
  await git(project, ['add', '-A', '--ignore-errors', '.']).catch((e) => { if (/not installed|too large/.test(e.message)) throw e; }); // a file in use must not stop the rest
  const tree = (await git(project, ['write-tree'])).trim();
  const commit = (await git(project, ['commit-tree', tree, '-m', 'point'])).trim();
  await git(project, ['update-ref', `refs/points/${Date.now()}`, commit]);
  return tree;
}
/** Saves the files as they are now and returns the id of that state. */
const hopeless = new Map(); // projects that cannot be saved, so later jobs don't wait for nothing
export const save = (project) => inLine(project, async () => {
  if (hopeless.has(project)) throw new Error(hopeless.get(project));
  const tree = await snapshot(project).catch((e) => { if (/not installed|too large/.test(e.message)) hopeless.set(project, e.message); throw e; });
  const refs = (await git(project, ['for-each-ref', '--format=%(refname)', 'refs/points'])).trim().split('\n');
  if (refs.length > keepLast + 20) {
    await git(project, ['update-ref', '--stdin'], { input: refs.slice(0, refs.length - keepLast).map((r) => `delete ${r}\n`).join('') });
    await git(project, ['gc', '--prune=now', '--quiet'], { limit: 300_000 }).catch(() => {});
  }
  return tree;
});
const okTree = (t) => { if (!/^[0-9a-f]{40,64}$/.test(String(t))) throw new Error('That restore point is not valid.'); return t; };
export async function compare(project, a, b) {
  const [num, kinds] = await Promise.all([git(project, ['diff', '--numstat', '-z', '--no-renames', okTree(a), okTree(b)]), git(project, ['diff', '--name-status', '-z', '--no-renames', a, b])]);
  const kind = new Map(), k = kinds.split('\0');
  for (let i = 0; i + 1 < k.length; i += 2) kind.set(k[i + 1], { A: 'new', D: 'deleted' }[k[i][0]] || 'changed');
  return num.split('\0').filter(Boolean).map((l) => { const [added, removed, ...name] = l.split('\t'), file = name.join('\t'); return { path: file, kind: kind.get(file) || 'changed', added: Number(added) || 0, removed: Number(removed) || 0 }; });
}
/** The differences as text for another AI. Files that look like keys are left out. */
export async function patch(project, a, b, max = 40_000) {
  const files = (await compare(project, a, b)).filter((f) => !isSecret(f.path)).slice(0, 80).map((f) => f.path);
  if (!files.length) return '';
  const text = await git(project, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', a, b, '--', ...files.map((f) => `:(literal)${f}`)]);
  return text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} more characters. Read the files for the rest.]` : text;
}
const gone = (e) => { throw /bad object|not a tree|unable to read|Not a valid/i.test(e.message) ? new Error('That restore point is too old and was cleaned up.') : e; };
/** What would change if the files went back now. */
export const preview = (project, tree) => inLine(project, async () => compare(project, await snapshot(project), okTree(tree)).catch(gone));
/** Puts the files back. The state from just before is saved too, so this can be undone. */
export const back = (project, tree) => inLine(project, async () => {
  const now = await snapshot(project), files = await compare(project, now, okTree(tree)).catch(gone);
  if (files.length) await git(project, ['read-tree', '--reset', '-u', tree]);
  return { now, files };
});
