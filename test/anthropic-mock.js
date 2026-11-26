'use strict';
// A scriptable fake of the Anthropic Messages API (SSE streaming) and Models API, for tests.
const http = require('http');

/**
 * responder(body, n) returns { blocks: [...], stop_reason, usage?, status?, error? }.
 * Blocks: {type:'thinking', thinking, signature} | {type:'text', text} | {type:'tool_use', id, name, input}
 *         | {type:'fallback', from:{model}, to:{model}}
 */
function startAnthropicMock(responder) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [
        { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-10-01T00:00:00Z', max_input_tokens: 1000000, max_tokens: 128000 },
        { type: 'model', id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5', created_at: '2025-10-01T00:00:00Z', max_input_tokens: 200000, max_tokens: 64000 },
      ], has_more: false, first_id: 'claude-opus-5-5', last_id: 'claude-haiku-4-5' }));
    }
    const body = JSON.parse(raw || '{}');
    requests.push({ body, headers: req.headers, url: req.url });
    const r = await responder(body, requests.length);
    if (r.status) {
      res.writeHead(r.status, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: r.error || 'error' } }));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    const model = r.model || body.model;
    send('message_start', { message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: r.cacheRead || 0, cache_creation_input_tokens: 0 } } });
    (r.blocks || []).forEach((b, i) => {
      if (b.type === 'thinking') {
        send('content_block_start', { index: i, content_block: { type: 'thinking', thinking: '', signature: '' } });
        send('content_block_delta', { index: i, delta: { type: 'thinking_delta', thinking: b.thinking } });
        send('content_block_delta', { index: i, delta: { type: 'signature_delta', signature: b.signature || 'sig' } });
      } else if (b.type === 'text') {
        send('content_block_start', { index: i, content_block: { type: 'text', text: '' } });
        for (const piece of b.text.match(/.{1,8}/gs) || []) send('content_block_delta', { index: i, delta: { type: 'text_delta', text: piece } });
      } else if (b.type === 'tool_use') {
        send('content_block_start', { index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
        const json = b.rawInput ?? JSON.stringify(b.input);
        for (const piece of json.match(/.{1,10}/gs) || []) send('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: piece } });
      } else {
        send('content_block_start', { index: i, content_block: b });
      }
      send('content_block_stop', { index: i });
    });
    send('message_delta', { delta: { stop_reason: r.stop_reason || 'end_turn', stop_sequence: null, ...(r.stop_details ? { stop_details: r.stop_details } : {}) }, usage: { output_tokens: 42 } });
    send('message_stop', {});
    res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` })));
}

module.exports = { startAnthropicMock };
