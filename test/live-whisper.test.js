'use strict';
const test = require('node:test');
const assert = require('node:assert');

const RATE = 16000;
// Audio: "speech" is a loud tone, a pause is silence.
function audio(parts) {
  const len = parts.reduce((n, [, s]) => n + Math.round(s * RATE), 0);
  const out = new Float32Array(len);
  let o = 0;
  for (const [kind, secs] of parts) {
    const n = Math.round(secs * RATE);
    if (kind === 'talk') for (let i = 0; i < n; i++) out[o + i] = 0.3 * Math.sin(i / 5);
    o += n;
  }
  return out;
}

test('findPause cuts in the latest safe pause, not in the last moment of speech', async () => {
  const { findPause } = await import('../src/renderer/live-whisper.js');
  const a = audio([['talk', 5], ['quiet', 0.6], ['talk', 8], ['quiet', 0.4], ['talk', 2]]);
  const cut = findPause(a);
  assert.ok(cut > 13.6 * RATE && cut < 14 * RATE, `cut at ${cut / RATE}s should be in the 13.6–14.0 s pause`);
  // A pause in the last 1.5 s is too recent (a word may be in progress): use the earlier one.
  const b = audio([['talk', 5], ['quiet', 0.6], ['talk', 8], ['quiet', 0.4], ['talk', 1]]);
  const cutB = findPause(b);
  assert.ok(cutB > 5 * RATE && cutB < 5.6 * RATE, `cut at ${cutB / RATE}s should be in the 5.0–5.6 s pause`);
  assert.strictEqual(findPause(audio([['talk', 15]])), -1);
});

test('live dictation shows drafts, settles long speech at a pause, and transcribes only the tail at the end', async () => {
  const { createLiveWhisper } = await import('../src/renderer/live-whisper.js');
  const full = audio([['talk', 6], ['quiet', 0.6], ['talk', 7], ['quiet', 0.5], ['talk', 2]]); // 16.1 s
  let have = 0; // how much the "microphone" has captured so far
  const calls = [];
  const texts = [];
  const transcribe = async (clip) => { calls.push(clip.length / RATE); await new Promise((r) => setTimeout(r, 5)); return `[${(clip.length / RATE).toFixed(1)}s]`; };
  const live = createLiveWhisper({ samples: () => full.subarray(0, have), transcribe, onText: (t, i) => texts.push([t, i.final]), options: { intervalMs: 20 } });
  for (const secs of [1, 3, 8, 14, 16.1]) { have = Math.round(secs * RATE); await new Promise((r) => setTimeout(r, 60)); }
  const final = await live.finish(full);
  // Drafts appeared while "talking".
  assert.ok(texts.some(([t, fin]) => !fin && t === '[1.0s]'), JSON.stringify(texts));
  // Past 12 s it settled up to the 6.0–6.6 s pause, so later passes only covered what came after.
  assert.ok(live.settledSamples > 6 * RATE && live.settledSamples < 6.6 * RATE, `settled at ${live.settledSamples / RATE}`);
  const afterSettle = calls.slice(calls.findIndex((c) => c > 6 && c < 6.6) + 1);
  assert.ok(afterSettle.length && Math.max(...afterSettle) < 10, `passes after settling were shorter: ${calls}`);
  assert.match(final, /^\[6\.\ds\] \[9\.\ds\]$/);
  assert.deepStrictEqual(texts.at(-1), [final, true]);
});

test('silence produces no draft, and cancel stops further passes', async () => {
  const { createLiveWhisper } = await import('../src/renderer/live-whisper.js');
  let n = 0;
  const live = createLiveWhisper({ samples: () => audio([['quiet', 3]]), transcribe: async () => { n++; return 'Thank you.'; }, onText: () => assert.fail('no text for silence'), options: { intervalMs: 10 } });
  await new Promise((r) => setTimeout(r, 60));
  live.cancel();
  assert.strictEqual(n, 0);
});
