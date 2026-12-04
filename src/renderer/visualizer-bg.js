// Visualizer background: scenes ported from Soundwave's visualizers, drawn on a canvas behind the
// whole app.
//
// - Nebula: particles streaming out of the center, bursting on kicks.
// - Galaxy: a three-armed spiral of stars, bass in the core and treble at the rim, spinning
//   faster with the energy.
// - Hyperspace: a tunnel of rings rushing at you, each ring a snapshot of the spectrum.
// - Halo: a ring of bars radiating outward, mirrored left/right, pulsing on kicks.
// - Ridgeline: recent spectra stacked into receding ridges, each hiding the ones behind it.
// - Aurora: curtains of light swaying over a mountain ridge under a starry sky.
// - Fireworks: kicks launch rockets that burst into falling, flickering sparks.
// - Synthwave: a striped sunset over a neon wireframe landscape whose hills are the band history
//   scrolling toward you, with a flat road down the middle.
// - Supernova: a spinning twin-beam pulsar inside expanding shockwave shells and a slowly turning
//   3D web of stars, with light racing along its strands on kicks.
// - Plasma: a liquid-neon field of glowing orbs and interference waves, with shockwave rings on kicks.
// - Black Hole: a singularity with a Doppler-brightened accretion disk, lensing arches, a photon
//   ring and polar jets that flare on kicks.
// - Lightning: two drifting Tesla coils joined by a crackling tether, firing forked bolts and
//   sparks on kicks.
// - Kaleidoscope: a 12-fold mandala of counter-rotating petals (bass inside, treble outside).
// - Flow Field: luminous ribbons gliding through a swirling vector field that twists on kicks.
// - Jellyfish: three glowing medusae pulsing in a deep-sea current, trailing wavy tentacles.
// - Ferrofluid: a liquid-metal sphere bristling with magnetic spikes, flinging droplets on kicks.
// - Operator: not a Soundwave port. It draws Operator itself: the model as a core that glows with
//   token throughput, a neural lattice firing with each streamed chunk, the mix of answer /
//   reasoning / tool tokens, a minute of tokens/sec history, the context window (with the
//   auto-compact mark) and the cache-hit share, the plan's todos, a two-minute clock of tool calls
//   by kind, each running tool as a tethered satellite, changed files with their +/- lines,
//   sub-agents and jobs as moons, other running sessions as planets, a radar sweep while waiting
//   for the first token, shockwaves per request, and a starfield that warps with throughput.
//   It reads real events through `agent(ev)` and `getStats()`.
//
// Soundwave drives them with the music's spectrum. Here the "music" is text: every character you
// type, and every character the model streams (its answer and its thinking), hits a band of a
// 32-band spectrum the way a sound would: spaces and line breaks are bass, punctuation low-mid,
// letters spread across the middle by where they fall in the alphabet, digits treble. The bands
// then rise and fall like audio levels, and Soundwave's kick detector fires on bass jumps. Enter
// and each tool call also kick directly.
//
// Settings: `vizBackground` 'off' | 'always' | 'agent' (only while an agent works);
// `vizScene`: one of SCENES' ids.

export const SCENES = [['nebula', 'Nebula'], ['galaxy', 'Galaxy'], ['hyperspace', 'Hyperspace'], ['halo', 'Halo'], ['ridgeline', 'Ridgeline'], ['aurora', 'Aurora'], ['fireworks', 'Fireworks'], ['synthwave', 'Synthwave'], ['supernova', 'Supernova'], ['plasma', 'Plasma'], ['blackhole', 'Black Hole'], ['lightning', 'Lightning'], ['kaleidoscope', 'Kaleidoscope'], ['flowfield', 'Flow Field'], ['jellyfish', 'Jellyfish'], ['ferrofluid', 'Ferrofluid'], ['operator', 'Operator']];

const BANDS = 32;
const TAU = Math.PI * 2;
const MAX_PARTICLES = 1100; // Soundwave allows 1800; a background should cost less
const STARS = 1500;
const RINGS = 44;
const RING_PTS = 72;
const ROWS = 240; // band history, for Ridgeline
const ROW_RATE = 50; // history rows per second
const SKY_STARS = 180;
const MAX_SPARKS = 1600; // Soundwave allows 2600
const GRAVITY = 0.9; // Fireworks, in screen heights per second²
const WEB_NODES = 84, MAX_WEB_PULSES = 48; // Supernova
const PLASMA_W = 128, PLASMA_H = 72;
const BH_PARTICLES = 420;
const MAX_BOLTS = 18, MAX_BOLT_SPARKS = 320; // Lightning
const KALEIDO_MOTES = 36, FOLDS = 12; // Kaleidoscope
const FLOW_PARTICLES = 240, TRAIL_LEN = 16; // Flow Field
const PLANKTON = 65; // Jellyfish
const FERRO_DROPS = 48; // Ferrofluid
const MAX_GLYPHS = 160, HIST = 120, HIST_STEP = 0.5; // Operator: a minute of throughput in half-second bars
const LATTICE = 28, MAX_SYNAPSES = 140, MAX_COMETS = 90, WARP_STARS = 170, TIMELINE_SPAN = 120; // Operator
const OK = [74, 222, 128], ERR = [248, 113, 113], AMBER = [251, 191, 36], GREY = [148, 163, 184];
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';
// Soundwave's accent gradient: cyan → violet → magenta.
const ACCENT = [34, 211, 238], ACCENT2 = [168, 85, 247], ACCENT3 = [236, 72, 153], WHITE = [255, 255, 255];
const lerp = (a, b, t) => a.map((v, i) => v + (b[i] - v) * Math.min(1, Math.max(0, t)));
const gradient = (t) => (t < 0.5 ? lerp(ACCENT, ACCENT2, t * 2) : lerp(ACCENT2, ACCENT3, (t - 0.5) * 2));
const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${Math.max(0, Math.min(1, a))})`;
/** Rotate a 3D point about x, then y, then z (Soundwave's rot3). */
function rot3([x, y, z], ax, ay, az) {
  const y1 = y * Math.cos(ax) - z * Math.sin(ax), z1 = y * Math.sin(ax) + z * Math.cos(ax);
  const x2 = x * Math.cos(ay) + z1 * Math.sin(ay), z2 = -x * Math.sin(ay) + z1 * Math.cos(ay);
  return [x2 * Math.cos(az) - y1 * Math.sin(az), x2 * Math.sin(az) + y1 * Math.cos(az), z2];
}
/** Plasma's palette: deep midnight → indigo → cyan → violet → magenta → gold → white. */
const PLASMA_STOPS = [[0, [8, 9, 24]], [0.22, [28, 18, 78]], [0.42, [22, 168, 224]], [0.6, [156, 72, 245]], [0.76, [236, 72, 153]], [0.9, [252, 176, 69]], [1, [255, 248, 225]]];
function plasmaPalette(v) {
  v = Math.min(1, Math.max(0, v));
  let i = 0; while (i < PLASMA_STOPS.length - 2 && PLASMA_STOPS[i + 1][0] <= v) i++;
  const [s0, c0] = PLASMA_STOPS[i], [s1, c1] = PLASMA_STOPS[i + 1];
  return lerp(c0, c1, (v - s0) / (s1 - s0));
}
/** 'rgb(12, 13, 18)' → [12, 13, 18] */
const cssColor = (s) => (s.match(/[\d.]+/g) || [0, 0, 0]).slice(0, 3).map(Number);
/** Bounces 0 → 1 → 0, for colors that cycle through the gradient without a seam. */
const tri = (x) => Math.abs((((x % 1) + 1) % 1) * 2 - 1);

export function createVisualizerBg({ isWorking, getStats = () => null }) {
  const canvas = document.createElement('canvas');
  canvas.id = 'viz-bg';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.prepend(canvas);
  const ctx = canvas.getContext('2d');
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  let mode = 'off', scene = 'nebula';
  let shown = false; // the canvas is visible (or fading in)
  let raf = 0, last = 0, time = 0;
  let level = 0, beat = 0, beatCool = 0, bassAvg = 0, kickQueued = false;
  const bands = new Float32Array(BANDS); // what the scenes read: smoothed, 0..1
  const hits = new Float32Array(BANDS); // raw energy from characters, decaying like a sound
  const peaks = new Float32Array(BANDS), peakVel = new Float32Array(BANDS); // falling peak markers (Halo)
  const slow = new Float32Array(BANDS); // heavily smoothed bands (Aurora)
  const rows = new Float32Array(ROWS * BANDS); // ring of past band frames (Ridgeline)
  let rowsHead = 0, rowAcc = 0, rowCount = 0;
  let lastInput = -1e9; // performance.now() of the last keystroke
  const TYPING_HOLD = 2500; // ms the 'Working' background stays up after you stop typing
  let w = 0, h = 0, dpr = 1;

  // Nebula
  let particles = [];
  // Galaxy: stars placed once along three arms, plus a halo.
  const stars = [];
  for (let i = 0; i < STARS; i++) {
    const halo = i % 7 === 0;
    const r = halo ? 0.15 + Math.random() * 0.9 : 0.03 + Math.random() ** 1.5 * 0.97;
    const arm = (i % 3) * TAU / 3;
    const jitter = (Math.random() - 0.5) * (0.35 + r * 0.45);
    const theta = halo ? Math.random() * TAU : arm + r * 5.5 + jitter;
    stars.push({ r, theta, band: Math.min(BANDS - 1, Math.floor(Math.min(r, 1) * (BANDS - 1))), size: 0.5 + Math.random() * 1.3, phase: Math.random() * TAU });
  }
  let galaxySpin = 0;
  // Fireworks: positions in screen-height units, x from 0 to the aspect ratio, y up from the bottom.
  let rockets = [], sparks = [], flashes = [], launchCool = 0;
  // Supernova: web nodes on a thick spherical shell.
  let pulsarSpin = 0, webRot = 0, webPulses = [], novaWaves = [];
  const webNodes = Array.from({ length: WEB_NODES }, (_, i) => {
    const u = Math.random() * 2 - 1, th = Math.random() * TAU, sq = Math.sqrt(Math.max(0, 1 - u * u));
    const r = 0.45 + Math.random() ** 0.7 * 0.95;
    return { pos: [sq * Math.cos(th) * r, u * r, sq * Math.sin(th) * r], vel: [0, 0, 0].map(() => (Math.random() - 0.5) * 0.18),
      band: Math.min(BANDS - 1, Math.floor((i * BANDS) / WEB_NODES)), size: 1.4 + Math.random() * 2.4, phase: Math.random() * TAU };
  });
  // Plasma: rendered small, then scaled up smoothly.
  let plasmaPhase = 0, plasmaRipples = [];
  const plasmaCanvas = document.createElement('canvas');
  plasmaCanvas.width = PLASMA_W; plasmaCanvas.height = PLASMA_H;
  const plasmaCtx = plasmaCanvas.getContext('2d');
  const plasmaImg = plasmaCtx.createImageData(PLASMA_W, PLASMA_H);
  // Black Hole: embers on Keplerian-ish orbits (inner ones faster).
  let bhSpin = 0, bhJet = 0;
  const bhParticles = Array.from({ length: BH_PARTICLES }, (_, i) => {
    const radius = 1.12 + Math.random() ** 1.35 * 2.9;
    return { radius, angle: Math.random() * TAU, speed: (1.6 / radius ** 1.15) * (0.85 + 0.3 * Math.random()),
      yOff: (Math.random() - 0.5) * 0.08 * Math.max(0.1, radius - 1), size: 0.8 + Math.random() * 1.9,
      band: Math.floor(Math.min(1, Math.max(0, (radius - 1.12) / 2.9)) * (BANDS - 1)), phase: (i * 0.37) % TAU };
  });
  // Lightning
  let bolts = [], boltSparks = [], boltCool = 0, boltFlash = 0;
  // Kaleidoscope
  let kRot = 0, kRot2 = 0, kBloom = 0;
  const kMotes = Array.from({ length: KALEIDO_MOTES }, () => ({ r: 0.1 + Math.random() * 0.9, speed: 0.08 + Math.random() * 0.18,
    off: (Math.random() - 0.5) * (TAU / FOLDS), size: 2 + Math.random() * 4.5, band: Math.floor(Math.random() * BANDS), hue: Math.random() }));
  // Flow Field: each ribbon keeps its last TRAIL_LEN positions in [-1, 1]².
  let flowPhase = 0, flowSwirl = 0;
  const newRibbon = (i, life) => {
    const x = Math.random() * 2 - 1, y = Math.random() * 2 - 1, max = 2.2 + Math.random() * 3;
    return { trail: [[x, y]], life: life ?? max, max, band: Math.min(BANDS - 1, Math.floor((i * BANDS) / FLOW_PARTICLES)),
      hueOff: Math.random() * 0.25, speed: 0.22 + Math.random() * 0.28 };
  };
  const flow = Array.from({ length: FLOW_PARTICLES }, (_, i) => { const r = newRibbon(i); r.life = Math.random() * r.max; return r; });
  // Jellyfish: a damped spring makes the bells pulse on kicks.
  let jellyPulse = 0, jellyVel = 0, jellyWave = 0;
  const plankton = Array.from({ length: PLANKTON }, () => ({ x: Math.random(), y: Math.random(), speed: 0.015 + Math.random() * 0.04,
    size: 1 + Math.random() * 2.2, phase: Math.random() * TAU, hue: Math.random() }));
  // Ferrofluid
  let ferroPhase = 0;
  const ferroDrops = Array.from({ length: FERRO_DROPS }, (_, i) => ({ angle: (i / FERRO_DROPS) * TAU + Math.random() * 0.1, dist: 0.92, vel: 0,
    size: 2 + Math.random() * 4.5, band: Math.min(BANDS - 1, Math.floor((i * BANDS) / FERRO_DROPS)) }));
  // Operator: live state fed by agent events (see `agent()` below) plus a getStats() snapshot.
  let glyphs = [], tools = [], opFlashes = [];
  const toolNames = new Map(); // toolCallId → tool name, learnt from the streamed tool calls
  let opChars = 0, opRate = 0, opHeat = 0, opKind = 'text', opSpin = 0, opWave = 0, opToolSlot = 0;
  let ctxShown = 0, compacting = false, opStats = null;
  const opHist = new Float32Array(HIST); let opHistHead = 0, opHistAcc = 0, opHistChars = 0;
  // The lattice: nodes around the core, each wired to three others; pulses run along the wires.
  const latNodes = Array.from({ length: LATTICE }, (_, i) => ({ a: (i / LATTICE) * TAU + (Math.random() - 0.5) * 0.18, r: 0.4 + Math.random() * 0.22, glow: 0 }));
  const latEdges = []; for (let i = 0; i < LATTICE; i++) for (const k of [1, 5, 11]) latEdges.push([i, (i + k) % LATTICE]);
  let synapses = [], comets = [], opWaves = [], timeline = [], beams = [];
  const warp = Array.from({ length: WARP_STARS }, () => ({ a: Math.random() * TAU, d: Math.random(), sp: 0.5 + Math.random() }));
  const mix = { text: 0, reasoning: 0, tool: 0 }; // recent characters by kind, decaying
  const catCounts = {}; let opSession = null, waitingSince = null, lastTtft = null, sweep = 0;
  let fileSeen = new Map(), fileFlash = new Map(); // path → "added/removed" last seen, and flash timers
  // Aurora's and Synthwave's night sky
  const sky = Array.from({ length: SKY_STARS }, () => [Math.random(), Math.random(), Math.random() * TAU]);
  // Hyperspace
  let rings = [];
  let tunnelSpeed = 0.2;

  const resize = () => {
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    w = window.innerWidth; h = window.innerHeight;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  };
  window.addEventListener('resize', resize);
  resize();

  const typing = () => performance.now() - lastInput < TYPING_HOLD;
  const wanted = () => mode === 'always' || (mode === 'agent' && (isWorking() || typing()));

  /** The band a character sounds in. */
  function bandOf(ch) {
    if (ch === ' ' || ch === '\n' || ch === '\t') return 1;
    const c = ch.toLowerCase();
    if (c >= 'a' && c <= 'z') return 7 + Math.round(((c.charCodeAt(0) - 97) / 25) * 19); // 7..26
    if (c >= '0' && c <= '9') return 27 + (c.charCodeAt(0) - 48) % 5; // 27..31
    if (/[.,;:!?'"()\[\]{}<>\/\\|`~@#$%^&*_+=-]/.test(c)) return 3 + (c.charCodeAt(0) % 3); // 3..5
    return 4 + (c.codePointAt(0) % 24); // anything else: spread over the middle
  }
  /** Average of the bands between fractions `lo` and `hi` of the spectrum. Soundwave has 72 bands
   *  to our 32, so its ranges are carried over as fractions (bass = its first 10 of 72, and so on). */
  function avgBands(lo, hi) {
    const a = Math.floor(lo * BANDS), b = Math.max(a + 1, Math.round(hi * BANDS));
    let sum = 0; for (let k = a; k < b; k++) sum += bands[k];
    return sum / (b - a);
  }
  /** Inject a sound at band `b`, spread a little to its neighbours like a real tone's harmonics. */
  function hit(b, amount) {
    for (let k = Math.max(0, b - 3); k <= Math.min(BANDS - 1, b + 3); k++) {
      const d = k - b;
      hits[k] = Math.min(1.2, hits[k] + amount * Math.exp(-(d * d) / 3));
    }
  }

  /** Stand-in for Soundwave's audio analysis: turn the character hits into band levels and kicks. */
  function synth(dt, working) {
    const decay = Math.exp(-dt * 5); // a hit fades in about half a second
    // A low murmur keeps things alive while the model thinks between bursts of output.
    const floor = working ? 0.1 : 0.03;
    let sum = 0;
    for (let b = 0; b < BANDS; b++) {
      hits[b] *= decay;
      const murmur = floor * (0.6 + 0.4 * Math.sin(time * (0.7 + b * 0.02) + b * 0.35));
      const target = Math.min(1, murmur + hits[b]);
      // Fast attack, slower release: how audio meters (and Soundwave's bands) move.
      bands[b] += (target - bands[b]) * Math.min(1, dt * (target > bands[b] ? 30 : 6));
      sum += bands[b] * bands[b];
    }
    const rms = Math.sqrt(sum / BANDS);
    const k = Math.min(1, dt * 1.5);
    for (let b = 0; b < BANDS; b++) {
      // Peaks hold, then fall faster and faster (Soundwave's peak markers).
      if (bands[b] >= peaks[b]) { peaks[b] = bands[b]; peakVel[b] = 0; }
      else { peakVel[b] += dt * 1.6; peaks[b] = Math.max(bands[b], peaks[b] - peakVel[b] * dt); }
      slow[b] += (bands[b] - slow[b]) * k;
    }
    // Band history at a fixed rate, independent of the frame rate.
    rowAcc += dt;
    for (let pushed = 0; rowAcc >= 1 / ROW_RATE; pushed++) {
      rowAcc -= 1 / ROW_RATE;
      rows.set(bands, rowsHead * BANDS);
      rowsHead = (rowsHead + 1) % ROWS;
      rowCount++;
      if (pushed >= 3) { rowAcc = 0; break; }
    }
    level = Math.max(level, rms) * Math.max(0, 1 - dt * 4) + rms * Math.min(1, dt * 4);

    // Soundwave's kick detector: the low bands jumping clearly above their recent average.
    let bass = 0; for (let b = 0; b < 10; b++) bass += bands[b]; bass /= 10;
    bassAvg += (bass - bassAvg) * Math.min(1, dt * 2);
    beatCool -= dt;
    beat = Math.max(0, beat - dt * 3);
    const kicked = (kickQueued || (bass > 0.3 && bass - bassAvg > 0.05)) && beatCool <= 0;
    kickQueued = false;
    if (kicked) { beat = 1; beatCool = 0.22; }
    return kicked;
  }

  // ---------------------------------------------------------------- Nebula
  function stepNebula(dt, kicked, emitting) {
    const boost = 1 + beat * 2.5;
    const drag = 1 + dt * 0.7;
    for (const p of particles) {
      p.x += p.vx * dt * boost; p.y += p.vy * dt * boost;
      p.vx *= drag; p.vy *= drag; // speeds up as it flies outward, like a warp field
      p.life -= dt;
    }
    particles = particles.filter((p) => p.life > 0 && Math.hypot(p.x, p.y) < 1.6);
    if (!emitting) return;
    const n = level * 900 * dt + (kicked ? 90 : 0);
    let emit = Math.floor(n) + (Math.random() < n % 1 ? 1 : 0);
    let tries = emit * 4;
    while (emit > 0 && tries-- > 0 && particles.length < MAX_PARTICLES) {
      const b = Math.min(BANDS - 1, Math.floor(Math.random() * BANDS));
      const e = bands[b];
      if (e < Math.random() * 0.6) continue; // louder bands spawn more particles
      emit--;
      const a = Math.random() * TAU, dx = Math.cos(a), dy = Math.sin(a);
      const speed = 0.06 + e * 0.28 + Math.random() * 0.05;
      const start = 0.02 + Math.random() * 0.06;
      const life = 1.4 + Math.random() * 1.6;
      particles.push({ x: dx * start, y: dy * start, vx: dx * speed, vy: dy * speed, life, max: life,
        size: 0.8 + e * 2.2 + Math.random(), color: gradient(b / (BANDS - 1)) });
    }
  }

  function drawNebula(cx, cy) {
    const s = Math.max(w, h) * 0.5;
    for (let i = 0; i < 6; i++) {
      ctx.fillStyle = rgba(ACCENT2, 0.025 + level * 0.05);
      ctx.beginPath(); ctx.arc(cx, cy, s * (0.02 + (i / 6) * 0.1) * (1 + beat * 0.5), 0, TAU); ctx.fill();
    }
    const streak = 0.035 * (1 + beat * 2);
    ctx.lineCap = 'round';
    for (const q of particles) {
      const px = cx + q.x * s, py = cy + q.y * s;
      const dist = Math.hypot(q.x, q.y);
      const fade = Math.sqrt(Math.min(1, q.life / q.max)) * Math.min(1, dist * 6);
      const r = q.size * (0.5 + dist * 2.2);
      ctx.strokeStyle = rgba(q.color, fade * 0.45);
      ctx.lineWidth = r * 0.9;
      ctx.beginPath(); ctx.moveTo(px - q.vx * s * streak, py - q.vy * s * streak); ctx.lineTo(px, py); ctx.stroke();
      ctx.fillStyle = rgba(lerp(q.color, WHITE, 0.3 * fade), fade);
      ctx.beginPath(); ctx.arc(px, py, r * 0.6, 0, TAU); ctx.fill();
    }
  }

  // ---------------------------------------------------------------- Galaxy
  function stepGalaxy(dt) {
    // Rigid rotation (differential rotation would wind the arms up over time).
    galaxySpin += dt * (0.08 + level * 1.0 + beat * 0.6);
  }

  function drawGalaxy(cx, cy, mw, mh, alpha) {
    const rx = Math.min(mw * 0.46, mh * 1.05);
    const ry = rx * 0.42;
    const ts = Math.sin(-0.3), tc = Math.cos(-0.3);
    let bass = 0; for (let b = 0; b < 8; b++) bass += bands[b]; bass /= 8;
    for (let i = 0; i < 12; i++) {
      const f = i / 12;
      ctx.fillStyle = rgba(lerp(ACCENT3, ACCENT2, f), (0.05 + bass * 0.07) * (1 - f) * alpha);
      ctx.beginPath(); ctx.arc(cx, cy, rx * (0.02 + f * 0.18) * (1 + beat * 0.4), 0, TAU); ctx.fill();
    }
    const scale = Math.min(2.6, Math.max(0.8, rx / 400)); // stars are sized for a ~400 px disc
    const place = (st) => {
      const a = st.theta + galaxySpin;
      const lx = Math.cos(a) * st.r * rx, ly = Math.sin(a) * st.r * ry;
      return [cx + lx * tc - ly * ts, cy + lx * ts + ly * tc];
    };
    // Dust: big faint clouds along the arms, drawn first so stars sit on top.
    for (let i = 0; i < stars.length; i += 9) {
      const st = stars[i], e = bands[st.band], [x, y] = place(st);
      ctx.fillStyle = rgba(gradient(Math.min(1, st.r * 1.1)), (0.035 + e * 0.05) * alpha);
      ctx.beginPath(); ctx.arc(x, y, (10 + st.size * 10) * scale * (1 - st.r * 0.4), 0, TAU); ctx.fill();
    }
    for (const st of stars) {
      const e = bands[st.band], [x, y] = place(st);
      const twinkle = 0.8 + 0.2 * Math.sin(time * 3 + st.phase);
      const a = Math.min(1, (0.32 + e * e * 1.2) * twinkle);
      ctx.fillStyle = rgba(lerp(gradient(Math.min(1, st.r)), WHITE, e * 0.45), a * alpha);
      ctx.beginPath(); ctx.arc(x, y, st.size * (0.7 + e * 1.3) * scale, 0, TAU); ctx.fill();
    }
    ctx.fillStyle = rgba(WHITE, 0.85 * alpha);
    ctx.beginPath(); ctx.arc(cx, cy, rx * 0.007 * (1 + bass), 0, TAU); ctx.fill();
  }

  // ---------------------------------------------------------------- Hyperspace
  function stepHyperspace(dt, emitting) {
    // Rings fly toward the viewer; new ones appear at the far end.
    const target = 0.22 + level * 2.0 + beat * 0.8;
    tunnelSpeed += (target - tunnelSpeed) * Math.min(1, dt * 3);
    for (const r of rings) r.depth -= tunnelSpeed * dt;
    rings = rings.filter((r) => r.depth > 0);
    if (!emitting) return;
    const spacing = 1 / RINGS;
    for (;;) {
      const next = rings.length ? rings[rings.length - 1].depth + spacing : spacing;
      if (next > 1) break;
      const shape = new Float32Array(RING_PTS);
      for (let k = 0; k < RING_PTS; k++) {
        // Mirrored around the ring: treble at the top, bass at the bottom.
        const u = k / RING_PTS;
        const m = u < 0.5 ? u * 2 : (1 - u) * 2;
        shape[k] = bands[Math.floor((1 - m) * (BANDS - 1))];
      }
      rings.push({ depth: next, shape, spin: time * 0.3, hue: time * 0.07 });
    }
  }

  function drawHyperspace(cx, cy, mw, mh, alpha) {
    const m = Math.max(mw, mh) * 0.5;
    let prev = null;
    ctx.lineJoin = 'round';
    // Far to near, so near rings draw on top.
    for (let i = rings.length - 1; i >= 0; i--) {
      const ring = rings[i], z = ring.depth;
      const fade = Math.min(1, (1 - z) * 1.4) * Math.min(1, z / 0.06) * alpha;
      if (fade < 0.01) { prev = null; continue; }
      const persp = 0.09 / (z + 0.03);
      // The far end of the tunnel drifts, so it seems to curve.
      const bx = cx + Math.sin(time * 0.45 + z * 2.6) * m * 0.35 * z * z;
      const by = cy + Math.cos(time * 0.31 + z * 2.1) * 0.6 * m * 0.35 * z * z;
      const pts = new Array(RING_PTS);
      for (let k = 0; k < RING_PTS; k++) {
        const a = (k / RING_PTS) * TAU + ring.spin - Math.PI / 2;
        const rr = m * persp * (1 + ring.shape[k] * 0.55);
        pts[k] = [bx + Math.cos(a) * rr, by + Math.sin(a) * rr];
      }
      const col = gradient(tri(ring.hue));
      const lw = 0.8 + (1 - z) * 2.2;
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let k = 1; k < RING_PTS; k++) ctx.lineTo(pts[k][0], pts[k][1]);
      ctx.closePath();
      ctx.lineWidth = lw * 3.5; ctx.strokeStyle = rgba(col, 0.07 * fade); ctx.stroke();
      ctx.lineWidth = lw; ctx.strokeStyle = rgba(col, fade); ctx.stroke();
      if (prev) {
        ctx.lineWidth = lw * 0.6; ctx.strokeStyle = rgba(col, 0.35 * fade);
        ctx.beginPath();
        for (let k = 0; k < RING_PTS; k += 6) { ctx.moveTo(prev[k][0], prev[k][1]); ctx.lineTo(pts[k][0], pts[k][1]); }
        ctx.stroke();
      }
      prev = pts;
    }
  }


  // ---------------------------------------------------------------- Halo
  function drawHalo(cx, cy, mw, mh, alpha) {
    const m = Math.min(mw, mh);
    const r0 = m * 0.2 * (1 + beat * 0.05);
    const len = m * 0.27;
    // Soft glow around the ring, brighter on a kick.
    ctx.lineWidth = m * 0.014;
    for (let i = 0; i < 8; i++) {
      const f = i / 8;
      ctx.strokeStyle = rgba(ACCENT2, (0.05 + beat * 0.09) * (1 - f) * alpha);
      ctx.beginPath(); ctx.arc(cx, cy, r0 + f * m * 0.1, 0, TAU); ctx.stroke();
    }
    const n = BANDS * 2, step = TAU / n, half = step * 0.34;
    const at = (a, r) => [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
    for (let i = 0; i < n; i++) {
      const b = i < BANDS ? i : n - 1 - i; // mirrored left/right
      const a = -Math.PI / 2 + (i + 0.5) * step;
      const r1 = r0 + 5, r2 = r1 + Math.max(2, bands[b] * len);
      const col = gradient(b / (BANDS - 1));
      // Each bar brightens toward its tip.
      const [gx0, gy0] = at(a, r1), [gx1, gy1] = at(a, r2);
      const g = ctx.createLinearGradient(gx0, gy0, gx1, gy1);
      g.addColorStop(0, rgba(col, 0.35 * alpha)); g.addColorStop(1, rgba(col, alpha));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(...at(a - half, r1)); ctx.lineTo(...at(a + half, r1));
      ctx.lineTo(...at(a + half * 1.4, r2)); ctx.lineTo(...at(a - half * 1.4, r2));
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = rgba(WHITE, 0.7 * alpha);
      ctx.beginPath(); ctx.arc(...at(a, r1 + Math.max(2, peaks[b] * len) + 5), 1.6, 0, TAU); ctx.fill();
    }
    ctx.lineWidth = 2;
    ctx.strokeStyle = rgba(ACCENT, Math.min(1, 0.35 + level * 2) * alpha);
    ctx.beginPath(); ctx.arc(cx, cy, r0, 0, TAU); ctx.stroke();
  }

  // ---------------------------------------------------------------- Ridgeline
  function drawRidgeline(left, top, rw, rh, alpha, bg) {
    const LINES = 34, SPACING = 3; // rows between ridges
    const bottom = top + rh;
    // Each ridge is filled with the page background so it hides the ones behind it; that needs
    // normal painting, not the additive glow the other scenes use in dark mode.
    ctx.globalCompositeOperation = 'source-over';
    for (let k = LINES - 1; k >= 0; k--) {
      const age = k / (LINES - 1);
      const off = ((rowsHead + ROWS - 1 - k * SPACING) % ROWS) * BANDS;
      const base = bottom - rh * 0.06 - age * rh * 0.62;
      const amp = rh * 0.32 * (1 - age * 0.45);
      const inset = rw * (0.03 + age * 0.14);
      const x0 = left + inset, x1 = left + rw - inset;
      const pts = [];
      for (let b = 0; b < BANDS; b++) {
        const v = (rows[off + Math.max(0, b - 1)] + 2 * rows[off + b] + rows[off + Math.min(BANDS - 1, b + 1)]) * 0.25;
        const u = b / (BANDS - 1);
        const taper = Math.sqrt(Math.sin(u * Math.PI)); // flat at both ends
        pts.push([x0 + (x1 - x0) * u, base - v * amp * taper]);
      }
      const ridge = new Path2D();
      pts.forEach(([x, y], b) => (b ? ridge.lineTo(x, y) : ridge.moveTo(x, y)));
      const body = new Path2D(ridge);
      body.lineTo(x1, base + 1); body.lineTo(x0, base + 1); body.closePath();
      ctx.fillStyle = rgba(bg, 0.94 * alpha); ctx.fill(body);
      ctx.lineWidth = 1 + (1 - age) * 0.8;
      ctx.strokeStyle = rgba(gradient(1 - age), (1 - age * 0.75) * alpha);
      ctx.stroke(ridge); // the ridge only, not the closing edges along the base
    }
  }

  // ---------------------------------------------------------------- Aurora
  const AURORA_GREEN = [52, 211, 153];
  function drawAurora(alpha, dark, bg) {
    const t = time;
    // Stars across the upper sky.
    for (const [sx, sy, ph] of sky) {
      ctx.fillStyle = rgba(dark ? WHITE : [90, 90, 120], (0.25 + 0.25 * Math.sin(t * 1.7 + ph)) * alpha);
      ctx.beginPath(); ctx.arc(sx * w, sy * h * 0.8, 0.9, 0, TAU); ctx.fill();
    }
    const N = 110;
    const layers = [AURORA_GREEN, ACCENT, ACCENT2, ACCENT3];
    const colW = w / N + 0.6; // a hair of overlap so the strips don't show seams
    layers.forEach((col, lf) => {
      const top = lerp(col, ACCENT2, 0.4); // real aurorae fade to violet at the top
      const edge = [];
      for (let i = 0; i <= N; i++) {
        const u = i / N;
        const base = h * (0.5 + lf * 0.07)
          + h * 0.09 * Math.sin(u * 2.7 + t * 0.21 * (1 + lf * 0.3) + lf * 1.7)
          + h * 0.035 * Math.sin(u * 7.9 - t * 0.47 + lf * 2.3);
        const b = Math.min(BANDS - 1, Math.floor((u * 0.8 + lf * 0.07) * (BANDS - 1)));
        const e = slow[b];
        // Vertical rays drifting along the curtain.
        const ray = 0.55 + 0.45 * (Math.sin(u * 47 + t * (0.5 + lf * 0.15)) * Math.sin(u * 19 - t * 0.33 + lf));
        const height = h * (0.1 + e * 0.5) * (0.7 + 0.3 * ray);
        const a = (0.18 + e * 0.6) * ray * (1 - lf * 0.12) * alpha;
        const x = u * w;
        edge.push([x, base]);
        if (i === N) break;
        // One vertical strip: transparent below the curtain's foot, brightest at it, violet higher
        // up, gone at the top.
        const g = ctx.createLinearGradient(0, base + h * 0.015, 0, base - height);
        const foot = (h * 0.015) / (h * 0.015 + height);
        g.addColorStop(0, rgba(col, 0));
        g.addColorStop(foot, rgba(col, a));
        g.addColorStop(foot + (1 - foot) * 0.4, rgba(top, a * 0.45));
        g.addColorStop(1, rgba(top, 0));
        ctx.fillStyle = g;
        ctx.fillRect(x, base - height, colW, height + h * 0.015);
      }
      ctx.beginPath();
      edge.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.lineWidth = 1.2; ctx.strokeStyle = rgba(col, 0.3 * alpha); ctx.stroke();
    });
    // Mountain silhouette: painted over the curtains, so it needs normal painting.
    ctx.globalCompositeOperation = 'source-over';
    const ridge = (u) => h - h * (0.1 + 0.06 * Math.sin(u * 5.1 + 1) + 0.035 * Math.sin(u * 13.7) + 0.02 * Math.sin(u * 31 + 2));
    ctx.beginPath(); ctx.moveTo(0, h);
    for (let i = 0; i <= 90; i++) ctx.lineTo((i / 90) * w, ridge(i / 90));
    ctx.lineTo(w, h); ctx.closePath();
    ctx.fillStyle = rgba(dark ? [6, 6, 14] : bg, 0.97 * alpha); ctx.fill();
  }

  // ---------------------------------------------------------------- Fireworks
  function stepFireworks(dt, kicked, emitting) {
    const aspect = w / Math.max(1, h);
    // Launch on kicks, and now and then anyway while there is activity.
    launchCool -= dt;
    const periodic = level > 0.04 && launchCool < -1.1;
    if (emitting && (kicked || periodic) && launchCool <= 0 && rockets.length < 6) {
      launchCool = 0.3;
      rockets.push({ x: aspect * (0.2 + 0.6 * Math.random()), y: 0, vx: (Math.random() - 0.5) * 0.2, vy: 0.95 + 0.3 * Math.random(), hue: Math.random() });
    }
    const bursts = [];
    for (const r of rockets) {
      r.vy -= GRAVITY * dt;
      r.x += r.vx * dt; r.y += r.vy * dt;
      if (r.vy < 0.08) bursts.push(r);
      else if (sparks.length < MAX_SPARKS) // a trail of embers behind the rocket
        sparks.push({ x: r.x, y: r.y, vx: -r.vx * 0.08 + (Math.random() - 0.5) * 0.05, vy: -r.vy * 0.08 + (Math.random() - 0.5) * 0.05,
          life: 0.5, max: 0.5, size: 1.3, color: [255, 214, 160], drag: 3 });
    }
    rockets = rockets.filter((r) => r.vy >= 0.08);
    for (const r of bursts) explode(r.x, r.y, r.hue);
    for (const p of sparks) {
      p.vy -= GRAVITY * 0.3 * dt;
      const d = Math.max(0, 1 - p.drag * dt);
      p.vx *= d; p.vy *= d;
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.life -= dt;
    }
    sparks = sparks.filter((p) => p.life > 0);
    for (const f of flashes) f.age += dt;
    flashes = flashes.filter((f) => f.age < 0.35);
  }

  function explode(x, y, hue) {
    const n = Math.min(220, 90 + level * 400);
    const base = gradient(hue), alt = gradient((hue + 0.45) % 1);
    const ring = Math.random() < 0.3; // some shells burst into a hollow ring
    const power = 0.35 + 0.15 * Math.random() + beat * 0.15;
    for (let i = 0; i < n && sparks.length < MAX_SPARKS; i++) {
      const a = Math.random() * TAU;
      const speed = ring ? power : power * Math.sqrt(Math.random());
      const life = 1.1 + Math.random() * 0.9;
      sparks.push({ x, y, vx: Math.cos(a) * speed, vy: Math.sin(a) * speed, life, max: life, size: 1.2 + Math.random() * 1.4,
        color: i % 5 === 0 ? alt : lerp(base, WHITE, Math.random() * 0.35), drag: 1.1 });
    }
    flashes.push({ x, y, age: 0, color: base });
  }

  function drawFireworks() {
    const to = (x, y) => [x * h, h - y * h];
    for (const f of flashes) {
      const [fx, fy] = to(f.x, f.y);
      ctx.fillStyle = rgba(f.color, 0.12 * (1 - f.age / 0.35));
      ctx.beginPath(); ctx.arc(fx, fy, h * 0.12 * (0.5 + f.age * 2), 0, TAU); ctx.fill();
    }
    ctx.lineCap = 'round';
    for (const p of sparks) {
      const f = Math.min(1, Math.max(0, p.life / p.max));
      // Embers flicker as they die.
      const flicker = f < 0.3 ? 0.5 + 0.5 * Math.sin(p.life * 40 + p.size * 7) : 1;
      const a = Math.sqrt(f) * flicker;
      const [hx, hy] = to(p.x, p.y), [tx, ty] = to(p.x - p.vx * 0.07, p.y - p.vy * 0.07);
      ctx.strokeStyle = rgba(p.color, a * 0.55); ctx.lineWidth = p.size * Math.max(0.3, f);
      ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(hx, hy); ctx.stroke();
      ctx.fillStyle = rgba(p.color, a);
      ctx.beginPath(); ctx.arc(hx, hy, p.size * 0.7 * Math.max(0.4, f), 0, TAU); ctx.fill();
    }
    ctx.fillStyle = rgba([255, 230, 190], 1);
    for (const r of rockets) { const [x, y] = to(r.x, r.y); ctx.beginPath(); ctx.arc(x, y, 2.2, 0, TAU); ctx.fill(); }
  }

  // ---------------------------------------------------------------- Synthwave
  const SUN_TOP = [254, 226, 120];
  const smoothstep = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
  function drawSynthwave(left, top, rw, rh, alpha) {
    // A painted scene (sky, sun, solid ground), so normal painting throughout.
    ctx.globalCompositeOperation = 'source-over';
    const cx = left + rw / 2, hz = top + rh * 0.5, bottom = top + rh;
    // The landscape is wider than the view (it runs off to the sides): keep it in the conversation.
    ctx.save();
    ctx.beginPath(); ctx.rect(left, top, rw, rh); ctx.clip();
    // Sky: a dusk gradient, lighter than Soundwave's so the conversation stays readable on it.
    const skyG = ctx.createLinearGradient(0, top, 0, hz);
    skyG.addColorStop(0, rgba([14, 6, 34], 0.7 * alpha)); skyG.addColorStop(1, rgba([92, 22, 92], 0.7 * alpha));
    ctx.fillStyle = skyG; ctx.fillRect(left, top, rw, hz - top);
    for (const [sx, sy, ph] of sky.slice(0, 90)) {
      ctx.fillStyle = rgba(WHITE, (0.2 + 0.2 * Math.sin(time * 1.3 + ph)) * alpha);
      ctx.beginPath(); ctx.arc(left + sx * rw, top + sy * (hz - top) * 0.7, 0.8, 0, TAU); ctx.fill();
    }

    // Striped sun sinking into the horizon; the stripes scroll down.
    const r = rh * 0.21 * (1 + beat * 0.04);
    const sy = hz - r * 0.55;
    for (let i = 0; i < 8; i++) {
      const f = i / 8;
      ctx.fillStyle = rgba(ACCENT3, 0.035 * (1 - f) * alpha);
      ctx.beginPath(); ctx.arc(cx, sy, r * (1.05 + f * 0.6), 0, TAU); ctx.fill();
    }
    // The sun's slices go into one shape with one gradient: separate translucent slices would
    // overlap at their edges and show as lines.
    const SLICES = 72;
    const half = (y) => Math.sqrt(Math.max(0, r * r - (y - sy) ** 2));
    const sun = new Path2D();
    for (let i = 0; i < SLICES; i++) {
      const y0 = sy - r + (i * 2 * r) / SLICES;
      if (y0 >= hz) break;
      const y1 = Math.min(hz, y0 + (2 * r) / SLICES);
      const v = (i + 0.5) / SLICES;
      if (v > 0.45) {
        const sv = ((((v - 0.45) * 12 - time * 0.7) % 1) + 1) % 1;
        if (sv < (v - 0.45) * 1.2) continue; // a gap in the stripes
      }
      // Trapezoid slices follow the circle's edge exactly.
      const h0 = half(y0), h1 = half(y1);
      sun.moveTo(cx - h0, y0); sun.lineTo(cx + h0, y0); sun.lineTo(cx + h1, y1); sun.lineTo(cx - h1, y1); sun.closePath();
    }
    const sunG = ctx.createLinearGradient(0, sy - r, 0, sy + r);
    // At half strength: full-strength pale yellow sits right behind the page's text.
    sunG.addColorStop(0, rgba(SUN_TOP, 0.45 * alpha)); sunG.addColorStop(1, rgba(ACCENT3, 0.45 * alpha));
    ctx.fillStyle = sunG; ctx.fill(sun, 'nonzero');

    // Ground and the scrolling wireframe landscape.
    const ground = rgba([8, 3, 20], 0.97 * alpha);
    ctx.fillStyle = ground; ctx.fillRect(left, hz, rw, bottom - hz);
    const DEPTH = 36, U = 49, STEP = 2; // STEP: history rows between ridges
    const k = rowCount % STEP;
    const frac = (k + rowAcc * ROW_RATE) / STEP;
    const latest = rowsHead + ROWS - 1;
    const proj = (u, z, lift) => {
      const pz = 0.07 / (z + 0.07);
      return [cx + u * rw * 1.2 * pz, hz + (bottom - hz) * pz - lift * rh * 0.3 * pz];
    };
    const line = (pts) => { ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); };
    let prev = null;
    for (let j = 0; j < DEPTH; j++) {
      // j = 0 is the newest row, at the horizon; rows move toward the viewer.
      const z = 1 - (j + frac) / DEPTH;
      const off = ((latest + ROWS * 4 - k - STEP * j) % ROWS) * BANDS;
      const pts = [];
      for (let i = 0; i < U; i++) {
        const u = (i / (U - 1)) * 2 - 1, a = Math.abs(u);
        const b = Math.min(BANDS - 1, Math.floor(a * (BANDS - 1)));
        // A flat road down the middle; hills rise toward the sides.
        pts.push(proj(u, z, rows[off + b] * smoothstep(0.1, 0.5, a) * (1 + 0.4 * a)));
      }
      const fade = Math.pow(1 - z, 0.8);
      if (prev) {
        // Fill the strip between this row and the one behind it, so nearer hills hide farther ones.
        ctx.fillStyle = ground;
        ctx.beginPath();
        prev.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        for (let i = U - 1; i >= 0; i--) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.closePath(); ctx.fill();
        const farFade = Math.pow(Math.max(0, 1 - (z + 1 / DEPTH)), 0.8);
        line(prev); ctx.lineWidth = 1 + farFade; ctx.strokeStyle = rgba(ACCENT3, (0.25 + 0.75 * farFade) * alpha); ctx.stroke();
        ctx.lineWidth = 0.8 + fade; ctx.strokeStyle = rgba(ACCENT, (0.15 + 0.6 * fade) * alpha);
        ctx.beginPath();
        for (let i = 0; i < U; i += 4) { ctx.moveTo(prev[i][0], prev[i][1]); ctx.lineTo(pts[i][0], pts[i][1]); }
        ctx.stroke();
      }
      prev = pts;
    }
    if (prev) { line(prev); ctx.lineWidth = 2; ctx.strokeStyle = rgba(ACCENT3, alpha); ctx.stroke(); }
    // The glowing horizon.
    ctx.strokeStyle = rgba(ACCENT3, 0.12 * alpha); ctx.lineWidth = 8;
    ctx.beginPath(); ctx.moveTo(left, hz); ctx.lineTo(left + rw, hz); ctx.stroke();
    ctx.strokeStyle = rgba(ACCENT3, 0.9 * alpha); ctx.lineWidth = 1.5; ctx.stroke();
    ctx.restore();
  }

  // ---------------------------------------------------------------- Supernova
  function stepSupernova(dt, kicked, emitting) {
    const mids = avgBands(16 / 72, 42 / 72);
    pulsarSpin += dt * (1.8 + level * 3.8 + beat * 3.5);
    webRot += dt * (0.16 + mids * 0.45);
    if (emitting && kicked && novaWaves.length < 7) novaWaves.push({ age: 0, color: gradient(Math.random()) });
    for (const wv of novaWaves) wv.age += dt * 0.72;
    novaWaves = novaWaves.filter((wv) => wv.age < 1);
    // Nodes drift inside a spherical shell, bouncing back at its walls.
    const drift = dt * (0.4 + level * 1.2);
    for (const n of webNodes) {
      for (let k = 0; k < 3; k++) n.pos[k] += n.vel[k] * drift;
      const r = Math.max(1e-4, Math.hypot(...n.pos));
      if (r > 1.45 || r < 0.42) {
        const sc = Math.min(1.4, Math.max(0.45, r)) / r;
        for (let k = 0; k < 3; k++) { n.pos[k] *= sc; n.vel[k] = -n.vel[k]; }
      }
    }
    // Light racing along nearby strands on kicks.
    if (emitting && kicked) {
      for (let t = 0; t < 5 && webPulses.length < MAX_WEB_PULSES; t++) {
        const a = Math.floor(Math.random() * WEB_NODES), pa = webNodes[a].pos;
        let best = -1, bestD2 = 0.55;
        webNodes.forEach((nb, b) => {
          if (b === a) return;
          const d2 = (pa[0] - nb.pos[0]) ** 2 + (pa[1] - nb.pos[1]) ** 2 + (pa[2] - nb.pos[2]) ** 2;
          if (d2 < bestD2) { bestD2 = d2; best = b; }
        });
        if (best >= 0) webPulses.push({ a, b: best, t: 0, speed: 1.6 + Math.random() * 1.6, color: gradient(Math.random()) });
      }
    }
    for (const wp of webPulses) wp.t += wp.speed * dt;
    webPulses = webPulses.filter((wp) => wp.t < 1);
  }

  function drawSupernova(cx, cy, mw, mh, alpha) {
    const m = Math.min(mw, mh), scale = m * 0.44;
    const bass = avgBands(0, 10 / 72);
    const proj = (pt) => { const persp = 2.4 / (3.4 - pt[2]); return [cx + pt[0] * scale * persp, cy + pt[1] * scale * persp, persp]; };
    const seg = (x0, y0, x1, y1, lw, style) => { ctx.lineWidth = lw; ctx.strokeStyle = style; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); };
    const dot = (x, y, r, style) => { ctx.fillStyle = style; ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill(); };
    ctx.lineCap = 'round';
    // 1. Expanding shockwave shells.
    for (const { age, color } of novaWaves) {
      const a = Math.max(0, 1 - age) ** 1.4, r = m * (0.08 + age * 0.62);
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, TAU);
      ctx.lineWidth = 12 * a; ctx.strokeStyle = rgba(color, 0.11 * a * alpha); ctx.stroke();
      ctx.lineWidth = 2 * Math.max(0.3, a); ctx.strokeStyle = rgba(lerp(color, WHITE, 0.45), 0.75 * a * alpha); ctx.stroke();
    }
    // 2. The web: project the nodes, connect near neighbours.
    const rx = Math.sin(time * 0.14) * 0.42;
    const sn = webNodes.map((n) => { const rp = rot3(n.pos, rx, webRot, 0); return [proj(rp), rp]; });
    const thresh2 = 0.5;
    for (let i = 0; i < WEB_NODES; i++) {
      const [[xi, yi, di], rpi] = sn[i], ei = bands[webNodes[i].band];
      const col = gradient((((i / WEB_NODES + time * 0.03) % 1) + 1) % 1);
      for (let j = i + 1; j < WEB_NODES; j++) {
        const [[xj, yj, dj], rpj] = sn[j];
        const d2 = (rpi[0] - rpj[0]) ** 2 + (rpi[1] - rpj[1]) ** 2 + (rpi[2] - rpj[2]) ** 2;
        if (d2 >= thresh2) continue;
        const prox = 1 - Math.sqrt(d2 / thresh2);
        const depth = Math.min(1.3, Math.max(0.35, (di + dj) * 0.5));
        seg(xi, yi, xj, yj, 0.7 + prox * 1.4, rgba(col, Math.min(0.85, prox * (0.14 + ei * 0.48 + beat * 0.18) * depth) * alpha));
      }
    }
    for (const wp of webPulses) {
      const [pa] = sn[wp.a], [pb] = sn[wp.b];
      const hx = pa[0] + (pb[0] - pa[0]) * wp.t, hy = pa[1] + (pb[1] - pa[1]) * wp.t;
      const tt = Math.max(0, wp.t - 0.18), tx = pa[0] + (pb[0] - pa[0]) * tt, ty = pa[1] + (pb[1] - pa[1]) * tt;
      const env = Math.max(0, Math.sin(wp.t * Math.PI));
      seg(tx, ty, hx, hy, 5, rgba(wp.color, 0.25 * env * alpha));
      seg(tx, ty, hx, hy, 1.8, rgba(WHITE, 0.95 * env * alpha));
      dot(hx, hy, 3.2 * env + 1, rgba(WHITE, 0.9 * env * alpha));
    }
    sn.forEach(([[x, y, depth]], i) => {
      const n = webNodes[i], e = bands[n.band];
      const tw = 0.75 + 0.25 * Math.sin(time * 3.5 + n.phase);
      const r = n.size * (0.65 + e * 1.15) * Math.min(1.4, Math.max(0.4, depth));
      const col = gradient(n.band / (BANDS - 1));
      dot(x, y, r * 2.2, rgba(col, (0.18 + e * 0.22) * tw * alpha));
      dot(x, y, r * 0.85, rgba(lerp(col, WHITE, 0.55), (0.55 + e * 0.45) * tw * alpha));
    });
    // 3. The pulsar's twin beams, sweeping as it spins.
    const beamLen = m * (0.55 + bass * 0.35 + beat * 0.25);
    const beamA = Math.min(0.9, 0.24 + bass * 0.32 + beat * 0.35);
    const beamCol = lerp(ACCENT, WHITE, 0.45);
    for (const dir of [-1, 1]) {
      const [tx, ty, depth] = proj(rot3([dir * 1.35, 0, 0], 0.48, pulsarSpin, 0.22));
      const len = Math.max(1, Math.hypot(tx - cx, ty - cy)), ux = (tx - cx) / len, uy = (ty - cy) / len;
      const ex = cx + ux * beamLen, ey = cy + uy * beamLen;
      const spread = m * (0.045 + beat * 0.035) * Math.min(1.4, Math.max(0.5, depth));
      const g = ctx.createLinearGradient(cx, cy, ex, ey);
      g.addColorStop(0, rgba(beamCol, beamA * alpha)); g.addColorStop(1, rgba(beamCol, 0));
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(ex + uy * spread, ey - ux * spread); ctx.lineTo(ex - uy * spread, ey + ux * spread); ctx.closePath(); ctx.fill();
      seg(cx, cy, ex, ey, 2.2 + beat * 2, rgba(WHITE, beamA * 0.85 * alpha));
    }
    // The neutron star.
    for (let i = 0; i < 9; i++) {
      const f = i / 9;
      dot(cx, cy, m * (0.015 + f * 0.11) * (1 + beat * 0.35), rgba(lerp(WHITE, ACCENT, f), Math.max(0, (0.28 + bass * 0.2 + beat * 0.3) * (1 - f)) * alpha));
    }
    dot(cx, cy, m * 0.016 * (1 + beat * 0.4), rgba(WHITE, alpha));
  }

  // ---------------------------------------------------------------- Plasma
  function stepPlasma(dt, kicked, emitting) {
    plasmaPhase += dt * (0.55 + level * 2.2 + beat * 1.1);
    if (emitting && kicked && plasmaRipples.length < 10)
      plasmaRipples.push({ x: 0.25 + Math.random() * 0.5, y: 0.25 + Math.random() * 0.5, radius: 0.02, life: 1, color: gradient(Math.random()) });
    for (const r of plasmaRipples) { r.radius += dt * (0.55 + beat * 0.45); r.life -= dt * 1.15; }
    plasmaRipples = plasmaRipples.filter((r) => r.life > 0);
  }

  function drawPlasma(alpha, dark) {
    const ph = plasmaPhase;
    const bass = avgBands(0, 10 / 72), lowMid = avgBands(10 / 72, 26 / 72), mid = avgBands(26 / 72, 44 / 72);
    const highMid = avgBands(44 / 72, 58 / 72), treble = avgBands(58 / 72, 1);
    // Six glowing orbs in aspect-corrected [-1, 1] space.
    const aspect = Math.min(3, Math.max(0.5, w / Math.max(1, h)));
    const orbs = [
      [Math.sin(ph * 0.71) * 0.58 * aspect, Math.cos(ph * 0.53) * 0.55, 0.14 + bass * 0.34 + beat * 0.14],
      [Math.cos(ph * 0.63 + 2.1) * 0.62 * aspect, Math.sin(ph * 0.89 + 0.7) * 0.52, 0.13 + lowMid * 0.3],
      [Math.sin(ph * 0.83 + 4) * 0.48 * aspect, Math.cos(ph * 0.47 + 2.5) * 0.64, 0.12 + mid * 0.28],
      [Math.cos(ph * 0.49 + 1.2) * 0.7 * aspect, Math.sin(ph * 0.77 + 3.8) * 0.45, 0.11 + highMid * 0.26],
      [Math.sin(ph * 1.07 + 5.1) * 0.38 * aspect, Math.cos(ph * 0.93 + 1.9) * 0.58, 0.1 + treble * 0.26],
      [0, 0, 0.09 + bass * 0.22 + beat * 0.18],
    ];
    const waveGain = 0.18 + level * 0.45, contourGain = 0.06 + treble * 0.14 + beat * 0.1;
    const d = plasmaImg.data;
    for (let y = 0; y < PLASMA_H; y++) {
      const ny = (y / (PLASMA_H - 1)) * 2 - 1;
      const sy = Math.sin(ny * 3.4 - ph * 0.9);
      for (let x = 0; x < PLASMA_W; x++) {
        const nx = ((x / (PLASMA_W - 1)) * 2 - 1) * aspect;
        let field = 0;
        for (const [ox, oy, power] of orbs) field += power / ((nx - ox) ** 2 + (ny - oy) ** 2 + 0.11);
        // Interference ripples and iridescent contour ridges.
        const wave = (Math.sin(nx * 2.7 + ph * 0.8) + sy + Math.cos((nx + ny) * 2.1 - ph * 1.1)) / 3;
        const combined = Math.min(1.35, Math.max(0, field * 0.24 + wave * waveGain + 0.12));
        const contour = (Math.sin(combined * 11 - ph * 1.4) * 0.5 + 0.5) ** 4 * contourGain;
        const v = Math.min(1, Math.max(0, combined * 0.72 + contour));
        const c = plasmaPalette(v), o = (y * PLASMA_W + x) * 4;
        d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2];
        // Soundwave paints the field solid; here its dark lows are see-through, so it reads as
        // glowing light over the page rather than a wall of colour.
        d[o + 3] = 255 * Math.min(1, Math.max(0, (v - 0.18) / 0.5)) * 0.65 * alpha;
      }
    }
    plasmaCtx.putImageData(plasmaImg, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
    ctx.drawImage(plasmaCanvas, 0, 0, w, h);
    // Neon shockwave rings on kicks.
    const minDim = Math.min(w, h);
    for (const r of plasmaRipples) {
      const a = Math.min(1, Math.max(0, r.life));
      ctx.beginPath(); ctx.arc(r.x * w, r.y * h, r.radius * minDim * 1.2, 0, TAU);
      ctx.lineWidth = 8 * a; ctx.strokeStyle = rgba(r.color, 0.14 * a * alpha); ctx.stroke();
      ctx.lineWidth = 1.8 * Math.max(0.4, a); ctx.strokeStyle = rgba(lerp(r.color, WHITE, 0.45), 0.75 * a * alpha); ctx.stroke();
    }
  }

  // ---------------------------------------------------------------- Black Hole
  function stepBlackHole(dt, kicked) {
    const rate = 0.45 + level * 1.9 + beat * 1.3;
    bhSpin += dt * rate;
    bhJet = kicked ? 1 : Math.max(0, bhJet - dt * 2.4);
    for (const q of bhParticles) q.angle = (q.angle + q.speed * rate * dt) % TAU;
  }

  function drawBlackHole(left, top, rw, rh, alpha, dark) {
    const cx = left + rw / 2, cy = top + rh * 0.45;
    const m = Math.min(rw, rh);
    const r0 = m * 0.145 * (1 + beat * 0.045);
    const tilt = 0.28, roll = -0.18, rs = Math.sin(roll), rc = Math.cos(roll);
    const rot = (x, y) => [cx + x * rc - y * rs, cy + x * rs + y * rc];
    const bass = avgBands(0, 10 / 72), mids = avgBands(16 / 72, 42 / 72);
    const HOT = [255, 196, 110];
    // Stars, bent outward by the lensing near the horizon.
    for (const [sx, sy, ph] of sky) {
      const rx = left + sx * rw, ry = top + sy * rh, dx = rx - cx, dy = ry - cy;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const k = (dist + (r0 * r0 * 1.45) / (dist + r0 * 0.45)) / dist;
      if (dist * k < r0 * 1.03) continue;
      ctx.fillStyle = rgba(dark ? WHITE : [90, 90, 120], (0.35 + 0.3 * Math.sin(time * 1.8 + ph)) * alpha);
      ctx.beginPath(); ctx.arc(cx + dx * k, cy + dy * k, 0.85, 0, TAU); ctx.fill();
    }
    const poly = (pts, style) => { ctx.fillStyle = style; ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); ctx.fill(); };
    // Polar jets, flaring on kicks.
    const jetStr = Math.min(1.2, 0.15 + bhJet * 0.85 + bass * 0.35);
    const jetLen = m * (0.45 + jetStr * 0.42);
    for (const dir of [-1, 1]) for (let layer = 0; layer < 3; layer++) {
      const wb = r0 * (0.14 + layer * 0.14), wt = r0 * (0.55 + layer * 0.35);
      const a = (0.28 - layer * 0.08) * jetStr * alpha;
      const [bx, by] = rot(0, dir * r0 * 0.85), [ex, ey] = rot(0, dir * jetLen);
      const g = ctx.createLinearGradient(bx, by, ex, ey);
      g.addColorStop(0, rgba(lerp(WHITE, ACCENT, 0.35 + layer * 0.25), a));
      g.addColorStop(0.45, rgba(lerp(ACCENT, ACCENT2, 0.5), a * 0.35));
      g.addColorStop(1, rgba(ACCENT2, 0));
      poly([rot(-wb, dir * r0 * 0.85), rot(wb, dir * r0 * 0.85), rot(wt * 0.5, dir * jetLen * 0.45), rot(wt, dir * jetLen),
        rot(-wt, dir * jetLen), rot(-wt * 0.5, dir * jetLen * 0.45)], g);
    }
    // Lensing arches: light from the far side of the disk bent over and under the hole.
    const ARCH = 64;
    for (const sign of [-1, 1]) {
      const sc = sign < 0 ? 1 : 0.82;
      for (let i = 0; i < ARCH; i++) {
        const u0 = i / ARCH, u1 = (i + 1) / ARCH, a0 = Math.PI * u0, a1 = Math.PI * u1;
        const e = bands[Math.min(BANDS - 1, Math.floor(u0 * (BANDS - 1)))];
        const env = Math.max(0, Math.sin((a0 + a1) / 2));
        const thick = r0 * (0.14 + 0.42 * env * (0.65 + e * 0.85) + beat * 0.14) * sc;
        const dop = 0.65 + 0.35 * Math.cos((a0 + a1) / 2); // brighter on the side coming toward us
        const ri = r0 * 1.02, ro = ri + thick;
        const pt = (a, r) => rot(-Math.cos(a) * r, sign * Math.sin(a) * r);
        const [ix, iy] = pt((a0 + a1) / 2, ri), [ox, oy] = pt((a0 + a1) / 2, ro);
        const g = ctx.createLinearGradient(ix, iy, ox, oy);
        g.addColorStop(0, rgba(lerp(HOT, WHITE, dop * 0.55), (0.45 + e * 0.5) * env ** 0.45 * sc * alpha));
        g.addColorStop(1, rgba(HOT, 0));
        poly([pt(a0, ri), pt(a1, ri), pt(a1, ro), pt(a0, ro)], g);
      }
    }
    // The accretion disk, back half first; the hole and photon ring go between the halves.
    const drawDiskHalf = (front) => {
      const RINGS = 5, SEGS = 48;
      for (let ri = 0; ri < RINGS; ri++) {
        const rf = ri / RINGS;
        const rIn = r0 * (1.12 + rf * 2.15), rOut = r0 * (1.12 + ((rf + 1) / RINGS) * 2.15 + 0.16);
        const e = bands[Math.min(BANDS - 1, Math.floor(rf * (BANDS - 1)))];
        const base = rf < 0.25 ? lerp([255, 224, 150], [255, 130, 75], rf * 4) : lerp(ACCENT3, ACCENT, (rf - 0.25) / 0.75);
        for (let sg = 0; sg < SEGS; sg++) {
          const a0 = (front ? 0 : Math.PI) + (sg / SEGS) * Math.PI, a1 = (front ? 0 : Math.PI) + ((sg + 1) / SEGS) * Math.PI;
          const am = (a0 + a1) / 2;
          const dop = Math.min(1, Math.max(0.15, 0.55 - 0.45 * Math.cos(am)));
          const a = (0.28 + e * 0.48) * (1 - rf * 0.65) * dop * alpha;
          const pt = (an, r) => rot(Math.cos(an) * r, Math.sin(an) * r * tilt);
          const [ix, iy] = pt(am, rIn), [ox, oy] = pt(am, rOut);
          const g = ctx.createLinearGradient(ix, iy, ox, oy);
          g.addColorStop(0, rgba(lerp(base, WHITE, (1 - rf) * dop * 0.4), a)); g.addColorStop(1, rgba(base, a * 0.18));
          poly([pt(a0, rIn), pt(a1, rIn), pt(a1, rOut), pt(a0, rOut)], g);
        }
      }
      // Orbiting embers with short streaks.
      ctx.lineCap = 'round';
      for (const q of bhParticles) {
        const sn = Math.sin(q.angle);
        if (front !== sn >= 0) continue;
        const e = bands[q.band], rad = r0 * (q.radius + e * 0.25);
        const [px, py] = rot(Math.cos(q.angle) * rad, sn * rad * tilt + q.yOff * r0);
        const pa = q.angle - 0.09 * q.speed;
        const [qx, qy] = rot(Math.cos(pa) * rad, Math.sin(pa) * rad * tilt + q.yOff * r0);
        const dop = Math.min(1, Math.max(0.2, 0.6 - 0.4 * Math.cos(q.angle)));
        const rf = Math.min(1, Math.max(0, (q.radius - 1.12) / 2.9));
        let col = rf < 0.3 ? lerp([255, 240, 200], [255, 130, 80], rf / 0.3) : lerp(ACCENT3, ACCENT, (rf - 0.3) / 0.7);
        col = lerp(col, WHITE, dop * 0.45 * e);
        const tw = 0.75 + 0.25 * Math.sin(time * 4 + q.phase);
        ctx.strokeStyle = rgba(col, (0.35 + e * 0.65) * dop * tw * alpha); ctx.lineWidth = q.size * (0.7 + e * 0.9);
        ctx.beginPath(); ctx.moveTo(qx, qy); ctx.lineTo(px, py); ctx.stroke();
      }
    };
    drawDiskHalf(false);
    // Event-horizon aura, the black shadow, then the photon ring.
    ctx.lineWidth = r0 * 0.06;
    for (let i = 0; i < 6; i++) {
      const f = i / 6;
      ctx.strokeStyle = rgba(lerp([255, 210, 130], ACCENT3, f), (0.18 + mids * 0.2 + beat * 0.25) * (1 - f) * alpha);
      ctx.beginPath(); ctx.arc(cx, cy, r0 * (1.03 + f * 0.14), 0, TAU); ctx.stroke();
    }
    const op = ctx.globalCompositeOperation;
    ctx.globalCompositeOperation = 'source-over'; // the shadow has to darken, which additive painting can't
    ctx.fillStyle = rgba([3, 3, 7], alpha); ctx.beginPath(); ctx.arc(cx, cy, r0, 0, TAU); ctx.fill();
    ctx.globalCompositeOperation = op;
    ctx.lineWidth = 1.6 + beat * 2.2;
    ctx.strokeStyle = rgba(lerp([255, 226, 170], WHITE, 0.5 + beat * 0.5), (0.85 + beat * 0.15) * alpha);
    ctx.beginPath(); ctx.arc(cx, cy, r0 * 1.01, 0, TAU); ctx.stroke();
    drawDiskHalf(true);
  }

  // ---------------------------------------------------------------- Lightning
  // Positions in [-1, 1]² of the conversation area.
  const coils = () => [[-0.52 + Math.sin(time * 0.65) * 0.08, Math.cos(time * 0.9) * 0.16],
    [0.52 + Math.cos(time * 0.55 + 1.4) * 0.08, Math.sin(time * 0.82 + 2.1) * 0.16]];
  function subdivideBolt(a, b, depth, jitter, width, out) {
    if (depth === 0) { out.push([a, b, width]); return; }
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.max(1e-4, Math.hypot(dx, dy));
    const off = (Math.random() - 0.5) * 2 * jitter * len;
    const mid = [(a[0] + b[0]) / 2 - (dy / len) * off, (a[1] + b[1]) / 2 + (dx / len) * off];
    subdivideBolt(a, mid, depth - 1, jitter * 0.72, width, out);
    subdivideBolt(mid, b, depth - 1, jitter * 0.72, width, out);
    if (depth >= 3 && Math.random() < 0.32) { // an occasional fork
      const fa = (Math.random() - 0.5) * 1.4, k = 0.45 + Math.random() * 0.25;
      const dir = [(dx * Math.cos(fa) - dy * Math.sin(fa)) * k, (dx * Math.sin(fa) + dy * Math.cos(fa)) * k];
      subdivideBolt(mid, [mid[0] + dir[0], mid[1] + dir[1]], depth - 2, jitter * 0.8, width * 0.55, out);
    }
  }
  function spawnBolt(a, b, depth, jitter, color, width) {
    const segments = [];
    subdivideBolt(a, b, depth, jitter, width, segments);
    const max = 0.22 + Math.random() * 0.18;
    bolts.push({ segments, life: max, max, color });
    for (const o of [a, b]) for (let i = 0; i < 7 && boltSparks.length < MAX_BOLT_SPARKS; i++) {
      const an = Math.random() * TAU, sp = 0.18 + Math.random() * 0.55, ml = 0.25 + Math.random() * 0.4;
      boltSparks.push({ x: o[0], y: o[1], vx: Math.cos(an) * sp, vy: Math.sin(an) * sp, life: ml, max: ml, color: lerp(color, WHITE, 0.4) });
    }
  }
  function stepLightning(dt, kicked, emitting) {
    const highs = avgBands(48 / 72, 1);
    boltCool -= dt;
    boltFlash = Math.max(0, boltFlash - dt * 4.5);
    const spike = highs > 0.42 && boltCool <= 0, ambient = level > 0.06 && boltCool < -0.55;
    if (emitting && (kicked || spike || ambient) && bolts.length < MAX_BOLTS) {
      boltCool = kicked ? 0.09 : 0.16;
      const [l, r] = coils();
      const outward = (scale) => { const o = Math.random() < 0.5 ? l : r, an = Math.random() * TAU, d = scale[0] + Math.random() * scale[1];
        return [o, [o[0] + Math.cos(an) * d, o[1] + Math.sin(an) * d]]; };
      if (kicked) {
        boltFlash = 0.85;
        spawnBolt(l, r, 6, 0.24, lerp(ACCENT, ACCENT3, Math.random()), 1.35); // the main bolt between the coils
        const [o, d] = outward([0.65, 0.55]); spawnBolt(o, d, 5, 0.22, ACCENT2, 1);
      } else if (Math.random() < 0.55) spawnBolt(l, r, 5, 0.18, gradient(Math.random()), 1);
      else { const [o, d] = outward([0.5, 0.45]); spawnBolt(o, d, 5, 0.18, gradient(Math.random()), 0.85); }
    }
    for (const b of bolts) b.life -= dt;
    bolts = bolts.filter((b) => b.life > 0);
    for (const sp of boltSparks) {
      sp.vy += 0.65 * dt; // a little gravity
      const d = Math.max(0, 1 - dt * 2.2); sp.vx *= d; sp.vy *= d;
      sp.x += sp.vx * dt; sp.y += sp.vy * dt; sp.life -= dt;
    }
    boltSparks = boltSparks.filter((sp) => sp.life > 0);
  }
  function drawLightning(left, top, rw, rh, alpha) {
    const cx = left + rw / 2, cy = top + rh / 2, minDim = Math.min(rw, rh);
    const to = ([x, y]) => [cx + x * rw / 2, cy + y * rh / 2];
    const seg = ([x0, y0], [x1, y1], lw, style) => { ctx.lineWidth = lw; ctx.strokeStyle = style; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); };
    if (boltFlash > 0.01) { // a faint storm flash on kicks
      ctx.fillStyle = rgba(ACCENT2, boltFlash * 0.11 * alpha); ctx.fillRect(left, top, rw, rh);
    }
    const [l, r] = coils(), L = to(l), R = to(r);
    const bass = avgBands(0, 10 / 72), highs = avgBands(48 / 72, 1);
    [[L, ACCENT, bass], [R, ACCENT3, highs]].forEach(([[x, y], col, energy]) => {
      for (let i = 0; i < 6; i++) {
        const f = i / 6;
        ctx.fillStyle = rgba(col, (0.14 + energy * 0.12) * (1 - f) * alpha);
        ctx.beginPath(); ctx.arc(x, y, minDim * (0.025 + f * 0.095) * (1 + energy * 0.6 + beat * 0.35), 0, TAU); ctx.fill();
      }
      ctx.lineWidth = 1.5; ctx.strokeStyle = rgba(col, 0.75 * alpha);
      ctx.beginPath(); ctx.arc(x, y, minDim * (0.032 + energy * 0.025), 0, TAU); ctx.stroke();
      ctx.fillStyle = rgba(WHITE, 0.92 * alpha);
      ctx.beginPath(); ctx.arc(x, y, minDim * 0.013 * (1 + beat * 0.4), 0, TAU); ctx.fill();
    });
    // The tether. Soundwave bends it with the audio waveform; with no audio, a few bands' worth of
    // sine waves stand in, so it still writhes harder as the activity rises.
    const n = 160, sx = R[0] - L[0], sy = R[1] - L[1], sl = Math.max(1, Math.hypot(sx, sy)), px = -sy / sl, py = sx / sl;
    const amp = minDim * (0.16 + beat * 0.08);
    const wave = (u) => { let v = 0; for (let k = 0; k < 6; k++) v += bands[k * 5] * Math.sin(u * Math.PI * (3 + k * 4) + time * (6 + k * 3)); return Math.max(-1, Math.min(1, v * 0.5)); };
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (let strand = 0; strand < 2; strand++) {
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const u = i / (n - 1), env = Math.sin(u * Math.PI);
        const jit = Math.sin(u * 29 + time * 18 + strand * 1.7) * Math.cos(u * 13 - time * 11) * minDim * 0.018;
        const disp = (wave(u + strand * 0.13) * amp * (strand ? -0.65 : 1) + jit) * env;
        const x = L[0] + sx * u + px * disp, y = L[1] + sy * u + py * disp;
        if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      }
      const col = strand ? ACCENT2 : ACCENT;
      for (const [lw, c, a] of [[8, col, 0.11], [3, col, 0.45], [1.1, WHITE, 0.85]]) { ctx.lineWidth = lw; ctx.strokeStyle = rgba(c, a * alpha); ctx.stroke(); }
    }
    for (const b of bolts) {
      const f = Math.min(1, Math.max(0, b.life / b.max));
      const a = Math.sqrt(f) * (0.7 + 0.3 * Math.sin(time * 90 + b.max * 37));
      for (const [sa, sb, wd] of b.segments) {
        const A = to(sa), B = to(sb);
        seg(A, B, 9 * wd * a, rgba(b.color, 0.12 * a * alpha));
        seg(A, B, 3.2 * wd * a, rgba(b.color, 0.55 * a * alpha));
        seg(A, B, 1.2 * wd * Math.max(0.4, a), rgba(WHITE, 0.95 * a * alpha));
      }
    }
    for (const sp of boltSparks) {
      const f = Math.min(1, Math.max(0, sp.life / sp.max));
      seg(to([sp.x - sp.vx * 0.04, sp.y - sp.vy * 0.04]), to([sp.x, sp.y]), 1.6 * f + 0.5, rgba(sp.color, f * alpha));
    }
  }

  // ---------------------------------------------------------------- Kaleidoscope
  function stepKaleidoscope(dt) {
    const bass = avgBands(0, 10 / 72), mids = avgBands(16 / 72, 42 / 72), highs = avgBands(48 / 72, 1);
    kRot += dt * (0.14 + mids * 0.55 + beat * 0.35);
    kRot2 -= dt * (0.09 + highs * 0.45);
    kBloom += (bass - kBloom) * Math.min(1, dt * 7);
    for (const m of kMotes) { m.r += m.speed * dt * (0.6 + level * 2.2 + beat * 1.5); if (m.r > 1.08) m.r = 0.06; }
  }
  function drawKaleidoscope(cx, cy, mw, mh, alpha) {
    const rad = Math.min(mw, mh) * 0.49, wedge = TAU / FOLDS;
    for (let i = 0; i < 8; i++) {
      const f = i / 8;
      ctx.fillStyle = rgba(lerp(ACCENT2, ACCENT, f), (0.06 + kBloom * 0.08 + beat * 0.06) * (1 - f) * alpha);
      ctx.beginPath(); ctx.arc(cx, cy, rad * (0.08 + f * 0.55) * (1 + beat * 0.12), 0, TAU); ctx.fill();
    }
    // Three counter-rotating petal layers: treble outside, mids in the middle, bass inside.
    const layers = [[40 / 72, 1, 0.44, 0.54, kRot2, 0.38], [14 / 72, 42 / 72, 0.22, 0.46, kRot, 0.52], [0, 16 / 72, 0.06, 0.34, -kRot * 1.35, 0.72]];
    const STEPS = 10;
    layers.forEach(([lo, hi, rBase, rSpan, rot, aScale], li) => {
      const b0 = Math.floor(lo * BANDS), count = Math.max(1, Math.round(hi * BANDS) - b0);
      for (let fold = 0; fold < FOLDS; fold++) {
        const baseA = fold * wedge + rot, mirror = fold % 2 === 0;
        const pts = [];
        for (let st = 0; st <= STEPS; st++) {
          const u = st / STEPS, mu = mirror ? u : 1 - u;
          const e = bands[Math.min(BANDS - 1, b0 + Math.floor(mu * (count - 1)))];
          const ang = baseA + u * wedge, dx = Math.cos(ang), dy = Math.sin(ang);
          const rIn = rad * rBase * (0.85 + kBloom * 0.35);
          const rOut = rad * (rBase + (0.14 + e * 0.86) * rSpan * (0.85 + 0.3 * Math.sin(mu * Math.PI))) * (1 + beat * 0.08);
          const col = gradient(Math.abs((((mu * 0.75 + li * 0.28 + time * 0.04) % 1) * 2) - 1));
          pts.push({ i: [cx + dx * rIn, cy + dy * rIn], o: [cx + dx * rOut, cy + dy * rOut], col, e });
        }
        // Petal strips, each shading from its inner edge to its bright tip.
        for (let st = 1; st <= STEPS; st++) {
          const p0 = pts[st - 1], p1 = pts[st], e = (p0.e + p1.e) / 2;
          const g = ctx.createLinearGradient((p0.i[0] + p1.i[0]) / 2, (p0.i[1] + p1.i[1]) / 2, (p0.o[0] + p1.o[0]) / 2, (p0.o[1] + p1.o[1]) / 2);
          g.addColorStop(0, rgba(p1.col, (0.12 + e * 0.25) * aScale * alpha));
          g.addColorStop(1, rgba(lerp(p1.col, WHITE, e * 0.45), (0.28 + e * 0.62) * aScale * alpha));
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.moveTo(...p0.i); ctx.lineTo(...p0.o); ctx.lineTo(...p1.o); ctx.lineTo(...p1.i); ctx.closePath(); ctx.fill();
        }
        ctx.beginPath(); pts.forEach(({ o }, k) => (k ? ctx.lineTo(...o) : ctx.moveTo(...o)));
        ctx.lineWidth = 1.2 + beat * 0.8; ctx.strokeStyle = rgba(gradient(li * 0.45), (0.55 + beat * 0.35) * alpha); ctx.stroke();
      }
    });
    // Diamond motes mirrored across all the folds.
    ctx.lineWidth = 1.1;
    for (const m of kMotes) {
      const e = bands[m.band], r = m.r * rad, sz = m.size * (0.65 + e * 1.1 + beat * 0.4);
      ctx.strokeStyle = rgba(lerp(gradient(m.hue), WHITE, e * 0.5), (0.25 + e * 0.75) * Math.max(0.15, 1 - m.r * 0.55) * alpha);
      for (let fold = 0; fold < FOLDS; fold++) {
        const a = fold * wedge + kRot + (fold % 2 === 0 ? m.off : -m.off), dx = Math.cos(a), dy = Math.sin(a);
        const x = cx + dx * r, y = cy + dy * r;
        ctx.beginPath(); ctx.moveTo(x + dx * sz, y + dy * sz); ctx.lineTo(x - dy * sz * 0.55, y + dx * sz * 0.55);
        ctx.lineTo(x - dx * sz, y - dy * sz); ctx.lineTo(x + dy * sz * 0.55, y - dx * sz * 0.55); ctx.closePath(); ctx.stroke();
      }
    }
    // The star at the centre.
    const coreR = rad * (0.05 + kBloom * 0.06 + beat * 0.04);
    ctx.beginPath();
    for (let i = 0; i < FOLDS * 2; i++) {
      const a = (i * Math.PI) / FOLDS + kRot * 2, r = i % 2 === 0 ? coreR : coreR * 0.48;
      const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    }
    ctx.closePath(); ctx.lineWidth = 1.8; ctx.strokeStyle = rgba(WHITE, 0.85 * alpha); ctx.stroke();
  }

  // ---------------------------------------------------------------- Flow Field
  const flowAngle = (x, y) => {
    const f = 2.1 + flowSwirl * 1.4;
    return Math.sin(x * f + flowPhase * 0.7) * Math.cos(y * f - flowPhase * 0.5) * Math.PI
      + Math.sin((x + y) * f * 0.65 - flowPhase * 0.4) * 1.8 + Math.cos(Math.hypot(x, y) * 3 - flowPhase * 0.9) * 0.9;
  };
  function stepFlowField(dt, kicked) {
    flowPhase += dt * (0.35 + level * 1.4 + beat * 0.8);
    flowSwirl = kicked ? Math.min(1.2, flowSwirl + 0.55) : Math.max(0, flowSwirl - dt * 1.3);
    const boost = 0.45 + level * 2.2 + beat * 1.4;
    flow.forEach((r, i) => {
      const [x, y] = r.trail[r.trail.length - 1], a = flowAngle(x, y);
      const step = r.speed * (boost + bands[r.band] * 0.85) * dt;
      const nx = x + Math.cos(a) * step, ny = y + Math.sin(a) * step;
      r.life -= dt;
      if (r.life <= 0 || Math.abs(nx) > 1.15 || Math.abs(ny) > 1.15) flow[i] = newRibbon(i);
      else { r.trail.push([nx, ny]); if (r.trail.length > TRAIL_LEN) r.trail.shift(); }
    });
  }
  function drawFlowField(alpha) {
    const cx = w / 2, cy = h / 2, to = ([x, y]) => [cx + x * w / 2, cy + y * h / 2];
    const bass = avgBands(0, 10 / 72);
    for (let i = 0; i < 5; i++) {
      const f = i / 5;
      ctx.fillStyle = rgba(ACCENT2, (0.025 + bass * 0.04) * (1 - f) * alpha);
      ctx.beginPath(); ctx.arc(cx, cy, Math.min(w, h) * (0.12 + f * 0.38) * (1 + beat * 0.2), 0, TAU); ctx.fill();
    }
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const r of flow) {
      if (r.trail.length < 2) continue;
      const e = bands[r.band], lf = Math.min(1, Math.max(0, r.life / r.max));
      const env = Math.min(1, lf * 5) * Math.min(1, (1 - lf) * 5); // fade in at birth and out at death
      const head = r.trail[r.trail.length - 1];
      const hue = ((((r.band / (BANDS - 1)) * 0.7 + (head[0] * 0.25 + 0.25) + r.hueOff + time * 0.03) % 1) + 1) % 1;
      const col = gradient(Math.abs(hue * 2 - 1));
      const a = (0.22 + e * 0.78) * env * alpha, lw = 1 + e * 2.4 + beat * 0.6;
      ctx.beginPath(); r.trail.forEach((pt, k) => (k ? ctx.lineTo(...to(pt)) : ctx.moveTo(...to(pt))));
      ctx.lineWidth = lw * 3.4; ctx.strokeStyle = rgba(col, 0.12 * a); ctx.stroke();
      ctx.lineWidth = lw; ctx.strokeStyle = rgba(lerp(col, WHITE, e * 0.35), 0.85 * a); ctx.stroke();
      const [hx, hy] = to(head);
      ctx.fillStyle = rgba(WHITE, 0.75 * a); ctx.beginPath(); ctx.arc(hx, hy, lw * 0.85, 0, TAU); ctx.fill();
    }
  }

  // ---------------------------------------------------------------- Jellyfish
  function stepJellyfish(dt, kicked) {
    if (kicked) jellyVel += 4.5;
    jellyVel += (-28 * jellyPulse - 5.2 * jellyVel) * dt; // a damped spring
    jellyPulse = Math.min(1.2, Math.max(-0.6, jellyPulse + jellyVel * dt));
    jellyWave += dt * (2.6 + level * 5 + beat * 3);
    for (const pl of plankton) { pl.y -= pl.speed * dt * (1 + level * 2); if (pl.y < -0.05) pl.y = 1.05; }
  }
  function drawJellyfish(left, top, rw, rh, alpha, dark) {
    const t = time, bass = avgBands(0, 10 / 72), minDim = Math.min(rw, rh);
    // The deep-water backdrop is painted (it darkens), at about half Soundwave's strength.
    ctx.globalCompositeOperation = 'source-over';
    const bg = ctx.createLinearGradient(0, top, 0, top + rh);
    bg.addColorStop(0, rgba([6, 22, 44], 0.55 * alpha)); bg.addColorStop(1, rgba([4, 5, 16], 0.6 * alpha));
    ctx.fillStyle = bg; ctx.fillRect(left, top, rw, rh);
    ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
    // Light shafts from the surface.
    for (let i = 0; i < 6; i++) {
      const xTop = left + rw * Math.min(1, Math.max(0, 0.12 + i * 0.16 + Math.sin(t * 0.14 + i * 1.3) * 0.05));
      const spread = rw * (0.04 + 0.02 * Math.abs(Math.sin(t * 0.3 + i))), sway = rw * 0.12;
      const a = Math.max(0, (0.03 + bass * 0.045) * (0.6 + 0.4 * Math.sin(t * 0.7 + i * 1.9))) * alpha;
      const g = ctx.createLinearGradient(0, top, 0, top + rh);
      g.addColorStop(0, rgba(ACCENT, a)); g.addColorStop(1, rgba(ACCENT, 0));
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.moveTo(xTop - spread / 2, top); ctx.lineTo(xTop + spread / 2, top);
      ctx.lineTo(xTop + sway + spread * 1.6, top + rh); ctx.lineTo(xTop + sway - spread * 1.6, top + rh); ctx.closePath(); ctx.fill();
    }
    for (const pl of plankton) {
      const x = left + (pl.x + Math.sin(t * 0.6 + pl.phase) * 0.015) * rw, y = top + pl.y * rh;
      const tw = Math.min(0.85, Math.max(0.05, 0.3 + 0.45 * Math.sin(t * 2.2 + pl.phase))), col = gradient(pl.hue);
      ctx.fillStyle = rgba(col, tw * 0.2 * alpha); ctx.beginPath(); ctx.arc(x, y, pl.size * 2.2, 0, TAU); ctx.fill();
      ctx.fillStyle = rgba(lerp(col, WHITE, 0.5), tw * alpha); ctx.beginPath(); ctx.arc(x, y, pl.size * 0.7, 0, TAU); ctx.fill();
    }
    // Two companions behind, then the big one in the middle.
    const medusae = [[0.22, 0.44, 0.56, 1.8, ACCENT2, ACCENT], [0.79, 0.4, 0.5, 3.6, ACCENT3, ACCENT2], [0.5, 0.36, 1, 0, ACCENT, ACCENT3]];
    const line = (pts) => { ctx.beginPath(); pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); };
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const [mx, my, sc, ph, colA, colB] of medusae) {
      const pulse = Math.min(0.85, Math.max(-0.35, jellyPulse * 0.65 + Math.sin(t * 1.45 + ph) * 0.16));
      const x0 = left + mx * rw + Math.sin(t * 0.42 + ph) * minDim * 0.04 * sc;
      const y0 = top + my * rh + Math.cos(t * 0.65 + ph * 1.3) * minDim * 0.035 * sc - pulse * minDim * 0.03 * sc;
      const rx = minDim * 0.165 * sc * (1 - pulse * 0.18 + bass * 0.08), ry = minDim * 0.135 * sc * (1 + pulse * 0.22 + bass * 0.06);
      for (let i = 0; i < 6; i++) {
        const f = i / 6;
        ctx.fillStyle = rgba(lerp(colA, colB, f), Math.max(0, (0.06 + bass * 0.08) * (1 - f)) * alpha);
        ctx.beginPath(); ctx.arc(x0, y0, rx * (0.9 + f * 0.85), 0, TAU); ctx.fill();
      }
      // Tentacles, waving with a travelling wave, drawn behind the bell.
      const TENT = 12, SEGS = 22, tLen = rh * 0.46 * sc;
      for (let ti = 0; ti < TENT; ti++) {
        const u = ti / (TENT - 1);
        const ax = x0 + (u * 2 - 1) * rx * 0.86, ay = y0 + ry * 0.16 + Math.abs(u - 0.5) * 0.18 * ry;
        const bb = Math.min(BANDS - 1, Math.floor(ti * (BANDS / TENT)));
        const pts = [];
        for (let sg = 0; sg < SEGS; sg++) {
          const sf = sg / (SEGS - 1), e = bands[(bb + sg) % BANDS];
          const sway = Math.sin(sf * 5.2 - jellyWave + ti * 0.7 + ph) * rx * (0.14 + sf * 0.36) * (1 + e * 0.8);
          pts.push([ax + sway + (u - 0.5) * rx * 0.35 * sf, ay + sf * tLen * (0.78 + 0.22 * (ti % 3) * 0.5)]);
        }
        const e = bands[bb], col = lerp(colA, colB, u);
        line(pts);
        ctx.lineWidth = 5.5 * sc; ctx.strokeStyle = rgba(col, Math.min(0.5, 0.12 + e * 0.25) * alpha); ctx.stroke();
        ctx.lineWidth = (1.2 + e * 1.4) * sc; ctx.strokeStyle = rgba(lerp(col, WHITE, 0.35), Math.min(1, 0.35 + e * 0.65) * alpha); ctx.stroke();
        const bead = pts[Math.max(1, Math.floor(jellyWave * 2.4 + ti * 3.1) % (SEGS - 1))];
        ctx.fillStyle = rgba(WHITE, 0.85 * alpha); ctx.beginPath(); ctx.arc(bead[0], bead[1], (2.2 + e * 2.6) * sc, 0, TAU); ctx.fill();
      }
      // The bell: a ruffled dome, shading across from one colour to the other, lit from the top.
      const DOME = 36, rim = [], skirt = [];
      for (let i = 0; i <= DOME; i++) {
        const u = i / DOME, a = Math.PI * (1 + u), ruffle = 1 + 0.045 * Math.sin(u * 16 * Math.PI + t * 3);
        const e = bands[Math.min(BANDS - 1, Math.floor(u * (BANDS - 1)))];
        rim.push([x0 + Math.cos(a) * rx * ruffle, y0 + Math.sin(a) * ry * (1 + e * 0.14)]);
        skirt.push([x0 + (u * 2 - 1) * rx, y0 + ry * 0.18 * Math.sin(u * Math.PI) + Math.sin(u * 8 * Math.PI + t * 3.5 + ph) * ry * 0.08]);
      }
      const across = ctx.createLinearGradient(x0 - rx, 0, x0 + rx, 0);
      across.addColorStop(0, rgba(colA, (0.52 + beat * 0.28) * alpha)); across.addColorStop(1, rgba(colB, (0.52 + beat * 0.28) * alpha));
      line(rim); ctx.closePath(); ctx.fillStyle = across; ctx.fill();
      const apexY = y0 - ry * 0.25, glow = ctx.createRadialGradient(x0, apexY, 0, x0, apexY, rx);
      glow.addColorStop(0, rgba(lerp(colA, WHITE, 0.35), (0.28 + bass * 0.25) * alpha)); glow.addColorStop(1, rgba(colA, 0));
      line(rim); ctx.closePath(); ctx.fillStyle = glow; ctx.fill();
      line(rim); ctx.lineWidth = 5 * sc; ctx.strokeStyle = rgba(colA, 0.22 * alpha); ctx.stroke();
      ctx.lineWidth = 1.8 * sc; ctx.strokeStyle = rgba(lerp(colA, WHITE, 0.55), 0.9 * alpha); ctx.stroke();
      line(skirt); ctx.lineWidth = 4 * sc; ctx.strokeStyle = rgba(colB, 0.25 * alpha); ctx.stroke();
      ctx.lineWidth = 1.5 * sc; ctx.strokeStyle = rgba(lerp(colB, WHITE, 0.5), 0.85 * alpha); ctx.stroke();
      for (let k = 0; k < 4; k++) { // glowing organs inside the bell
        const e = bands[(k * 5 + 4) % BANDS];
        ctx.fillStyle = rgba(lerp(colB, WHITE, 0.45), (0.35 + e * 0.5) * alpha);
        ctx.beginPath(); ctx.arc(x0 + (k - 1.5) * 0.42 * rx * 0.42, y0 - ry * 0.38, rx * (0.09 + e * 0.07), 0, TAU); ctx.fill();
      }
    }
  }

  // ---------------------------------------------------------------- Ferrofluid
  function stepFerrofluid(dt, kicked) {
    ferroPhase += dt * (0.75 + level * 2.5 + beat * 1.4);
    for (const d of ferroDrops) {
      const e = bands[d.band];
      if (kicked && e > 0.35 && d.dist < 1.08) d.vel = 0.85 + e * 1.4; // leap out on a kick
      d.vel += -4.2 * (d.dist - 0.92) * dt; // the magnet pulls it back
      d.vel *= Math.max(0, 1 - dt * 2.4);
      d.dist = Math.min(2.05, Math.max(0.9, d.dist + d.vel * dt));
      d.angle = (d.angle + dt * (0.12 + e * 0.35)) % TAU;
    }
  }
  function drawFerrofluid(cx, cy, mw, mh, alpha, dark) {
    const m = Math.min(mw, mh), baseR = m * 0.225 * (1 + beat * 0.06), ph = ferroPhase;
    const bass = avgBands(0, 10 / 72), highs = avgBands(48 / 72, 1);
    for (let i = 0; i < 7; i++) {
      const f = i / 7;
      ctx.fillStyle = rgba(lerp(ACCENT2, ACCENT, f), Math.max(0, (0.06 + bass * 0.09) * (1 - f)) * alpha);
      ctx.beginPath(); ctx.arc(cx, cy, baseR * (1.1 + f * 1.15), 0, TAU); ctx.fill();
    }
    // The sphere is dark metal: it has to be painted over the page, not added as light.
    ctx.globalCompositeOperation = 'source-over';
    const spikeR = (a, ls, po) => {
      const norm = (((a / TAU) % 1) + 1) % 1, mir = norm < 0.5 ? norm * 2 : (1 - norm) * 2;
      const e = bands[Math.min(BANDS - 1, Math.floor(mir * (BANDS - 1)))];
      // Sharp magnetic lobes (the Rosensweig instability look).
      const l1 = (Math.sin(a * 7 + ph * 1.1 + po) * 0.5 + 0.5) ** 3;
      const l2 = (Math.sin(a * 13 - ph * 1.6 + po * 1.7) * 0.5 + 0.5) ** 4;
      const l3 = (Math.cos(a * 19 + ph * 2.3) * 0.5 + 0.5) ** 4;
      const spike = (l1 * (0.22 + bass * 0.55) + l2 * (0.14 + e * 0.65) + l3 * (0.08 + highs * 0.45)) * ls;
      return [baseR * (ls + spike), Math.min(1.4, Math.max(0, spike / ls))];
    };
    const k = Math.min(1.8, Math.max(0.6, m / 720));
    for (const d of ferroDrops) {
      if (d.dist <= 0.96) continue;
      const e = bands[d.band], x = cx + Math.cos(d.angle) * baseR * d.dist, y = cy + Math.sin(d.angle) * baseR * d.dist;
      const r = d.size * (0.7 + e * 0.9) * k, rimCol = gradient((((d.angle / TAU) % 1) + 1) % 1);
      ctx.fillStyle = rgba(rimCol, 0.28 * alpha); ctx.beginPath(); ctx.arc(x, y, r * 1.65, 0, TAU); ctx.fill();
      ctx.fillStyle = rgba([12, 14, 24], alpha); ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
      ctx.lineWidth = 1.2; ctx.strokeStyle = rgba(lerp(rimCol, WHITE, 0.55), alpha); ctx.stroke();
      ctx.fillStyle = rgba(WHITE, 0.85 * alpha); ctx.beginPath(); ctx.arc(x - r * 0.32, y - r * 0.32, r * 0.32, 0, TAU); ctx.fill();
    }
    // Three nested spiky shells; each wedge shades from a lit point near the centre to its tip,
    // with an iridescent sheen strongest on the spikes.
    const N = 144, lx = cx - baseR * 0.18, ly = cy - baseR * 0.22;
    const shells = [[1.06, 0, [10, 11, 20], ACCENT3], [0.94, 0.9, [16, 18, 32], ACCENT2], [0.76, 1.9, [24, 28, 46], ACCENT]];
    shells.forEach(([ls, po, core, tint], si) => {
      const pts = [], spikes = [];
      for (let i = 0; i < N; i++) { const a = (i / N) * TAU, [r, sp] = spikeR(a, ls, po); pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]); spikes.push(sp); }
      const centre = si === 2 ? [44, 52, 78] : core;
      for (let i = 0; i < N; i++) {
        const j = (i + 1) % N, sp = (spikes[i] + spikes[j]) / 2;
        const u = ((((i + 0.5) / N + ph * 0.08) % 1) + 1) % 1;
        const edge = lerp(core, lerp(tint, gradient(u), 0.5), Math.min(1, 0.28 + sp * 0.72));
        const mx = (pts[i][0] + pts[j][0]) / 2, my = (pts[i][1] + pts[j][1]) / 2;
        const g = ctx.createLinearGradient(lx, ly, mx, my);
        g.addColorStop(0, rgba(centre, alpha)); g.addColorStop(1, rgba(edge, alpha));
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(...pts[i]); ctx.lineTo(...pts[j]); ctx.closePath(); ctx.fill();
        ctx.strokeStyle = g; ctx.lineWidth = 0.6; ctx.stroke(); // closes hairline seams between wedges
      }
      const rimW = si === 0 ? 2.2 + beat * 1.4 : 1.3;
      ctx.beginPath(); pts.forEach((pt, q) => (q ? ctx.lineTo(...pt) : ctx.moveTo(...pt))); ctx.closePath();
      ctx.lineWidth = rimW * 3.2; ctx.strokeStyle = rgba(tint, 0.14 * alpha); ctx.stroke();
      ctx.lineWidth = rimW; ctx.strokeStyle = rgba(lerp(tint, WHITE, 0.45 + beat * 0.35), 0.9 * alpha); ctx.stroke();
    });
    // Specular highlight, upper left.
    const hx = cx - baseR * 0.28, hy = cy - baseR * 0.3;
    ctx.fillStyle = rgba(WHITE, (0.12 + beat * 0.08) * alpha); ctx.beginPath(); ctx.arc(hx, hy, baseR * 0.22, 0, TAU); ctx.fill();
    ctx.fillStyle = rgba(WHITE, 0.45 * alpha); ctx.beginPath(); ctx.arc(hx - baseR * 0.05, hy - baseR * 0.05, baseR * 0.08, 0, TAU); ctx.fill();
    ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
  }

  // ---------------------------------------------------------------- Operator
  const KIND_COL = { text: ACCENT, reasoning: ACCENT2, tool: ACCENT3 };
  const CAT_COL = { read: ACCENT, edit: ACCENT3, exec: AMBER, web: ACCENT2, agent: OK, other: GREY };
  const toolCat = (n = '') => /web|fetch|http|url|browse/i.test(n) ? 'web' : /read|grep|glob|list|ls\b|find|view|search/i.test(n) ? 'read'
    : /edit|write|patch|apply|create|replace|delete|move|rename/i.test(n) ? 'edit' : /bash|shell|exec|run|terminal|command/i.test(n) ? 'exec'
    : /agent|task/i.test(n) ? 'agent' : 'other';
  const opR = (mw, mh) => Math.min(mw, mh) * 0.24;
  /** Characters streamed by a session fly out of its emitter (the core, or another session's planet). */
  function emitGlyphs(str, kind, from) {
    const chars = [...str].filter((c) => c.trim());
    if (!chars.length) return;
    const n = Math.min(chars.length, 2), step = chars.length / n;
    for (let i = 0; i < n && glyphs.length < MAX_GLYPHS; i++) {
      const an = Math.random() * TAU, sp = 0.35 + Math.random() * 0.45;
      glyphs.push({ ch: chars[Math.floor(i * step)], from, an, d: 0.25, sp, curl: (Math.random() < 0.5 ? -1 : 1) * (0.5 + Math.random() * 0.7),
        life: 0, max: 1.1 + Math.random() * 0.8, kind, size: kind === 'reasoning' ? 10 : 12 });
    }
  }
  /** A typed character flies from the message box into the core. */
  function emitTyped(ch) {
    if (glyphs.length >= MAX_GLYPHS) return;
    glyphs.push({ ch: ch === ' ' ? '·' : ch, from: 'user', t: 0, off: (Math.random() - 0.5) * 0.5, life: 0, max: 0.9, kind: 'user', size: 13 });
  }
  /** A pulse along a lattice wire; when it lands it may set off the next one (a cascade). */
  function fire(from, kind, gen = 0) {
    if (synapses.length >= MAX_SYNAPSES) return;
    const wires = latEdges.filter(([a, b]) => a === from || b === from);
    const [a, b] = wires[Math.floor(Math.random() * wires.length)];
    synapses.push({ from, to: a === from ? b : a, t: 0, sp: 1.6 + Math.random() * 1.6, kind, gen });
  }
  function emitComet(kind) {
    if (comets.length >= MAX_COMETS) return;
    comets.push({ a: Math.random() * TAU, d: 0.12, sp: 0.35 + Math.random() * 0.5, curl: (Math.random() < 0.5 ? -1 : 1) * (0.8 + Math.random()), kind, trail: [], life: 0, max: 1.4 + Math.random() });
  }
  function opEvent(ev, current) {
    const { type, sessionId } = ev, mine = sessionId === current;
    const from = mine ? 'core' : sessionId;
    if (type === 'assistant:delta') {
      const n = (ev.text?.length || 0) + (ev.reasoning?.length || 0);
      let toolChars = 0;
      for (const t of Object.values(ev.tools || {})) {
        if (t?.id && t.name) toolNames.set(t.id, t.name);
        toolChars += 8; // tool arguments arrive as a length, not text: count a little each flush
      }
      if (mine) {
        opChars += n + toolChars; opKind = ev.text ? 'text' : ev.reasoning ? 'reasoning' : ev.tools ? 'tool' : opKind;
        mix.text += ev.text?.length || 0; mix.reasoning += ev.reasoning?.length || 0; mix.tool += toolChars;
        if (waitingSince !== null) { lastTtft = time - waitingSince; waitingSince = null; }
        const k = ev.text ? 'text' : ev.reasoning ? 'reasoning' : 'tool';
        for (let i = 0, c = Math.min(3, 1 + Math.floor((n + toolChars) / 30)); i < c; i++) fire(Math.floor(Math.random() * LATTICE), k);
        if (Math.random() < 0.7) emitComet(k);
      }
      if (ev.text) emitGlyphs(ev.text, 'text', from);
      if (ev.reasoning) emitGlyphs(ev.reasoning, 'reasoning', from);
      if (ev.tools && !ev.text && !ev.reasoning && Math.random() < 0.5) emitGlyphs('{}:"",', 'tool', from);
    } else if (type === 'tool:status' && mine) {
      let t = tools.find((x) => x.id === ev.toolCallId);
      if (!t) {
        const name = toolNames.get(ev.toolCallId) || 'tool', cat = toolCat(name);
        t = { id: ev.toolCallId, name, cat, session: current, angle: opToolSlot++ * 2.39996 - Math.PI / 2, r: 0, life: 0, done: -1, state: 'running', pulses: [] };
        tools.push(t); if (tools.length > 14) tools.shift();
        timeline.push({ id: t.id, cat, t0: time, t1: null, state: 'running' });
        catCounts[cat] = (catCounts[cat] || 0) + 1;
      }
      t.state = ev.status === 'awaiting-approval' ? 'waiting' : 'running';
    } else if (type === 'tool:progress' && mine) {
      const t = tools.find((x) => x.id === ev.toolCallId);
      if (t && t.pulses.length < 6) t.pulses.push(0);
    } else if (type === 'tool:result' && mine) {
      const t = tools.find((x) => x.id === ev.toolCallId), st = ev.message?._status;
      const state = st === 'error' ? 'error' : st === 'cancelled' || st === 'denied' ? 'cancelled' : 'ok';
      if (t) { t.state = state; t.done = 0; }
      const e = timeline.find((x) => x.id === ev.toolCallId); if (e) { e.t1 = time; e.state = state; }
    } else if (type === 'compacting' && mine) compacting = !!ev.active;
    else if (type === 'compacted' && mine) { compacting = false; opFlashes.push({ t: 0, col: ACCENT2, inward: true }); }
    else if (type === 'assistant:start' && mine) { opFlashes.push({ t: 0, col: ACCENT, inward: false }); waitingSince = time; }
    else if (type === 'message' && mine && ev.message?.role === 'user') waitingSince = time;
    else if (type === 'usage' && mine) opWaves.push({ t: 0 }); // a model request finished
    else if (type === 'done' && mine) { opFlashes.push({ t: 0, col: OK, inward: false }); waitingSince = null; }
  }
  function stepOperator(dt) {
    opStats = getStats() || {};
    if (opStats.id !== opSession) { // another session: its own clock, counts and files
      opSession = opStats.id; timeline = []; beams = []; for (const k in catCounts) delete catCounts[k];
      fileSeen = new Map((opStats.changes || []).map((c) => [c.path, `${c.added}/${c.removed}`])); fileFlash = new Map();
    }
    opSpin += dt * (0.12 + opHeat * 0.5);
    opWave += dt * (1 + opHeat * 4);
    sweep += dt * 3.2;
    // Throughput in tokens/sec (about 4 characters a token), smoothed, plus its history.
    const inst = opChars / 4 / Math.max(dt, 1e-3);
    opRate += (inst - opRate) * Math.min(1, dt * 2.5);
    opHistChars += opChars; opChars = 0; opHistAcc += dt;
    if (opHistAcc >= HIST_STEP) { opHist[opHistHead] = opHistChars / 4 / opHistAcc; opHistHead = (opHistHead + 1) % HIST; opHistAcc = 0; opHistChars = 0; }
    opHeat += (Math.min(1, opRate / 60) - opHeat) * Math.min(1, dt * 3);
    for (const k in mix) mix[k] *= Math.exp(-dt / 10); // the last ten seconds or so
    const frac = opStats.win ? Math.min(1, (opStats.ctx || 0) / opStats.win) : 0;
    ctxShown += (frac - ctxShown) * Math.min(1, dt * 2.2); // compaction drains the ring visibly
    for (const g of glyphs) {
      g.life += dt;
      if (g.from === 'user') g.t = Math.min(1, g.life / g.max);
      else { g.d += g.sp * dt * (1 + opHeat * 0.8); g.an += g.curl * dt * 0.35; }
    }
    glyphs = glyphs.filter((g) => g.life < g.max);
    // Lattice pulses travel, land, light their node and sometimes fire onward.
    for (const n of latNodes) n.glow = Math.max(0, n.glow - dt * 2.2);
    const landed = [];
    for (const sy of synapses) { sy.t += dt * sy.sp; if (sy.t >= 1) landed.push(sy); }
    synapses = synapses.filter((sy) => sy.t < 1);
    for (const sy of landed) { latNodes[sy.to].glow = 1; if (sy.gen < 2 && Math.random() < 0.45) fire(sy.to, sy.kind, sy.gen + 1); }
    for (const c of comets) {
      c.life += dt; c.d += c.sp * dt * (1 + opHeat); c.a += c.curl * dt * 0.6;
      c.trail.push([c.a, c.d]); if (c.trail.length > 10) c.trail.shift();
    }
    comets = comets.filter((c) => c.life < c.max);
    const warpSp = 0.025 + opHeat * 0.9 + beat * 0.25;
    for (const w of warp) { w.d += dt * warpSp * w.sp * (0.25 + w.d); if (w.d > 1) { w.d = 0.04 + Math.random() * 0.1; w.a = Math.random() * TAU; } }
    const cur = opStats.id;
    tools = tools.filter((t) => t.session === cur); // switching sessions clears the other one's tools
    for (const t of tools) {
      t.life += dt;
      const target = t.done >= 0 ? Math.max(0, 1 - Math.max(0, t.done - 0.7) * 2.2) : 1;
      t.r += (target - t.r) * Math.min(1, dt * (t.done >= 0 ? 9 : 4));
      if (t.done >= 0) t.done += dt;
      t.angle += dt * 0.08;
      t.pulses = t.pulses.map((p) => p + dt * 1.6).filter((p) => p < 1);
    }
    tools = tools.filter((t) => t.done < 1.3);
    timeline = timeline.filter((e) => e.t1 === null || time - e.t1 < TIMELINE_SPAN);
    // Files whose line counts changed get a beam from the core and a flash.
    for (const c of opStats.changes || []) {
      const key = `${c.added}/${c.removed}`;
      if (fileSeen.get(c.path) !== key) { fileSeen.set(c.path, key); fileFlash.set(c.path, 1); beams.push({ path: c.path, t: 0 }); }
    }
    for (const [k, v] of fileFlash) { if (v - dt * 0.8 <= 0) fileFlash.delete(k); else fileFlash.set(k, v - dt * 0.8); }
    for (const b of beams) b.t += dt * 1.8;
    beams = beams.filter((b) => b.t < 1);
    for (const f of opFlashes) f.t += dt;
    opFlashes = opFlashes.filter((f) => f.t < 1);
    for (const wv of opWaves) wv.t += dt * 0.9;
    opWaves = opWaves.filter((wv) => wv.t < 1);
  }
  function drawOperator(cx, cy, mw, mh, alpha, dark, left, top) {
    const st = opStats || {}, R = opR(mw, mh), core = R * 0.2, col = KIND_COL[opKind] || ACCENT;
    const working = isWorking(), top0 = -Math.PI / 2;
    ctx.lineCap = 'round';
    const arc = (r, a0, a1, lw, style) => { ctx.lineWidth = lw; ctx.strokeStyle = style; ctx.beginPath(); ctx.arc(cx, cy, r, a0, a1); ctx.stroke(); };
    const dot = (x, y, r, style) => { ctx.fillStyle = style; ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill(); };
    const at = (a, r) => [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
    const text = (str, x, y, size, color, align = 'center') => { ctx.font = `${size}px ${MONO}`; ctx.textAlign = align; ctx.textBaseline = 'middle'; ctx.fillStyle = color; ctx.fillText(str, x, y); };
    const ink = dark ? WHITE : [100, 116, 139];

    // Warp starfield (the conversation area only): drifting when idle, streaking when the tokens fly.
    // Kept above the message box, so nothing streaks through the readout under it.
    const foot = document.querySelector('.main > footer')?.getBoundingClientRect();
    ctx.save(); ctx.beginPath(); ctx.rect(left, top, mw, (foot ? foot.top : top + mh) - top); ctx.clip();
    const far = Math.hypot(mw, mh) / 2, streak = 0.01 + opHeat * 0.09 + beat * 0.03;
    ctx.lineWidth = 1.2;
    for (const w of warp) {
      const [x0, y0] = at(w.a, w.d * far), [x1, y1] = at(w.a, Math.max(0, w.d - streak * w.sp) * far);
      ctx.strokeStyle = rgba(lerp(ink, ACCENT, 0.3), Math.min(0.5, w.d * (0.25 + opHeat * 0.35)) * alpha);
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1 + 0.1, y1); ctx.stroke();
    }
    // A faint polar grid, turning slowly: the instrument everything sits on.
    ctx.lineWidth = 1; ctx.strokeStyle = rgba(ink, 0.035 * alpha);
    for (let i = 0; i < 24; i++) { const a = (i / 24) * TAU + opSpin * 0.15, [x0, y0] = at(a, R * 0.3), [x1, y1] = at(a, far); ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); }
    for (const k of [0.5, 1.33, 1.75, 2.3, 3]) { ctx.beginPath(); ctx.arc(cx, cy, R * k, 0, TAU); ctx.stroke(); }
    ctx.restore();

    // Request shockwaves.
    for (const wv of opWaves) arc(R * (1 + wv.t * 1.2), 0, TAU, 3 * (1 - wv.t) + 0.5, rgba(ACCENT, 0.45 * (1 - wv.t) ** 1.5 * alpha));

    // Radar sweep while waiting for the first token.
    if (waitingSince !== null && ctx.createConicGradient) {
      const cg = ctx.createConicGradient(sweep - 1.2, cx, cy);
      cg.addColorStop(0, rgba(ACCENT, 0)); cg.addColorStop(1.2 / TAU, rgba(ACCENT, 0.22 * alpha)); cg.addColorStop(1.2 / TAU + 0.002, rgba(ACCENT, 0)); cg.addColorStop(1, rgba(ACCENT, 0));
      ctx.fillStyle = cg; ctx.beginPath(); ctx.arc(cx, cy, R * 0.95, 0, TAU); ctx.fill();
      const [sx, sy] = at(sweep, R * 0.95); ctx.lineWidth = 1.5; ctx.strokeStyle = rgba(ACCENT, 0.6 * alpha);
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(sx, sy); ctx.stroke();
    }

    // The lattice: faint wires, glowing nodes, pulses racing between them (curved through the middle).
    const np = latNodes.map((n) => at(n.a + opSpin * 0.25, R * n.r));
    const ctl = (a, b) => [(np[a][0] + np[b][0]) / 2 * 0.65 + cx * 0.35, (np[a][1] + np[b][1]) / 2 * 0.65 + cy * 0.35];
    ctx.lineWidth = 1;
    for (const [a, b] of latEdges) {
      const lit = Math.max(latNodes[a].glow, latNodes[b].glow), [qx, qy] = ctl(a, b);
      ctx.strokeStyle = rgba(lerp(ACCENT2, ACCENT, lit), (0.04 + lit * 0.18) * alpha);
      ctx.beginPath(); ctx.moveTo(...np[a]); ctx.quadraticCurveTo(qx, qy, ...np[b]); ctx.stroke();
    }
    for (const sy of synapses) {
      const [qx, qy] = ctl(sy.from, sy.to), c = KIND_COL[sy.kind] || ACCENT;
      const pt = (t) => { const u = 1 - t; return [u * u * np[sy.from][0] + 2 * u * t * qx + t * t * np[sy.to][0], u * u * np[sy.from][1] + 2 * u * t * qy + t * t * np[sy.to][1]]; };
      const [x, y] = pt(sy.t), [px, py] = pt(Math.max(0, sy.t - 0.18));
      ctx.lineWidth = 2; ctx.strokeStyle = rgba(c, 0.55 * alpha); ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(x, y); ctx.stroke();
      dot(x, y, 4.5, rgba(c, 0.18 * alpha)); dot(x, y, 1.8, rgba(lerp(c, WHITE, 0.6), 0.95 * alpha));
    }
    latNodes.forEach((n, i) => {
      const [x, y] = np[i];
      if (n.glow > 0.02) dot(x, y, 4 + n.glow * 9, rgba(ACCENT, 0.16 * n.glow * alpha));
      dot(x, y, 1.6 + n.glow * 1.8, rgba(lerp(ACCENT2, WHITE, n.glow * 0.7), (0.25 + n.glow * 0.7) * alpha));
    });

    // The core: brighter and bigger with throughput, tinted by what's streaming.
    const glow = core * (1.6 + opHeat * 1.6 + beat * 0.4);
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, glow * 2.2);
    g.addColorStop(0, rgba(lerp(col, WHITE, 0.6), (0.35 + opHeat * 0.4) * alpha));
    g.addColorStop(0.35, rgba(col, (0.14 + opHeat * 0.22) * alpha)); g.addColorStop(1, rgba(col, 0));
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, glow * 2.2, 0, TAU); ctx.fill();
    ctx.beginPath();
    for (let i = 0; i <= 96; i++) { // a wobbling rim, played by the bands like the other scenes
      const a = (i / 96) * TAU, e = bands[Math.floor((i % 48) / 48 * (BANDS - 1))];
      const r = core * (1 + e * 0.35 * (working ? 1 : 0.4) + Math.sin(a * 6 + opWave) * 0.03 * (1 + opHeat * 3));
      const [x, y] = at(a, r);
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    }
    ctx.lineWidth = 1.6; ctx.strokeStyle = rgba(lerp(col, WHITE, 0.4), (0.55 + opHeat * 0.4) * alpha); ctx.stroke();
    // The token mix around the core: answer / reasoning / tool arguments over the last few seconds.
    const mixSum = mix.text + mix.reasoning + mix.tool;
    if (mixSum > 2) {
      let a0 = top0 + opSpin * 0.4;
      for (const k of ['text', 'reasoning', 'tool']) {
        const span = (mix[k] / mixSum) * TAU; if (span < 0.02) continue;
        arc(core * 1.55, a0 + 0.04, a0 + span - 0.04, 3.5, rgba(KIND_COL[k], 0.75 * alpha)); a0 += span;
      }
    }

    // Flashes: a reply starting, a turn finishing, a compaction (that one rushes inward).
    for (const f of opFlashes) {
      const r = f.inward ? R * (1.25 - f.t) : core + f.t * R * 1.1;
      arc(Math.max(1, r), 0, TAU, 2.5 * (1 - f.t) + 0.5, rgba(f.col, 0.6 * (1 - f.t) * alpha));
    }

    // Comets: tokens spiralling out with tails.
    for (const c of comets) {
      const f = c.life / c.max, k = KIND_COL[c.kind] || ACCENT, fade = Math.min(1, f * 6) * (1 - f);
      ctx.lineWidth = 2;
      for (let i = 1; i < c.trail.length; i++) {
        const [a0, d0] = c.trail[i - 1], [a1, d1] = c.trail[i];
        ctx.strokeStyle = rgba(k, (i / c.trail.length) * 0.5 * fade * alpha);
        ctx.beginPath(); ctx.moveTo(...at(a0, R * 1.3 * d0)); ctx.lineTo(...at(a1, R * 1.3 * d1)); ctx.stroke();
      }
      const [hx, hy] = at(c.a, R * 1.3 * c.d); dot(hx, hy, 2, rgba(lerp(k, WHITE, 0.6), 0.9 * fade * alpha));
    }

    // Throughput history: one bar per half second going back a minute, clockwise from the top.
    const hR = R * 0.78, hMax = R * 0.3;
    let peak = 20; for (let i = 0; i < HIST; i++) peak = Math.max(peak, opHist[i]);
    for (let i = 0; i < HIST; i++) {
      const v = opHist[(opHistHead + i) % HIST] / peak; // oldest first
      const a = top0 + (i / HIST) * TAU, len = 1.5 + v * hMax;
      ctx.lineWidth = 2; ctx.strokeStyle = rgba(gradient(i / HIST), (0.12 + v * 0.55) * (0.35 + 0.65 * (i / HIST)) * alpha);
      ctx.beginPath(); ctx.moveTo(...at(a, hR)); ctx.lineTo(...at(a, hR - len)); ctx.stroke();
    }

    // The context window: a track, the used part, and the auto-compact mark.
    const used = ctxShown;
    arc(R, 0, TAU, 6, rgba(ink, 0.07 * alpha));
    if (used > 0.002) {
      const danger = st.compactAt ? Math.max(0, (used - st.compactAt * 0.8) / (st.compactAt * 0.2)) : 0;
      const segs = Math.max(2, Math.ceil(used * 90));
      for (let i = 0; i < segs; i++) { // a gradient along the arc: cyan → purple → pink as it fills
        const a0 = top0 + (i / segs) * used * TAU, a1 = top0 + ((i + 1) / segs) * used * TAU + 0.01;
        const c = gradient(Math.min(1, ((i + 0.5) / segs) * used * 1.25));
        const shimmer = compacting ? 0.5 + 0.5 * Math.sin(time * 10 - i * 0.6) : 1;
        arc(R, a0, a1, 14 + danger * 6, rgba(c, 0.1 * alpha * shimmer));
        arc(R, a0, a1, 5, rgba(c, (0.6 + danger * 0.3 * (0.5 + 0.5 * Math.sin(time * 6))) * alpha * shimmer));
      }
      dot(...at(top0 + used * TAU, R), 3.2, rgba(WHITE, 0.9 * alpha));
    }
    if (st.compactAt) {
      const a = top0 + st.compactAt * TAU;
      ctx.lineWidth = 2; ctx.strokeStyle = rgba(AMBER, 0.7 * alpha);
      ctx.beginPath(); ctx.moveTo(...at(a, R - 11)); ctx.lineTo(...at(a, R + 11)); ctx.stroke();
    }
    // Cache hits: the share of input tokens served from cache, just inside the context ring.
    const cacheFrac = st.usage?.input ? Math.min(1, (st.usage.cached || 0) / st.usage.input) : 0;
    if (cacheFrac > 0) arc(R - 12, top0, top0 + cacheFrac * TAU, 2, rgba(ACCENT2, 0.6 * alpha));

    // The plan: one segment per todo around the ring (done, in progress, still to do).
    const todos = st.todos || [];
    if (todos.length) {
      const seg = TAU / todos.length, rr = R * 1.1;
      todos.forEach((td, i) => {
        const a0 = top0 + i * seg + 0.05, a1 = top0 + (i + 1) * seg - 0.05;
        if (td.status === 'completed') arc(rr, a0, a1, 3, rgba(OK, 0.7 * alpha));
        else if (td.status === 'in_progress') {
          arc(rr, a0, a1, 3, rgba(ACCENT, (0.35 + 0.3 * Math.sin(time * 4)) * alpha));
          const p = (time * 0.6) % 1; arc(rr, a0 + (a1 - a0) * p, a0 + (a1 - a0) * Math.min(1, p + 0.15), 5, rgba(lerp(ACCENT, WHITE, 0.5), 0.9 * alpha));
        } else arc(rr, a0, a1, 2, rgba(ink, 0.14 * alpha));
      });
    }
    // Waiting on you: an amber halo.
    if (st.waiting) arc(R * 1.18, 0, TAU, 3, rgba(AMBER, (0.35 + 0.3 * Math.sin(time * 4)) * alpha));

    // The tool clock: every tool call of the last two minutes as an arc, now at the top, older
    // going anticlockwise, coloured by kind; a running one grows until it finishes.
    const tlR = R * 1.33;
    for (let i = 0; i < 4; i++) { const a = top0 - (i / 4) * TAU; ctx.lineWidth = 1; ctx.strokeStyle = rgba(ink, 0.12 * alpha); ctx.beginPath(); ctx.moveTo(...at(a, tlR - 6)); ctx.lineTo(...at(a, tlR + 6)); ctx.stroke(); }
    timeline.forEach((e, i) => {
      const end = e.t1 ?? time, a1 = top0 - ((time - end) / TIMELINE_SPAN) * TAU, a0 = Math.max(top0 - TAU, top0 - ((time - e.t0) / TIMELINE_SPAN) * TAU);
      const c = e.state === 'error' ? ERR : CAT_COL[e.cat], lane = tlR + ((i % 3) - 1) * 5;
      arc(lane, a0 - 0.006, a1 + 0.006, e.t1 === null ? 4 : 3, rgba(c, (e.t1 === null ? 0.9 : 0.55) * alpha));
      if (e.t1 === null) dot(...at(a1, lane), 3, rgba(lerp(c, WHITE, 0.5), alpha));
    });

    // Changed files: nodes on an outer ring, green bars out for lines added, red in for removed.
    const files = (st.changes || []).slice(0, 18), fR = Math.min(R * 1.72, mh * 0.44, mw * 0.44);
    const fileAt = new Map();
    files.forEach((f, i) => {
      const a = top0 + ((i + 0.5) / files.length) * TAU + 0.3, [x, y] = at(a, fR), fl = fileFlash.get(f.path) || 0;
      fileAt.set(f.path, [a, x, y]);
      const add = Math.log2(1 + (f.added || 0)) * 5, del = Math.log2(1 + (f.removed || 0)) * 5;
      ctx.lineWidth = 3;
      if (add) { ctx.strokeStyle = rgba(OK, 0.65 * alpha); ctx.beginPath(); ctx.moveTo(...at(a, fR + 6)); ctx.lineTo(...at(a, fR + 6 + add)); ctx.stroke(); }
      if (del) { ctx.strokeStyle = rgba(ERR, 0.6 * alpha); ctx.beginPath(); ctx.moveTo(...at(a, fR - 6)); ctx.lineTo(...at(a, fR - 6 - del)); ctx.stroke(); }
      if (fl) dot(x, y, 6 + (1 - fl) * 22, rgba(ACCENT3, 0.35 * fl * alpha));
      dot(x, y, 3.2, rgba(lerp(ACCENT3, WHITE, 0.4 + fl * 0.5), (0.7 + fl * 0.3) * alpha));
      if (files.length <= 10) {
        const name = f.path.split('/').pop(), [lx, ly] = at(a, fR + 14 + add), right = Math.cos(a) >= 0;
        text(name.length > 22 ? name.slice(0, 21) + '…' : name, lx + (right ? 4 : -4), ly, 10, rgba(dark ? [203, 213, 225] : [71, 85, 105], (0.45 + fl * 0.4) * alpha), right ? 'left' : 'right');
      }
    });
    for (const b of beams) { // an edit: a bolt of light from the core to the file
      const p = fileAt.get(b.path); if (!p) continue;
      const [x, y] = [p[1], p[2]], [sx, sy] = at(p[0], core);
      const hx = sx + (x - sx) * Math.min(1, b.t * 1.6), hy = sy + (y - sy) * Math.min(1, b.t * 1.6);
      ctx.lineWidth = 2.5; ctx.strokeStyle = rgba(ACCENT3, 0.7 * (1 - b.t) * alpha); ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(hx, hy); ctx.stroke();
      dot(hx, hy, 3, rgba(WHITE, (1 - b.t) * alpha));
    }

    // Sub-agents and background jobs: moons just outside the ring.
    const moons = [...(st.subagents || []).map((m) => ({ ...m, col: OK })), ...Array.from({ length: st.jobs || 0 }, (_, i) => ({ id: 'job' + i, label: '', col: GREY }))];
    moons.forEach((m, i) => {
      const a = opSpin * 0.9 + (i / moons.length) * TAU, rr = R * 1.22, [x, y] = at(a, rr), p = 0.6 + 0.4 * Math.sin(time * 3 + i);
      dot(x, y, 11, rgba(m.col, 0.18 * p * alpha)); dot(x, y, 3.6, rgba(lerp(m.col, WHITE, 0.4), 0.9 * alpha));
      arc(rr, a - 0.25, a - 0.02, 1.5, rgba(m.col, 0.35 * alpha));
      if (m.label) text(m.label.slice(0, 28), x, y + 16, 10, rgba(lerp(m.col, WHITE, 0.3), 0.6 * alpha));
    });

    // Other running sessions: planets out at the edge of the conversation area.
    const planets = new Map();
    (st.sessions || []).forEach((p, i, all) => {
      const a = -Math.PI * 0.85 + ((i + 0.5) / all.length) * Math.PI * 0.7 + Math.sin(time * 0.2 + i) * 0.04; // across the top
      const x = cx + Math.cos(a) * Math.min(mw * 0.44, R * 2.1), y = cy + Math.sin(a) * Math.min(mh * 0.42, R * 1.6);
      planets.set(p.id, [x, y]);
      const c = p.waiting ? AMBER : ACCENT3, pr = 7 + 2 * Math.sin(time * 2.4 + i);
      dot(x, y, pr * 2.4, rgba(c, 0.16 * alpha)); dot(x, y, pr * 0.6, rgba(lerp(c, WHITE, 0.35), 0.85 * alpha));
      ctx.setLineDash([2, 5]); ctx.lineWidth = 1; ctx.strokeStyle = rgba(c, 0.18 * alpha);
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(cx + (x - cx) * 0.3, cy + (y - cy) * 0.3); ctx.stroke(); ctx.setLineDash([]);
      if (p.title) text(p.title.slice(0, 26), x, y + 20, 10, rgba(lerp(c, WHITE, 0.3), 0.6 * alpha));
    });

    // Tool calls: satellites on tethers, coloured by kind, crackling as they launch.
    for (const t of tools) {
      const r = R * (0.35 + 1.05 * t.r), [x, y] = at(t.angle, r);
      const c = t.state === 'running' ? CAT_COL[t.cat] : { waiting: AMBER, ok: OK, error: ERR, cancelled: GREY }[t.state];
      const fade = t.done >= 0 ? Math.max(0, 1 - Math.max(0, t.done - 0.9) * 2.5) : Math.min(1, t.life * 4);
      const [sx, sy] = at(t.angle, core);
      if (t.life < 0.45) { // launch: a jagged arc, redrawn every frame so it crackles
        ctx.lineWidth = 1.6; ctx.strokeStyle = rgba(lerp(c, WHITE, 0.5), (1 - t.life / 0.45) * 0.9 * alpha);
        ctx.beginPath(); ctx.moveTo(sx, sy);
        for (let k = 1; k < 8; k++) { const u = k / 8, j = (Math.random() - 0.5) * 18; ctx.lineTo(sx + (x - sx) * u - Math.sin(t.angle) * j, sy + (y - sy) * u + Math.cos(t.angle) * j); }
        ctx.lineTo(x, y); ctx.stroke();
      }
      ctx.lineWidth = 1.2; ctx.strokeStyle = rgba(c, 0.35 * fade * alpha);
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(x, y); ctx.stroke();
      for (const p of t.pulses) dot(x + (sx - x) * p, y + (sy - y) * p, 2.6, rgba(lerp(c, WHITE, 0.5), (1 - p) * 0.9 * fade * alpha)); // output flowing back
      const busy = t.state === 'running' || t.state === 'waiting';
      const sz = 6 + (busy ? Math.sin(time * 5 + t.angle) * 1.2 : 0) + (t.done >= 0 && t.done < 0.4 ? (0.4 - t.done) * 30 : 0);
      dot(x, y, sz * 2.4, rgba(c, 0.18 * fade * alpha)); dot(x, y, Math.min(sz, 9) * 0.55, rgba(lerp(c, WHITE, 0.35), 0.95 * fade * alpha));
      if (busy) { ctx.lineWidth = 1.4; ctx.strokeStyle = rgba(c, 0.8 * fade * alpha); ctx.beginPath(); ctx.arc(x, y, 11, time * 4 + t.angle, time * 4 + t.angle + 4.2); ctx.stroke(); }
      const right = Math.cos(t.angle) >= 0;
      text(t.name, x + (right ? 18 : -18), y, 11, rgba(lerp(c, WHITE, 0.35), 0.75 * fade * alpha), right ? 'left' : 'right');
    }

    // The characters themselves.
    const inPt = [left + mw / 2, top + mh - 70];
    for (const gl of glyphs) {
      let x, y, a;
      if (gl.from === 'user') {
        const t = 1 - (1 - gl.t) ** 2, bend = Math.sin(t * Math.PI) * mw * 0.12 * gl.off;
        x = inPt[0] + (cx - inPt[0]) * t + bend; y = inPt[1] + (cy - inPt[1]) * t;
        a = Math.min(1, gl.t * 6) * (1 - gl.t ** 4) * 0.9;
      } else {
        const o = gl.from === 'core' ? [cx, cy] : planets.get(gl.from);
        if (!o) continue;
        const d = gl.d * (gl.from === 'core' ? R * 1.25 : R * 0.45);
        x = o[0] + Math.cos(gl.an) * d; y = o[1] + Math.sin(gl.an) * d;
        const f = gl.life / gl.max; a = Math.min(1, f * 8) * (1 - f) * (gl.kind === 'reasoning' ? 0.55 : 0.85);
      }
      const c = gl.kind === 'user' ? WHITE : KIND_COL[gl.kind];
      text(gl.ch, x, y, gl.size, rgba(gl.kind === 'user' ? c : lerp(c, WHITE, 0.25), a * alpha));
    }

    // The readout: one line in the empty middle of the row under the message box, where messages
    // never go. The most important figures come first; what doesn't fit is left out.
    const slot = document.querySelector('.composer-meta > .spacer')?.getBoundingClientRect();
    if (slot && slot.width > 90) {
      const fmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n)));
      const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
      const base = rgba(dark ? [203, 213, 225] : [71, 85, 105], 0.6 * alpha), dim = rgba(dark ? [148, 163, 184] : [100, 116, 139], 0.5 * alpha);
      const busy = tools.filter((t) => t.done < 0).length, subs = (st.subagents || []).length, chg = st.changes || [];
      const items = [];
      if (st.win) items.push([`ctx ${fmt(st.ctx || 0)}/${fmt(st.win)} ${(ctxShown * 100).toFixed(0)}%${compacting ? ' compacting…' : ''}`, base, `ctx ${(ctxShown * 100).toFixed(0)}%`]);
      items.push([`${opRate < 1 ? 0 : opRate.toFixed(0)} tok/s`, base]);
      if (busy || subs || st.jobs) items.push([[busy && plural(busy, 'tool'), subs && plural(subs, 'agent'), st.jobs && plural(st.jobs, 'job')].filter(Boolean).join(' '), base, busy ? plural(busy, 'tool') : null]);
      if (todos.length) items.push([`plan ${todos.filter((t) => t.status === 'completed').length}/${todos.length}`, dim]);
      if (chg.length) items.push([`+${chg.reduce((n, c) => n + (c.added || 0), 0)} −${chg.reduce((n, c) => n + (c.removed || 0), 0)} in ${plural(chg.length, 'file')}`, dim]);
      if (lastTtft !== null) items.push([`first token ${lastTtft.toFixed(1)}s`, dim]);
      if (st.usage?.input) items.push([`cache ${(cacheFrac * 100).toFixed(0)}%`, dim]);
      if (st.usage) items.push([`${st.usage.requests || 0} req · in ${fmt(st.usage.input || 0)} out ${fmt(st.usage.output || 0)}`, dim]);
      for (const [k, n] of Object.entries(catCounts)) if (n) items.push([`${k} ${n}`, rgba(CAT_COL[k], 0.8 * alpha)]);
      ctx.font = `11px ${MONO}`;
      const sep = ctx.measureText('  ·  ').width, room = slot.width - 24;
      const shown = []; let used = 0;
      for (const [long, c, short] of items) { // a long item that doesn't fit may still fit in its short form
        const extra = shown.length ? sep : 0, str = used + ctx.measureText(long).width + extra <= room ? long : short;
        if (!str || used + ctx.measureText(str).width + extra > room) break;
        shown.push([str, c]); used += ctx.measureText(str).width + extra;
      }
      let x = slot.right - 12 - used; const y = slot.top + slot.height / 2;
      shown.forEach(([str, c], i) => {
        if (i) { text('·', x + sep / 2, y, 11, dim); x += sep; }
        text(str, x, y, 11, c, 'left'); x += ctx.measureText(str).width;
      });
    }
  }

  // ---------------------------------------------------------------- loop
  // Nebula and Hyperspace drain (no new particles or rings) when switched off; Galaxy has nothing
  // to drain, so it fades out over `fadeOut` instead. The canvas's own CSS opacity fades too.
  let fadeOut = 0;
  const FADE = 1.2;

  function frame(now) {
    raf = 0;
    const dt = Math.min(0.05, (now - (last || now)) / 1000) * (reduceMotion.matches ? 0.4 : 1);
    last = now;
    time += dt;
    const on = wanted();
    if (on !== shown) { shown = on; document.body.classList.toggle('viz-bg-on', on); }
    fadeOut = on ? FADE : Math.max(0, fadeOut - dt);
    const working = isWorking();
    const kicked = synth(dt, working);
    // Only the chosen scene advances; the others are cleared when the scene changes.
    if (scene === 'nebula') stepNebula(dt, kicked, on);
    else if (scene === 'galaxy') stepGalaxy(dt);
    else if (scene === 'hyperspace') stepHyperspace(dt, on);
    else if (scene === 'fireworks') stepFireworks(dt, kicked, on);
    else if (scene === 'supernova') stepSupernova(dt, kicked, on);
    else if (scene === 'plasma') stepPlasma(dt, kicked, on);
    else if (scene === 'blackhole') stepBlackHole(dt, kicked);
    else if (scene === 'lightning') stepLightning(dt, kicked, on);
    else if (scene === 'kaleidoscope') stepKaleidoscope(dt);
    else if (scene === 'flowfield') stepFlowField(dt, kicked);
    else if (scene === 'jellyfish') stepJellyfish(dt, kicked);
    else if (scene === 'ferrofluid') stepFerrofluid(dt, kicked);
    else if (scene === 'operator') stepOperator(dt);

    const dark = document.documentElement.dataset.theme !== 'light';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    // Centered on the conversation, not the window: the sidebar and inspector sit to the sides.
    const main = document.querySelector('.main')?.getBoundingClientRect();
    const mw = main?.width || w, mh = main?.height || h;
    const cx = main ? main.left + mw / 2 : w / 2;
    const cy = main ? main.top + mh * 0.45 : h / 2;
    ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
    const alpha = fadeOut / FADE;
    const bg = cssColor(getComputedStyle(document.body).backgroundColor);
    if (scene === 'nebula') drawNebula(cx, cy);
    else if (scene === 'galaxy') drawGalaxy(cx, cy, mw, mh, alpha);
    else if (scene === 'hyperspace') drawHyperspace(cx, cy, mw, mh, 0.45); // Soundwave draws it full-strength; behind text it needs to be quieter
    else if (scene === 'halo') drawHalo(cx, cy, mw, mh, alpha * 0.5); // solid bars: quieter behind text, like Hyperspace
    else if (scene === 'ridgeline') drawRidgeline(main?.left || 0, main?.top || 0, mw, mh, alpha, bg);
    else if (scene === 'aurora') drawAurora(alpha, dark, bg); // the whole window: a sky behind everything
    else if (scene === 'fireworks') drawFireworks(); // the whole window too
    else if (scene === 'synthwave') drawSynthwave(main?.left || 0, main?.top || 0, mw, mh, alpha);
    else if (scene === 'supernova') drawSupernova(cx, cy, mw, mh, alpha);
    else if (scene === 'plasma') drawPlasma(alpha, dark); // the whole window
    else if (scene === 'blackhole') drawBlackHole(main?.left || 0, main?.top || 0, mw, mh, alpha * 0.8, dark);
    else if (scene === 'lightning') drawLightning(main?.left || 0, main?.top || 0, mw, mh, alpha);
    else if (scene === 'kaleidoscope') drawKaleidoscope(cx, cy, mw, mh, alpha * 0.6); // a big bright mandala right behind the text
    else if (scene === 'flowfield') drawFlowField(alpha); // the whole window
    else if (scene === 'jellyfish') drawJellyfish(main?.left || 0, main?.top || 0, mw, mh, alpha * 0.6, dark); // the bells are bright behind text
    else if (scene === 'ferrofluid') drawFerrofluid(cx, cy, mw, mh, alpha * 0.5, dark); // a solid painted sphere: keep it faint behind text
    else drawOperator(cx, cy, mw, mh, alpha * 0.8, dark, main?.left || 0, main?.top || 0);

    const lingering = scene === 'nebula' ? particles.length : scene === 'hyperspace' ? rings.length
      : scene === 'fireworks' ? rockets.length + sparks.length + flashes.length
      : scene === 'lightning' ? bolts.length + boltSparks.length || fadeOut > 0
      : scene === 'operator' ? glyphs.length + comets.length + synapses.length || fadeOut > 0 : fadeOut > 0;
    if (on || lingering) raf = requestAnimationFrame(frame);
    else { last = 0; ctx.clearRect(0, 0, w, h); }
  }

  const wake = () => {
    const lingering = particles.length || rings.length || sparks.length || fadeOut > 0;
    if (!raf && !document.hidden && (wanted() || lingering)) { last = 0; raf = requestAnimationFrame(frame); }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && raf) { cancelAnimationFrame(raf); raf = 0; } else wake();
  });

  return {
    /** Apply the settings: `vizBackground` (when) and `vizScene` (which). */
    configure(cfg = {}) {
      mode = ['always', 'agent'].includes(cfg.vizBackground) ? cfg.vizBackground : 'off';
      const next = SCENES.some(([id]) => id === cfg.vizScene) ? cfg.vizScene : 'nebula';
      if (next !== scene) { scene = next; particles = []; rings = []; rockets = []; sparks = []; flashes = []; bolts = []; boltSparks = []; glyphs = []; tools = []; synapses = []; comets = []; beams = []; opWaves = []; }
      wake();
    },
    /** Call when an agent starts or stops, so 'agent' mode can show or hide it. */
    update: wake,
    /** A key pressed in the message box: characters hit their band, Enter kicks, Backspace thuds. */
    key(k) {
      lastInput = performance.now();
      if (k === 'Enter') { hit(1, 1); kickQueued = true; }
      else if (k === 'Backspace' || k === 'Delete') hit(2, 0.7);
      else if (k.length === 1 || [...k].length === 1) { hit(bandOf(k), 0.75); if (scene === 'operator' && shown) emitTyped(k); }
      else return;
      wake();
    },
    /** Text arriving all at once (a paste, or a chunk of model output): each character hits its
     *  band, quieter the more there are, so a big chunk doesn't saturate everything. */
    text(str, loud = 1) {
      if (!str) return;
      const chars = [...str];
      const step = Math.max(1, Math.floor(chars.length / 24)); // sample long chunks
      const each = loud * Math.min(0.35, 2.5 / chars.length) * step;
      for (let i = 0; i < chars.length; i += step) hit(bandOf(chars[i]), each);
      wake();
    },
    /** A tool call starting: a kick. */
    kick() { kickQueued = true; wake(); },
    /** Every agent event, raw, for the Operator scene; `current` is the open session's id. */
    agent(ev, current) {
      if (ev.type === 'assistant:delta' && ev.tools) for (const t of Object.values(ev.tools)) if (t?.id && t.name) toolNames.set(t.id, t.name);
      if (toolNames.size > 400) toolNames.delete(toolNames.keys().next().value);
      if (scene !== 'operator' || mode === 'off') return; // even before the first frame: a run's first events matter
      opEvent(ev, current);
    },
  };
}
