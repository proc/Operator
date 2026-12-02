#!/usr/bin/env node
'use strict';
// Builds the app's logo and icons from operator-logo.svg (the artwork, as exported from Illustrator):
//
//   src/renderer/logo.svg   the logo the app and the web sign-in page draw: the artwork cropped to a
//                           square, its text turned into outlines, the embedded font and metadata removed
//   src/renderer/icon.png   256 px rounded icon: favicon, and the window icon on Windows and Linux
//   assets/icon.png         1024 px full-bleed square (the source of the two below)
//   assets/icon.icns        macOS app and DMG icon
//   assets/icon.ico         Windows app and installer icon (rounded, 16–256 px)
//   assets/icon-dock.png    rounded, on the 824 px grid with a shadow: the Dock icon when running from source
//
// Current macOS draws app icons full-bleed: it rounds a solid 1024×1024 square itself, and shrinks an
// icon that brings its own rounded frame and margin onto a grey tile. So the .icns is the artwork on a
// background that fills the whole square. Windows and browsers don't shape icons, so those are rounded here.
//
// Needs rsvg-convert and ImageMagick (brew install librsvg imagemagick), and iconutil (macOS) for the
// .icns. Without them the existing files are used as they are. `npm run icon` rebuilds everything.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const src = path.join(root, 'operator-logo.svg');
const out = {
  logo: path.join(root, 'src', 'renderer', 'logo.svg'),
  favicon: path.join(root, 'src', 'renderer', 'icon.png'),
  png: path.join(root, 'assets', 'icon.png'),
  icns: path.join(root, 'assets', 'icon.icns'),
  ico: path.join(root, 'assets', 'icon.ico'),
  dock: path.join(root, 'assets', 'icon-dock.png'),
};
const BACKGROUND = ['#ffffff', '#e9e4f5']; // top, bottom of the icon's background
const ART_SHARE = 0.84;                    // how much of the icon's width the artwork takes
// Text to leave out. The artwork has a stray ">_" set on a path right on top of the "</>" drawn on the
// laptop's screen, which garbles it. Empty this list to draw the file exactly as it is.
const OMIT_TEXT = ['>_'];
const force = process.argv.includes('--force');
const rel = (p) => path.relative(root, p);
const has = (bin) => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };

const outputs = Object.values(out);
const missing = outputs.filter((p) => !fs.existsSync(p));
if (!fs.existsSync(src)) {
  if (missing.length) { console.error(`No operator-logo.svg, and ${missing.map(rel).join(', ')} missing: the app would have no icon.`); process.exit(1); }
  process.exit(0);
}
const newest = Math.max(fs.statSync(src).mtimeMs, fs.statSync(__filename).mtimeMs);
if (!force && !missing.length && outputs.every((p) => fs.statSync(p).mtimeMs >= newest)) {
  console.log('  • logo and app icons are up to date');
  process.exit(0);
}
const needs = ['rsvg-convert', 'magick'].filter((b) => !has(b));
if (needs.length) {
  const msg = 'Building the icons from operator-logo.svg needs rsvg-convert and ImageMagick: brew install librsvg imagemagick';
  if (!missing.length) { console.warn(`  ! ${msg}. Using the existing icons, which are older than operator-logo.svg.`); process.exit(0); }
  console.error(msg); process.exit(1);
}

// ---- operator-logo.svg → a clean, self-contained SVG ----

const n = (v) => +v.toFixed(3);
const unent = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#x([0-9a-f]+);/gi, (_, x) => String.fromCodePoint(parseInt(x, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&');
const attr = (tag, name) => (tag.match(new RegExp(`\\s${name}="([^"]*)"`)) || [])[1];

// The artwork's text uses an SVG font embedded in the file. Browsers and librsvg ignore SVG fonts and
// would draw the text in some other typeface, so each character becomes its glyph's outline instead.
function outlineText(svg) {
  const glyphs = new Map();
  for (const [tag] of svg.matchAll(/<glyph\s[^>]*>/g)) {
    const ch = unent(attr(tag, 'unicode') || '');
    if ([...ch].length === 1 && !glyphs.has(ch)) glyphs.set(ch, { d: attr(tag, 'd') || '', adv: Number(attr(tag, 'horiz-adv-x')) });
  }
  const fontTag = (svg.match(/<font\s[^>]*>/) || [''])[0];
  const defAdv = Number(attr(fontTag, 'horiz-adv-x')) || 1000;
  const em = Number(attr((svg.match(/<font-face\s[^>]*>/) || [''])[0], 'units-per-em')) || 1000;
  const css = {};
  for (const [, cls, body] of svg.matchAll(/\.([\w-]+)\s*\{([^}]*)\}/g)) css[cls] = body;
  const styleOf = (tags) => {
    let fill = null, size = null;
    for (const tag of tags) {
      const decl = (attr(tag, 'class') || '').split(/\s+/).map((c) => css[c] || '').join(';') + ';' + (attr(tag, 'style') || '');
      fill = (decl.match(/fill:\s*([^;]+)/g) || []).map((m) => m.replace(/fill:\s*/, '').trim()).pop() || fill;
      size = (decl.match(/font-size:\s*([\d.]+)/g) || []).map((m) => parseFloat(m.replace(/font-size:\s*/, ''))).pop() || size;
    }
    return { fill, size };
  };
  // "M x,y c dx1 dy1 dx2 dy2 dx dy" (one cubic curve): returns a function from distance along it to point and angle.
  const curve = (d) => {
    const m = d && d.match(/^\s*M\s*(-?[\d.]+)[\s,]*(-?[\d.]+)\s*([cC])([^a-zA-Z]+)$/);
    const nums = m ? (m[4].match(/-?\d*\.?\d+(?:e-?\d+)?/g) || []).map(Number) : [];
    if (!m || nums.length !== 6) return null;
    const p0 = [Number(m[1]), Number(m[2])];
    const [p1, p2, p3] = [0, 2, 4].map((i) => (m[3] === 'c' ? [p0[0] + nums[i], p0[1] + nums[i + 1]] : [nums[i], nums[i + 1]]));
    const at = (t) => [0, 1].map((k) => (1 - t) ** 3 * p0[k] + 3 * (1 - t) ** 2 * t * p1[k] + 3 * (1 - t) * t * t * p2[k] + t ** 3 * p3[k]);
    const steps = 400, pts = [at(0)], len = [0];
    for (let i = 1; i <= steps; i++) { pts.push(at(i / steps)); len.push(len[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1])); }
    return (s) => {
      let i = len.findIndex((l) => l >= s);
      if (i < 1) i = s <= 0 ? 1 : steps;
      const f = Math.min(1, Math.max(0, (s - len[i - 1]) / (len[i] - len[i - 1] || 1)));
      const a = pts[i - 1], b = pts[i];
      return { x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f, deg: Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI };
    };
  };
  let left = 0;
  const omitted = [];
  svg = svg.replace(/<text\b[^>]*>[\s\S]*?<\/text>/g, (el) => {
    const tags = el.match(/<(?:text|textPath|tspan)\b[^>]*>/g);
    const chars = [...unent(el.replace(/<[^>]*>/g, '')).replace(/\s+/g, '')];
    if (OMIT_TEXT.includes(chars.join(''))) { omitted.push(chars.join('')); return ''; }
    const { fill, size } = styleOf(tags);
    const pathTag = tags.find((t) => t.startsWith('<textPath'));
    const along = pathTag && curve(attr((svg.match(new RegExp(`<path[^>]*\\sid="${(attr(pathTag, 'xlink:href') || attr(pathTag, 'href') || '').slice(1)}"[^>]*>`)) || [''])[0], 'd'));
    if (!size || !chars.every((c) => glyphs.has(c)) || (pathTag && !along)) { left++; return el; }
    const k = size / em;
    const base = attr(tags[0], 'transform') || '';
    let pen = 0;
    const parts = chars.map((c) => {
      const g = glyphs.get(c), adv = (g.adv || defAdv) * k;
      let place;
      if (along) { // on a path, each glyph sits at the middle of its advance, turned to the curve
        const p = along(pen + adv / 2);
        place = `translate(${n(p.x)} ${n(p.y)}) rotate(${n(p.deg)}) translate(${n(-adv / 2)} 0)`;
      } else place = `${base} translate(${n(pen)} 0)`.trim();
      pen += adv;
      return `<path transform="${place} scale(${+k.toFixed(6)} ${+(-k).toFixed(6)})" d="${g.d}"/>`;
    });
    return `<g${fill ? ` fill="${fill}"` : ''}>${parts.join('')}</g>`;
  });
  if (omitted.length) console.log(`  • left out text ${omitted.map((t) => JSON.stringify(t)).join(', ')} (OMIT_TEXT in scripts/build-icon.js)`);
  if (left) console.warn(`  ! ${left} text element(s) in operator-logo.svg could not be outlined (no embedded glyphs, or text on a path that is not a single curve): convert text to outlines in the editor.`);
  return svg;
}

function clean(svg) {
  svg = outlineText(svg);
  return svg
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<metadata[\s\S]*?<\/metadata>/g, '')
    .replace(/<font\b[\s\S]*?<\/font>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/\s(?:x|y|version|id|xml:space|xmlns:xlink|style)="[^"]*"(?=[^<>]*>)/g, (m, off, s) => (s.lastIndexOf('<svg', off) > s.lastIndexOf('>', off) ? '' : m))
    .replace(/\s*font-(?:family|size):[^;}]*;?/g, '')
    .replace(/\n\s*/g, '\n').replace(/\n{2,}/g, '\n').trim();
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-icon-'));
const run = (bin, args) => execFileSync(bin, args, { stdio: ['ignore', 'pipe', 'inherit'] }).toString();
try {
  const cleaned = clean(fs.readFileSync(src, 'utf8'));
  const page = (attr(cleaned.match(/<svg\b[^>]*>/)[0], 'viewBox') || '').split(/[\s,]+/).map(Number);
  if (page.length !== 4 || page.some(Number.isNaN)) throw new Error('operator-logo.svg has no viewBox');

  // The artwork sits somewhere on a page-sized artboard: find where the ink is and crop to a square around it.
  const pagePng = path.join(tmp, 'page.png');
  const pageSvg = path.join(tmp, 'page.svg');
  fs.writeFileSync(pageSvg, cleaned);
  const scale = 2000 / Math.max(page[2], page[3]);
  run('rsvg-convert', ['-z', String(scale), pageSvg, '-o', pagePng]);
  const [w, h, x, y] = run('magick', [pagePng, '-trim', '-format', '%w %h %X %Y', 'info:']).trim().split(/\s+/).map((v) => parseFloat(v) / scale);
  const side = Math.max(w, h) * 1.02;
  const box = [page[0] + x + w / 2 - side / 2, page[1] + y + h / 2 - side / 2, side, side].map(n);
  const inner = cleaned.replace(/^[\s\S]*?<svg\b[^>]*>/, '').replace(/<\/svg>\s*$/, '').trim();
  fs.mkdirSync(path.dirname(out.logo), { recursive: true });
  fs.writeFileSync(out.logo, `<!-- Operator's logo. Generated from operator-logo.svg by scripts/build-icon.js (npm run icon): edit that file, not this one. -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.join(' ')}">\n${inner}\n</svg>\n`);
  console.log(`  • operator-logo.svg → ${rel(out.logo)} (${Math.round(fs.statSync(out.logo).size / 1024)} KB)`);

  // The icon: the artwork on a background that fills the square.
  const art = 1024 * ART_SHARE, pad = (1024 - art) / 2;
  const iconSvg = path.join(tmp, 'icon.svg');
  fs.writeFileSync(iconSvg, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
<defs><linearGradient id="operator-icon-bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${BACKGROUND[0]}"/><stop offset="1" stop-color="${BACKGROUND[1]}"/></linearGradient></defs>
<rect width="1024" height="1024" fill="url(#operator-icon-bg)"/>
<svg x="${n(pad)}" y="${n(pad)}" width="${n(art)}" height="${n(art)}" viewBox="${box.join(' ')}">
${inner}
</svg>
</svg>`);
  fs.mkdirSync(path.dirname(out.png), { recursive: true });
  run('rsvg-convert', ['-w', '1024', '-h', '1024', iconSvg, '-o', out.png]);
  console.log(`  • ${rel(out.png)} (1024×1024, full-bleed)`);

  // Rounded to the edge, for places that don't shape icons themselves.
  const round = path.join(tmp, 'round.png');
  run('magick', [out.png, '-alpha', 'set',
    '(', '-size', '1024x1024', 'xc:none', '-fill', 'white', '-draw', 'roundrectangle 0,0,1023,1023,230,230', ')',
    '-compose', 'DstIn', '-composite', round]);
  run('magick', [round, '-resize', '256x256', out.favicon]);
  run('magick', [round, '-define', 'icon:auto-resize=256,128,64,48,32,24,16', out.ico]);
  console.log(`  • ${rel(out.favicon)} (256×256, rounded) and ${rel(out.ico)} (16–256 px)`);

  // Apple's app icon shape: 824 px wide with ~185 px corners, plus the soft shadow the Dock expects.
  // macOS doesn't shape an icon the app sets on the Dock itself, which is what happens running from source.
  const shaped = path.join(tmp, 'shaped.png');
  run('magick', [out.png, '-alpha', 'set', '-resize', '824x824',
    '(', '-size', '824x824', 'xc:none', '-fill', 'white', '-draw', 'roundrectangle 0,0,823,823,185,185', ')',
    '-compose', 'DstIn', '-composite', shaped]);
  run('magick', ['-size', '1024x1024', 'xc:none',
    '(', shaped, '-background', 'black', '-shadow', '28x12+0+10', ')', '-gravity', 'center', '-compose', 'over', '-composite',
    shaped, '-gravity', 'center', '-compose', 'over', '-composite', out.dock]);
  console.log(`  • ${rel(out.dock)} (rounded, for the Dock when running from source)`);

  if (has('iconutil')) {
    const set = path.join(tmp, 'icon.iconset');
    fs.mkdirSync(set);
    for (const size of [16, 32, 128, 256, 512]) {
      run('magick', [out.png, '-resize', `${size}x${size}`, path.join(set, `icon_${size}x${size}.png`)]);
      run('magick', [out.png, '-resize', `${size * 2}x${size * 2}`, path.join(set, `icon_${size}x${size}@2x.png`)]);
    }
    run('iconutil', ['-c', 'icns', set, '-o', out.icns]);
    console.log(`  • ${rel(out.icns)} (16–1024 px)`);
  } else if (fs.existsSync(out.icns)) {
    console.warn(`  ! iconutil (macOS) not found: ${rel(out.icns)} was not rebuilt.`);
    fs.utimesSync(out.icns, new Date(), new Date());
  } else {
    console.warn(`  ! iconutil (macOS) not found: no ${rel(out.icns)}. Build it on a Mac before packaging for macOS.`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
