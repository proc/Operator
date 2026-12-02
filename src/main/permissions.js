'use strict';
const path = require('path');

/**
 * Permission modes:
 *  - default:     ask before edits, shell commands (except read-only ones) and network
 *  - acceptEdits: file edits inside the workspace auto-approved; ask for shell/network
 *  - plan:        read-only; mutating tools are denied (agent should propose a plan)
 *  - bypass:      everything auto-approved
 */
const MODES = ['default', 'acceptEdits', 'plan', 'bypass'];

const SAFE_COMMANDS = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'echo', 'which', 'whoami', 'date', 'file', 'stat', 'du', 'df',
  'rg', 'grep', 'egrep', 'fgrep', 'tree', 'basename', 'dirname', 'realpath', 'env', 'printenv', 'uname',
  'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'jq', 'less', 'more', 'true', 'false', 'test', 'type', 'nl',
]);
const SAFE_GIT = new Set(['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'blame', 'remote', 'describe', 'shortlog', 'grep', 'tag', 'config']);

/** Returns true if the shell command is clearly read-only. Conservative. */
function isReadOnlyCommand(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return false;
  // Any redirection, substitution, backgrounding or subshell -> not safe.
  if (/[`<>]|\$\(|\$\{|(^|[^&])&($|[^&])|\(|\)|\n/.test(c)) return false;
  const segments = c.split(/\|\||&&|;|\|/).map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return false;
  return segments.every((seg) => {
    const words = seg.split(/\s+/);
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++; // env assignments
    const bin = path.basename(words[i] || '');
    const args = words.slice(i + 1);
    if (bin === 'git') {
      const sub = args.find((a) => !a.startsWith('-'));
      if (!SAFE_GIT.has(sub)) return false;
      if (sub === 'branch' && args.some((a) => /^-(d|D|m|M|c|C)$|^--(delete|move|copy|force)/.test(a))) return false;
      if (sub === 'config' && !args.some((a) => a === '--get' || a === '--list' || a === '-l' || a === '--get-all')) return false;
      if (sub === 'tag' && args.filter((a) => !a.startsWith('-')).length > 1) return false;
      if (sub === 'remote' && args.some((a) => /^(add|remove|rm|rename|set-url|prune)$/.test(a))) return false;
      return true;
    }
    if (bin === 'find') return !args.some((a) => /^-(exec|execdir|delete|ok|okdir|fprint|fprintf|fls)/.test(a));
    if (bin === 'sed') return !args.some((a) => /^-i|^--in-place/.test(a));
    if (bin === 'sort') return !args.some((a) => /^-o|^--output/.test(a));
    return SAFE_COMMANDS.has(bin);
  });
}

function isInside(root, p) {
  if (!root) return false;
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Decide what to do with a tool call.
 * @returns {'allow'|'ask'|'deny'}
 */
function decide({ mode, tool, args, cwd, sessionRules, site }) {
  const kind = tool.kind || 'read';
  if (kind === 'read' || kind === 'meta') return 'allow';
  // The built-in browser: opening or acting on a page is approved per site (origin).
  if (kind === 'browse') {
    if (mode === 'plan') return 'deny';
    if (mode === 'bypass' || !site) return 'allow'; // no site: about:blank, or a page that isn't http(s)
    return siteAllowed(sessionRules, site) ? 'allow' : 'ask';
  }
  // Sending on the user's behalf (e.g. email) is always confirmed, whatever the mode or rules.
  if (kind === 'send') return mode === 'plan' ? 'deny' : 'ask';
  // Scheduled tasks run later with nobody watching: confirmed one at a time (Bypass excepted), never by a rule.
  if (kind === 'schedule') return mode === 'plan' ? 'deny' : mode === 'bypass' ? 'allow' : 'ask';
  if (matchesRules(sessionRules, tool.name, args)) return 'allow';
  if (mode === 'bypass') return 'allow';
  if (mode === 'plan') return 'deny';
  if (kind === 'edit') {
    const target = args && (args.path || args.file_path);
    const inside = target ? isInside(cwd, path.resolve(cwd, target)) : false;
    if (mode === 'acceptEdits' && inside) return 'allow';
    return 'ask';
  }
  if (kind === 'exec') {
    if (tool.name === 'bash' && isReadOnlyCommand(args && args.command)) return 'allow';
    return 'ask';
  }
  return 'ask'; // network, mcp, other
}

/** Session rules: [{tool, prefix?}] — prefix applies to bash commands. */
function matchesRules(rules, toolName, args) {
  if (!Array.isArray(rules)) return false;
  return rules.some((r) => {
    if (r.tool !== toolName) return false;
    if (r.prefix == null) return true;
    const cmd = String((args && args.command) || '').trim();
    return cmd === r.prefix || cmd.startsWith(r.prefix + ' ');
  });
}

/** Sites the user said the browser may always use: rules { tool: 'browser', origin }. */
function siteAllowed(rules, site) {
  return Array.isArray(rules) && rules.some((r) => r.tool === 'browser' && r.origin === site);
}

/** Suggest a rule for "always allow" based on a call. */
function suggestRule(toolName, args, site) {
  if (site) return { tool: 'browser', origin: site };
  if (toolName === 'bash') {
    const words = String((args && args.command) || '').trim().split(/\s+/);
    const prefix = words[0] && ['npm', 'pnpm', 'yarn', 'git', 'cargo', 'go', 'make', 'python', 'python3', 'node', 'npx', 'bun', 'uv', 'pip'].includes(words[0]) && words[1] && !words[1].startsWith('-')
      ? `${words[0]} ${words[1]}`
      : words[0];
    return { tool: 'bash', prefix };
  }
  return { tool: toolName };
}

module.exports = { MODES, decide, isReadOnlyCommand, isInside, suggestRule, matchesRules, siteAllowed };
