'use strict';
// Sub-agents a session started (the task tool), kept on the session itself so the
// sidebar can list them under it and their transcripts survive a restart.
//
// session.subagents = [{ id, jobId, toolCallId, label, prompt, background, status,
//                        started, ended, steps, model, result, messages }]
// `messages` is the sub-agent's own conversation (the same array the job runs on).

const crypto = require('crypto');

const MAX_PER_SESSION = 40; // older finished ones are dropped
const RESULT_CHARS = 20000;

const newId = () => `sub_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

/** Adds a record for a sub-agent job that just started. Returns the record. */
function record(session, job, { background = false } = {}) {
  const list = (session.subagents ||= []);
  const rec = {
    id: newId(), jobId: job.id, toolCallId: job.toolCallId || null, label: job.label, prompt: job.detail || '',
    background: !!background, status: 'running', started: job.started || Date.now(), ended: null, steps: 0,
    model: job.model || '', result: null, messages: job.messages || [],
  };
  list.push(rec);
  // Keep the list bounded: drop the oldest finished ones first.
  while (list.length > MAX_PER_SESSION) {
    const i = list.findIndex((r) => r.status !== 'running');
    list.splice(i < 0 ? 0 : i, 1);
  }
  return rec;
}

/** Copies a live job's state onto its record. Returns true if anything changed. */
function sync(rec, job) {
  if (!rec || !job) return false;
  const next = { status: job.status, ended: job.ended || null, steps: job.steps || 0, result: job.result == null ? null : String(job.result).slice(0, RESULT_CHARS) };
  let changed = false;
  for (const [k, v] of Object.entries(next)) if (rec[k] !== v) { rec[k] = v; changed = true; }
  return changed;
}

/**
 * The sidebar's view of a session's sub-agents (no transcripts). `live` maps record id -> job
 * for sub-agents running in this process; a record still marked running without one was cut
 * off by a restart, and shows as stopped.
 */
function summaries(list, live = null) {
  return (list || []).map((r) => {
    const job = live?.get(r.id);
    const running = r.status === 'running' && !!job && job.status === 'running';
    return {
      id: r.id, label: r.label, background: !!r.background, started: r.started, ended: r.ended, steps: r.steps || 0,
      status: r.status === 'running' && !running ? 'cancelled' : r.status,
      jobId: running ? r.jobId : null, // set only while it can be stopped
      toolCallId: r.toolCallId || null,
      last: running ? job.progress?.[job.progress.length - 1] || '' : '',
    };
  });
}

/** One sub-agent with its transcript, for the read-only view. */
function detail(session, subId, live = null) {
  const r = (session.subagents || []).find((x) => x.id === subId);
  if (!r) return null;
  const [sum] = summaries([r], live);
  // Messages the user sent while it works, not yet handed to it (it takes them at its next step).
  const queued = sum.jobId ? (live?.get(r.id)?.inbox || []).map((m) => String(m.content)) : [];
  return { ...sum, prompt: r.prompt, model: r.model, result: r.result, messages: r.messages || [], queued, sessionId: session.id, sessionTitle: session.title };
}

/** A session as sent to the renderer: sub-agents without their transcripts. */
function stripTranscripts(session, live = null) {
  return { ...session, subagents: summaries(session.subagents, live) };
}

module.exports = { record, sync, summaries, detail, stripTranscripts, MAX_PER_SESSION };
