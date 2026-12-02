// Sub-agents listed under the session that started them in the sidebar.
// Pure helpers (no DOM), shared by app.js and the tests.

export const SUB_OPEN_KEY = 'operator.subagentsOpen';
export const SUB_LIMIT = 5;

/**
 * Whether a session's sub-agents are shown. The user's own choice wins; otherwise they show
 * while the session or one of its sub-agents is working (or one is open), and fold away after.
 */
export function subagentsOpen(list, { choice, parentRunning = false, activeId = null } = {}) {
  if (!list?.length) return false;
  if (typeof choice === 'boolean') return choice;
  return parentRunning || !!activeId && list.some((r) => r.id === activeId) || list.some((r) => r.status === 'running');
}

/**
 * The rows to draw, oldest first: the latest `limit` (plus every running one and the one that is
 * open), unless `all`. `hidden` is how many earlier ones a "Show more" row stands for.
 */
export function visibleSubagents(list, { all = false, limit = SUB_LIMIT, activeId = null } = {}) {
  const rows = [...(list || [])].sort((a, b) => (a.started || 0) - (b.started || 0));
  if (all || rows.length <= limit) return { rows, hidden: 0 };
  const cut = rows.length - limit;
  const shown = rows.filter((r, i) => i >= cut || r.status === 'running' || r.id === activeId);
  return { rows: shown, hidden: rows.length - shown.length };
}

/** A key that changes when the sidebar needs redrawing (not on every progress line). */
export function subagentsKey(list) {
  return (list || []).map((r) => `${r.id}:${r.status}:${r.label}`).join('|');
}

export const subStatusText = (r) => ({ running: 'Running', done: 'Finished', failed: 'Failed', cancelled: 'Stopped' }[r?.status] || r?.status || '');

export function parseSubOpen(raw) {
  try { const o = JSON.parse(raw || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; }
}
