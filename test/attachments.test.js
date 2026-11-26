'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolve, expand } = require('../src/main/attachments');
const { transcribe } = require('../src/main/llm');
const { startMock } = require('./mock-server');

test('attachments resolve and expand into message content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-att-'));
  fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\nhello');
  fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(path.join(dir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'x');
  const r = await resolve([path.join(dir, 'notes.md'), path.join(dir, 'blob.bin'), path.join(dir, 'pic.png'), path.join(dir, 'src'), path.join(dir, 'missing.txt')]);
  assert.deepStrictEqual(r.map((a) => a.kind), ['file', 'file', 'image', 'folder', 'error']);
  assert.match(r[2].url, /^data:image\/png;base64,/);

  const out = await expand('Summarize these', r.filter((a) => a.kind !== 'error'), { cwd: dir });
  assert.ok(Array.isArray(out.content));
  const text = out.content[0].text;
  assert.match(text, /^Summarize these\n\nAttached:/);
  assert.match(text, /<file path="notes.md">\n# Notes\nhello\n<\/file>/);
  assert.match(text, /<file path="blob.bin" size="4">\n\(Binary file/);
  assert.match(text, /<folder path="src">[\s\S]*a\.js/);
  assert.strictEqual(out.content[1].type, 'image_url');
  assert.deepStrictEqual(out.readFiles.map((f) => path.basename(f.path)), ['notes.md']);

  const plain = await expand('', [r[0]], { cwd: '/elsewhere' });
  assert.strictEqual(typeof plain.content, 'string');
  assert.ok(plain.content.includes(`<file path="${path.join(dir, 'notes.md')}">`), 'absolute path outside workspace');
});

test('transcribe posts multipart audio to /audio/transcriptions', async () => {
  const mock = await startMock(() => ({ content: 'x' }));
  const text = await transcribe({ baseURL: mock.url, apiKey: 'k' }, { audio: Buffer.from('RIFFfakeaudio'), mime: 'audio/webm', model: 'whisper-large-v3-turbo', language: 'en' });
  assert.strictEqual(text, 'transcribed with whisper-large-v3-turbo');
  const req = mock.requests[0];
  assert.match(req.contentType, /^multipart\/form-data; boundary=/);
  assert.match(req.body, /filename="speech\.webm"/);
  assert.match(req.body, /name="language"\r\n\r\nen/);
  mock.server.close();
});
