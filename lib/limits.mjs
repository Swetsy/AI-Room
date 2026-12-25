// How much of each plan or balance is left, for the services that share it.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { settings, saveSettings, getKey } from './store.mjs';
import { childEnv } from './tools.mjs';
import { findCodex } from './codex.mjs';

/** Asks the installed Codex a question about the account. This uses none of the plan. */
export function askCodex(method, params) {
  return new Promise((done, fail) => {
    const p = spawn(findCodex(), ['app-server'], { windowsHide: true, env: childEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { p.kill(); fail(new Error('Codex did not answer.')); }, 20_000);
    const write = (o) => p.stdin.write(`${JSON.stringify(o)}\n`);
    p.on('error', fail);
    p.on('close', () => { clearTimeout(timer); fail(new Error('Codex closed too early.')); });
    p.stdin.on('error', () => {});
    readline.createInterface({ input: p.stdout }).on('line', (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id === 1) { write({ method: 'initialized' }); write({ id: 2, method, params }); }
      if (m.id === 2) { if (m.error) fail(new Error(m.error.message)); else done(m.result); p.kill(); }
    });
    write({ id: 1, method: 'initialize', params: { clientInfo: { name: 'ai_room', title: 'AI Room', version: '1' } } });
  });
}
const span = (minutes) => (minutes >= 10_000 ? 'Week' : minutes >= 1440 ? `${Math.round(minutes / 1440)} days` : 'Session');
export function fromClaude(info) {
  const w = info?.unifiedWindows || {};
  const bars = [['Session', w.five_hour], ['Week', w.seven_day]].filter(([, x]) => x).map(([name, x]) => ({ name, used: Math.round(x.utilization * 100), resets: x.resetsAt }));
  return bars.length ? { bars } : null;
}
async function read(id, conn) {
  if (conn.type === 'codex') {
    const r = (await askCodex('account/rateLimits/read')).rateLimits || {};
    return { bars: [r.primary, r.secondary].filter(Boolean).map((x) => ({ name: span(x.windowDurationMins), used: Math.round(x.usedPercent), resets: x.resetsAt })) };
  }
  const get = async (p) => { const r = await fetch(conn.url + p, { headers: { authorization: `Bearer ${getKey(id)}` }, signal: AbortSignal.timeout(15_000), redirect: 'error' }); if (!r.ok) throw new Error(String(r.status)); return r.json(); };
  if (conn.type === 'deepseek') return { note: `Credit left: ${(await get('/user/balance')).balance_infos.map((b) => `${b.total_balance} ${b.currency}`).join(', ')}` };
  if (conn.type === 'openrouter') {
    const d = (await get('/key')).data;
    return { note: d.limit_remaining == null ? `Used so far: $${Number(d.usage).toFixed(2)}` : `Key limit left: $${Number(d.limit_remaining).toFixed(2)}` };
  }
  return null; // Claude reports its limits while it works. The rest don't share them.
}
export function setLimit(id, data) {
  if (!data || !settings.connections[id]) return;
  (settings.limits ||= {})[id] = { ...data, at: Date.now() };
  saveSettings();
}
export async function refreshLimits() {
  await Promise.all(Object.entries(settings.connections).map(async ([id, c]) => { try { setLimit(id, await read(id, c)); } catch { /* keep the last known numbers */ } }));
}

/* ---------- who has run out ---------- */
const rest = new Map(); // connection -> until when, after it told us it ran out
/** Until when this connection cannot be used, or 0. */
export function restingUntil(id) {
  const full = (settings.limits?.[id]?.bars || []).filter((b) => b.used >= 100 && b.resets * 1000 > Date.now()).map((b) => b.resets * 1000);
  const told = rest.get(id) || 0;
  return Math.max(0, ...full, told > Date.now() ? told : 0);
}
/** True when an error means "no allowance or credit left", so another AI should go on. */
export const ranOut = (e) => e?.status === 402 || e?.status === 429 || /usage limit|hit your .{0,24}limit|limit (was )?reached|out of (messages|credits?)|quota|insufficient (balance|credits?|funds)|credit balance|no credit/i.test(e?.message || '');
export function restNow(id, e) { rest.set(id, Date.now() + (/per.?day|daily/i.test(e?.message || '') ? 120 : e?.status === 429 ? 5 : 30) * 60_000); }
export function wake(id) { rest.delete(id); }
