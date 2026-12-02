'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { normalizeUrl, originOf, formatAXTree, parseKey } = require('../src/main/browser-core');
const permissions = require('../src/main/permissions');
const { makeBrowserTools } = require('../src/main/tools/browser');

test('normalizeUrl adds a scheme and refuses non-web URLs', () => {
  assert.strictEqual(normalizeUrl('example.com'), 'https://example.com/');
  assert.strictEqual(normalizeUrl('localhost:3000/a'), 'http://localhost:3000/a');
  assert.strictEqual(normalizeUrl('127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.strictEqual(normalizeUrl('http://x.test/p?q=1'), 'http://x.test/p?q=1');
  assert.strictEqual(normalizeUrl('about:blank'), 'about:blank');
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'chrome://settings', 'devtools://x', '']) assert.ok(normalizeUrl(bad) instanceof Error, bad);
  assert.strictEqual(originOf('https://a.example.com:8443/x?y'), 'https://a.example.com:8443');
  assert.strictEqual(originOf('about:blank'), null);
});

const ax = (nodeId, role, name, extra = {}) => ({ nodeId: String(nodeId), role: { value: role }, name: name == null ? undefined : { value: name }, childIds: [], ...extra });
function tree() {
  const nodes = [
    ax(1, 'RootWebArea', 'Shop', { childIds: ['2', '3', '6', '9'] }),
    ax(2, 'heading', 'Welcome', { backendDOMNodeId: 20, properties: [{ name: 'level', value: { value: 1 } }], childIds: ['21'] }),
    ax(21, 'StaticText', 'Welcome', { parentId: '2' }),
    ax(3, 'generic', null, { childIds: ['4', '5'] }),
    ax(4, 'StaticText', 'Some intro text', { parentId: '3' }),
    ax(5, 'link', 'Pricing', { backendDOMNodeId: 50, childIds: ['51'] }),
    ax(51, 'StaticText', 'Pricing'),
    ax(6, 'textbox', 'Email', { backendDOMNodeId: 60, value: { value: 'a@b.c' }, properties: [{ name: 'focused', value: { value: true } }, { name: 'disabled', value: { value: false } }] }),
    ax(9, 'button', 'Buy', { backendDOMNodeId: 90, ignored: false, properties: [{ name: 'disabled', value: { value: true } }] }),
  ];
  for (const n of nodes) for (const c of n.childIds) nodes.find((x) => x.nodeId === c).parentId ||= n.nodeId;
  nodes[0].parentId = undefined;
  return nodes;
}

test('formatAXTree prints roles, names, state and stable refs', () => {
  const refs = new Map();
  const refFor = (id) => { if (!refs.has(id)) refs.set(id, `ref_${refs.size + 1}`); return refs.get(id); };
  const { text, count } = formatAXTree(tree(), refFor);
  assert.strictEqual(text, [
    'heading "Welcome" level=1 [ref_1]',
    'text "Some intro text"',
    'link "Pricing" [ref_2]',
    'textbox "Email" value="a@b.c" focused [ref_3]',
    'button "Buy" disabled [ref_4]',
  ].join('\n'));
  assert.strictEqual(count, 4);
  // Same refs on a second read.
  const again = formatAXTree(tree(), refFor, { interactive: true });
  assert.strictEqual(again.text, 'link "Pricing" [ref_2]\ntextbox "Email" value="a@b.c" focused [ref_3]\nbutton "Buy" disabled [ref_4]');
  const cut = formatAXTree(tree(), refFor, { maxChars: 50 });
  assert.ok(cut.truncated && cut.text.length <= 50);
});

test('parseKey handles names, characters, modifiers and editor commands', () => {
  assert.deepStrictEqual(parseKey('Enter'), { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r', modifiers: 0, commands: [] });
  assert.strictEqual(parseKey('shift+Tab').modifiers, 8);
  const a = parseKey('cmd+a', 'darwin');
  assert.strictEqual(a.modifiers, 4);
  assert.deepStrictEqual(a.commands, ['selectAll']);
  assert.strictEqual(a.text, undefined);
  assert.deepStrictEqual(parseKey('ctrl+a', 'darwin').commands, []);
  assert.deepStrictEqual(parseKey('ctrl+a', 'win32').commands, ['selectAll']);
  assert.deepStrictEqual(parseKey('cmd+shift+z', 'darwin').commands, ['redo']);
  assert.strictEqual(parseKey('x').text, 'x');
  assert.strictEqual(parseKey('x').code, 'KeyX');
  assert.throws(() => parseKey('hyper+a'), /Unknown modifier/);
  assert.throws(() => parseKey('Bogus'), /Unknown key/);
});

test('browser actions are approved per site; reading is always allowed', () => {
  const browse = { name: 'browser_click', kind: 'browse' };
  const read = { name: 'browser_read_page', kind: 'read' };
  const site = 'https://example.com';
  assert.strictEqual(permissions.decide({ mode: 'default', tool: read, args: {}, sessionRules: [] }), 'allow');
  assert.strictEqual(permissions.decide({ mode: 'default', tool: browse, args: {}, sessionRules: [], site }), 'ask');
  assert.strictEqual(permissions.decide({ mode: 'acceptEdits', tool: browse, args: {}, sessionRules: [], site }), 'ask');
  assert.strictEqual(permissions.decide({ mode: 'plan', tool: browse, args: {}, sessionRules: [], site }), 'deny');
  assert.strictEqual(permissions.decide({ mode: 'bypass', tool: browse, args: {}, sessionRules: [], site }), 'allow');
  const rule = permissions.suggestRule('browser_click', {}, site);
  assert.deepStrictEqual(rule, { tool: 'browser', origin: site });
  assert.strictEqual(permissions.decide({ mode: 'default', tool: browse, args: {}, sessionRules: [rule], site }), 'allow');
  assert.strictEqual(permissions.decide({ mode: 'default', tool: browse, args: {}, sessionRules: [rule], site: 'https://evil.example' }), 'ask');
  assert.strictEqual(permissions.decide({ mode: 'default', tool: browse, args: {}, sessionRules: [], site: undefined }), 'allow'); // about:blank
});

test('browser tools name the right site for approval', () => {
  const fake = { currentOrigin: () => 'https://now.example' };
  const tools = Object.fromEntries(makeBrowserTools(fake).map((t) => [t.name, t]));
  assert.strictEqual(tools.browser_navigate.site({ url: 'docs.example.org/x' }), 'https://docs.example.org');
  assert.strictEqual(tools.browser_navigate.site({ url: 'back' }), 'https://now.example');
  assert.strictEqual(tools.browser_click.site({ ref: 'ref_1' }), 'https://now.example');
  assert.strictEqual(tools.browser_tabs.site({ action: 'list' }), undefined);
  assert.strictEqual(tools.browser_tabs.site({ action: 'new', url: 'a.example' }), 'https://a.example');
  for (const t of Object.values(tools)) assert.ok(['read', 'browse'].includes(t.kind), t.name);
});

test('agent asks once per site and remembers "always allow"', async () => {
  const { startMock } = require('./mock-server');
  const { Agent } = require('../src/main/agent');
  const fs = require('fs');
  const os = require('os');
  let step = 0;
  const mock = await startMock(() => {
    step++;
    if (step === 1) return { tool_calls: [{ name: 'browser_navigate', args: { url: 'example.com' } }] };
    if (step === 2) return { tool_calls: [{ name: 'browser_click', args: { ref: 'ref_1' } }] };
    if (step === 3) return { tool_calls: [{ name: 'browser_navigate', args: { url: 'other.example' } }] };
    return { content: 'done' };
  });
  try {
    let origin = null;
    const calls = [];
    const fake = {
      currentOrigin: () => origin,
      navigate: async (u) => { origin = originOf(normalizeUrl(u)); calls.push('nav ' + u); return { tab: 't1', url: origin + '/', title: 'T' }; },
      click: async () => { calls.push('click'); return { tab: 't1', url: origin + '/', title: 'T', x: 1, y: 2 }; },
    };
    const asked = [];
    const s = { id: 's', cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'op-')), messages: [], mode: 'default', model: 'm' };
    const agent = new Agent({
      session: s,
      getConfig: () => ({ providers: [{ id: 'p', baseURL: mock.url }], generateTitles: false, recap: false, promptSuggestions: false }),
      emit: () => {},
      browser: { tools: () => makeBrowserTools(fake), prompt: 'BROWSER' },
      requestPermission: async (req) => { asked.push(req.site); return req.site === 'https://example.com' ? { decision: 'always', rule: req.suggestion } : { decision: 'allow' }; },
    });
    agent.send('go');
    while (agent.running || !s.messages.some((m) => m.content === 'done')) await new Promise((r) => setTimeout(r, 10));
    assert.deepStrictEqual(asked, ['https://example.com', 'https://other.example'], 'asked for the first site once, then for the new one');
    assert.deepStrictEqual(calls, ['nav example.com', 'click', 'nav other.example']);
    assert.ok(s.rules.some((r) => r.tool === 'browser' && r.origin === 'https://example.com'));
    assert.ok(mock.requests[0].messages[0].content.includes('BROWSER'), 'browser guidance in the system prompt');
    assert.ok(mock.requests[0].tools.some((t) => t.function.name === 'browser_read_page'));
  } finally { mock.server.close(); }
});

// The real thing: Electron drives a local page through the controller. Skipped when Electron can't
// start here (no display on CI).
test('controller drives a real page in Electron', { timeout: 60000 }, () => {
  const electron = require('electron');
  const r = spawnSync(electron, [path.join(__dirname, 'browser-e2e.js')], { encoding: 'utf8', timeout: 55000, env: { ...process.env, ELECTRON_ENABLE_LOGGING: '' } });
  const out = (r.stdout || '') + (r.stderr || '');
  if (/E2E-SKIP/.test(out) || r.error) return test.skip?.('electron unavailable');
  assert.match(out, /E2E-OK/, out.slice(-4000));
});
