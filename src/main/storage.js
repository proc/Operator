'use strict';
// Disk usage reporting and cleanup for Operator's data directory.
const fs = require('fs/promises');
const path = require('path');

const GPU_DIRS = ['GPUCache', 'GPUPersistentCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache'];
const MARKER = '.clear-gpu-cache';
const PARTITIONS = 'Partitions'; // the built-in browser's profile lives here

/** Call before app 'ready': deletes GPU shader caches scheduled for removal (they're locked while running). */
function clearPendingGpuCache(userData) {
  const fsSync = require('fs');
  const marker = path.join(userData, MARKER);
  if (!fsSync.existsSync(marker)) return false;
  const roots = [userData];
  try { for (const p of fsSync.readdirSync(path.join(userData, PARTITIONS))) roots.push(path.join(userData, PARTITIONS, p)); } catch {}
  for (const root of roots) for (const d of GPU_DIRS) { try { fsSync.rmSync(path.join(root, d), { recursive: true, force: true }); } catch {} }
  try { fsSync.rmSync(marker, { force: true }); } catch {}
  return true;
}

const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'GPUPersistentCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache', 'Shared Dictionary', 'blob_storage'];
// Inside a browser partition, service workers and their offline copies of sites count as cache too.
const PARTITION_CACHE_DIRS = [...CACHE_DIRS, 'Service Worker'];
// The Vosk recognizer keeps an unpacked copy of its model here; it's rebuilt from voice-models on next use.
const MODEL_CACHE_DIR = 'IndexedDB';
const MODEL_DIRS = ['whisper-models', 'voice-models'];
const OLD_DAYS = 30;

async function dirSize(p) {
  let entries;
  try { entries = await fs.readdir(p, { withFileTypes: true }); } catch {
    try { return (await fs.stat(p)).size; } catch { return 0; }
  }
  const sizes = await Promise.all(entries.map(async (e) => {
    const full = path.join(p, e.name);
    if (e.isDirectory()) return dirSize(full);
    if (e.isFile()) { try { return (await fs.stat(full)).size; } catch {} }
    return 0;
  }));
  return sizes.reduce((a, b) => a + b, 0);
}

const bytesOf = (v) => (v == null ? 0 : Buffer.byteLength(JSON.stringify(v)));

class Storage {
  /**
   * @param o.browserSession  () => Session   the built-in browser's session (optional)
   * @param o.whisper, o.voice                speech model stores with list() and remove(id) (optional)
   */
  constructor({ userData, sessions, electronSession, isRunning, browserSession, whisper, voice }) {
    this.userData = userData;
    this.sessions = sessions;
    this.ses = electronSession;
    this.isRunning = isRunning;
    this.browserSession = browserSession || (() => null);
    this.whisper = whisper;
    this.voice = voice;
  }

  /** Bytes under Partitions/, split into what's safely rebuilt (cache) and the rest (cookies, site data). */
  async partitionSizes() {
    const root = path.join(this.userData, PARTITIONS);
    const names = (await fs.readdir(root, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name);
    const [total, ...caches] = await Promise.all([
      dirSize(root),
      ...names.flatMap((n) => PARTITION_CACHE_DIRS.map((d) => dirSize(path.join(root, n, d)))),
    ]);
    const cache = caches.reduce((a, b) => a + b, 0);
    return { cache, data: Math.max(0, total - cache) };
  }

  async sessionRecords() {
    const files = (await fs.readdir(this.sessions.dir).catch(() => [])).filter((f) => f.endsWith('.json'));
    return Promise.all(files.map(async (f) => {
      const id = f.slice(0, -5);
      const file = path.join(this.sessions.dir, f);
      let size = 0, s = this.sessions.cache.get(id);
      try { size = (await fs.stat(file)).size; } catch {}
      if (!s) { try { s = JSON.parse(await fs.readFile(file, 'utf8')); } catch { s = null; } }
      return { id, file, size, s };
    }));
  }

  async info() {
    const [total, cacheSizes, httpCache, records, partitions, modelCache, modelSizes] = await Promise.all([
      dirSize(this.userData),
      Promise.all(CACHE_DIRS.map((d) => dirSize(path.join(this.userData, d)))),
      this.ses?.getCacheSize?.().catch(() => 0) ?? 0,
      this.sessionRecords(),
      this.partitionSizes(),
      dirSize(path.join(this.userData, MODEL_CACHE_DIR)),
      Promise.all(MODEL_DIRS.map((d) => dirSize(path.join(this.userData, d)))),
    ]);
    const cache = Math.max(cacheSizes.reduce((a, b) => a + b, 0), httpCache || 0) + partitions.cache + modelCache;
    const models = modelSizes.reduce((a, b) => a + b, 0);
    const cutoff = Date.now() - OLD_DAYS * 864e5;
    let sessionBytes = 0, snapshots = 0, archived = 0, oldCount = 0, oldBytes = 0;
    for (const r of records) {
      sessionBytes += r.size;
      if (!r.s) continue;
      snapshots += bytesOf(r.s.checkpoints);
      archived += bytesOf(r.s.archived);
      if ((r.s.updatedAt || 0) < cutoff && !r.s.pinned) { oldCount++; oldBytes += r.size; }
    }
    const pendingGpuClear = await fs.stat(path.join(this.userData, MARKER)).then(() => true, () => false);
    return {
      path: this.userData,
      total,
      cache,
      pendingGpuClear,
      sessions: { count: records.length, bytes: sessionBytes, history: snapshots + archived, snapshots, archived, oldCount, oldBytes, oldDays: OLD_DAYS },
      models,
      browser: partitions.data,
      other: Math.max(0, total - cache - sessionBytes - models - partitions.data),
    };
  }

  /** kind: 'cache' | 'models' | 'history' | 'old' | 'all' */
  async clear(kind) {
    if (kind === 'cache') {
      if (this.ses) {
        await this.ses.clearCache();
        await this.ses.clearCodeCaches({}).catch(() => {});
        await this.ses.clearStorageData({ storages: ['shadercache', 'cachestorage', 'indexdb'] }).catch(() => {});
      }
      // The built-in browser's caches; cookies and site data (sign-ins) are left alone.
      const bs = this.browserSession();
      if (bs) {
        await bs.clearCache().catch(() => {});
        await bs.clearCodeCaches({}).catch(() => {});
        await bs.clearStorageData({ storages: ['shadercache', 'cachestorage', 'serviceworkers'] }).catch(() => {});
      }
      // GPU shader caches are in use by the GPU process; remove them on next launch.
      await fs.writeFile(path.join(this.userData, MARKER), String(Date.now())).catch(() => {});
      return { cleared: 'cache', pendingGpuClear: true };
    }
    if (kind === 'models') {
      let n = 0;
      for (const store of [this.whisper, this.voice]) {
        for (const m of store?.list() || []) if (m.installed) { await store.remove(m.id); n++; }
      }
      await this.ses?.clearStorageData({ storages: ['indexdb'] }).catch(() => {}); // the recognizer's unpacked copy
      return { cleared: 'models', count: n };
    }
    const records = await this.sessionRecords();
    const cutoff = Date.now() - OLD_DAYS * 864e5;
    let n = 0, skipped = 0;
    const removed = [];
    for (const r of records) {
      if (!r.s) continue;
      if (this.isRunning(r.id)) { skipped++; continue; }
      if (kind === 'history') {
        if (!r.s.checkpoints && !r.s.archived) continue;
        const s = this.sessions.cache.get(r.id) || r.s;
        delete s.checkpoints;
        delete s.archived;
        this.sessions.save(s, true);
        n++;
      } else if (kind === 'old' ? (r.s.updatedAt || 0) < cutoff && !r.s.pinned : kind === 'all') {
        await this.sessions.remove(r.id);
        removed.push(r.id);
        n++;
      }
    }
    return { cleared: kind, count: n, skipped, removed };
  }
}

module.exports = { Storage, dirSize, clearPendingGpuCache };
