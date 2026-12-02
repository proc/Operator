'use strict';
// The search window: main-process search over chats, sessions, projects and scheduled tasks, and its renderer helpers.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore } = require('../src/main/store');
const { search, SearchIndex, sessionDoc, messageText, matchRanges, snippet, terms } = require('../src/main/search');

let r; // renderer helpers
test.before(async () => { r = await import('../src/renderer/search.js'); });

const now = Date.now();
const session = (id, o = {}) => ({
  id, title: o.title || 'Untitled', kind: o.kind, cwd: '/tmp', projectId: o.projectId, updatedAt: o.updatedAt ?? now,
  messages: o.messages || [],
});
const user = (content, extra = {}) => ({ role: 'user', content, ...extra });
const assistant = (content) => ({ role: 'assistant', content });

test('messageText: shown text only — hidden reminders and tool output are skipped, _display wins', () => {
  assert.strictEqual(messageText(user('hello')), 'hello');
  assert.strictEqual(messageText(user('Call the deep_research tool…', { _display: '/research cats' })), '/research cats');
  assert.strictEqual(messageText(user('reminder', { _hidden: true })), '');
  assert.strictEqual(messageText({ role: 'tool', content: 'secret output' }), '');
  assert.strictEqual(messageText(assistant([{ type: 'text', text: 'a' }, { type: 'image_url' }, { type: 'text', text: 'b' }])), 'a\nb');
  assert.strictEqual(messageText(assistant(null)), '');
});

test('terms and matchRanges: every word must occur; quoted phrases stay together; ranges merge', () => {
  assert.deepStrictEqual(terms('  Foo  "bar baz" '), ['foo', 'bar baz']);
  assert.deepStrictEqual(matchRanges('Fix the Login bug in login.js', ['login']), [[8, 13], [21, 26]]);
  assert.strictEqual(matchRanges('Fix the login bug', ['login', 'crash']), null);
  assert.deepStrictEqual(matchRanges('abcdef', ['abc', 'bcd']), [[0, 4]]);
});

test('snippet: a short line around the match, ellipses where cut, ranges point at the match', () => {
  const long = 'word '.repeat(60) + 'the NEEDLE is here ' + 'tail '.repeat(60);
  const s = snippet(long, ['needle'], 60);
  assert.ok(s.text.startsWith('…') && s.text.endsWith('…'), s.text);
  assert.ok(s.text.length <= 64, s.text.length);
  assert.strictEqual(s.ranges.length, 1);
  assert.strictEqual(s.text.slice(...s.ranges[0]), 'NEEDLE');
  const short = snippet('line one\n\n  needle  two', ['needle']);
  assert.strictEqual(short.text, 'line one needle two');
  assert.strictEqual(short.text.slice(...short.ranges[0]), 'needle');
});

test('search: titles and message text of chats and sessions, title hits first, filters by type, project and date', () => {
  const docs = [
    sessionDoc(session('a', { title: 'Refactor parser', projectId: 'p1', messages: [user('make the tokenizer faster')] })),
    sessionDoc(session('b', { title: 'Misc', projectId: 'p2', messages: [user('the parser crashes'), assistant('Fixed the parser crash.')] })),
    sessionDoc(session('c', { title: 'Dinner ideas', kind: 'chat', messages: [user('what goes with a parser?'), assistant('Soup.')] })),
    sessionDoc(session('old', { title: 'parser notes', projectId: 'p1', updatedAt: now - 40 * 86400e3 })),
  ];
  const projects = [{ id: 'p1', name: 'Compiler', cwd: '/src/compiler' }, { id: 'p2', name: 'Web', cwd: '/src/parser-site' }];
  const tasks = [{ id: 't1', name: 'Nightly build', prompt: 'Run the parser tests and report', describe: 'Daily at 02:00', enabled: true, projectId: 'p1' }];
  const all = search({ docs, projects, tasks }, 'parser');
  assert.deepStrictEqual(all.sessions.map((x) => x.id), ['a', 'old', 'b'], 'title hits rank above message hits');
  assert.deepStrictEqual(all.chats.map((x) => x.id), ['c']);
  assert.deepStrictEqual(all.projects.map((x) => x.id), ['p2'], 'project path matches');
  assert.deepStrictEqual(all.scheduled.map((x) => x.id), ['t1'], 'task prompt matches');
  const b = all.sessions.find((x) => x.id === 'b');
  assert.strictEqual(b.hits, 2);
  assert.strictEqual(b.snippet.role, 'user');
  assert.strictEqual(b.snippet.text.slice(...b.snippet.ranges[0]), 'parser');
  assert.deepStrictEqual(all.sessions[0].titleRanges, [[9, 15]]);

  const chats = search({ docs, projects, tasks }, 'parser', { type: 'chats' });
  assert.deepStrictEqual([chats.chats.length, chats.sessions.length, chats.projects.length, chats.scheduled.length], [1, 0, 0, 0]);
  const inP1 = search({ docs, projects, tasks }, 'parser', { projectId: 'p1' });
  assert.deepStrictEqual(inP1.sessions.map((x) => x.id).sort(), ['a', 'old']);
  assert.strictEqual(inP1.chats.length, 0, 'chats have no project');
  const recent = search({ docs, projects, tasks }, 'parser', { since: now - 7 * 86400e3 });
  assert.ok(!recent.sessions.some((x) => x.id === 'old'));
  assert.deepStrictEqual(search({ docs, projects, tasks }, '   ').sessions, []);
  assert.deepStrictEqual(search({ docs, projects, tasks }, 'parser soup', { type: 'chats' }).chats, [], 'all words in one message or the title');
  assert.strictEqual(search({ docs }, 'parser', { limit: 1 }).sessions.length, 1);
});

test('SearchIndex: reads saved sessions, follows live changes, drops deleted ones', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-search-'));
  try {
    const store = new SessionStore(dir);
    const s = store.create({ cwd: dir });
    s.messages.push(user('find the walrus'));
    s.title = 'Zoo';
    store.save(s, true);
    // A second session only on disk (not in the store's cache), like one from an earlier launch.
    const other = { ...session('disk-1', { title: 'Old one', messages: [assistant('a narwhal appears')] }) };
    fs.writeFileSync(path.join(store.dir, 'disk-1.json'), JSON.stringify(other));
    const index = new SearchIndex(store);
    let docs = await index.all();
    assert.deepStrictEqual(search({ docs }, 'walrus').sessions.map((x) => x.id), [s.id]);
    assert.deepStrictEqual(search({ docs }, 'narwhal').sessions.map((x) => x.id), ['disk-1']);
    s.messages.push(assistant('the walrus is in the pool'));
    s.updatedAt++;
    docs = await index.all();
    assert.strictEqual(search({ docs }, 'pool').sessions.length, 1, 'a live session is searched as it changes');
    await store.remove('disk-1');
    docs = await index.all();
    assert.strictEqual(search({ docs }, 'narwhal').sessions.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('renderer: recents by last opened or updated, filtered by tab, project and date', () => {
  const list = [
    { id: 'a', kind: 'chat', updatedAt: 100 },
    { id: 'b', projectId: 'p1', updatedAt: 300 },
    { id: 'c', projectId: 'p2', updatedAt: 200 },
  ];
  assert.deepStrictEqual(r.recentSessions(list, {}).map((s) => s.id), ['b', 'c', 'a']);
  assert.deepStrictEqual(r.recentSessions(list, { a: 500 }).map((s) => s.id), ['a', 'b', 'c'], 'opened counts');
  assert.deepStrictEqual(r.recentSessions(list, {}, { tab: 'chats' }).map((s) => s.id), ['a']);
  assert.deepStrictEqual(r.recentSessions(list, {}, { tab: 'sessions', projectId: 'p2' }).map((s) => s.id), ['c']);
  assert.deepStrictEqual(r.recentSessions(list, {}, { since: 150 }).map((s) => s.id), ['b', 'c']);
  assert.strictEqual(r.recentSessions(list, {}, { limit: 1 }).length, 1);
});

test('renderer: markOpened keeps the newest entries', () => {
  let o = {};
  for (let i = 0; i < 5; i++) o = r.markOpened(o, 's' + i, i, 3);
  assert.deepStrictEqual(Object.keys(o).sort(), ['s2', 's3', 's4']);
});

test('renderer: highlight segments, tabs, dates and compose kind', () => {
  assert.deepStrictEqual(r.segments('Fix login bug', [[4, 9]]), [{ text: 'Fix ', hit: false }, { text: 'login', hit: true }, { text: ' bug', hit: false }]);
  assert.deepStrictEqual(r.segments('abc', [[5, 9], [1, 0]]), [{ text: 'abc', hit: false }], 'bad ranges are ignored');
  assert.deepStrictEqual(r.localRanges('New scheduled task', 'task new'), [[14, 18], [0, 3]]);
  assert.strictEqual(r.stepTab('all', -1), 'scheduled');
  assert.strictEqual(r.stepTab('scheduled', 1), 'all');
  assert.strictEqual(r.stepTab('chats', 1), 'sessions');
  assert.strictEqual(r.sinceFor('any', 1000), 0);
  assert.strictEqual(r.sinceFor('day', 2 * 86400e3), 86400e3);
  assert.strictEqual(r.composeKind('chats', 'code'), 'chat');
  assert.strictEqual(r.composeKind('sessions', 'chat'), 'code');
  assert.strictEqual(r.composeKind('all', 'chat'), 'chat');
  assert.strictEqual(r.composeKind('all', 'code'), 'code');
});
