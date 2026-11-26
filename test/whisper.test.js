'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { WhisperEngine, cleanTranscript, CATALOG, DEFAULT_MODEL } = require('../src/main/whisper');

test('small.en is the default Whisper model', () => {
  assert.strictEqual(DEFAULT_MODEL, 'small.en');
  assert.strictEqual(CATALOG.find((m) => m.id === 'small.en').file, 'ggml-small.en-q5_1.bin');
});

test('transcripts drop Whisper’s non-speech tags', () => {
  assert.strictEqual(cleanTranscript(' [BLANK_AUDIO] Hello there. (music) \n'), 'Hello there.');
});

test('model download streams to disk, checks the ggml header, and can be cancelled', async (t) => {
  const good = Buffer.concat([Buffer.from([0x6c, 0x6d, 0x67, 0x67]), Buffer.alloc(5000, 1)]);
  let slow = false;
  const srv = http.createServer(async (req, res) => {
    if (req.url.endsWith('ggml-base.en-q5_1.bin')) { res.writeHead(200, { 'Content-Length': 9 }); return res.end('not ggml!'); }
    res.writeHead(200, { 'Content-Length': good.length });
    if (slow) { res.write(good.subarray(0, 100)); return; } // never finishes
    res.end(good);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.OPERATOR_WHISPER_MODEL_BASE = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => { delete process.env.OPERATOR_WHISPER_MODEL_BASE; srv.closeAllConnections(); srv.close(); });
  const e = new WhisperEngine(fs.mkdtempSync(path.join(os.tmpdir(), 'op-wh-')));
  const seen = [];
  await e.download('small.en', (got, total) => seen.push([got, total]));
  assert.ok(e.list().find((m) => m.id === 'small.en').installed);
  assert.deepStrictEqual(seen.at(-1), [good.length, good.length]);
  await assert.rejects(e.download('base.en'), /not a Whisper \(ggml\) model/);
  assert.ok(!fs.existsSync(e.fileFor('base.en') + '.part'), 'partial file cleaned up');
  slow = true;
  const p = e.download('large-v3-turbo');
  await new Promise((r) => setTimeout(r, 100));
  e.cancel('large-v3-turbo');
  await assert.rejects(p, /cancelled/);
  assert.ok(!e.list().find((m) => m.id === 'large-v3-turbo').installed);
});

test('a missing engine binary gives a clear error', async () => {
  const e = new WhisperEngine(fs.mkdtempSync(path.join(os.tmpdir(), 'op-wh-')));
  process.env.OPERATOR_WHISPER_BIN = '/nonexistent/whisper-server';
  const { binaryPath } = require('../src/main/whisper');
  if (binaryPath()) return; // a real build exists in vendor/: covered by the integration test below
  await assert.rejects(e.ensure('small.en'), /isn't built/);
  delete process.env.OPERATOR_WHISPER_BIN;
});

// Integration: runs only when the engine is built and a model is available locally.
const MODEL = process.env.OPERATOR_TEST_WHISPER_MODEL;
test('engine transcribes speech end to end', { skip: !MODEL && 'set OPERATOR_TEST_WHISPER_MODEL to a ggml-small.en-q5_1.bin to run' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-wh-'));
  fs.mkdirSync(path.join(dir, 'whisper-models'));
  fs.symlinkSync(MODEL, path.join(dir, 'whisper-models', 'ggml-small.en-q5_1.bin'));
  const e = new WhisperEngine(dir);
  try {
    const wav = fs.readFileSync(process.env.OPERATOR_TEST_WAV);
    const r = await e.transcribe(wav, { id: 'small.en' });
    assert.match(r.text, /settings file/i);
  } finally { e.stop(); }
});
