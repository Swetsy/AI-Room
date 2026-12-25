// The parts that make AI Room feel like a program: an icon, starting with
// Windows, staying awake while the AIs work, a log, and opening folders.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { home, redact } from './store.mjs';

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
function powershell(code, vars = {}) {
  return new Promise((ok, no) => {
    // Values travel as environment variables, so no name or folder can turn into code.
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;${code}`], { windowsHide: true, env: { ...process.env, ...vars }, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    p.on('error', no);
    p.on('close', (c) => (c === 0 ? ok(out.trim()) : no(new Error('Windows did not allow that.'))));
  });
}

/* ---------- icon and start with Windows ---------- */
const kinds = { desktop: 'Desktop', startup: 'Startup' };
let places = null;
const state = { desktop: false, startup: false };
async function find() {
  if (process.env.AI_ROOM_SHORTCUTS) places ||= { desktop: process.env.AI_ROOM_SHORTCUTS, startup: path.join(process.env.AI_ROOM_SHORTCUTS, 'startup') };
  places ||= JSON.parse(await powershell("@{desktop=[Environment]::GetFolderPath('Desktop');startup=[Environment]::GetFolderPath('Startup')}|ConvertTo-Json -Compress"));
  for (const k of Object.keys(kinds)) state[k] = fs.existsSync(path.join(places[k], 'AI Room.lnk'));
  return places;
}
export const look = () => find().catch(() => {});
export const shortcuts = () => ({ ...state });
export async function shortcut(kind, on) {
  if (!Object.hasOwn(kinds, kind)) throw new Error('Unknown place.');
  const link = path.join((await find())[kind], 'AI Room.lnk');
  if (on) {
    await powershell('$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:ROOM_LINK);$s.TargetPath=$env:ROOM_TARGET;$s.Arguments=$env:ROOM_ARGS;$s.WorkingDirectory=$env:ROOM_DIR;$s.IconLocation=$env:ROOM_ICON;$s.WindowStyle=7;$s.Description="AI Room";$s.Save()',
      { ROOM_LINK: link, ROOM_TARGET: path.join(app, 'Start AI Room.cmd'), ROOM_ARGS: kind === 'startup' ? 'quiet' : '', ROOM_DIR: app, ROOM_ICON: path.join(app, 'public', 'icon.ico') });
  } else fs.rmSync(link, { force: true });
  await find();
}

/* ---------- opening folders ---------- */
export function open(full, select) {
  // Only shows things in Explorer. It never starts a file.
  const p = select ? spawn('explorer.exe', [`/select,"${full}"`], { windowsVerbatimArguments: true, stdio: 'ignore', detached: true }) : spawn('explorer.exe', [full], { stdio: 'ignore', detached: true });
  p.on('error', () => {}).unref();
}

/* ---------- staying awake ---------- */
let awake = null, timer = null;
/** While the AIs work, Windows may turn off the screen but not go to sleep. */
export function busy(on) {
  if (!on) { clearTimeout(timer); timer = null; awake?.stdin.end(); awake = null; return; }
  if (awake || timer) return;
  timer = setTimeout(() => {
    timer = null;
    // It ends by itself when AI Room closes, because its input ends then too.
    awake = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "$t=Add-Type -PassThru -Name P -Namespace W -MemberDefinition '[DllImport(\"kernel32.dll\")]public static extern uint SetThreadExecutionState(uint f);';[void]$t::SetThreadExecutionState(2147483649);[void][Console]::In.ReadToEnd()"], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    awake.stdin.on('error', () => {});
    awake.on('error', () => { awake = null; });
    awake.on('exit', () => { awake = null; });
  }, Number(process.env.AI_ROOM_AWAKE_AFTER ?? 20_000));
}

/* ---------- log ---------- */
const file = path.join(home, 'log.txt');
export function log(...parts) {
  const line = `${new Date().toISOString()} ${redact(parts.map((p) => (p instanceof Error ? p.stack : String(p))).join(' ')).slice(0, 4000)}\n`;
  try {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > 1_000_000) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, line);
  } catch { /* the log must never break anything */ }
  process.stderr.write(line);
}
