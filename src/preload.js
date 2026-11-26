'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(channel, ...args) {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

contextBridge.exposeInMainWorld('api', {
  config: {
    get: () => call('config:get'),
    update: (patch) => call('config:update', patch),
    setApiKey: (providerId, key) => call('config:setApiKey', providerId, key),
  },
  models: { list: (providerId) => call('models:list', providerId), contextWindow: (providerId, model, opts) => call('models:contextWindow', providerId, model, opts) },
  provider: { test: (p) => call('provider:test', p) },
  anthropic: {
    status: () => call('anthropic:status'),
    login: () => call('anthropic:login'),
    cancelLogin: () => call('anthropic:cancelLogin'),
    logout: () => call('anthropic:logout'),
  },
  connectors: {
    list: () => call('connectors:list'),
    gmailConnect: (creds) => call('connectors:gmail:connect', creds),
    gmailDisconnect: () => call('connectors:gmail:disconnect'),
    gmailCancel: () => call('connectors:gmail:cancel'),
    gmailSaveClient: (creds) => call('connectors:gmail:saveClient', creds),
    gcalConnect: () => call('connectors:gcal:connect'),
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
    pick: () => call('workspace:pick'),
    files: (cwd, q) => call('workspace:files', cwd, q),
    starters: (cwd) => call('workspace:starters', cwd),
  },
  sessions: { list: () => call('sessions:list') },
  files: {
    stat: (cwd, paths) => call('files:stat', cwd, paths),
    read: (cwd, p) => call('files:read', cwd, p),
    open: (cwd, p, line) => call('files:open', cwd, p, line),
    reveal: (cwd, p) => call('files:reveal', cwd, p),
  },
  localnet: { probe: (url) => call('localnet:probe', url), openSettings: () => call('localnet:openSettings') },
  projects: {
    list: () => call('projects:list'),
    create: (o) => call('project:create', o),
    update: (id, patch) => call('project:update', id, patch),
    pickFolder: (id) => call('project:pickFolder', id),
    remove: (id) => call('project:remove', id),
  },
  session: {
    create: (o) => call('session:create', o),
    load: (id) => call('session:load', id),
    update: (id, patch) => call('session:update', id, patch),
    delete: (id) => call('session:delete', id),
    move: (id, projectId) => call('session:move', id, projectId),
    send: (id, content, opts) => call('session:send', id, content, opts),
    abort: (id) => call('session:abort', id),
    cancelJob: (id, jobId) => call('session:cancelJob', id, jobId),
    jobDetail: (id, jobId) => call('session:jobDetail', id, jobId),
    retry: (id, opts) => call('session:retry', id, opts),
    rewindInfo: (id, msgId) => call('session:rewindInfo', id, msgId),
    rewind: (id, msgId, opts) => call('session:rewind', id, msgId, opts),
    fork: (id, msgId) => call('session:fork', id, msgId),
    clearQueue: (id) => call('session:clearQueue', id),
    compact: (id, instr) => call('session:compact', id, instr),
    context: (id) => call('session:context', id),
    init: (id) => call('session:init', id),
    revert: (id, paths) => call('session:revert', id, paths),
    fileDiff: (id, file) => call('session:fileDiff', id, file),
    refreshContextWindow: (id) => call('session:refreshContextWindow', id),
    suggest: (id) => call('session:suggest', id),
    clear: (id) => call('session:clear', id),
    export: (id) => call('session:export', id),
  },
  permission: { respond: (requestId, answer) => call('permission:respond', requestId, answer) },
  attachments: { pick: (kind) => call('attachments:pick', kind), resolve: (paths) => call('attachments:resolve', paths) },
  voice: {
    transcribe: (audio, mime) => call('voice:transcribe', audio, mime),
    askMic: () => call('media:askMic'),
    models: () => call('voice:models'),
    modelUrl: (id) => call('voice:modelUrl', id),
    download: (id) => call('voice:download', id),
    cancelDownload: (id) => call('voice:cancelDownload', id),
    importModel: () => call('voice:importModel'),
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
  storage: { info: () => call('storage:info'), clear: (kind) => call('storage:clear', kind), reveal: () => call('storage:reveal') },
  mcp: { status: () => call('mcp:status'), restart: () => call('mcp:restart') },
  shell: {
    openExternal: (u) => call('shell:openExternal', u),
    openPath: (p) => call('shell:openPath', p),
    reveal: (p) => call('shell:reveal', p),
  },
  web: {
    status: () => call('web:status'),
    update: (patch) => call('web:update', patch),
    setPassword: (pw) => call('web:setPassword', pw),
    signOutAll: () => call('web:signOutAll'),
    tailscale: () => call('web:tailscale'),
    setTailscale: (mode) => call('web:setTailscale', mode),
  },
  scheduled: {
    list: () => call('scheduled:list'),
    create: (t) => call('scheduled:create', t),
    update: (id, patch) => call('scheduled:update', id, patch),
    delete: (id) => call('scheduled:delete', id),
    run: (id) => call('scheduled:run', id),
    preview: (schedule) => call('scheduled:preview', schedule),
  },
  app: { info: () => call('app:info') },
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return null; } },
  on: (channel, fn) => {
    const allowed = ['agent:event', 'menu', 'mcp:status', 'voice:progress', 'localnet', 'scheduled', 'scheduled:started', 'scheduled:open'];
    if (!allowed.includes(channel)) throw new Error('channel not allowed');
    const h = (_e, payload) => fn(payload);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
});
