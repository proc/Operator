'use strict';
// Built-in, offline speech recognition models (Vosk). Models are downloaded once (or imported),
// stored as .tar.gz in the app's data folder, and served to the renderer's WebAssembly
// recognizer over the private voskmodel:// protocol. Recognition itself never leaves the machine.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const SCHEME = 'voskmodel';
const BASE = 'https://alphacephei.com/vosk/models';

// Small models (~30–50 MB) keep up with live speech in the WebAssembly engine. The 131 MB English model
// loads and works but measured ~3.3× slower than real time (10.3 s for a 3.1 s clip on an Apple Silicon
// Mac), so it is listed with a warning. Full-size models (1.5–2.4 GB) are too big for this engine.
const CATALOG = [
  { id: 'en-us', name: 'English (US)', file: 'vosk-model-small-en-us-0.15', size: 41 },
  { id: 'en-us-lgraph', name: 'English (US), large', file: 'vosk-model-en-us-0.22-lgraph', size: 131, note: 'Slow in the built-in engine: about 3× slower than real time, so text lags behind while you talk' },
  { id: 'en-in', name: 'English (India)', file: 'vosk-model-small-en-in-0.4', size: 36 },
  { id: 'de', name: 'German', file: 'vosk-model-small-de-0.15', size: 45 },
  { id: 'fr', name: 'French', file: 'vosk-model-small-fr-0.22', size: 41 },
  { id: 'es', name: 'Spanish', file: 'vosk-model-small-es-0.42', size: 39 },
  { id: 'it', name: 'Italian', file: 'vosk-model-small-it-0.22', size: 48 },
  { id: 'pt', name: 'Portuguese', file: 'vosk-model-small-pt-0.3', size: 31 },
  { id: 'nl', name: 'Dutch', file: 'vosk-model-small-nl-0.22', size: 39 },
  { id: 'ru', name: 'Russian', file: 'vosk-model-small-ru-0.22', size: 45 },
  { id: 'ja', name: 'Japanese', file: 'vosk-model-small-ja-0.22', size: 48 },
  { id: 'cn', name: 'Chinese', file: 'vosk-model-small-cn-0.22', size: 42 },
  { id: 'hi', name: 'Hindi', file: 'vosk-model-small-hi-0.22', size: 42 },
];

// ---------------------------------------------------------------- archives

/** Reads a .zip into [{ name, dir, data }]. Supports stored and deflated entries. */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a valid zip file.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff) throw new Error('ZIP64 archives are not supported; extract it and import the folder instead.');
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt zip central directory.');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('Corrupt zip entry.');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    if (name.endsWith('/')) { out.push({ name, dir: true }); continue; }
    if (name.includes('..') || path.isAbsolute(name)) throw new Error(`Unsafe path in archive: ${name}`);
    const data = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (!data) throw new Error(`Unsupported zip compression (method ${method}).`);
    out.push({ name, dir: false, data });
  }
  return out;
}

function tarHeader(name, size, type) {
  const h = Buffer.alloc(512);
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 154);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`Path too long for tar: ${name}`);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  const put = (s, off, len) => h.write(s, off, len, 'utf8');
  const oct = (v, len) => v.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(type === '5' ? 0o755 : 0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(Date.now() / 1000), 12), 136, 12);
  h.fill(0x20, 148, 156);
  put(type, 156, 1);
  put('ustar\0', 257, 6); put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

/** [{ name, dir, data }] -> .tar.gz, ensuring everything sits under one top-level folder. */
function toTarGz(entries, topName) {
  const tops = new Set(entries.map((e) => e.name.split('/')[0]));
  const needTop = tops.size !== 1 || entries.some((e) => !e.name.includes('/') && !e.dir);
  const parts = [];
  const prefix = needTop ? `${topName}/` : '';
  if (needTop) parts.push(tarHeader(prefix, 0, '5'));
  for (const e of entries) {
    const name = prefix + e.name;
    if (e.dir) { parts.push(tarHeader(name.endsWith('/') ? name : name + '/', 0, '5')); continue; }
    parts.push(tarHeader(name, e.data.length, '0'), e.data);
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts), { level: 6 });
}

async function readFolder(dir) {
  const out = [];
  const walk = async (abs, rel) => {
    for (const ent of await fsp.readdir(abs, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const a = path.join(abs, ent.name), r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) { out.push({ name: r + '/', dir: true }); await walk(a, r); }
      else if (ent.isFile()) out.push({ name: r, dir: false, data: await fsp.readFile(a) });
    }
  };
  await walk(dir, '');
  return out;
}

/** A Vosk model has am/ and conf/ (and usually graph/) somewhere under one folder. */
function looksLikeModel(entries) {
  const names = entries.map((e) => e.name);
  return names.some((n) => /(^|\/)am\//.test(n)) && names.some((n) => /(^|\/)conf\//.test(n));
}

// ---------------------------------------------------------------- store

class VoiceModels {
  constructor(dir) {
    this.dir = path.join(dir, 'voice-models');
    this.metaFile = path.join(this.dir, 'models.json');
    this.downloads = new Map(); // id -> AbortController
  }
  meta() { try { return JSON.parse(fs.readFileSync(this.metaFile, 'utf8')); } catch { return {}; } }
  saveMeta(m) { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(this.metaFile, JSON.stringify(m, null, 2)); }
  fileFor(id) { return path.join(this.dir, `${id.replace(/[^\w.-]/g, '_')}.tar.gz`); }

  /** Catalog entries merged with what's installed, plus imported models. */
  list() {
    const meta = this.meta();
    const installed = (id) => meta[id] && fs.existsSync(this.fileFor(id)) ? meta[id] : null;
    const rows = CATALOG.map((c) => ({ ...c, url: `${BASE}/${c.file}.zip`, installed: !!installed(c.id), bytes: installed(c.id)?.bytes || 0, downloading: this.downloads.has(c.id) }));
    for (const [id, m] of Object.entries(meta)) {
      if (CATALOG.some((c) => c.id === id) || !installed(id)) continue;
      rows.push({ id, name: m.name, file: m.file, imported: true, installed: true, bytes: m.bytes });
    }
    return rows;
  }

  /** URL the renderer loads; it changes when the model file changes so stale caches aren't reused. */
  urlFor(id) {
    const m = this.meta()[id];
    if (!m || !fs.existsSync(this.fileFor(id))) return null;
    return `${SCHEME}://model/${encodeURIComponent(id)}-${m.stamp}.tar.gz`;
  }

  async install(id, entries, info) {
    if (!looksLikeModel(entries)) throw new Error('This doesn\'t look like a Vosk model (expected am/ and conf/ folders).');
    const gz = toTarGz(entries, info.file || id);
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.fileFor(id) + '.tmp';
    await fsp.writeFile(tmp, gz);
    await fsp.rename(tmp, this.fileFor(id));
    const meta = this.meta();
    meta[id] = { name: info.name, file: info.file, bytes: gz.length, stamp: crypto.randomBytes(4).toString('hex'), installedAt: Date.now() };
    this.saveMeta(meta);
    return meta[id];
  }

  /** Downloads a catalog model (one time). onProgress(received, total). */
  async download(id, onProgress = () => {}) {
    const c = CATALOG.find((x) => x.id === id);
    if (!c) throw new Error(`Unknown model ${id}`);
    if (this.downloads.has(id)) throw new Error('Already downloading.');
    const ac = new AbortController();
    this.downloads.set(id, ac);
    try {
      const url = process.env.OPERATOR_VOSK_MODEL_BASE ? `${process.env.OPERATOR_VOSK_MODEL_BASE}/${c.file}.zip` : `${BASE}/${c.file}.zip`;
      const res = await fetch(url, { signal: ac.signal });
      if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length')) || c.size * 1e6;
      const chunks = [];
      let got = 0, last = 0;
      for await (const chunk of res.body) {
        chunks.push(Buffer.from(chunk));
        got += chunk.length;
        if (Date.now() - last > 150) { last = Date.now(); onProgress(got, total); }
      }
      onProgress(got, total);
      return await this.install(id, readZip(Buffer.concat(chunks)), { name: c.name, file: c.file });
    } catch (e) {
      if (ac.signal.aborted) throw new Error('Download cancelled.');
      throw e;
    } finally {
      this.downloads.delete(id);
    }
  }

  cancel(id) { this.downloads.get(id)?.abort(); }

  /** Import a model from a folder, .zip or .tar.gz the user picked. */
  async import(p) {
    const st = await fsp.stat(p);
    const base = path.basename(p).replace(/\.(zip|tar\.gz|tgz)$/i, '');
    const id = `custom-${base.replace(/[^\w.-]/g, '_').toLowerCase()}`;
    const info = { name: base, file: base };
    if (st.isDirectory()) return { id, ...(await this.install(id, await readFolder(p), info)) };
    if (/\.zip$/i.test(p)) return { id, ...(await this.install(id, readZip(await fsp.readFile(p)), info)) };
    if (/\.(tar\.gz|tgz)$/i.test(p)) {
      fs.mkdirSync(this.dir, { recursive: true });
      await fsp.copyFile(p, this.fileFor(id));
      const meta = this.meta();
      meta[id] = { name: base, file: base, bytes: st.size, stamp: crypto.randomBytes(4).toString('hex'), installedAt: Date.now() };
      this.saveMeta(meta);
      return { id, ...meta[id] };
    }
    throw new Error('Choose a model folder, a .zip or a .tar.gz.');
  }

  async remove(id) {
    await fsp.rm(this.fileFor(id), { force: true });
    const meta = this.meta();
    delete meta[id];
    this.saveMeta(meta);
  }

  /** protocol.handle handler: serves voskmodel://model/<id>-<stamp>.tar.gz */
  async serve(request) {
    const u = new URL(request.url);
    const m = decodeURIComponent(u.pathname.slice(1)).match(/^(.+)-[0-9a-f]{8}\.tar\.gz$/);
    const file = m && this.fileFor(m[1]);
    if (!file || !fs.existsSync(file)) return new Response('Not found', { status: 404 });
    const data = await fsp.readFile(file);
    return new Response(data, { status: 200, headers: { 'Content-Type': 'application/gzip', 'Content-Length': String(data.length), 'Access-Control-Allow-Origin': '*' } });
  }
}

module.exports = { VoiceModels, CATALOG, SCHEME, readZip, toTarGz, looksLikeModel };
