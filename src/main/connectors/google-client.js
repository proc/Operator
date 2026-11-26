'use strict';
// Operator's own Google OAuth client ("Desktop app" type), so users can connect Gmail by just
// signing in. Provided at build time, never typed by users:
//   - OPERATOR_GOOGLE_CLIENT_ID / OPERATOR_GOOGLE_CLIENT_SECRET, or
//   - google-oauth.json next to the app (packaged: Contents/Resources/; dev: the project root).
//     Either the JSON Google lets you download for the client ({"installed": {...}}) or
//     {"client_id": "...", "client_secret": "..."}.
// For installed apps Google doesn't treat the client secret as confidential (it ships inside the
// app; PKCE protects the sign-in), but the file is git-ignored so it isn't published by accident.
const fs = require('fs');
const path = require('path');

function readFile(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const c = j.installed || j.web || j;
    if (c.client_id && c.client_secret) return { clientId: String(c.client_id).trim(), clientSecret: String(c.client_secret).trim() };
  } catch {}
  return null;
}

let cached;
function builtinGoogleClient({ refresh = false } = {}) {
  if (cached !== undefined && !refresh) return cached;
  const id = process.env.OPERATOR_GOOGLE_CLIENT_ID, secret = process.env.OPERATOR_GOOGLE_CLIENT_SECRET;
  if (id && secret) return (cached = { clientId: id.trim(), clientSecret: secret.trim(), source: 'env' });
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, 'google-oauth.json'),
    path.join(__dirname, '..', '..', '..', 'google-oauth.json'),
  ].filter(Boolean);
  for (const p of candidates) { const c = readFile(p); if (c) return (cached = { ...c, source: p }); }
  return (cached = null);
}

module.exports = { builtinGoogleClient };
