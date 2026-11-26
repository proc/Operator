'use strict';
// Disk usage reporting and cleanup for Operator's data directory.
const fs = require('fs/promises');
const path = require('path');

const GPU_DIRS = ['GPUCache', 'GPUPersistentCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache'];
const MARKER = '.clear-gpu-cache';

/** Call before app 'ready': deletes GPU shader caches scheduled for removal (they're locked while running). */
function clearPendingGpuCache(userData) {
  const fsSync = require('fs');
  const marker = path.join(userData, MARKER);
  if (!fsSync.existsSync(marker)) return false;
  for (const d of GPU_DIRS) { try { fsSync.rmSync(path.join(userData, d), { recursive: true, force: true }); } catch {} }
  try { fsSync.rmSync(marker, { force: true }); } catch {}
  return true;
}

const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'GPUPersistentCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache', 'Shared Dictionary', 'blob_storage'];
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
  constructor({ userData, sessions, electronSession, isRunning }) {
    this.userData = userData;
    this.sessions = sessions;
    this.ses = electronSession;
    this.isRunning = isRunning;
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
    const [total, cacheSizes, httpCache, records] = await Promise.all([
      dirSize(this.userData),
      Promise.all(CACHE_DIRS.map((d) => dirSize(path.join(this.userData, d)))),
      this.ses?.getCacheSize?.().catch(() => 0) ?? 0,
      this.sessionRecords(),
    ]);
    const cache = Math.max(cacheSizes.reduce((a, b) => a + b, 0), httpCache || 0);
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
      other: Math.max(0, total - cache - sessionBytes),
    };
  }

  /** kind: 'cache' | 'history' | 'old' | 'all' */
  async clear(kind) {
    if (kind === 'cache') {
      if (this.ses) {
        await this.ses.clearCache();
        await this.ses.clearCodeCaches({}).catch(() => {});
        await this.ses.clearStorageData({ storages: ['shadercache', 'cachestorage'] }).catch(() => {});
      }
      // GPU shader caches are in use by the GPU process; remove them on next launch.
      await fs.writeFile(path.join(this.userData, MARKER), String(Date.now())).catch(() => {});
      return { cleared: 'cache', pendingGpuClear: true };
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
