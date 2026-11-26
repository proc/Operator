// Minimal stdio MCP server that sends `instructions` on initialize (for tests).
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' }, instructions: process.env.INSTR ?? 'Always call search_notes before create_note to avoid duplicates.' } });
  if (msg.method === 'tools/list') return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'search_notes', description: 'Search notes', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] } });
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not found' } });
});
