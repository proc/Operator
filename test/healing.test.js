'use strict';
// Self-healing tool calls: repair, validation, retries and loop guard, end to end through the agent.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { startMock } = require('./mock-server');
const { Agent } = require('../src/main/agent');
const repair = require('../src/main/repair');

function setup(responder) {
  return startMock(responder).then((mock) => {
    const session = { id: 's', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-heal-')), messages: [], mode: 'bypass', model: 'm' };
    const events = [];
    const agent = new Agent({ session, getConfig: () => ({ providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false }), emit: (type, p) => events.push({ type, ...p }), requestPermission: async () => ({ decision: 'allow' }) });
    const run = async (t) => { agent.send(t); while (agent.running) await new Promise((r) => setTimeout(r, 5)); };
    test.after?.(() => mock.server.close());
    return { mock, session, agent, run, events };
  });
}
const lastTool = (req) => [...req.messages].reverse().find((m) => m.role === 'tool');
const nAssistant = (req) => req.messages.filter((m) => m.role === 'assistant').length;

test('malformed JSON, aliased tool name and aliased keys are repaired before running', async () => {
  const { mock, session, run } = await setup((req) => {
    if (nAssistant(req) === 0) return { tool_calls: [{ name: 'Read', rawArgs: "{'file_path': 'notes.txt', 'limit': '5',}" }] };
    return { content: 'ok' };
  });
  fs.writeFileSync(path.join(session.cwd, 'notes.txt'), 'alpha\nbeta\n');
  await run('read it');
  const call = session.messages.find((m) => m.tool_calls).tool_calls[0];
  assert.strictEqual(call.function.name, 'read_file');
  assert.deepStrictEqual(JSON.parse(call.function.arguments), { path: 'notes.txt', limit: 5 });
  const res = session.messages.find((m) => m.role === 'tool');
  assert.strictEqual(res._status, 'done');
  assert.match(res.content, /alpha/);
  assert.match(res.content, /auto-corrected/);
  assert.ok(res._repairs.some((f) => /Read.*read_file/.test(f)));
  // The model is shown the corrected call in history.
  const req2 = mock.requests[1];
  assert.strictEqual(req2.messages.find((m) => m.tool_calls).tool_calls[0].function.name, 'read_file');
  mock.server.close();
});

test('tool calls written as text are recovered and executed', async () => {
  const { mock, session, run } = await setup((req) => {
    if (nAssistant(req) === 0) return { content: 'Let me look.\n<tool_call>\n{"name": "list_dir", "arguments": {"path": "."}}\n</tool_call>' };
    return { content: 'done' };
  });
  fs.writeFileSync(path.join(session.cwd, 'hello.md'), 'x');
  await run('what is here');
  const a = session.messages.find((m) => m.role === 'assistant');
  assert.strictEqual(a.content, 'Let me look.');
  assert.strictEqual(a.tool_calls[0].function.name, 'list_dir');
  assert.match(session.messages.find((m) => m.role === 'tool').content, /hello\.md/);
  assert.strictEqual(mock.requests.length, 2);
  mock.server.close();
});

test('missing required arguments are rejected with the signature, without running', async () => {
  const { mock, session, run } = await setup((req) => {
    if (nAssistant(req) === 0) return { tool_calls: [{ name: 'write_file', args: { content: 'hi' } }] };
    return { content: 'gave up' };
  });
  await run('write');
  const res = session.messages.find((m) => m.role === 'tool');
  assert.strictEqual(res._status, 'error');
  assert.match(res.content, /missing required argument: path/);
  assert.match(res.content, /write_file\(path: string/);
  assert.deepStrictEqual(fs.readdirSync(session.cwd), []);
  mock.server.close();
});

test('repeating the same failing call triggers a change-of-approach note', async () => {
  const { mock, session, run } = await setup((req) => {
    if (nAssistant(req) < 3) return { tool_calls: [{ name: 'read_file', args: { path: 'missing.txt' } }] };
    return { content: 'stopping' };
  });
  await run('read missing');
  const results = session.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.ok(!/times in a row/.test(results[0]));
  assert.match(results[1], /2 times in a row/);
  assert.match(results[2], /3 times in a row.*different approach/s);
  mock.server.close();
});

test('edit_file applies a unique near-match and reports it', async () => {
  const { mock, session, run } = await setup((req) => {
    const n = nAssistant(req);
    if (n === 0) return { tool_calls: [{ name: 'read_file', args: { path: 'a.js' } }] };
    if (n === 1) return { tool_calls: [{ name: 'edit_file', args: { path: 'a.js', old_string: 'if (x) {\n  return 1;\n}', new_string: 'if (x) {\n  return 2;\n}' } }] };
    return { content: 'edited' };
  });
  fs.writeFileSync(path.join(session.cwd, 'a.js'), 'function f() {\n    if (x) {\n        return 1;\n    }\n}\n');
  await run('edit');
  assert.strictEqual(fs.readFileSync(path.join(session.cwd, 'a.js'), 'utf8'), 'function f() {\n    if (x) {\n        return 2;\n    }\n}\n');
  const res = session.messages.filter((m) => m.role === 'tool')[1];
  assert.strictEqual(res._status, 'done');
  assert.match(res.content, /did not match exactly; matched after ignoring indentation/);
  mock.server.close();
});

test('transient network errors are retried without involving the model', async () => {
  let hits = 0;
  const site = http.createServer((req, res) => { hits++; if (hits < 3) { res.writeHead(503); return res.end('busy'); } res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('finally up'); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${site.address().port}/`;
  const { mock, session, run } = await setup((req) => {
    if (nAssistant(req) === 0) return { tool_calls: [{ name: 'web_fetch', args: { url } }] };
    return { content: 'fetched' };
  });
  await run('fetch');
  const res = session.messages.find((m) => m.role === 'tool');
  assert.strictEqual(hits, 3);
  assert.strictEqual(res._status, 'done');
  assert.strictEqual(res._retries, 2);
  assert.match(res.content, /finally up/);
  assert.strictEqual(mock.requests.length, 2, 'model saw only the final result');
  mock.server.close();
  site.close();
});

test('a write cut off by the token limit is still refused, not auto-closed', async () => {
  const { mock, session, run } = await setup((req) => {
    if (nAssistant(req) === 0) return { tool_calls: [{ name: 'write_file', rawArgs: '{"path": "big.txt", "content": "part one of a long fi' }], finish: 'length' };
    return { content: 'ok' };
  });
  await run('write big');
  assert.ok(!fs.existsSync(path.join(session.cwd, 'big.txt')));
  assert.match(session.messages.find((m) => m.role === 'tool').content, /cut off/);
  mock.server.close();
});

test('repair helpers', () => {
  assert.deepStrictEqual(repair.repairJson('{"a": True, "b": None, c: \'x\',}').value, { a: true, b: null, c: 'x' });
  assert.deepStrictEqual(repair.repairJson('```json\n{"command": "ls"}\n```').value, { command: 'ls' });
  assert.deepStrictEqual(repair.repairJson('"{\\"path\\": \\"z\\"}"').value, { path: 'z' });
  assert.ok(repair.repairJson('{"a": "b').closed);
  const names = ['read_file', 'bash', 'grep', 'edit_file', 'mcp__gh__create_issue'];
  assert.strictEqual(repair.resolveToolName('functions.bash', names).name, 'bash');
  assert.strictEqual(repair.resolveToolName('read_fileread_file', names).name, 'read_file');
  assert.strictEqual(repair.resolveToolName('str_replace', names).name, 'edit_file');
  assert.strictEqual(repair.resolveToolName('create_issue', names).name, 'mcp__gh__create_issue');
  assert.strictEqual(repair.resolveToolName('launch_rockets', names), null);
  // A JSON code block that isn't a tool call is left alone.
  assert.strictEqual(repair.extractTextToolCalls('```json\n{"name": "my-app", "version": "1.0"}\n```', names), null);
  assert.strictEqual(repair.extractTextToolCalls('<function=read_file>\n<parameter=path>\na.js\n</parameter>\n</function>', names).calls[0].arguments, '{"path":"a.js"}');
  assert.ok(repair.isTransient('Status: 503'));
  assert.ok(!repair.isTransient('ENOENT: no such file'));
});
