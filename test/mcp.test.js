'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MCPManager } = require('../src/main/mcp');
const { Agent } = require('../src/main/agent');
const { startMock } = require('./mock-server');

const SERVER = path.join(__dirname, 'fixtures', 'mcp-instructions-server.js');

test('MCP server instructions reach the system prompt and the context breakdown', async () => {
  const mcp = new MCPManager();
  await mcp.sync({ notes: { command: process.execPath, args: [SERVER] }, quiet: { command: process.execPath, args: [SERVER], env: { INSTR: '' } } }, os.tmpdir());
  try {
    assert.deepStrictEqual(mcp.instructions(), [{ server: 'notes', text: 'Always call search_notes before create_note to avoid duplicates.' }]);
    assert.strictEqual(mcp.status().find((s) => s.name === 'notes').instructions, true);

    const mock = await startMock(() => ({ content: 'ok' }));
    const session = { id: 's', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-mcp-')), messages: [], mode: 'bypass', model: 'm' };
    let cfg = { providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false };
    const agent = new Agent({ session, getConfig: () => cfg, emit: () => {}, requestPermission: async () => ({ decision: 'allow' }), mcp });
    agent.send('hi');
    while (agent.running) await new Promise((r) => setTimeout(r, 5));
    const system = mock.requests.find((r) => r.tools).messages[0].content;
    assert.match(system, /# MCP server instructions[\s\S]*## notes\nAlways call search_notes/);
    assert.ok(!/## quiet/.test(system), 'servers without instructions add nothing');

    const d = agent.contextBreakdown();
    const row = d.categories.find((c) => c.key === 'mcpInstructions');
    assert.ok(row.tokens > 0);
    assert.deepStrictEqual(row.children.map((c) => c.label), ['notes']);

    // Disabling the server's tools drops its instructions too.
    cfg = { ...cfg, disabledTools: ['mcp__notes__search_notes'] };
    assert.deepStrictEqual(agent.mcpInstructions(agent.allTools()), []);
    mock.server.close();
  } finally {
    for (const c of mcp.clients.values()) c.stop();
  }
});
