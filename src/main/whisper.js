'use strict';
// Offline Whisper dictation: whisper.cpp's whisper-server, built natively (Metal on Apple Silicon)
// by scripts/build-whisper.js, runs as a private helper on 127.0.0.1 behind a random request path.
// Models (ggml) are downloaded once from Hugging Face and kept in the app's data folder.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const HF = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';
const DEFAULT_MODEL = 'small.en';

const CATALOG = [
  { id: 'small.en', name: 'Small (English)', file: 'ggml-small.en-q5_1.bin', size: 190, english: true, note: 'Recommended: accurate and fast' },
  { id: 'base.en', name: 'Base (English)', file: 'ggml-base.en-q5_1.bin', size: 60, english: true, note: 'Smaller and faster, less accurate' },
  { id: 'large-v3-turbo', name: 'Large v3 Turbo (99 languages)', file: 'ggml-large-v3-turbo-q5_0.bin', size: 574, english: false, note: 'Most accurate; any language' },
];

function binaryPath() {
  const exe = process.platform === 'win32' ? 'whisper-server.exe' : 'whisper-server';
  const rel = path.join('whisper', `${process.platform}-${process.arch}`, exe);
  const candidates = [
    process.env.OPERATOR_WHISPER_BIN,
    process.resourcesPath && path.join(process.resourcesPath, rel),
    path.join(__dirname, '..', '..', 'vendor', rel),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

class WhisperEngine {
  constructor(dir, { idleMs = 10 * 60 * 1000 } = {}) {
    this.dir = path.join(dir, 'whisper-models');
    this.idleMs = idleMs;
    this.downloads = new Map();
    this.proc = null; // { child, port, token, model, ready }
  }

  fileFor(id) { const c = CATALOG.find((x) => x.id === id); return c ? path.join(this.dir, c.file) : null; }
  available() { return !!binaryPath(); }

  list() {
    return CATALOG.map((c) => {
      const f = this.fileFor(c.id);
      const installed = fs.existsSync(f);
      return { ...c, installed, bytes: installed ? fs.statSync(f).size : 0, downloading: this.downloads.has(c.id), default: c.id === DEFAULT_MODEL };
    });
  }

  /** One-time model download, streamed to disk. onProgress(received, total). */
  async download(id, onProgress = () => {}) {
    const c = CATALOG.find((x) => x.id === id);
    if (!c) throw new Error(`Unknown Whisper model ${id}`);
    if (this.downloads.has(id)) throw new Error('Already downloading.');
    const ac = new AbortController();
    this.downloads.set(id, ac);
    const dest = this.fileFor(id), tmp = dest + '.part';
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const base = process.env.OPERATOR_WHISPER_MODEL_BASE || HF;
      const res = await fetch(`${base}/${c.file}`, { signal: ac.signal, redirect: 'follow' });
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || c.size * 1e6;
      const fh = await fsp.open(tmp, 'w');
      let got = 0, last = 0;
      try {
        for await (const chunk of res.body) {
          await fh.write(chunk);
          got += chunk.length;
          if (Date.now() - last > 150) { last = Date.now(); onProgress(got, total); }
        }
      } finally { await fh.close(); }
      onProgress(got, total);
      if (got !== total) throw new Error(`Download incomplete (${got} of ${total} bytes).`);
      const head = Buffer.alloc(4);
      const fd = fs.openSync(tmp, 'r'); fs.readSync(fd, head, 0, 4, 0); fs.closeSync(fd);
      // ggml model files start with the magic 0x67676d6c ("ggml", little-endian "lmgg").
      if (head.readUInt32LE(0) !== 0x67676d6c) throw new Error('The downloaded file is not a Whisper (ggml) model.');
      await fsp.rename(tmp, dest);
      return { id, bytes: got };
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      if (ac.signal.aborted) throw new Error('Download cancelled.');
      throw e;
    } finally {
      this.downloads.delete(id);
    }
  }

  cancel(id) { this.downloads.get(id)?.abort(); }

  async remove(id) {
    if (this.proc?.model === id) this.stop();
    await fsp.rm(this.fileFor(id), { force: true });
  }

  /** Starts (or reuses) the helper with `id` loaded. */
  async ensure(id) {
    const bin = binaryPath();
    if (!bin) throw new Error('The Whisper engine isn\'t built. Run `npm run build:whisper`, or switch to Vosk in Settings → Voice.');
    const model = this.fileFor(id);
    if (!model || !fs.existsSync(model)) throw new Error('That Whisper model is not installed.');
    if (this.proc && this.proc.model === id && !this.proc.dead) return this.proc.ready;
    this.stop();
    const port = await freePort();
    const token = crypto.randomBytes(12).toString('hex');
    const c = CATALOG.find((x) => x.id === id);
    const threads = Math.max(2, Math.min(8, os.cpus().length - 2));
    const child = spawn(bin, [
      '--host', '127.0.0.1', '--port', String(port), '--request-path', `/${token}`,
      '-m', model, '-t', String(threads), '-l', c.english ? 'en' : 'auto', '--no-timestamps',
      '--public', path.join(os.tmpdir(), 'operator-whisper-none'),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const proc = { child, port, token, model: id, log: '' };
    const keep = (d) => { proc.log = (proc.log + d).slice(-4000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('exit', (code) => { proc.dead = true; proc.exitCode = code; if (this.proc === proc) this.proc = null; });
    this.proc = proc;
    proc.ready = (async () => {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        if (proc.dead) throw new Error(`The Whisper engine stopped while loading (exit ${proc.exitCode}). ${proc.log.trim().split('\n').slice(-3).join(' ')}`);
        // The server prints nothing reliable when ready; it answers on the private path once listening.
        try { const r = await fetch(`http://127.0.0.1:${port}/${token}/`, { method: 'GET' }); if (r.status < 500) return proc; } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      this.stop();
      throw new Error('The Whisper engine took too long to start.');
    })();
    proc.ready.catch(() => {});
    return proc.ready;
  }

  /** Transcribes 16 kHz mono 16-bit PCM WAV bytes. */
  async transcribe(wav, { id = DEFAULT_MODEL, language } = {}) {
    const proc = await this.ensure(id);
    this.touch();
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
    form.append('response_format', 'json');
    form.append('temperature', '0.0');
    form.append('temperature_inc', '0.2');
    const c = CATALOG.find((x) => x.id === id);
    if (!c.english && language) form.append('language', language);
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${proc.port}/${proc.token}/inference`, { method: 'POST', body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(`Whisper failed: ${data.error || `HTTP ${res.status}`}`);
    this.touch();
    return { text: cleanTranscript(data.text || ''), ms: Date.now() - t0 };
  }

  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), this.idleMs);
    this.idleTimer.unref?.();
  }

  stop() {
    clearTimeout(this.idleTimer);
    const p = this.proc;
    this.proc = null;
    if (p && !p.dead) { try { p.child.kill(); } catch {} }
  }
}

/** Whisper marks silence and noises with bracketed tags; drop them and tidy spacing. */
function cleanTranscript(t) {
  return String(t)
    .replace(/\[(BLANK_AUDIO|MUSIC|NOISE|SOUND|silence|inaudible)[^\]]*\]/gi, '')
    .replace(/\((?:music|silence|noise|inaudible|blank audio)[^)]*\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { WhisperEngine, CATALOG, DEFAULT_MODEL, binaryPath, cleanTranscript };
