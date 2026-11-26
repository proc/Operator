'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, nativeTheme, Menu, systemPreferences, protocol, session: electronSession } = require('electron');
const path = require('path');

// Rendered from icon.svg by scripts/build-icon.js. The packaged app uses its bundle icon (icon.icns);
// this file is only for running from source and for Windows/Linux windows.
const APP_ICON = path.join(__dirname, '..', '..', 'assets', 'icon.png');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { Agent } = require('./agent');
const { Connectors } = require('./connectors');
const { VoiceModels, SCHEME: VOSK_SCHEME } = require('./voice');
const { WhisperEngine } = require('./whisper');

// Offline speech models are served to the renderer's WebAssembly recognizer over a private scheme.
protocol.registerSchemesAsPrivileged([{ scheme: VOSK_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
const { ConfigStore, SessionStore } = require('./store');
const { unifiedDiff } = require('./diff');
const { Projects, DEFAULT_ID: DEFAULT_PROJECT } = require('./projects');
const { MCPManager } = require('./mcp');
const { listModels, transcribe } = require('./llm');
const attachments = require('./attachments');
const models = require('./models');
const { Storage, clearPendingGpuCache } = require('./storage');
const { INIT_PROMPT } = require('./prompt');

// GUI apps on macOS/Linux don't inherit the login shell PATH; recover it so
// tools like rg, git, node, python resolve as they do in a terminal.
function fixPath() {
  if (process.platform === 'win32') return;
  try {
    const sh = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(sh, ['-ilc', 'printf "__PATH__%s__PATH__" "$PATH"'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/__PATH__(.*)__PATH__/);
    if (m && m[1]) process.env.PATH = m[1];
  } catch {}
}
fixPath();

app.setName('Operator');
if (process.env.OPERATOR_USER_DATA) app.setPath('userData', process.env.OPERATOR_USER_DATA);
// One copy per settings folder: a second launch (Finder, Dock, `open`, or the packaged app while
// `npm start` runs) focuses the existing window instead of starting another copy that would write
// the same session files. Automated UI checks run many copies side by side, so they're exempt.
if (!process.env.OPERATOR_SCREENSHOT && !app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => {
  if (!app.isReady()) return;
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
});
const userData = app.getPath('userData');
clearPendingGpuCache(userData);
let config, sessions, projects, connectors, voiceModels, whisper;
const mcp = new MCPManager();
const agents = new Map(); // sessionId -> Agent
const pendingPermissions = new Map(); // requestId -> { resolve, sessionId }
let win;
let permSeq = 0;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** Sessions work in their project's folder; keep `cwd` in step when the project's folder changes. */
function syncProject(s) {
  const p = projects.forSession(s);
  if (s.projectId && s.projectId !== p.id) delete s.projectId; // its project was removed: now in Default
  if (p && s.cwd !== p.cwd) {
    s.cwd = p.cwd;
    agents.get(s.id)?.fileState.clear();
    if (s.messages?.length) sessions.save(s);
  }
  return s;
}
async function loadSession(id) { return syncProject(await sessions.load(id)); }

function getAgent(session) {
  let a = agents.get(session.id);
  if (a) return a;
  a = new Agent({
    session,
    getConfig: () => config.get(),
    mcp,
    connectors,
    persist: () => sessions.save(session),
    emit: (type, payload) => send('agent:event', { sessionId: session.id, type, ...payload }),
    requestPermission: (req) =>
      new Promise((resolve) => {
        const requestId = `perm_${++permSeq}`;
        pendingPermissions.set(requestId, { resolve, sessionId: session.id, req });
        const { signal, ...rest } = req;
        signal?.addEventListener('abort', () => {
          if (pendingPermissions.delete(requestId)) {
            send('agent:event', { sessionId: session.id, type: 'permission:cancel', requestId });
            resolve({ decision: 'deny' });
          }
        }, { once: true });
        send('agent:event', { sessionId: session.id, type: 'permission', requestId, ...rest });
        if (win && !win.isFocused() && process.platform === 'darwin') app.dock?.bounce('informational');
      }),
  });
  agents.set(session.id, a);
  return a;
}

/**
 * If a provider is on the local network, connect to it once at startup: on macOS that makes the
 * system ask for Local Network access now rather than on the first message, and if access is
 * blocked the window explains how to allow it.
 */
async function checkLocalNetwork() {
  if (process.platform !== 'darwin' || process.env.OPERATOR_SCREENSHOT) return;
  const { lanTarget, probe } = require('./localnet');
  const cfg = config.get();
  const providers = [...cfg.providers].sort((a, b) => (b.id === cfg.activeProviderId) - (a.id === cfg.activeProviderId));
  for (const p of providers) {
    const t = lanTarget(p.baseURL);
    if (!t) continue;
    const status = await probe(p.baseURL);
    if (status === 'blocked') send('localnet', { status, host: t.label, url: p.baseURL, provider: p.name || t.label });
    return; // one check is enough: the permission covers every local address
  }
}

/** Saved window bounds, if they're still on a connected display; otherwise a centered default. */
function windowBounds() {
  const { screen } = require('electron');
  const saved = config.get().windowBounds;
  const area = screen.getPrimaryDisplay().workArea;
  const fit = (b) => ({ width: Math.min(b.width || 1360, area.width), height: Math.min(b.height || 900, area.height) });
  if (!saved || !(saved.width > 0) || !(saved.height > 0)) return fit({});
  if (saved.x == null || saved.y == null) return fit(saved);
  // At least 120×80 px of the window (including its title bar) must be on some display.
  const onScreen = screen.getAllDisplays().some(({ workArea: a }) => {
    const w = Math.min(saved.x + saved.width, a.x + a.width) - Math.max(saved.x, a.x);
    const top = Math.max(saved.y, a.y), h = Math.min(saved.y + saved.height, a.y + a.height) - top;
    return w >= 120 && h >= 80 && saved.y >= a.y - 10 && saved.y <= a.y + a.height - 40;
  });
  return onScreen ? saved : fit(saved); // no x/y: Electron centers it
}

function createWindow() {
  const bounds = windowBounds();
  win = new BrowserWindow({
    ...bounds,
    minWidth: 760,
    minHeight: 500,
    title: 'Operator',
    icon: APP_ICON,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 19 }, // vertically centred in the 52px title bar
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#151517' : '#fbfbfa',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.webContents.once('did-finish-load', () => checkLocalNetwork());
  // Never stay invisible: if the page is slow to paint, show the window anyway.
  const showTimer = setTimeout(() => { if (win && !win.isDestroyed() && !win.isVisible()) win.show(); }, 3000);
  win.once('show', () => clearTimeout(showTimer));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });
  let t;
  const saveBounds = () => { clearTimeout(t); t = setTimeout(() => { if (!win.isDestroyed() && !win.isMaximized()) config.update({ windowBounds: win.getBounds() }); }, 500); };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  if (process.argv.includes('--dev')) win.webContents.openDevTools({ mode: 'detach' });

  // Headless smoke test: capture a screenshot after load and quit.
  if (process.env.OPERATOR_SCREENSHOT) {
    win.webContents.on('console-message', (e) => { if (e.level !== 'info' && e.level !== 'verbose' || /error/i.test(e.message)) console.log('[renderer]', e.level, e.message, e.sourceId || '', e.lineNumber || ''); });
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        if (process.env.OPERATOR_EXEC_JS) {
          try { await win.webContents.executeJavaScript(fs.readFileSync(process.env.OPERATOR_EXEC_JS, 'utf8')); } catch (e) { console.error('exec failed', e); }
        }
        await new Promise((r) => setTimeout(r, 400));
        win.webContents.invalidate();
        await new Promise((r) => setTimeout(r, 300));
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.OPERATOR_SCREENSHOT, img.toPNG());
        app.quit();
      }, Number(process.env.OPERATOR_SCREENSHOT_DELAY || 1500));
    });
  }
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const cmd = (name) => () => send('menu', name);
  const template = [
    ...(isMac ? [{ role: 'appMenu', submenu: [{ role: 'about' }, { type: 'separator' }, { label: 'Settings…', accelerator: 'Cmd+,', click: cmd('settings') }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] }] : []),
    { label: 'File', submenu: [
      { label: 'New Session', accelerator: 'CmdOrCtrl+N', click: cmd('new-session') },
      { label: 'New Project…', accelerator: 'CmdOrCtrl+O', click: cmd('open-workspace') },
      { type: 'separator' },
      ...(isMac ? [] : [{ label: 'Settings', accelerator: 'Ctrl+,', click: cmd('settings') }]),
      isMac ? { role: 'close' } : { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: cmd('toggle-sidebar') },
      { label: 'Toggle Inspector', accelerator: 'CmdOrCtrl+I', click: cmd('toggle-inspector') },
      { label: 'Command Palette', accelerator: 'CmdOrCtrl+K', click: cmd('palette') },
      { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      { type: 'separator' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }, { role: 'reload' },
    ] },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------------ IPC

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; } catch (err) { return { ok: false, error: err.message || String(err) }; }
  });
}

function registerIpc() {
  handle('config:get', () => config.public());
  handle('config:update', async (patch) => {
    // Projects change only through project:* (Settings saves a whole, possibly stale, config).
    if (patch) { delete patch.projects; delete patch.lastProjectId; }
    const before = JSON.stringify(config.get().mcpServers || {});
    const r = config.update(patch);
    if (patch.providers) models.clearCache();
    if (patch.mcpServers && JSON.stringify(patch.mcpServers) !== before) syncMcp();
    return r;
  });
  handle('config:setApiKey', (providerId, key) => {
    const providers = config.get().providers.map((p) => (p.id === providerId ? { ...p, apiKey: key } : p));
    return config.update({ providers });
  });
  handle('models:list', async (providerId) => {
    models.clearCache(providerId); // reloading the list also re-checks each model's context window
    const p = config.get().providers.find((x) => x.id === providerId);
    if (!p) throw new Error('Unknown provider');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15000);
    return listModels(p, ac.signal);
  });
  handle('models:contextWindow', async (providerId, model, opts = {}) => {
    const cfg = config.get();
    const p = cfg.providers.find((x) => x.id === providerId) || cfg.providers.find((x) => x.id === cfg.activeProviderId);
    const r = await models.resolveContextWindow(p, model || p?.defaultModel, { fresh: !!opts.fresh });
    return { contextWindow: r.contextWindow || Number(cfg.contextWindow || 128000), source: r.contextWindow ? r.source : 'fallback' };
  });
  handle('provider:test', async (provider) => {
    const old = config.get().providers.find((x) => x.id === provider.id);
    const p = { ...provider, apiKey: provider.apiKey ?? old?.apiKey };
    const { streamChat } = require('./llm');
    const started = Date.now();
    const isClaude = p.type === 'anthropic';
    const r = await streamChat({ provider: { ...p, maxRetries: 1 }, model: p.defaultModel, messages: [{ role: 'user', content: 'Reply with the single word: pong' }], maxTokens: isClaude ? 2048 : 200, reasoningEffort: isClaude ? 'minimal' : undefined });
    return { ms: Date.now() - started, reply: r.content.slice(0, 100), reasoning: !!r.reasoning, usage: r.usage };
  });

  handle('workspace:pick', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const dir = r.filePaths[0];
    const recent = [dir, ...(config.get().recentWorkspaces || []).filter((d) => d !== dir)].slice(0, 12);
    config.update({ recentWorkspaces: recent, lastWorkspace: dir });
    return dir;
  });
  // "Sign in with Anthropic" (API account, via the ant CLI profile "operator").
  // macOS Local Network permission (see localnet.js).
  handle('localnet:probe', (url) => require('./localnet').probe(url));
  handle('localnet:openSettings', () => shell.openExternal(require('./localnet').SETTINGS_URL));
  handle('anthropic:status', () => require('./anthropic-login').status());
  handle('anthropic:login', () => require('./anthropic-login').login());
  handle('anthropic:cancelLogin', () => { require('./anthropic-login').cancel(); return true; });
  handle('anthropic:logout', () => require('./anthropic-login').logout());
  handle('connectors:list', () => connectors.list());
  handle('connectors:gmail:connect', async (creds) => {
    const r = await connectors.gmail.connect(creds || {});
    return { ...r, list: connectors.list() };
  });
  handle('connectors:gmail:cancel', () => { connectors.gmail.cancel?.(); connectors.gmail.cancel = null; return true; });
  handle('connectors:gmail:disconnect', async () => { await connectors.gmail.disconnect(); return connectors.list(); });
  handle('connectors:gmail:saveClient', ({ clientId, clientSecret } = {}) => {
    const patch = { customClient: true };
    if (clientId != null) patch.clientId = String(clientId).trim();
    if (clientSecret) patch.clientSecret = String(clientSecret).trim();
    connectors.gmail.store.set(patch);
    return connectors.list();
  });
  handle('workspace:starters', (cwd) => require('./starters').starterSuggestions(cwd));
  handle('workspace:files', async (cwd, query) => {
    // Lightweight file list for @-mentions
    const { glob } = require('./tools/search');
    const r = await glob.run({ pattern: query ? `**/*${query.replace(/[*?[\]{}]/g, '')}*` : '**/*' }, { cwd });
    return r.content.startsWith('No files') ? [] : r.content.split('\n').filter((l) => l && !l.startsWith('[')).slice(0, 50);
  });

  handle('sessions:list', async () => {
    const waiting = new Set([...pendingPermissions.values()].map((v) => v.sessionId));
    return (await sessions.list()).map((x) => {
      const p = projects.forSession(x);
      const a = agents.get(x.id);
      return { ...x, projectId: p.id, cwd: p.cwd, running: !!a?.running, waiting: waiting.has(x.id), bgJobs: a ? a.jobs.list().filter((j) => j.status === 'running').length : 0 };
    });
  });
  handle('projects:list', () => projects.list());
  handle('project:create', async ({ name, cwd } = {}) => {
    if (!cwd) {
      const r = await dialog.showOpenDialog(win, { title: 'New project', message: 'Choose the project’s workspace folder', buttonLabel: 'Create Project', properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths[0]) return null;
      cwd = r.filePaths[0];
    }
    const existing = projects.byCwd(cwd);
    if (existing) return { ...existing, existed: true };
    return projects.create({ name, cwd });
  });
  handle('project:update', (id, patch) => {
    const p = projects.update(id, patch || {});
    if (patch?.cwd) for (const s of sessions.cache.values()) if (projects.forSession(s).id === id) syncProject(s);
    return p;
  });
  handle('project:pickFolder', async (id) => {
    const cur = projects.get(id);
    const r = await dialog.showOpenDialog(win, { title: 'Change workspace folder', defaultPath: cur?.cwd, buttonLabel: 'Use Folder', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    return r.filePaths[0];
  });
  handle('project:remove', (id) => {
    projects.remove(id);
    for (const s of sessions.cache.values()) if (s.projectId === id) syncProject(s);
    return true;
  });
  handle('session:move', async (id, projectId) => {
    const s = await loadSession(id);
    const p = projects.get(projectId) || projects.default();
    if (p.id === DEFAULT_PROJECT) delete s.projectId; else s.projectId = p.id;
    syncProject(s);
    sessions.save(s);
    return { cwd: s.cwd, projectId: p.id };
  });
  handle('session:create', ({ cwd, projectId } = {}) => {
    const cfg = config.get();
    const p = cfg.providers.find((x) => x.id === cfg.activeProviderId) || cfg.providers[0];
    // A folder (Open Workspace…) means that folder's project, created if needed.
    const project = cwd ? projects.forCwd(cwd) : (projectId && projects.get(projectId)) || projects.default();
    const s = sessions.create({ cwd: project.cwd, providerId: p?.id, model: p?.defaultModel, mode: cfg.defaultMode });
    if (project.id !== DEFAULT_PROJECT) s.projectId = project.id;
    s.reasoningEffort = cfg.reasoningEffort || 'default';
    s.view = cfg.transcriptView || 'normal';
    config.update({ lastWorkspace: project.cwd, lastProjectId: project.id });
    return s;
  });
  handle('session:load', async (id) => {
    const s = await loadSession(id);
    const a = agents.get(id);
    return { ...s, archived: undefined, running: !!a?.running, queued: a?.queue.length || 0, jobs: a ? a.jobs.list() : [], contextWindow: a?.ctxWindow ? a.contextWindow() : s.contextWindow, contextSource: a?.ctxSource || s.contextSource, changesSummary: Object.entries(s.changes || {}).map(([path, c]) => ({ path, added: c.added, removed: c.removed, created: c.original === null, revertible: c.original !== undefined })), pendingPermissions: [...pendingPermissions.entries()].filter(([, v]) => v.sessionId === id).map(([requestId, v]) => { const { signal, ...rest } = v.req; return { requestId, ...rest }; }) };
  });
  handle('session:update', async (id, patch) => {
    const s = await loadSession(id);
    const allowed = ['title', 'model', 'providerId', 'mode', 'pinned', 'reasoningEffort', 'view', 'connectors'];
    for (const k of allowed) if (k in patch) s[k] = patch[k];
    if ('title' in patch) { s._titled = true; s._userTitle = true; }
    // A different model has a different context window: look it up again now, not at the next run.
    if ('model' in patch || 'providerId' in patch) agents.get(id)?.resolveContextWindow({ fresh: true }).catch(() => {}); // a name the user chose is never replaced by an auto-title
    sessions.save(s);
    return true;
  });
  handle('session:delete', async (id) => {
    agents.get(id)?.dispose();
    agents.delete(id);
    await sessions.remove(id);
    return true;
  });
  handle('session:send', async (id, content, opts = {}) => {
    const s = await loadSession(id);
    const agent = getAgent(s);
    if (opts.attachments?.length) {
      const text = typeof content === 'string' ? content : '';
      const r = await attachments.expand(text, opts.attachments, { cwd: s.cwd });
      // Attached text files count as read, so the agent can edit them directly.
      for (const f of r.readFiles) agent.fileState.set(f.path, f.mtimeMs);
      agent.send(r.content, { display: text, attachments: opts.attachments.map((a) => ({ kind: a.kind, name: a.name, path: a.path })) });
    } else agent.send(content, opts);
    return true;
  });
  handle('attachments:pick', async (kind) => {
    const r = await dialog.showOpenDialog(win, {
      properties: kind === 'folder' ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
      defaultPath: config.get().lastWorkspace || undefined,
    });
    return r.canceled ? [] : attachments.resolve(r.filePaths);
  });
  handle('attachments:resolve', (paths) => attachments.resolve(paths));
  handle('media:askMic', async () => {
    if (process.env.OPERATOR_SCREENSHOT && process.env.OPERATOR_FAKE_MIC) return true; // headless tests feed audio themselves
    if (process.platform !== 'darwin') return true;
    if (systemPreferences.getMediaAccessStatus('microphone') === 'granted') return true;
    return systemPreferences.askForMediaAccess('microphone');
  });
  handle('whisper:status', () => ({ available: whisper.available(), models: whisper.list() }));
  handle('whisper:download', async (id) => {
    const r = await whisper.download(id, (received, total) => send('voice:progress', { engine: 'whisper', id, received, total }));
    send('voice:progress', { engine: 'whisper', id, done: true });
    return r;
  });
  handle('whisper:cancel', (id) => { whisper.cancel(id); return true; });
  handle('whisper:remove', async (id) => { await whisper.remove(id); return whisper.list(); });
  handle('whisper:warm', async (id) => { await whisper.ensure(id); whisper.touch(); return true; });
  handle('whisper:transcribe', (wav, opts) => whisper.transcribe(Buffer.from(wav), opts || {}));
  handle('voice:models', () => voiceModels.list());
  handle('voice:modelUrl', (id) => voiceModels.urlFor(id));
  handle('voice:download', async (id) => {
    const r = await voiceModels.download(id, (received, total) => send('voice:progress', { id, received, total }));
    send('voice:progress', { id, done: true });
    return { id, ...r };
  });
  handle('voice:cancelDownload', (id) => { voiceModels.cancel(id); return true; });
  handle('voice:importModel', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import a Vosk model', message: 'Choose a model folder, .zip or .tar.gz', properties: ['openFile', 'openDirectory'], filters: [{ name: 'Vosk model', extensions: ['zip', 'gz', 'tgz'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    return voiceModels.import(r.filePaths[0]);
  });
  handle('voice:removeModel', async (id) => {
    await voiceModels.remove(id);
    // The recognizer keeps an extracted copy in IndexedDB; drop it too.
    await electronSession.defaultSession.clearStorageData({ storages: ['indexdb'] }).catch(() => {});
    return voiceModels.list();
  });
  handle('voice:transcribe', async (audio, mime) => {
    const cfg = config.get();
    const v = cfg.voice || {};
    const p = cfg.providers.find((x) => x.id === v.providerId) || cfg.providers.find((x) => /api\.openai\.com|groq\.com/.test(x.baseURL || '')) || cfg.providers.find((x) => x.id === cfg.activeProviderId);
    if (!p) throw new Error('No provider configured for voice. Set one in Settings → Voice.');
    const model = v.model || (/groq\.com/.test(p.baseURL) ? 'whisper-large-v3-turbo' : 'whisper-1');
    return transcribe(p, { audio: Buffer.from(audio), mime, model, language: v.language || undefined });
  });
  handle('session:rewindInfo', async (id, msgId) => {
    const s = await loadSession(id);
    return getAgent(s).rewindInfo(msgId);
  });
  handle('session:rewind', async (id, msgId, opts) => {
    const s = await loadSession(id);
    const r = await getAgent(s).rewind(msgId, opts || {});
    sessions.save(s, true);
    return { ...r, changesSummary: getAgent(s).changesSummary() };
  });
  handle('session:fork', async (id, msgId) => {
    const src = await loadSession(id);
    const idx = src.messages.findIndex((m) => m._id === msgId);
    if (idx === -1) throw new Error('Message not found');
    // Include the whole turn: up to (not including) the next real user message.
    let end = src.messages.length;
    for (let i = idx + 1; i < src.messages.length; i++) {
      const m = src.messages[i];
      if (m.role === 'user' && !m._ui && !m._hidden && !m._summary) { end = i; break; }
    }
    const s = sessions.create({ cwd: src.cwd, providerId: src.providerId, model: src.model, mode: src.mode });
    Object.assign(s, {
      title: `${src.title || 'Session'} (fork)`,
      ...(src.projectId ? { projectId: src.projectId } : {}),
      reasoningEffort: src.reasoningEffort,
      view: src.view,
      connectors: [...(src.connectors || [])],
      messages: structuredClone(src.messages.slice(0, end)),
      todos: structuredClone(src.todos || []),
      usage: { input: 0, output: 0, cached: 0, requests: 0 },
      contextTokens: src.contextTokens,
      rules: structuredClone(src.rules || []),
      _titled: true,
    });
    sessions.save(s, true);
    return s;
  });
  handle('session:retry', async (id, opts) => {
    const s = await loadSession(id);
    return getAgent(s).retry(opts || {});
  });
  handle('session:abort', (id) => { agents.get(id)?.abort(); return true; });
  handle('session:jobDetail', (id, jobId) => agents.get(id)?.jobDetail(jobId) || null);
  handle('session:cancelJob', (id, jobId) => agents.get(id)?.jobs.cancel(jobId) || false);
  handle('session:clearQueue', (id) => { const a = agents.get(id); if (a) a.queue.length = 0; return true; });
  handle('session:suggest', async (id) => {
    const s = await loadSession(id);
    if (!s.messages?.length) return null;
    await getAgent(s).suggestNow().catch(() => {});
    return s.suggestion || null;
  });
  handle('session:refreshContextWindow', async (id) => {
    const s = await loadSession(id);
    const a = getAgent(s);
    await a.resolveContextWindow({ fresh: true });
    return { contextWindow: a.contextWindow(), source: a.ctxSource };
  });
  handle('session:context', async (id) => {
    const s = await loadSession(id);
    const a = getAgent(s);
    await a.resolveContextWindow().catch(() => {});
    return a.contextBreakdown();
  });
  handle('session:compact', async (id, instructions) => {
    const s = await loadSession(id);
    const a = getAgent(s);
    if (a.running) throw new Error('Cannot compact while the agent is running.');
    const ac = new AbortController();
    return a.compact({ signal: ac.signal, instructions });
  });
  handle('session:init', async (id) => {
    const s = await loadSession(id);
    getAgent(s).send(INIT_PROMPT, { display: '/init' });
    return true;
  });
  handle('session:fileDiff', async (id, file) => {
    const s = await loadSession(id);
    const c = s.changes?.[file];
    if (!c) return null;
    const rel = file.startsWith(s.cwd + path.sep) ? file.slice(s.cwd.length + 1) : file;
    let current = null;
    try { current = await fs.promises.readFile(file, 'utf8'); } catch {}
    const base = { path: file, rel, created: c.original === null, deleted: current === null, added: c.added, removed: c.removed };
    if (c.original === undefined) return { ...base, unavailable: 'This file was too large to keep a copy of its original, so there is no diff.' };
    if (current != null && current.includes('\u0000')) return { ...base, unavailable: 'Binary file.' };
    const d = unifiedDiff(c.original ?? '', current ?? '', { path: rel, context: 3 });
    return { ...base, diff: d.text, added: d.added, removed: d.removed };
  });
  handle('session:revert', async (id, paths) => {
    const s = await loadSession(id);
    return getAgent(s).revertChanges(paths);
  });
  handle('session:clear', async (id) => {
    const s = await loadSession(id);
    const a = agents.get(id);
    if (a?.running) throw new Error('Stop the agent first.');
    s.messages = []; s.todos = []; s.contextTokens = 0; s.changes = {}; s.checkpoints = {};
    a?.fileState.clear();
    sessions.save(s, true);
    return true;
  });
  handle('session:export', async (id) => {
    const s = await loadSession(id);
    const r = await dialog.showSaveDialog(win, { defaultPath: `${(s.title || 'session').replace(/[^\w\- ]/g, '')}.md` });
    if (r.canceled) return null;
    const md = s.messages.filter((m) => !m._hidden).map((m) => {
      const text = typeof m.content === 'string' ? m.content : (m.content || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
      if (m.role === 'user') return `## ${m._ui ? 'Notice' : 'User'}\n\n${m._display || text}`;
      if (m.role === 'assistant') return `## Assistant\n\n${text || ''}${(m.tool_calls || []).map((t) => `\n\n**Tool:** \`${t.function.name}\` \`${t.function.arguments.slice(0, 300)}\``).join('')}`;
      return `<details><summary>Tool result</summary>\n\n\`\`\`\n${String(text).slice(0, 4000)}\n\`\`\`\n</details>`;
    }).join('\n\n');
    fs.writeFileSync(r.filePath, `# ${s.title}\n\n${md}\n`);
    return r.filePath;
  });

  handle('permission:respond', (requestId, answer) => {
    const p = pendingPermissions.get(requestId);
    if (!p) return false;
    pendingPermissions.delete(requestId);
    p.resolve(answer);
    return true;
  });

  const storage = () => new Storage({ userData, sessions, electronSession: win?.webContents.session, isRunning: (id) => !!agents.get(id)?.running });
  handle('storage:info', () => storage().info());
  handle('storage:clear', async (kind) => {
    const r = await storage().clear(kind);
    for (const id of r.removed || []) { agents.get(id)?.dispose(); agents.delete(id); }
    return r;
  });
  handle('storage:reveal', () => { shell.openPath(userData); return true; });
  handle('mcp:status', () => mcp.status());
  handle('mcp:restart', () => { mcp.stopAll(); return syncMcp(); });

  handle('shell:openExternal', (url) => { if (/^https?:/.test(url)) shell.openExternal(url); return true; });
  handle('shell:openPath', (p) => shell.openPath(p));
  handle('shell:reveal', (p) => { shell.showItemInFolder(p); return true; });
  handle('app:info', () => ({ platform: process.platform, version: app.getVersion(), home: app.getPath('home'), userData, electron: process.versions.electron }));
}

async function syncMcp() {
  const st = await mcp.sync(config.get().mcpServers || {}, config.get().lastWorkspace || app.getPath('home'));
  send('mcp:status', st);
  return st;
}

app.whenReady().then(() => {
  config = new ConfigStore(userData, safeStorage);
  voiceModels = new VoiceModels(userData);
  whisper = new WhisperEngine(userData);
  app.on('will-quit', () => whisper.stop());
  protocol.handle(VOSK_SCHEME, (req) => voiceModels.serve(req));
  connectors = new Connectors({ dir: userData, encrypt: (s) => config.encrypt(s), decrypt: (s) => config.decrypt(s), openExternal: (url) => (process.env.OPERATOR_SCREENSHOT && process.env.OPERATOR_FAKE_BROWSER ? fetch(url).then(() => {}) : shell.openExternal(url)) });
  sessions = new SessionStore(userData);
  projects = new Projects(config);
  if (process.env.OPERATOR_SEED_CONFIG) {
    try { config.update(JSON.parse(process.env.OPERATOR_SEED_CONFIG)); } catch (e) { console.error(e); }
  }
  // From source the Dock would show Electron's icon; the packaged app already has its own.
  // macOS doesn't round an icon set this way, so use the pre-rounded copy (scripts/build-icon.js).
  const DOCK_ICON = path.join(__dirname, '..', '..', 'assets', 'icon-dock.png');
  if (process.platform === 'darwin' && !app.isPackaged && fs.existsSync(DOCK_ICON)) { try { app.dock?.setIcon(DOCK_ICON); } catch {} }
  registerIpc();
  buildMenu();
  createWindow();
  syncMcp().catch(() => {});
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', () => {
  sessions?.flushAll();
  for (const a of agents.values()) a.dispose();
  mcp.stopAll();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
