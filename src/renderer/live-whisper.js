// Live Whisper dictation. whisper.cpp transcribes finished clips, so "streaming" is done by
// re-transcribing the audio that isn't settled yet every ~0.7 s and showing it as draft text.
// To keep each pass short, the draft is settled (committed) at a pause once it grows past
// ~12 s; when you stop, only the unsettled tail is transcribed again for the final text.
// No DOM or Electron here, so it can be tested on its own.

const RATE = 16000;

export const LIVE_DEFAULTS = {
  intervalMs: 700, // how often to refresh the draft
  minSpeechSecs: 0.5, // don't bother with less unsettled audio than this
  commitAfterSecs: 12, // settle the draft at a pause once it's longer than this
  forceCommitSecs: 24, // ...or anywhere, if nobody pauses for this long
  keepTailSecs: 1.5, // never settle the last bit (words may still be in progress)
  pauseSecs: 0.25, // a pause is this much quiet audio
  silence: 0.012, // peak level treated as silence
};

export function peakOf(s, from = 0, to = s.length) {
  let p = 0;
  for (let i = from; i < to; i++) { const v = Math.abs(s[i]); if (v > p) p = v; }
  return p;
}

/**
 * Where to settle a long draft: the end of the latest pause that's old enough to be safe,
 * as a sample offset into `tail`, or -1 when there's no pause.
 */
export function findPause(tail, o = LIVE_DEFAULTS) {
  const win = Math.round(o.pauseSecs * RATE);
  const step = Math.round(0.05 * RATE);
  const latest = tail.length - Math.round(o.keepTailSecs * RATE);
  const earliest = Math.round(2 * RATE);
  for (let end = latest; end - win >= earliest; end -= step) {
    if (peakOf(tail, end - win, end) < o.silence) return end - Math.floor(win / 2); // cut in the middle of the quiet
  }
  return -1;
}

const join = (a, b) => [a, b].map((x) => (x || '').trim()).filter(Boolean).join(' ');

/**
 * @param {object} o
 * @param {() => Float32Array} o.samples       16 kHz mono audio captured so far
 * @param {(audio: Float32Array) => Promise<string>} o.transcribe
 * @param {(text: string, info: {final: boolean}) => void} o.onText  settled + draft text
 */
export function createLiveWhisper({ samples, transcribe, onText, options = {} }) {
  const o = { ...LIVE_DEFAULTS, ...options };
  let settled = '';
  let settledAt = 0; // samples already turned into `settled`
  let draft = '';
  let busy = null; // the pass in flight
  let timer = 0;
  let stopped = false;
  let lastLen = 0;
  let errors = 0;

  const emit = (final = false) => onText(join(settled, draft), { final });

  async function pass() {
    const all = samples();
    let tail = all.subarray(settledAt);
    if (tail.length < o.minSpeechSecs * RATE || all.length === lastLen) return;
    lastLen = all.length;
    if (peakOf(tail) < o.silence) return;
    if (tail.length > o.commitAfterSecs * RATE) {
      let cut = findPause(tail, o);
      if (cut < 0 && tail.length > o.forceCommitSecs * RATE) cut = tail.length - Math.round(o.keepTailSecs * RATE);
      if (cut > 0) {
        const text = peakOf(tail, 0, cut) < o.silence ? '' : await transcribe(tail.subarray(0, cut));
        if (stopped) return;
        settled = join(settled, text);
        settledAt += cut;
        draft = '';
        tail = all.subarray(settledAt);
        emit();
        if (tail.length < o.minSpeechSecs * RATE || peakOf(tail) < o.silence) return;
      }
    }
    const text = await transcribe(tail);
    if (stopped) return;
    draft = text;
    emit();
  }

  const loop = async () => {
    if (stopped) return;
    busy = pass().then(() => { errors = 0; }, () => { errors++; });
    await busy;
    busy = null;
    // Back off if passes keep failing; the final pass still runs when recording stops.
    if (!stopped) timer = setTimeout(loop, errors ? Math.min(5000, o.intervalMs * 2 ** errors) : o.intervalMs);
  };
  timer = setTimeout(loop, o.intervalMs);

  return {
    /** Stop refreshing and transcribe what's left. Resolves with the final text. */
    async finish(finalSamples) {
      stopped = true;
      clearTimeout(timer);
      await busy?.catch(() => {});
      const tail = finalSamples.subarray(Math.min(settledAt, finalSamples.length));
      const last = tail.length >= 0.3 * RATE && peakOf(tail) >= o.silence ? await transcribe(tail) : '';
      draft = last;
      emit(true);
      return join(settled, last);
    },
    cancel() { stopped = true; clearTimeout(timer); },
    get settledSamples() { return settledAt; },
  };
}
