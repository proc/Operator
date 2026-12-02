'use strict';
// Scriptable OpenAI-compatible mock server that streams SSE chunks.
const http = require('http');

function startMock(responder, { port = 0 } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock-model', context_length: 32768 }, { id: 'mock-large' }] }));
    }
    // Model details lookups (GET /models/{id}, POST /api/show) aren't chat requests.
    if (req.method === 'GET' || req.url.endsWith('/api/show')) { res.writeHead(404); return res.end('{}'); }
    let body = '';
    for await (const c of req) body += c;
    if (req.url.endsWith('/audio/transcriptions')) {
      requests.push({ transcription: true, contentType: req.headers['content-type'], body });
      const model = (body.match(/name="model"\r\n\r\n([^\r]+)/) || [])[1];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ text: ` transcribed with ${model} ` }));
    }
    const json = JSON.parse(body);
    requests.push(json);
    const r = await responder(json, requests.length);
    if (r.status) { res.writeHead(r.status); return res.end(JSON.stringify({ error: { message: r.error || 'err' } })); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const base = { id: 'x', object: 'chat.completion.chunk', model: 'mock-model' };
    if (r.reasoning) {
      for (const piece of (r.delay ? r.reasoning.match(/.{1,7}/gs) : [r.reasoning])) {
        send({ ...base, choices: [{ index: 0, delta: { reasoning_content: piece } }] });
        if (r.delay) await new Promise((s) => setTimeout(s, r.delay));
      }
    }
    if (r.content) for (const piece of r.content.match(/.{1,7}/gs)) { send({ ...base, choices: [{ index: 0, delta: { content: piece } }] }); await new Promise((s) => setTimeout(s, r.delay || 1)); }
    for (const [i, tc] of (r.tool_calls || []).entries()) {
      const args = tc.rawArgs ?? JSON.stringify(tc.args);
      send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id || `call_${i}_${requests.length}`, type: 'function', function: { name: tc.name, arguments: '' } }] } }] });
      for (const piece of args.match(/.{1,10}/gs)) {
        send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: piece } }] } }] });
        if (r.argDelay) await new Promise((s) => setTimeout(s, r.argDelay));
      }
    }
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: r.finish || (r.tool_calls ? 'tool_calls' : 'stop') }] });
    send({ ...base, choices: [], usage: { prompt_tokens: 1000 + requests.length, completion_tokens: 50 } });
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

module.exports = { startMock };

if (require.main === module) {
  // Demo mode: a little scripted agent for manual UI testing.
  const port = Number(process.argv[2] || 8787);
  startMock((req) => {
    const last = req.messages[req.messages.length - 1];
    if (req.messages[0].content.startsWith('You are a sub-agent')) return { content: 'Sub-agent report: found 3 files.' };
    if (!req.tools) return { content: 'Mock session title' };
    if (last.role === 'user') {
      return {
        reasoning: 'The user wants a demo. I will plan, list files, write a file and run a command.',
        content: "I'll take a look at the workspace first.",
        tool_calls: [
          { name: 'todo_write', args: { todos: [{ content: 'Inspect workspace', status: 'in_progress' }, { content: 'Create hello.txt', status: 'pending' }, { content: 'Verify with a command', status: 'pending' }] } },
          { name: 'list_dir', args: { path: '.' } },
          { name: 'glob', args: { pattern: '**/*.js' } },
        ],
      };
    }
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 1) return { content: 'Now creating the file.', tool_calls: [{ name: 'write_file', args: { path: 'hello.txt', content: 'Hello from Operator!\nLine two\n' } }] };
    if (n === 2) return { tool_calls: [{ name: 'bash', args: { command: 'echo building... && sleep 1 && cat hello.txt && wc -l hello.txt', description: 'Show the file' } }] };
    return { content: '## Done\n\nCreated `hello.txt` and verified it:\n\n```js\nconst greet = (name) => `Hello ${name}`;\nconsole.log(greet("world"));\n```\n\n| Step | Status |\n|---|---|\n| Inspect | ✅ |\n| Write | ✅ |\n| Verify | ✅ |', tool_calls: undefined };
  }, { port }).then(({ url }) => console.log('mock listening', url));
}
