'use strict';
// Chat and Code areas: which area a session belongs to, and what is remembered about each.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore } = require('../src/main/store');
const { isChat } = require('../src/main/chat');

let m;
test.before(async () => { m = await import('../src/renderer/areas.js'); });

const H = 3600e3;
const now = 1_800_000_000_000;
const list = [
  { id: 'pinned-old', updatedAt: now - 90 * 24 * H, pinned: true, cwd: '/p/a' }, // pinned rows come first in the list
  { id: 'chat-new', kind: 'chat', updatedAt: now - 1 * H },
  { id: 'code-new', updatedAt: now - 2 * H, cwd: '/p/a', projectId: 'p1' },
  { id: 'chat-old', kind: 'chat', updatedAt: now - 30 * H },
  { id: 'code-old', updatedAt: now - 50 * H, cwd: '/p/b' },
];

test('a chat belongs to Chat; every other session, old data included, belongs to Code', () => {
  assert.equal(m.areaOf({ kind: 'chat' }), 'chat');
  assert.equal(m.areaOf({ cwd: '/p/a', projectId: 'p1' }), 'code');
  assert.equal(m.areaOf({ cwd: '/p/a' }), 'code'); // saved before chats or projects existed: no `kind`
  assert.equal(m.areaOf({ kind: 'something-else' }), 'code');
  assert.equal(m.areaOf(null), 'code');
  assert.deepEqual(m.sessionsIn(list, 'chat').map((s) => s.id), ['chat-new', 'chat-old']);
  assert.deepEqual(m.sessionsIn(list, 'code').map((s) => s.id), ['pinned-old', 'code-new', 'code-old']);
});

test('the renderer and the main process agree on what a chat is, for sessions the store creates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-areas-'));
  try {
    const store = new SessionStore(dir);
    const chat = store.create({ kind: 'chat', cwd: dir });
    const code = store.create({ cwd: dir });
    assert.equal(isChat(chat), true);
    assert.equal(m.areaOf(chat), 'chat');
    assert.equal(isChat(code), false);
    assert.equal(m.areaOf(code), 'code');
    assert.ok(!('kind' in code));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('remembered state survives a round trip and bad data falls back to nothing remembered', () => {
  const st = { area: 'chat', last: { chat: 'c1', code: 's1' } };
  assert.deepEqual(m.parseAreas(JSON.stringify(st)), st);
  assert.deepEqual(m.parseAreas(null), { area: null, last: {} });
  assert.deepEqual(m.parseAreas('not json'), { area: null, last: {} });
  assert.deepEqual(m.parseAreas('"chat"'), { area: null, last: {} });
  assert.deepEqual(m.parseAreas(JSON.stringify({ area: 'cowork', last: { chat: 7, code: '', other: 'x' } })), { area: null, last: {} });
  assert.deepEqual(m.parseAreas({ area: 'code', last: { code: 's9' } }), { area: 'code', last: { code: 's9' } });
});

test('opening a session selects its area and remembers it there, leaving the other area alone', () => {
  let st = m.parseAreas(null);
  st = m.withOpened(st, { id: 's1', cwd: '/p/a' });
  assert.deepEqual(st, { area: 'code', last: { code: 's1' } });
  st = m.withOpened(st, { id: 'c1', kind: 'chat' });
  assert.deepEqual(st, { area: 'chat', last: { code: 's1', chat: 'c1' } });
  st = m.withOpened(st, { id: 's2', cwd: '/p/b' });
  assert.deepEqual(st, { area: 'code', last: { code: 's2', chat: 'c1' } });
});

test('launch shows the remembered area; with nothing remembered, the area of the most recent session', () => {
  assert.equal(m.startArea(list, { area: 'code', last: {} }), 'code');
  assert.equal(m.startArea(list, { area: 'chat', last: {} }), 'chat');
  assert.equal(m.startArea(list, m.parseAreas(null)), 'chat'); // chat-new is the latest, though a pinned session is listed first
  assert.equal(m.startArea(list.filter((s) => s.id !== 'chat-new'), m.parseAreas(null)), 'code');
  assert.equal(m.startArea([], m.parseAreas(null)), 'code');
  assert.equal(m.startArea(undefined, undefined), 'code');
});

test('an area opens the session last open there, else its most recent one', () => {
  const st = { area: 'code', last: { chat: 'chat-old', code: 'code-old' } };
  assert.equal(m.sessionToOpen(list, st, 'chat'), 'chat-old');
  assert.equal(m.sessionToOpen(list, st, 'code'), 'code-old');
  // Deleted, or never saved: fall back to the most recently used in that area (not the pinned one listed first).
  assert.equal(m.sessionToOpen(list, { last: { code: 'gone' } }, 'code'), 'code-new');
  assert.equal(m.sessionToOpen(list, { last: {} }, 'chat'), 'chat-new');
  // An id remembered for the wrong area is not used.
  assert.equal(m.sessionToOpen(list, { last: { chat: 'code-old' } }, 'chat'), 'chat-new');
  assert.equal(m.sessionToOpen(list.filter((s) => s.kind !== 'chat'), st, 'chat'), null);
  assert.equal(m.sessionToOpen([], st, 'code'), null);
});

test('at launch a remembered session opens however old; an unremembered one only if used recently', () => {
  const opt = { freshMs: 6 * H, now };
  assert.equal(m.sessionToOpen(list, { last: { code: 'code-old' } }, 'code', opt), 'code-old');
  assert.equal(m.sessionToOpen(list, { last: {} }, 'code', opt), 'code-new');
  assert.equal(m.sessionToOpen(list.filter((s) => s.id !== 'code-new'), { last: {} }, 'code', opt), null);
  assert.equal(m.sessionToOpen(list, { last: {} }, 'chat', { freshMs: 6 * H, now: now + 10 * H }), null);
});

test('a tab shows activity in its area, and approval wins over working', () => {
  const act = { 'chat-new': 'running', 'code-new': 'background', 'code-old': 'waiting' };
  assert.deepEqual(m.areaActivity(list, (id) => act[id] || null), { chat: 'running', code: 'waiting' });
  assert.deepEqual(m.areaActivity(list, () => null), { chat: null, code: null });
  assert.deepEqual(m.areaActivity(list, (id) => (id === 'code-new' ? 'background' : null)), { chat: null, code: 'running' });
});
