// Using AI Room from a phone on the same Wi-Fi. It is off until you switch it on.
// The connection is encrypted, and a phone gets in with a code that works once.
import https from 'node:https';
import os from 'node:os';
import { randomBytes, randomInt, createHash, timingSafeEqual, generateKeyPairSync, sign } from 'node:crypto';
import { settings, saveSettings, getKey, setKey } from './store.mjs';

const hash = (s) => createHash('sha256').update(String(s)).digest('hex');
const equal = (a, b) => { const x = Buffer.from(hash(a)), y = Buffer.from(hash(b)); return timingSafeEqual(x, y); };

/* ---------- a certificate, made here ---------- */
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  const n = body.length, size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const seq = (...p) => der(0x30, ...p);
const oid = { ecdsa: [0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2], cn: [0x55, 4, 3], san: [0x55, 0x1d, 0x11], basic: [0x55, 0x1d, 0x13] };
export function certificate(ip) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const when = (t) => der(0x17, `${new Date(t).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`);
  const name = seq(der(0x31, seq(der(6, oid.cn), der(0x0c, 'AI Room'))));
  const algorithm = seq(der(6, oid.ecdsa));
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 1;
  const extensions = der(0xa3, seq(seq(der(6, oid.basic), der(1, [255]), der(4, seq())), seq(der(6, oid.san), der(4, seq(der(0x87, ip.split('.').map(Number)))))));
  const main = seq(der(0xa0, der(2, [2])), der(2, serial), algorithm, name, seq(when(Date.now() - 86_400_000), when(Date.now() + 365 * 86_400_000)), name, publicKey.export({ type: 'spki', format: 'der' }), extensions);
  const all = seq(main, algorithm, der(3, [0], sign('sha256', main, privateKey)));
  return { ip, until: Date.now() + 360 * 86_400_000, key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: `-----BEGIN CERTIFICATE-----\n${all.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n` };
}

/* ---------- switching it on ---------- */
export function address() {
  if (process.env.AI_ROOM_LAN) return process.env.AI_ROOM_LAN;
  const all = Object.entries(os.networkInterfaces()).flatMap(([name, list]) => list.filter((x) => x.family === 'IPv4' && !x.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(x.address)).map((x) => ({ name, ip: x.address })));
  const real = all.filter((x) => !/vethernet|vmware|virtualbox|hyper-v|wsl|docker|tailscale|vpn/i.test(x.name));
  return (real.find((x) => /wi-?fi|wlan/i.test(x.name)) || real[0])?.ip || null;
}
let server = null, problem = '', where = '', code = null, changed = () => {};
export const onChange = (f) => { changed = f; };
export async function start(handle) {
  stop();
  problem = '';
  const ip = address();
  if (!ip) { problem = 'This PC is not on a home network right now.'; return; }
  let own;
  try { own = JSON.parse(getKey('phone-cert') || 'null'); } catch { /* make a new one */ }
  if (own?.ip !== ip || own.until < Date.now()) { own = certificate(ip); await setKey('phone-cert', JSON.stringify(own)); }
  await new Promise((done) => {
    const s = https.createServer({ key: own.key, cert: own.cert, minVersion: 'TLSv1.2' }, handle);
    s.on('error', (e) => { problem = e.code === 'EADDRINUSE' ? 'Another program is using the phone address.' : e.message; if (server === s) server = null; done(); });
    s.listen(Number(process.env.AI_ROOM_LAN_PORT ?? 4778), ip, () => { server = s; where = `${ip}:${s.address().port}`; done(); });
  });
}
export function stop() { server?.close(); server?.closeAllConnections(); server = null; where = ''; code = null; }
export const host = () => where;
/** True when this PC got another address, or lost and found its network again. */
export const moved = () => (address() || '') !== where.split(':')[0];

/* ---------- letting a phone in ---------- */
export function invite() {
  if (!server) throw new Error('Switch phone access on first.');
  code = { value: String(randomInt(0, 100_000_000)).padStart(8, '0'), until: Date.now() + 5 * 60_000, tries: 0 };
  setTimeout(() => changed(), 5 * 60_000 + 200).unref();
}
export function pair(given, name) {
  if (!code || Date.now() > code.until) { code = null; throw new Error('There is no open code. Make a new one on your PC.'); }
  // Counted before comparing, so guessing in parallel does not help.
  if (++code.tries > 5) { code = null; changed(); throw new Error('Too many tries. Make a new code on your PC.'); }
  if (!equal(String(given || '').replace(/\D/g, ''), code.value)) throw new Error('That code is not right.');
  code = null;
  const secret = randomBytes(32).toString('base64url'), id = randomBytes(8).toString('hex');
  (settings.phones ||= []).push({ id, name: String(name || 'Phone').replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 40) || 'Phone', hash: hash(secret), at: Date.now(), seen: Date.now() });
  saveSettings();
  changed();
  return cookie(`${id}.${secret}`);
}
// Lax, so a phone is still known when the page is opened through a link in a
// chat or note. Every action also needs the page's own pass, so other websites
// still can't do anything with it.
const cookie = (value) => `room=${value}; Path=/; Max-Age=${90 * 86_400}; HttpOnly; Secure; SameSite=Lax`;
/** The same login again with a fresh end date, so a phone in use never expires. */
export const renew = (req) => cookie(/(?:^|;\s*)room=([\w.-]+)/.exec(req.headers.cookie)[1]);
export function who(req) {
  const m = /(?:^|;\s*)room=([0-9a-f]{16})\.([\w-]{43})(?:;|$)/.exec(req.headers.cookie || '');
  const p = m && (settings.phones || []).find((x) => x.id === m[1]);
  if (!p || !timingSafeEqual(Buffer.from(hash(m[2])), Buffer.from(p.hash)) || Date.now() - (p.seen || p.at) > 90 * 86_400_000) return null;
  if (Date.now() - p.seen > 60_000) { p.seen = Date.now(); saveSettings(); }
  return p;
}
export function remove(id) { settings.phones = (settings.phones || []).filter((p) => p.id !== id); saveSettings(); }
export const view = () => ({ on: !!settings.phoneOn, address: where ? `https://${where}` : '', problem, code: code && Date.now() < code.until ? { value: code.value, until: code.until } : null, phones: (settings.phones || []).map(({ id, name, at, seen }) => ({ id, name, at, seen })) });
