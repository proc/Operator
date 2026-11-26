'use strict';
// Starter prompt suggestions for an empty session, based on what's in the workspace.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const git = (cwd, args) => {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
};
const exists = (cwd, f) => fs.existsSync(path.join(cwd, f));

function testCommand(cwd) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    const t = pkg.scripts?.test;
    if (t && !/no test specified/.test(t)) return 'the tests';
  } catch {}
  if (exists(cwd, 'Cargo.toml')) return 'cargo test';
  if (exists(cwd, 'go.mod')) return 'go test ./...';
  if (exists(cwd, 'pyproject.toml') || exists(cwd, 'pytest.ini') || exists(cwd, 'setup.py')) return 'the Python tests';
  if (exists(cwd, 'Makefile')) return 'the build and tests';
  return null;
}

/** Returns up to 4 { title, desc, prompt }. */
function starterSuggestions(cwd) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(cwd).filter((f) => !f.startsWith('.')); } catch { return out; }
  if (!entries.length) {
    out.push({ title: 'Start a new project', suggest: 'Help me start a new project here', desc: 'Ask me what to build, then scaffold it here', prompt: 'This folder is empty. Ask me what I want to build, then scaffold the project here.' });
  }
  const inRepo = git(cwd, ['rev-parse', '--is-inside-work-tree']) === 'true';
  if (inRepo) {
    const dirty = git(cwd, ['status', '--porcelain']);
    if (dirty) {
      const n = dirty.split('\n').filter(Boolean).length;
      out.push({ title: 'Review my changes', suggest: 'Review my uncommitted changes', desc: `${n} uncommitted file${n === 1 ? '' : 's'}: check for bugs and suggest improvements`, prompt: 'Review my uncommitted git changes for bugs, risky edits and missing tests, and suggest improvements.' });
    } else if (git(cwd, ['log', '-1', '--format=%h'])) {
      out.push({ title: 'Catch me up', suggest: 'Summarize the recent commits', desc: 'Summarize the most recent commits', prompt: 'Summarize what changed in the last 10 commits and anything that looks unfinished.' });
    }
  }
  const tests = entries.length ? testCommand(cwd) : null;
  if (tests) out.push({ title: 'Run the tests', suggest: 'Run the tests and fix any failures', desc: `Run ${tests} and fix any failures`, prompt: `Run ${tests}, find any failures, and fix them.` });
  if (entries.length) out.push({ title: 'Explain this codebase', suggest: 'Explain how this codebase is organized', desc: 'Architecture, key modules and how to run it', prompt: 'Give me a high-level overview of this codebase: architecture, key modules, and how to build and run it.' });
  if (entries.length && !['AGENTS.md', 'CLAUDE.md', '.operator/INSTRUCTIONS.md'].some((f) => exists(cwd, f))) {
    out.push({ title: 'Write AGENTS.md', suggest: '/init', desc: 'Generate agent instructions for this repo', prompt: '/init' });
  }
  if (out.length < 4 && entries.length) out.push({ title: 'Find and fix a bug', suggest: 'Find and fix the most serious bug', desc: 'Look for likely bugs and fix the most serious one', prompt: 'Look through this codebase for likely bugs. Fix the most serious one and explain what was wrong.' });
  return out.slice(0, 4);
}

module.exports = { starterSuggestions };
