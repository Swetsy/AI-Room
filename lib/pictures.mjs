// Pictures you add or tools return. Chats only hold an id. The file itself is
// read again each time an AI needs to see it.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { home } from './store.mjs';

const dir = path.join(home, 'pictures');
fs.mkdirSync(dir, { recursive: true });
const types = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
function kindOf(b) {
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (b.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  return null;
}
export const isPicture = (name) => /\.(png|jpe?g|webp|gif)$/i.test(name);
export function keep(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ''), 'base64');
  const kind = kindOf(b);
  if (!kind) throw new Error('Only PNG, JPG, WebP and GIF pictures work.');
  if (b.length > 5_000_000) throw new Error('That picture is over 5 MB.');
  const id = randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(dir, `${id}.${kind}`), b);
  return id;
}
export function find(id) {
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  for (const [ext, mime] of Object.entries(types)) { const file = path.join(dir, `${id}.${ext}`); if (fs.existsSync(file)) return { file, mime }; }
  return null;
}
export function load(id) { const p = find(id); return p && { ...p, data: fs.readFileSync(p.file).toString('base64') }; }
export function drop(ids) { for (const id of ids) { const p = find(id); if (p) fs.rmSync(p.file, { force: true }); } }
