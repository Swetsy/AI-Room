// Everything personal lives outside the project folder, in the Windows profile.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const home = process.env.AI_ROOM_HOME || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local'), 'AIRoom');
const chats = path.join(home, 'chats');
fs.mkdirSync(chats, { recursive: true });

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeJson(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data));
  // A virus scanner or backup can hold the file for a moment, so try again.
  for (let n = 0; ; n++) {
    try { fs.renameSync(temp, file); return; } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || n >= 40) { fs.rmSync(temp, { force: true }); throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

// Windows ties the encryption to this user account, so a copied file is useless elsewhere.
function dpapi(mode, text) {
  const code = `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$i=[Console]::In.ReadToEnd();` +
    (mode === 'lock'
      ? `$b=[Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($i),$null,'CurrentUser');`
      : `$b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($i),$null,'CurrentUser');`) +
    `[Console]::Out.Write([Convert]::ToBase64String($b))`;
  return new Promise((done, fail) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], { windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.resume();
    p.on('error', fail);
    p.on('close', (c) => (c === 0 ? done(out.trim()) : fail(new Error('Windows could not protect the keys.'))));
    p.stdin.end(text);
  });
}

const vault = path.join(home, 'keys.bin');
let keys = {};
export async function loadKeys() {
  if (!fs.existsSync(vault)) return;
  const raw = await dpapi('open', fs.readFileSync(vault, 'utf8'));
  keys = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
}
let saving = Promise.resolve();
export function setKey(id, value) {
  if (value) keys[id] = value; else delete keys[id];
  const data = Buffer.from(JSON.stringify(keys)).toString('base64');
  saving = saving.catch(() => {}).then(async () => fs.writeFileSync(vault, await dpapi('lock', data)));
  return saving;
}
export const getKey = (id) => keys[id];
/** Removes saved keys from any text before it is shown, stored or sent to an AI. */
export function redact(text) {
  let s = String(text);
  const parts = Object.entries(keys).flatMap(([id, k]) => {
    if (!id.startsWith('mcp-')) return [k];
    try { const v = JSON.parse(k); return Object.values({ ...v.env, ...v.headers }).map((x) => String(x).replace(/^Bearer /i, '')); } catch { return []; }
  });
  for (const k of parts) if (k && k.length >= 8) s = s.split(k).join('[key hidden]');
  return s;
}

const settingsFile = path.join(home, 'settings.json');
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch (e) {
    // Never write over settings that could not be read. Keep them next to the new ones.
    if (e.code !== 'ENOENT') try { fs.copyFileSync(settingsFile, `${settingsFile}.broken`); } catch { /* nothing to keep */ }
    return {};
  }
}
export const settings = { members: [], lead: null, recent: [], tokenLimit: 2_000_000, connections: {}, sites: ['create.roblox.com'], jobs: [
  { id: 'bugs', name: 'Find bugs', mode: 'team', text: 'Look for real bugs in this project. Give me the three most important ones, where they are, and how you would fix them. Do not change anything yet.' },
  { id: 'explain', name: 'Explain this project', mode: 'team', text: 'Explain in simple words what this project does, what state it is in, and what I should do next.' },
  { id: 'review', name: 'Check the last changes', mode: 'everyone', text: 'Check the most recent changes in this project for mistakes. Say what is wrong and what is fine.' },
], ...readSettings() };
export const saveSettings = () => writeJson(settingsFile, settings);

const okId = (id) => /^[a-z0-9-]{8,40}$/i.test(id);
export const chatFile = (id) => { if (!okId(id)) throw new Error('Bad chat id'); return path.join(chats, `${id}.json`); };
export const loadChat = (id) => readJson(chatFile(id), null);
export const saveChat = (chat) => writeJson(chatFile(chat.id), chat);
export const deleteChat = (id) => fs.rmSync(chatFile(id), { force: true });
const index = new Map();
export function listChats() {
  // Chats can be large and this runs often, so only changed files are read again.
  return fs.readdirSync(chats).filter((f) => f.endsWith('.json')).map((f) => {
    const t = fs.statSync(path.join(chats, f), { throwIfNoEntry: false })?.mtimeMs, known = index.get(f);
    if (known?.t === t) return known.meta;
    const c = readJson(path.join(chats, f), null);
    const meta = c && { id: c.id, title: c.title, project: c.project, updated: c.updated, pinned: !!c.pinned };
    index.set(f, { t, meta });
    return meta;
  }).filter(Boolean).sort((a, b) => b.updated - a.updated);
}
