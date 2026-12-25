// A pretend MCP server for the tests.
import readline from 'node:readline';
const out = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
if (process.env.FAKE_KEY) readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake' }, instructions: 'List things first.' } });
  if (m.method === 'tools/list') out({ id: m.id, result: { tools: [{ name: 'peek', description: 'Looks', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }, { name: 'poke.it', description: 'Changes', inputSchema: { $schema: 'x', type: 'object', properties: { code: { type: 'string' } } } }] } });
  if (m.method === 'tools/call') { if (m.params.name === 'peek') process.exit(1); out({ id: m.id, result: { content: [{ type: 'text', text: `poked ${m.params.arguments.code} with ${process.env.FAKE_KEY}` }] } }); }
});
