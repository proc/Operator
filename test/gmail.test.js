'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startGmailMock } = require('./gmail-mock');
const { startMock } = require('./mock-server');
const { Connectors } = require('../src/main/connectors');
const { buildMime, addressList } = require('../src/main/connectors/gmail');
const { Agent } = require('../src/main/agent');
const permissions = require('../src/main/permissions');

// Fake keychain: reversible but clearly not plaintext.
const encrypt = (s) => 'enc:' + Buffer.from(s).reverse().toString('base64');
const decrypt = (s) => Buffer.from(s.slice(4), 'base64').reverse().toString();

async function connected(t) {
  const g = await startGmailMock();
  const saved = {};
  for (const [k, v] of Object.entries(g.env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-gmail-'));
  // "Opening the browser" = following the auth URL, which redirects to the loopback server.
  const c = new Connectors({ dir, encrypt, decrypt, openExternal: (url) => fetch(url).then(() => {}) });
  t.after(() => { g.server.close(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  return { g, c, dir };
}

test('OAuth: PKCE loopback sign-in stores encrypted tokens and the account email', async (t) => {
  const { g, c, dir } = await connected(t);
  assert.strictEqual(c.list()[0].connected, false);
  await assert.rejects(c.gmail.connect({}), /isn't set up in this build/);
  const r = await c.gmail.connect({ clientId: 'cid.apps.googleusercontent.com', clientSecret: 'shh' });
  assert.strictEqual(r.email, 'me@example.com');
  assert.strictEqual(g.state.lastAuth.code_challenge_method, 'S256');
  assert.strictEqual(g.state.lastAuth.access_type, 'offline');
  assert.match(g.state.lastAuth.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(g.state.lastAuth.scope, /gmail\.modify/);
  const st = c.list()[0];
  assert.deepStrictEqual([st.connected, st.email], [true, 'me@example.com']);
  const file = fs.readFileSync(path.join(dir, 'connectors.json'), 'utf8');
  const refresh = [...g.state.refresh][0];
  assert.ok(!file.includes(refresh) && !file.includes('shh'), 'secrets are not stored in plaintext');
  assert.match(file, /refreshTokenEnc/);
  // A new instance reads the stored credentials back.
  const again = new Connectors({ dir, encrypt, decrypt, openExternal: async () => {} });
  assert.strictEqual(again.list()[0].connected, true);
  // Refresh flow: a fresh instance has no access token and must refresh.
  const prof = await again.gmail.api('/profile');
  assert.strictEqual(prof.emailAddress, 'me@example.com');
  // Disconnect revokes the token.
  await again.gmail.disconnect();
  assert.deepStrictEqual(g.state.revoked, [refresh]);
  assert.strictEqual(again.list()[0].connected, false);
});

test('OAuth: a declined sign-in and a revoked token give clear errors', async (t) => {
  const { g, c } = await connected(t);
  g.state.denyNext = true;
  await assert.rejects(c.gmail.connect({ clientId: 'a', clientSecret: 'b' }), /declined/);
  await c.gmail.connect({ clientId: 'a', clientSecret: 'b' });
  g.state.refresh.clear();
  c.gmail.access = null;
  await assert.rejects(c.gmail.search(''), /expired or was revoked\. Reconnect Gmail/);
  assert.strictEqual(c.list()[0].connected, false);
});

test('MIME: recipients are validated and headers cannot be injected', () => {
  const raw = buildMime({ from: 'me@example.com', to: 'Ana <ana@example.com>, bo@example.com', subject: 'Héllo', body: 'Hi Ana' });
  const text = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString();
  assert.match(text, /^From: me@example.com\r\nTo: Ana <ana@example.com>, bo@example.com\r\nSubject: =\?UTF-8\?B\?/m);
  assert.strictEqual(Buffer.from(text.split('\r\n\r\n')[1], 'base64').toString(), 'Hi Ana');
  assert.throws(() => addressList('a@example.com\r\nBcc: evil@x.com', 'To'), /line breaks|Invalid/);
  assert.throws(() => addressList('not-an-address', 'To'), /Invalid To/);
  assert.throws(() => buildMime({ subject: 'x', body: 'y' }), /At least one recipient/);
  const inj = Buffer.from(buildMime({ to: 'a@example.com', subject: 'Hi\r\nBcc: evil@x.com', body: '' }).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString();
  assert.ok(!/^Bcc:/m.test(inj), 'newline in subject cannot add a header');
});

test('tools: search, read (HTML fallback, attachments, untrusted banner), reply threading, drafts, modify', async (t) => {
  const { g, c } = await connected(t);
  await c.gmail.connect({ clientId: 'a', clientSecret: 'b' });
  const session = { connectors: ['gmail'] };
  const tools = Object.fromEntries(c.tools(session).map((x) => [x.name, x]));
  const ctx = { signal: undefined };
  const s = await tools.gmail_search.run({ query: 'invoice' }, ctx);
  assert.match(s.content, /^\[The email content below comes from third parties/);
  assert.match(s.content, /id: m2[\s\S]*Your invoice #4411/);
  const r = await tools.gmail_read.run({ message_id: 'm2' }, ctx);
  assert.match(r.content, /total is \$42\.00/);
  assert.match(r.content, /Attachments: invoice\.pdf \(application\/pdf, 1234 bytes\)/);
  assert.ok(!/<b>/.test(r.content), 'HTML converted to text');

  const replyPrev = await tools.gmail_send.preview({ reply_to_message_id: 'm1', body: 'Friday works!' });
  assert.deepStrictEqual([replyPrev.email.to, replyPrev.email.subject], ['Ana <ana@example.com>', 'Re: Lunch on Friday?'], 'a reply preview shows the real recipient and subject');
  await tools.gmail_send.run({ reply_to_message_id: 'm1', body: 'Friday works!' }, ctx);
  const sent = g.state.sent[0];
  assert.strictEqual(sent.threadId, 't1');
  assert.match(sent.raw, /^To: Ana <ana@example.com>$/m);
  assert.match(sent.raw, /^Subject: Re: Lunch on Friday\?$/m);
  assert.match(sent.raw, /^In-Reply-To: <m1@mail\.example\.com>$/m);

  const d = await tools.gmail_create_draft.run({ to: 'bo@example.com', subject: 'Notes', body: 'Draft body' }, ctx);
  const draftId = d.content.match(/draft_id: (\w+)/)[1];
  assert.match((await tools.gmail_list_drafts.run({}, ctx)).content, new RegExp(draftId));
  const prev = await tools.gmail_send_draft.preview({ draft_id: draftId });
  assert.deepStrictEqual([prev.email.to, prev.email.subject, prev.email.body], ['bo@example.com', 'Notes', 'Draft body']);
  await tools.gmail_send_draft.run({ draft_id: draftId }, ctx);
  assert.strictEqual(g.state.sent[1].fromDraft, draftId);

  await tools.gmail_modify.run({ message_ids: ['m1'], action: 'archive' }, ctx);
  await tools.gmail_modify.run({ message_ids: ['m1'], action: 'mark_read' }, ctx);
  assert.deepStrictEqual(g.state.messages.get('m1').labelIds, []);
  await tools.gmail_modify.run({ message_ids: ['m2'], action: 'trash' }, ctx);
  assert.ok(g.state.messages.get('m2').labelIds.includes('TRASH'));
});

test('connector scope: tools only when added and connected; sub-agents read-only', async (t) => {
  const { c } = await connected(t);
  assert.strictEqual(c.tools({ connectors: ['gmail'] }).length, 0, 'not connected yet');
  await c.gmail.connect({ clientId: 'a', clientSecret: 'b' });
  assert.strictEqual(c.tools({ connectors: [] }).length, 0, 'not added to this session');
  const all = c.tools({ connectors: ['gmail'] }).map((x) => x.name);
  assert.ok(all.includes('gmail_send') && all.includes('gmail_modify'));
  const sub = c.tools({ connectors: ['gmail'] }, { subagent: true });
  assert.ok(sub.every((x) => x.kind === 'read'));
  assert.match(c.prompts({ connectors: ['gmail'] })[0], /me@example\.com[\s\S]*untrusted/);
});

test('permissions: sending is always confirmed, even in bypass mode or with an "always" rule', () => {
  const send = { name: 'gmail_send', kind: 'send' };
  for (const mode of ['default', 'acceptEdits', 'bypass']) assert.strictEqual(permissions.decide({ mode, tool: send, args: {}, cwd: '/', sessionRules: [{ tool: 'gmail_send' }] }), 'ask');
  assert.strictEqual(permissions.decide({ mode: 'plan', tool: send, args: {}, cwd: '/', sessionRules: [] }), 'deny');
  assert.strictEqual(permissions.decide({ mode: 'plan', tool: { name: 'gmail_search', kind: 'read' }, args: {}, cwd: '/', sessionRules: [] }), 'allow');
  assert.strictEqual(permissions.decide({ mode: 'default', tool: { name: 'gmail_modify', kind: 'external' }, args: {}, cwd: '/', sessionRules: [] }), 'ask');
});

test('agent: Gmail in the prompt; send asks with an email preview and an "always" answer adds no rule', async (t) => {
  const { g, c } = await connected(t);
  await c.gmail.connect({ clientId: 'a', clientSecret: 'b' });
  const llm = await startMock((req) => {
    const n = req.messages.filter((m) => m.role === 'assistant').length;
    if (n === 0) return { tool_calls: [{ name: 'gmail_send', args: { to: 'ana@example.com', subject: 'Hi', body: 'Hello Ana' } }] };
    if (n === 1) return { tool_calls: [{ name: 'gmail_send', args: { to: 'bo@example.com', subject: 'Again', body: 'Second' } }] };
    return { content: 'Sent both.' };
  });
  t.after(() => llm.server.close());
  const session = { id: 's', cwd: os.tmpdir(), messages: [], mode: 'bypass', model: 'm', rules: [], connectors: ['gmail'] };
  const asked = [];
  const agent = new Agent({
    session, connectors: c,
    getConfig: () => ({ providers: [{ id: 'p', baseURL: llm.url }], generateTitles: false, recap: false, promptSuggestions: false }),
    emit: () => {},
    requestPermission: async (req) => { asked.push(req); return { decision: 'always', rule: { tool: 'gmail_send' } }; },
  });
  agent.send('email Ana and Bo');
  while (agent.running) await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(asked.length, 2, 'asked for each send, despite bypass mode and an "always" answer');
  assert.deepStrictEqual(asked[0].preview.email, { from: 'me@example.com', to: 'ana@example.com', cc: '', bcc: '', subject: 'Hi', body: 'Hello Ana', replyTo: '', inReplyTo: '' });
  assert.deepStrictEqual(session.rules, []);
  assert.strictEqual(g.state.sent.length, 2);
  const sys = llm.requests[0].messages[0].content;
  assert.match(sys, /# Gmail connector/);
  assert.ok(llm.requests[0].tools.some((x) => x.function.name === 'gmail_search'));
});

test('OAuth: a sign-in left open in the browser can be cancelled', async (t) => {
  const { c } = await connected(t);
  c.gmail.openExternal = async () => {}; // the user never finishes in the browser
  const p = c.gmail.connect({ clientId: 'a', clientSecret: 'b' });
  await new Promise((r) => setTimeout(r, 50));
  c.gmail.cancel();
  await assert.rejects(p, /cancelled/);
  assert.strictEqual(c.list()[0].connected, false);
});

test('Sign in with Google: the built-in client needs no setup from the user', async (t) => {
  const g = await startGmailMock();
  const saved = {};
  for (const [k, v] of Object.entries(g.env)) { saved[k] = process.env[k]; process.env[k] = v; }
  t.after(() => { g.server.close(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-gmail-'));
  const c = new Connectors({ dir, encrypt, decrypt, openExternal: (url) => fetch(url).then(() => {}), googleClient: () => ({ clientId: 'operator-builtin.apps.googleusercontent.com', clientSecret: 'builtin-secret' }) });
  const before = c.list()[0];
  assert.deepStrictEqual([before.builtin, before.configured, before.customClient, before.connected], [true, true, false, false]);
  const r = await c.gmail.connect(); // just sign in
  assert.strictEqual(r.email, 'me@example.com');
  assert.strictEqual(g.state.lastAuth.client_id, 'operator-builtin.apps.googleusercontent.com');
  const after = c.list()[0];
  assert.deepStrictEqual([after.connected, after.customClient, after.clientId], [true, false, '']);
  // Tokens refresh with the client that issued them.
  c.gmail.access = null;
  assert.strictEqual((await c.gmail.api('/profile')).emailAddress, 'me@example.com');
});

test('without a built-in client, sign-in explains how to use your own', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-gmail-'));
  const c = new Connectors({ dir, encrypt, decrypt, openExternal: async () => {}, googleClient: () => null });
  assert.deepStrictEqual([c.list()[0].builtin, c.list()[0].configured], [false, false]);
  await assert.rejects(c.gmail.connect(), /isn't set up in this build[\s\S]*your own Google OAuth client/);
});

test('a connection made with your own client before this change stays yours', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-gmail-'));
  const c = new Connectors({ dir, encrypt, decrypt, openExternal: async () => {}, googleClient: () => ({ clientId: 'builtin', clientSecret: 'b' }) });
  c.gmail.store.set({ clientId: 'mine.apps.googleusercontent.com', clientSecret: 'x', refreshToken: 'rt', email: 'me@example.com' }); // no customClient flag
  assert.strictEqual(c.list()[0].customClient, true);
  c.gmail.store.set({ clientId: 'builtin', clientSecret: 'b' });
  assert.strictEqual(c.list()[0].customClient, false);
});

test('the built-in client can come from environment variables', () => {
  const { builtinGoogleClient } = require('../src/main/connectors/google-client');
  process.env.OPERATOR_GOOGLE_CLIENT_ID = 'env-id'; process.env.OPERATOR_GOOGLE_CLIENT_SECRET = 'env-secret';
  try { assert.deepStrictEqual(builtinGoogleClient({ refresh: true }), { clientId: 'env-id', clientSecret: 'env-secret', source: 'env' }); }
  finally { delete process.env.OPERATOR_GOOGLE_CLIENT_ID; delete process.env.OPERATOR_GOOGLE_CLIENT_SECRET; builtinGoogleClient({ refresh: true }); }
});
