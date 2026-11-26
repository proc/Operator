'use strict';
const { spawn } = require('child_process');
const path = require('path');

const MAX_OUTPUT = 30000;

const fs = require('fs');

const exists = (p) => { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } };
const onPath = (name) => {
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (dir && exists(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
};

/**
 * The shell commands run in. macOS/Linux: the user's bash or zsh. Windows: Git Bash when Git for
 * Windows is installed (models write bash), otherwise PowerShell, otherwise cmd. WSL's bash.exe is
 * skipped: it runs in a different filesystem. OPERATOR_SHELL overrides the choice.
 */
let cached;
function shellBin({ refresh = false, platform = process.platform, env = process.env } = {}) {
  if (cached && !refresh && platform === process.platform) return cached;
  const bashLike = (bin, label) => ({ bin, args: (c) => ['-c', c], kind: 'bash', label });
  const ps = (bin, label) => ({ bin, args: (c) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', c], kind: 'powershell', label });
  let r;
  const want = env.OPERATOR_SHELL;
  if (want) {
    const base = path.basename(want).toLowerCase();
    r = /pwsh|powershell/.test(base) ? ps(want, 'PowerShell') : /^cmd(\.exe)?$/.test(base) ? { bin: want, args: (c) => ['/d', '/s', '/c', c], kind: 'cmd', label: 'cmd' } : bashLike(want, base.replace(/\.exe$/, ''));
  } else if (platform === 'win32') {
    const roots = [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), 'C:\\Program Files'].filter(Boolean);
    const gitBash = roots.map((r0) => path.join(r0, 'Git', 'bin', 'bash.exe')).find(exists);
    const pwsh = onPath('pwsh.exe');
    const winPs = env.SystemRoot && path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    r = gitBash ? bashLike(gitBash, 'Git Bash')
      : pwsh ? ps(pwsh, 'PowerShell 7')
        : exists(winPs) || onPath('powershell.exe') ? ps(exists(winPs) ? winPs : 'powershell.exe', 'Windows PowerShell')
          : { bin: env.ComSpec || 'cmd.exe', args: (c) => ['/d', '/s', '/c', c], kind: 'cmd', label: 'cmd' };
  } else {
    const sh = env.SHELL && /(bash|zsh|sh)$/.test(env.SHELL) ? env.SHELL : '/bin/bash';
    r = bashLike(sh, path.basename(sh));
  }
  if (platform === process.platform) cached = r;
  return r;
}

function killTree(p) {
  if (!p || p.exitCode != null) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(p.pid), '/T', '/F']);
    else process.kill(-p.pid, 'SIGTERM');
  } catch { try { p.kill('SIGTERM'); } catch {} }
  if (process.platform !== 'win32') setTimeout(() => { try { if (p.exitCode == null) process.kill(-p.pid, 'SIGKILL'); } catch {} }, 2000).unref?.();
}

function truncateMiddle(s, max = MAX_OUTPUT) {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.4), tail = max - head;
  return s.slice(0, head) + `\n\n… [${s.length - max} characters truncated] …\n\n` + s.slice(-tail);
}

// strip ANSI escape codes for the model
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g, '');

function spawnShell(command, cwd, env) {
  const { bin, args } = shellBin();
  return spawn(bin, args(command), {
    cwd,
    env: { ...process.env, ...env, TERM: 'dumb', NO_COLOR: '1', GIT_PAGER: 'cat', PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const bash = {
  name: 'bash',
  kind: 'exec',
  description:
    'Run a shell command in the workspace directory and return combined stdout/stderr and exit code. Each call is a fresh shell (cd does not persist; use `cd dir && cmd`). Default timeout 120s (max 600s). Set run_in_background for long-running processes like dev servers, then use bash_output to read output and kill_shell to stop. Avoid interactive commands. Prefer the read_file/grep/glob tools over cat/grep/find.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command to run' },
      description: { type: 'string', description: 'Short description of what the command does (5-10 words)' },
      timeout: { type: 'integer', description: 'Timeout in seconds (default 120, max 600)' },
      run_in_background: { type: 'boolean', description: 'Start the command in the background and return immediately' },
    },
    required: ['command'],
  },
  summarize: (a) => a.command,
  async run(args, ctx) {
    const command = String(args.command || '');
    if (!command.trim()) throw new Error('command is empty');
    if (args.run_in_background) {
      const p = spawnShell(command, ctx.cwd, ctx.env);
      // Registered as a background job: shown in the UI, and the model is told when it exits.
      const job = ctx.jobs?.start({ kind: 'shell', label: args.description || command, detail: command, toolCallId: ctx.toolCallId, cancel: () => killTree(p) });
      const id = job?.id || `sh_${(ctx.shells.size + 1).toString(36)}${Date.now().toString(36).slice(-3)}`;
      const rec = { id, command, proc: p, out: '', read: 0, exit: null, started: Date.now() };
      const onData = (d) => {
        rec.out += d;
        if (rec.out.length > 2_000_000) rec.out = rec.out.slice(-1_000_000);
        if (job) { const lines = stripAnsi(String(d)).split('\n').filter((l) => l.trim()); if (lines.length) ctx.jobs.progress(id, lines[lines.length - 1]); }
      };
      p.stdout.on('data', onData);
      p.stderr.on('data', onData);
      p.on('close', (code, sig) => {
        rec.exit = code ?? sig;
        if (job) ctx.jobs.finish(id, { status: code === 0 ? 'done' : 'failed', result: `${truncateMiddle(stripAnsi(rec.out).trimEnd(), 6000) || '(no output)'}\n\nExit code: ${code ?? sig}` });
      });
      p.on('error', (e) => { rec.out += `\n[spawn error: ${e.message}]`; rec.exit = -1; });
      ctx.shells.set(id, rec);
      return { content: `Started background shell ${id} (pid ${p.pid}). It keeps running while you work; you'll be notified when it exits. Use bash_output with shell_id="${id}" to read new output, or kill_shell to stop it.`, meta: { shellId: id, jobId: job?.id, background: true } };
    }
    const timeoutMs = Math.min(Math.max(1, args.timeout || 120), 600) * 1000;
    return await new Promise((resolve) => {
      const p = spawnShell(command, ctx.cwd, ctx.env);
      let out = '';
      let timedOut = false, aborted = false;
      const onData = (d) => {
        const s = d.toString();
        out += s;
        if (out.length > 5_000_000) out = out.slice(-2_000_000);
        ctx.progress && ctx.progress(s);
      };
      p.stdout.on('data', onData);
      p.stderr.on('data', onData);
      const timer = setTimeout(() => { timedOut = true; killTree(p); }, timeoutMs);
      const onAbort = () => { aborted = true; killTree(p); };
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      const started = Date.now();
      p.on('error', (e) => { out += `\n[spawn error: ${e.message}]`; });
      p.on('close', (code, sig) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', onAbort);
        const clean = truncateMiddle(stripAnsi(out).trimEnd());
        let status = `Exit code: ${code ?? sig}`;
        if (timedOut) status = `Command timed out after ${timeoutMs / 1000}s and was killed.`;
        if (aborted) status = 'Command was interrupted by the user.';
        resolve({
          content: `${clean || '(no output)'}\n\n${status}`,
          isError: code !== 0,
          meta: { exitCode: code, timedOut, durationMs: Date.now() - started },
        });
      });
    });
  },
};

const bashOutput = {
  name: 'bash_output',
  kind: 'read',
  description: 'Read new output from a background shell started with bash run_in_background. Returns only output produced since the last read, plus status.',
  parameters: {
    type: 'object',
    properties: { shell_id: { type: 'string' }, filter: { type: 'string', description: 'Optional regex; only lines matching are returned' } },
    required: ['shell_id'],
  },
  summarize: (a) => a.shell_id,
  async run(args, ctx) {
    const rec = ctx.shells.get(args.shell_id);
    if (!rec) throw new Error(`No background shell ${args.shell_id}. Active: ${[...ctx.shells.keys()].join(', ') || 'none'}`);
    let chunk = stripAnsi(rec.out.slice(rec.read));
    rec.read = rec.out.length;
    if (args.filter) { const re = new RegExp(args.filter); chunk = chunk.split('\n').filter((l) => re.test(l)).join('\n'); }
    const status = rec.exit == null ? `running (${Math.round((Date.now() - rec.started) / 1000)}s)` : `exited with ${rec.exit}`;
    return { content: `${truncateMiddle(chunk) || '(no new output)'}\n\nStatus: ${status}` };
  },
};

const killShell = {
  name: 'kill_shell',
  kind: 'meta',
  description: 'Terminate a background shell by id.',
  parameters: { type: 'object', properties: { shell_id: { type: 'string' } }, required: ['shell_id'] },
  summarize: (a) => a.shell_id,
  async run(args, ctx) {
    const rec = ctx.shells.get(args.shell_id);
    if (!rec) throw new Error(`No background shell ${args.shell_id}`);
    ctx.jobs?.cancel(args.shell_id); // stopped on purpose: no "finished" notification
    killTree(rec.proc);
    ctx.shells.delete(args.shell_id);
    return { content: `Killed ${args.shell_id}` };
  },
};

module.exports = { bash, bashOutput, killShell, killTree, truncateMiddle, stripAnsi, shellBin };
