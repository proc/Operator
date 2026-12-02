// The two areas of the interface: Chat (conversations outside any project, `kind: 'chat'`) and
// Code (sessions that work in a project folder: everything else, including sessions saved before
// chats existed). This file decides which area a session belongs to and what each area remembers.

export const AREAS = ['chat', 'code'];
export const AREA_KEY = 'operator.areas';

/** The area a session belongs to. Anything that is not a chat is a coding session. */
export const areaOf = (s) => (s?.kind === 'chat' ? 'chat' : 'code');

export const sessionsIn = (sessions, area) => (sessions || []).filter((s) => areaOf(s) === area);

/** Remembered state from its saved text: `{ area: 'chat' | 'code' | null, last: { chat?, code? } }`. Never throws. */
export function parseAreas(raw) {
  const out = { area: null, last: {} };
  let v = raw;
  if (typeof raw === 'string') { try { v = JSON.parse(raw); } catch { v = null; } }
  if (!v || typeof v !== 'object') return out;
  if (AREAS.includes(v.area)) out.area = v.area;
  for (const a of AREAS) if (typeof v.last?.[a] === 'string' && v.last[a]) out.last[a] = v.last[a];
  return out;
}

/** The state after a session was opened: its area becomes the chosen one and it is that area's last session. */
export function withOpened(st, session) {
  const area = areaOf(session);
  return { area, last: { ...(st?.last || {}), ...(session?.id ? { [area]: session.id } : {}) } };
}

/** The area to show at launch: the remembered one, else the area of the most recently used session, else Code. */
export function startArea(sessions, st) {
  if (AREAS.includes(st?.area)) return st.area;
  const latest = mostRecent(sessions || []);
  return latest ? areaOf(latest) : 'code';
}

const mostRecent = (list) => list.reduce((best, s) => (!best || (s.updatedAt || 0) > (best.updatedAt || 0) ? s : best), null);

/**
 * The listed session to show when an area is opened: the one last open there if it still exists
 * (and still belongs there), else the area's most recently used one. With `freshMs` (at launch) the
 * fallback only counts when it was used that recently, so a stale list starts with a new session.
 * Returns an id, or null when a new session should be started.
 */
export function sessionToOpen(sessions, st, area, { freshMs = Infinity, now = Date.now() } = {}) {
  const mine = sessionsIn(sessions, area);
  const id = st?.last?.[area];
  if (id && mine.some((s) => s.id === id)) return id;
  const latest = mostRecent(mine);
  return latest && now - (latest.updatedAt || 0) < freshMs ? latest.id : null;
}

/** Each area's activity, for the dot on its tab: 'waiting' (needs approval) wins over 'running'. */
export function areaActivity(sessions, activityOf) {
  const out = { chat: null, code: null };
  for (const s of sessions || []) {
    const a = activityOf(s.id);
    if (!a) continue;
    const area = areaOf(s);
    if (a === 'waiting' || !out[area]) out[area] = a === 'waiting' ? 'waiting' : out[area] || 'running';
  }
  return out;
}
