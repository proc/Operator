'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startAnthropicMock } = require('./anthropic-mock');

// A stand-in for the `ant` CLI: `auth login` writes a profile like ant does, `auth logout` removes it.
function fakeAnt(dir, { slow = false } = {}) {
  const bin = path.join(dir, 'ant');
  fs.writeFileSync(bin, `#!/bin/sh
profile=default
while [ $# -gt 0 ]; do case "$1" in --profile) profile="$2"; shift 2;; auth) cmd="$2"; shift 2;; *) shift;; esac; done
cfg="$ANTHROPIC_CONFIG_DIR"
if [ "$cmd" = "login" ]; then
  ${slow ? 'exec sleep 30' : ':'}
  mkdir -p "$cfg/configs" "$cfg/credentials"
  echo '{"version":"1","authentication":{"type":"user_oauth","client_id":"test-client"}}' > "$cfg/configs/$profile.json"
  echo '{"version":"1","type":"user_oauth","access_token":"at-signed-in","expires_at":4102444800,"refresh_token":"rt-1","scope":"user:inference","organization_uuid":"org-1","organization_name":"Test Org","account_email":"dev@example.com","workspace_name":"Default"}' > "$cfg/credentials/$profile.json"
  chmod 600 "$cfg/credentials/$profile.json"
  echo "Logged in to Test Org as dev@example.com"
  exit 0
fi
if [ "$cmd" = "logout" ]; then rm -f "$cfg/credentials/$profile.json"; exit 0; fi
exit 1
`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

function withEnv(t, vars) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; process.env[k] = v; }
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

test('sign in, read the account (never the tokens), and sign out only this profile', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-ant-'));
  withEnv(t, { OPERATOR_ANT_BIN: fakeAnt(dir), ANTHROPIC_CONFIG_DIR: path.join(dir, 'cfg') });
  const login = require('../src/main/anthropic-login');
  // Another profile the user already has must be left alone.
  fs.mkdirSync(path.join(dir, 'cfg', 'credentials'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cfg', 'credentials', 'default.json'), '{"access_token":"theirs"}');

  assert.deepStrictEqual([login.status().antInstalled, login.status().signedIn], [true, false]);
  const st = await login.login();
  assert.deepStrictEqual({ signedIn: st.signedIn, email: st.email, organization: st.organization, profile: st.profile }, { signedIn: true, email: 'dev@example.com', organization: 'Test Org', profile: 'operator' });
  assert.ok(!JSON.stringify(st).includes('at-signed-in') && !JSON.stringify(st).includes('rt-1'), 'status never exposes tokens');

  login.logout();
  assert.strictEqual(login.status().signedIn, false);
  assert.ok(fs.existsSync(path.join(dir, 'cfg', 'credentials', 'default.json')), 'the user’s default profile is untouched');
});

test('a sign-in left open in the browser can be cancelled; a missing CLI is explained', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-ant-'));
  withEnv(t, { OPERATOR_ANT_BIN: fakeAnt(dir, { slow: true }), ANTHROPIC_CONFIG_DIR: path.join(dir, 'cfg') });
  const login = require('../src/main/anthropic-login');
  const p = login.login();
  await new Promise((r) => setTimeout(r, 100));
  login.cancel();
  await assert.rejects(p, /cancelled/);
  process.env.OPERATOR_ANT_BIN = path.join(dir, 'missing');
  assert.strictEqual(login.status().antInstalled, false);
  await assert.rejects(login.login(), /brew install anthropics\/tap\/ant/);
});

test('a signed-in Claude provider sends the profile’s token with the OAuth beta', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-ant-'));
  withEnv(t, { OPERATOR_ANT_BIN: fakeAnt(dir), ANTHROPIC_CONFIG_DIR: path.join(dir, 'cfg'), ANTHROPIC_API_KEY: 'sk-ant-should-not-be-used' });
  await require('../src/main/anthropic-login').login();
  const mock = await startAnthropicMock(() => ({ blocks: [{ type: 'text', text: 'hello from Claude' }] }));
  t.after(() => mock.server.close());
  const { streamAnthropic } = require('../src/main/anthropic');
  const r = await streamAnthropic({ provider: { type: 'anthropic', auth: 'anthropic-signin', profile: 'operator', baseURL: mock.url }, model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] });
  assert.strictEqual(r.content, 'hello from Claude');
  const h = mock.requests[0].headers;
  assert.strictEqual(h.authorization, 'Bearer at-signed-in', 'the profile wins over an API key in the environment');
  assert.ok(!h['x-api-key']);
  assert.match(h['anthropic-beta'], /oauth-2025-04-20/);
});
