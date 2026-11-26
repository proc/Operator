'use strict';
// Operator's own GitHub OAuth App, for "Sign in with GitHub" (the device flow, which needs only
// the client id: no secret ships in the app). Provided at build time, never typed by users:
//   - OPERATOR_GITHUB_CLIENT_ID, or
//   - github-oauth.json next to the app (packaged: Contents/Resources/; dev: the project root):
//     {"client_id": "Ov23li…"}
// Create it at github.com/settings/developers → OAuth Apps, and tick "Enable Device Flow".
// Without it, people connect with a personal access token or the GitHub CLI instead.
const fs = require('fs');
const path = require('path');

let cached;
function builtinGitHubClient({ refresh = false } = {}) {
  if (cached !== undefined && !refresh) return cached;
  const id = process.env.OPERATOR_GITHUB_CLIENT_ID;
  if (id) return (cached = { clientId: id.trim(), source: 'env' });
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, 'github-oauth.json'),
    path.join(__dirname, '..', '..', '..', 'github-oauth.json'),
  ].filter(Boolean);
  for (const p of candidates) {
    try { const j = JSON.parse(fs.readFileSync(p, 'utf8')); if (j.client_id) return (cached = { clientId: String(j.client_id).trim(), source: p }); } catch {}
  }
  return (cached = null);
}

module.exports = { builtinGitHubClient };
