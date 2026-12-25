// Runs Claude through the Claude Code already signed in on this PC, so it needs
// no API key. Its own tools are switched off. It gets the same tools as every
// other AI here, through a private MCP link, so approvals work the same way.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { childEnv } from './tools.mjs';
import { ApiError } from './providers.mjs';
import { load } from './pictures.mjs';

/** A picture the way MCP and Claude expect it. */
const asMcp = (id) => { const p = load(id); return p ? [{ type: 'image', data: p.data, mimeType: p.mime }] : []; };

export function findClaude() {
  const dirs = [path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), path.join(os.homedir(), '.local', 'bin')];
  return dirs.map((d) => path.join(d, 'claude.exe')).find((f) => fs.existsSync(f)) || null;
}

const links = new Map();
/** Opens a private, one-run door to the shared tools. */
export function openLink(tools, exec) {
  const token = randomBytes(24).toString('hex');
  links.set(token, { tools, exec });
  return { token, close: () => links.delete(token) };
}
/** Answers one MCP request. Slow tools (waiting for you) keep the line open with comments. */
export async function mcp(token, req, res, body) {
  const link = links.get(token || String(req.headers.authorization || '').replace(/^Bearer /, ''));
  if (!link || req.headers.origin) { res.writeHead(404).end(); return; }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  if (body?.id === undefined) { res.writeHead(202).end(); return; }
  const reply = (result, error) => JSON.stringify({ jsonrpc: '2.0', id: body.id, ...(error ? { error } : { result }) });
  const json = (s) => res.writeHead(200, { 'content-type': 'application/json' }).end(s);
  if (body.method === 'initialize') return json(reply({ protocolVersion: body.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'room', version: '1' } }));
  if (body.method === 'ping') return json(reply({}));
  if (body.method === 'tools/list') return json(reply({ tools: link.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema, annotations: { readOnlyHint: t.kind === 'read' || t.kind === 'team' } })) }));
  if (body.method !== 'tools/call') return json(reply(null, { code: -32601, message: 'Unknown method' }));
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  res.write(': working\n\n');
  const beat = setInterval(() => res.write(': waiting\n\n'), 10_000);
  try {
    const r = await link.exec(body.params?.name, body.params?.arguments || {});
    res.end(`event: message\ndata: ${reply({ content: [{ type: 'text', text: r.text }, ...(r.pictures || []).flatMap(asMcp)], isError: !!r.failed })}\n\n`);
  } catch { res.end(`event: message\ndata: ${reply({ content: [{ type: 'text', text: 'Stopped by the user.' }], isError: true })}\n\n`); }
  finally { clearInterval(beat); }
}

export function runClaude({ port, member, system, prompt, pictures, inbox, saved, tools, project, signal, exec, onText, onThink, onUsage, onWait, onLimit }) {
  const exe = findClaude();
  if (!exe) throw new ApiError('Claude Code is not installed on this PC.', 0);
  const link = openLink(tools, exec);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airoom-'));
  const file = (n, s) => { const f = path.join(dir, n); fs.writeFileSync(f, s); return f; };
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--model', member.model || 'opus',
    '--tools', '', '--strict-mcp-config', '--mcp-config', file('mcp.json', JSON.stringify({ mcpServers: { room: { type: 'http', url: `http://127.0.0.1:${port}/mcp/${link.token}` } } })),
    '--allowedTools', 'mcp__room', '--setting-sources', '', '--disable-slash-commands', '--no-chrome', '--system-prompt-file', file('system.txt', system), '--system-prompt-snapshot', 'off'];
  if (member.effort) args.push('--effort', member.effort);
  if (saved?.session) args.push('--resume', saved.session);
  const env = { ...childEnv(), MCP_TOOL_TIMEOUT: String(6 * 3600_000), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', MAX_MCP_OUTPUT_TOKENS: '60000', ENABLE_TOOL_SEARCH: 'false' };
  return new Promise((done, fail) => {
    const p = spawn(exe, args, { cwd: project, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '', errors = '', session = null, result = null, problem = null;
    const stop = () => spawn('taskkill.exe', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    signal.addEventListener('abort', stop, { once: true });
    p.stderr.setEncoding('utf8').on('data', (d) => (errors = (errors + d).slice(-2000)));
    p.stdout.setEncoding('utf8').on('data', (d) => {
      buffer += d;
      let n;
      while ((n = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, n); buffer = buffer.slice(n + 1);
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'system' && e.subtype === 'init') {
          session = e.session_id;
          if (!e.mcp_servers?.some((s) => s.name === 'room' && s.status === 'connected')) problem = 'Claude could not reach the shared tools.';
        }
        if (e.type === 'system' && e.subtype === 'api_retry') onWait(Math.ceil((e.retry_delay_ms || 0) / 1000));
        if (e.type === 'stream_event' && e.event.type === 'content_block_delta') {
          if (e.event.delta.type === 'text_delta') onText(e.event.delta.text);
          if (e.event.delta.type === 'thinking_delta') onThink(e.event.delta.thinking);
        }
        if (e.type === 'rate_limit_event') onLimit?.(e.rate_limit_info);
        if (e.type === 'result') {
          // One result per answer. A message that arrived late gets its own.
          result = e;
          const u = e.usage || {}, cached = u.cache_read_input_tokens || 0;
          onUsage({ in: (u.input_tokens || 0) + cached + (u.cache_creation_input_tokens || 0), out: u.output_tokens || 0, cached });
          inbox.ring = null;
          p.stdin.end();
        }
      }
    });
    p.on('error', fail);
    p.on('close', () => {
      signal.removeEventListener('abort', stop); link.close(); fs.rmSync(dir, { recursive: true, force: true });
      if (signal.aborted) return fail(Object.assign(signal.reason, { keep: session ? { session } : null }));
      inbox.ring = null;
      if (!result || result.is_error) return fail(new ApiError(`Claude stopped: ${result?.result || problem || errors.trim() || 'no answer'}`, 0));
      done({ text: result.result || '', keep: { session: result.session_id || session } });
    });
    p.stdin.on('error', () => {});
    const tell = (text, pics) => p.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [...(pics || []).flatMap(asMcp).map((b) => ({ type: 'image', source: { type: 'base64', media_type: b.mimeType, data: b.data } })), { type: 'text', text }] } })}\n`);
    tell(prompt, pictures);
    inbox.ring = () => { for (let m; (m = inbox.take()); ) tell(m.text, m.pictures); };
    inbox.ring();
  });
}
