// Built-in offline dictation: Vosk (Kaldi) compiled to WebAssembly, running in a worker.
// Audio never leaves the machine. vosk-browser is loaded as a classic script (window.Vosk).

let cache = { id: null, model: null, loading: null };

/** Loads (or reuses) the recognition model for `id`. The first load extracts it into the browser cache. */
export async function loadModel(api, id) {
  if (cache.id === id && cache.model) return cache.model;
  if (cache.id === id && cache.loading) return cache.loading;
  if (!window.Vosk) throw new Error('The speech engine failed to load.');
  try { cache.model?.terminate(); } catch {}
  const url = await api.voice.modelUrl(id);
  if (!url) throw new Error('That speech model is not installed.');
  cache = { id, model: null, loading: null };
  const model = new window.Vosk.Model(url, -1);
  cache.loading = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Loading the speech model timed out.')), 120000);
    model.on('load', (m) => { clearTimeout(timer); m.result ? resolve(model) : reject(new Error('The speech model could not be loaded.')); });
    model.on('error', (m) => { clearTimeout(timer); reject(new Error(`Speech model error: ${m.error || 'unknown'}`)); });
  }).then((m) => { cache.model = m; cache.loading = null; return m; }, (e) => {
    try { model.terminate(); } catch {}
    cache = { id: null, model: null, loading: null };
    throw e instanceof Error ? e : new Error(String(e));
  });
  return cache.loading;
}

export function unloadModel() {
  try { cache.model?.terminate(); } catch {}
  cache = { id: null, model: null, loading: null };
}

export const modelLoaded = (id) => cache.id === id && !!cache.model;

/**
 * Streams microphone audio into a recognizer.
 * onPartial(text): the words heard so far in the current utterance (changes as you speak).
 * onFinal(text): a finished utterance.
 * Returns { analyser, stop(): Promise<void> (flushes the last words), cancel() }.
 */
export function startRecognizer(model, stream, { onPartial, onFinal }) {
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  source.connect(analyser);
  const rec = new model.KaldiRecognizer(ctx.sampleRate);
  let finalWaiter = null;
  rec.on('partialresult', (m) => onPartial(m.result?.partial || ''));
  rec.on('result', (m) => {
    const text = m.result?.text || '';
    if (text) onFinal(text);
    else onPartial('');
    if (finalWaiter) { const f = finalWaiter; finalWaiter = null; f(); }
  });
  // ScriptProcessor is deprecated but universally available and needs no extra module file.
  const node = ctx.createScriptProcessor(4096, 1, 1);
  let live = true;
  node.onaudioprocess = (e) => { if (live) { try { rec.acceptWaveform(e.inputBuffer); } catch {} } };
  source.connect(node);
  node.connect(ctx.destination); // required for onaudioprocess to fire; the output is silence
  const teardown = () => {
    live = false;
    try { source.disconnect(); node.disconnect(); } catch {}
    try { rec.remove(); } catch {}
    ctx.close().catch(() => {});
  };
  return {
    analyser,
    async stop() {
      live = false;
      await new Promise((resolve) => {
        finalWaiter = resolve;
        try { rec.retrieveFinalResult(); } catch { resolve(); }
        setTimeout(resolve, 1500);
      });
      teardown();
    },
    cancel: teardown,
  };
}

// Spoken punctuation and light formatting for Vosk's lowercase, unpunctuated output.
const SPOKEN = [
  [/\s*\bnew paragraph\b\s*/g, '\n\n'],
  [/\s*\bnew line\b\s*/g, '\n'],
  [/\s*\b(full stop|period)\b/g, '.'],
  [/\s*\bcomma\b/g, ','],
  [/\s*\bquestion mark\b/g, '?'],
  [/\s*\bexclamation (mark|point)\b/g, '!'],
  [/\s*\bcolon\b/g, ':'],
  [/\s*\bsemicolon\b/g, ';'],
];

/** For already-punctuated text (Whisper): turn spoken "period", "comma"… into marks, fixing capitals after them. */
export function applySpokenPunctuation(text) {
  let t = String(text || '');
  for (const [re, rep] of SPOKEN) t = t.replace(new RegExp(re.source, 'gi'), rep);
  return t
    .replace(/([.!?,;:])[.,]+/g, '$1')          // "tests. ." / "tests., " left by Whisper's own marks
    .replace(/([.!?]\s+|\n\s*)([a-z])/g, (_, p, c) => p + c.toUpperCase())
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/** Formats recognized words for insertion after `before` (the text already in the box). */
export function formatDictation(words, before = '', { punctuation = true } = {}) {
  let t = String(words || '').trim();
  if (!t) return '';
  if (punctuation) for (const [re, rep] of SPOKEN) t = t.replace(re, rep);
  t = t.replace(/\bi\b/g, 'I').replace(/\bi'(m|ve|ll|d)\b/g, "I'$1");
  // Capitalize at the start and after sentence ends (including ones in `before`).
  const startsSentence = !before.trim() || /[.!?]\s*$|\n\s*$/.test(before);
  t = t.replace(/([.!?]\s+|\n\s*)([a-z])/g, (_, p, c) => p + c.toUpperCase());
  if (startsSentence) t = t.replace(/^\s*([a-z])/, (_, c) => c.toUpperCase());
  return t;
}

// ---------------------------------------------------------------- Whisper capture
// Whisper transcribes a finished recording: capture raw PCM, then hand over 16 kHz mono WAV.

/** Records the stream. Returns { analyser, stop(): Promise<Float32Array at 16 kHz>, cancel() }. */
export function startPcmCapture(stream) {
  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  source.connect(analyser);
  const node = ctx.createScriptProcessor(4096, 1, 1);
  const chunks = [];
  let live = true;
  node.onaudioprocess = (e) => { if (live) chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
  source.connect(node);
  node.connect(ctx.destination);
  const rate = ctx.sampleRate;
  const teardown = () => { live = false; try { source.disconnect(); node.disconnect(); } catch {} ctx.close().catch(() => {}); };
  const all = () => {
    const len = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Float32Array(len);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  };
  // Resampled audio so far, extended incrementally (live transcription asks for it every ~0.7 s).
  let resampled = new Float32Array(0), resampledFrom = 0, resampledChunks = 0;
  const ratio = rate / 16000;
  return {
    analyser,
    /** 16 kHz audio captured so far, while still recording. */
    snapshot() {
      if (resampledChunks === chunks.length) return resampled;
      const src = all();
      const start = resampledFrom; // source position of the next output sample
      const add = resample(src.subarray(Math.floor(start)), rate, 16000);
      const next = new Float32Array(resampled.length + add.length);
      next.set(resampled); next.set(add, resampled.length);
      resampled = next;
      resampledFrom = Math.floor(start) + add.length * ratio;
      resampledChunks = chunks.length;
      return resampled;
    },
    async stop() {
      await new Promise((r) => setTimeout(r, 150)); // let the last buffer arrive
      teardown();
      return resample(all(), rate, 16000);
    },
    cancel: teardown,
  };
}

/** Band-limited enough for speech: averages source samples per output sample when downsampling. */
export function resample(input, from, to) {
  if (from === to) return input;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = i * ratio, end = Math.min(input.length, start + ratio);
    let sum = 0, n = 0;
    for (let j = Math.floor(start); j < end; j++) { sum += input[j]; n++; }
    out[i] = n ? sum / n : 0;
  }
  return out;
}

/** 16-bit PCM mono WAV. */
export function encodeWav(samples, rate = 16000) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) { const s = Math.max(-1, Math.min(1, samples[i])); v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Uint8Array(buf);
}

/** Peak level, to skip transcribing silence. */
export const peak = (s) => { let m = 0; for (let i = 0; i < s.length; i++) { const a = Math.abs(s[i]); if (a > m) m = a; } return m; };
