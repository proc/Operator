// In a browser (web access), there's no Electron preload, so build the same `window.api` on top of
// the web server: each call is POST /api/call, and events arrive over /api/events. In the app this
// file does nothing. Mirrors src/preload.js; keep the two in step.
(() => {
  if (window.api) return;
  document.documentElement.classList.add('is-web');

  // Binary values (audio for transcription) travel as base64.
  const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const encode = (v) => {
    if (v instanceof ArrayBuffer) return { __b64: toB64(new Uint8Array(v)) };
    if (ArrayBuffer.isView(v)) return { __b64: toB64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
    if (v === undefined) return { __u: 1 }; // JSON would turn it into null, and `opts = {}` defaults need undefined
    if (Array.isArray(v)) return v.map(encode);
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)]));
    return v;
  };
  const decode = (v) => {
    if (v && typeof v === 'object' && typeof v.__b64 === 'string') { const b = atob(v.__b64); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
    return v;
  };

  const signedOut = () => { location.href = '/login'; };
  async function call(channel, ...args) {
    let r;
    try {
      r = await fetch('/api/call', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Operator-Request': '1' }, body: JSON.stringify({ channel, args: encode(args) }) });
    } catch { throw new Error('Can’t reach Operator. Is the computer awake and online?'); }
    if (r.status === 401) { signedOut(); throw new Error('Signed out'); }
    const j = await r.json().catch(() => ({ ok: false, error: `Error ${r.status}` }));
    if (!j.ok) throw new Error(j.error);
    return decode(j.value);
  }

  // One event stream for every listener.
  const listeners = new Map(); // channel -> Set<fn>
  let es;
  const connect = () => {
    es = new EventSource('/api/events');
    es.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      for (const fn of listeners.get(m.channel) || []) { try { fn(m.payload); } catch (err) { console.error(err); } }
    };
    es.onerror = async () => {
      // EventSource retries by itself; if the sign-in ended, go back to the sign-in page.
      if (es.readyState === EventSource.CLOSED) {
        const r = await fetch('/api/call', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Operator-Request': '1' }, body: '{"channel":"app:info","args":[]}' }).catch(() => null);
        if (r?.status === 401) signedOut(); else setTimeout(connect, 2000);
      }
    };
  };
  connect();

  // A folder on the computer running Operator, typed in (there's no folder picker over the web).
  // `gone` is a project whose folder no longer exists: the question says so.
  const askFolder = (_id, gone) => {
    const p = prompt(`${gone?.missing ? `The folder for “${gone.name}” no longer exists (${gone.cwd}). Choose a different workspace folder.\n\n` : ''}Folder on the computer running Operator (full path, e.g. ~/src/app):`);
    return Promise.resolve(p && p.trim() ? p.trim() : null);
  };
  const desktopOnly = () => Promise.reject(new Error('Only available in the Operator app on the computer itself'));

  window.api = {
    isWeb: true,
    config: {
      get: () => call('config:get'),
      update: (patch) => call('config:update', patch),
      setApiKey: (providerId, key) => call('config:setApiKey', providerId, key),
    },
    models: { list: (providerId) => call('models:list', providerId), contextWindow: (providerId, model, opts) => call('models:contextWindow', providerId, model, opts), setContextWindow: (providerId, model, n) => call('models:setContextWindow', providerId, model, n) },
    provider: { test: (p) => call('provider:test', p) },
    anthropic: {
      status: () => call('anthropic:status'),
      login: desktopOnly,
      cancelLogin: () => call('anthropic:cancelLogin'),
      logout: () => call('anthropic:logout'),
    },
    connectors: {
      list: () => call('connectors:list'),
      gmailConnect: desktopOnly,
      gmailDisconnect: () => call('connectors:gmail:disconnect'),
      gmailCancel: () => call('connectors:gmail:cancel'),
      gmailSaveClient: (creds) => call('connectors:gmail:saveClient', creds),
      gcalConnect: desktopOnly,
      gcalCancel: () => call('connectors:gcal:cancel'),
      gcalDisconnect: () => call('connectors:gcal:disconnect'),
      githubStart: () => call('connectors:github:start'),
      githubFinish: () => call('connectors:github:finish'),
      githubCancel: () => call('connectors:github:cancel'),
      githubToken: (token) => call('connectors:github:token', token),
      githubUseGh: () => call('connectors:github:gh'),
      githubDisconnect: () => call('connectors:github:disconnect'),
    },
    workspace: {
      pick: askFolder,
      files: (cwd, q) => call('workspace:files', cwd, q),
      starters: (cwd) => call('workspace:starters', cwd),
    },
    sessions: { list: () => call('sessions:list') },
    search: { query: (q, opts) => call('search:query', q, opts) },
    files: {
      stat: (cwd, paths) => call('files:stat', cwd, paths),
      read: (cwd, p) => call('files:read', cwd, p),
      open: desktopOnly,
      reveal: desktopOnly,
    },
    localnet: { probe: (url) => call('localnet:probe', url), openSettings: desktopOnly },
    projects: {
      list: () => call('projects:list'),
      create: (o) => call('project:create', o),
      update: (id, patch) => call('project:update', id, patch),
      pickFolder: askFolder,
      remove: (id) => call('project:remove', id),
    },
    session: Object.fromEntries(['create', 'load', 'update', 'delete', 'move', 'send', 'abort', 'cancelJob', 'jobDetail', 'subagent', 'messageSubagent', 'stopSubagent', 'deleteSubagent', 'renameSubagent', 'clearSubagents', 'retry', 'resumeTasks', 'rewindInfo', 'rewind', 'fork', 'clearQueue', 'compact', 'context', 'init', 'revert', 'fileDiff', 'refreshContextWindow', 'suggest', 'clear', 'export']
      .map((k) => [k, (...a) => call(`session:${k}`, ...a)])),
    permission: { respond: (requestId, answer) => call('permission:respond', requestId, answer) },
    attachments: { pick: desktopOnly, resolve: (paths) => call('attachments:resolve', paths) },
    voice: {
      transcribe: (audio, mime) => call('voice:transcribe', audio, mime),
      askMic: () => Promise.resolve(true), // the browser asks for the microphone itself
      models: () => call('voice:models'),
      modelUrl: (id) => call('voice:modelUrl', id),
      download: (id) => call('voice:download', id),
      cancelDownload: (id) => call('voice:cancelDownload', id),
      importModel: desktopOnly,
      removeModel: (id) => call('voice:removeModel', id),
      whisper: {
        status: () => call('whisper:status'),
        download: (id) => call('whisper:download', id),
        cancel: (id) => call('whisper:cancel', id),
        remove: (id) => call('whisper:remove', id),
        warm: (id) => call('whisper:warm', id),
        transcribe: (wav, opts) => call('whisper:transcribe', wav, opts),
      },
    },
    storage: { info: () => call('storage:info'), clear: (kind) => call('storage:clear', kind), reveal: desktopOnly },
    mcp: { status: () => call('mcp:status'), restart: () => call('mcp:restart') },
    shell: {
      // Links open in this browser; files and folders live on the other computer.
      openExternal: (u) => { if (/^https?:\/\//i.test(String(u))) window.open(u, '_blank', 'noopener'); return Promise.resolve(); },
      openPath: desktopOnly,
      reveal: desktopOnly,
    },
    web: { signOut: () => fetch('/logout', { method: 'POST', headers: { 'X-Operator-Request': '1' } }).finally(signedOut) },
    scheduled: {
      list: () => call('scheduled:list'),
      create: (t) => call('scheduled:create', t),
      update: (id, patch) => call('scheduled:update', id, patch),
      delete: (id) => call('scheduled:delete', id),
      run: (id) => call('scheduled:run', id),
      preview: (schedule) => call('scheduled:preview', schedule),
    },
    app: { info: () => call('app:info') },
    // The pane's page lives in the desktop app; here it is shown as snapshots, with clicks sent back.
    browser: {
      state: () => call('browser:state'),
      setRect: async () => true,
      setVisible: async () => true,
      setOccluded: async () => true,
      navigate: (url, tab) => call('browser:navigate', url, tab),
      history: (dir) => call('browser:history', dir),
      newTab: (url) => call('browser:newTab', url),
      select: (id) => call('browser:select', id),
      close: (id) => call('browser:close', id),
      devtools: async () => true,
      snapshot: () => call('browser:snapshot'),
      clickAt: (fx, fy) => call('browser:clickAt', fx, fy),
      importSources: desktopOnly,
      importCookies: desktopOnly,
      clearData: desktopOnly,
    },
    pathForFile: () => null,
    on: (channel, fn) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
      return () => listeners.get(channel)?.delete(fn);
    },
  };
})();
