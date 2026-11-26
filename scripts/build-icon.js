#!/usr/bin/env node
'use strict';
// Renders the app icon to assets/icon.png, which electron-builder turns into the app's icon.icns.
//
// Current macOS draws app icons full-bleed: it rounds a solid 1024×1024 square itself. An icon that
// brings its own rounded frame and transparent margin is treated as a legacy icon and shrunk onto a
// grey tile. So the source is assets/icon-macos.svg: icon.svg's glyphs on a background that fills
// the whole square, rendered edge to edge. (Without it, icon.svg is placed on the legacy 824 px grid.)
// Needs rsvg-convert and ImageMagick (brew install librsvg imagemagick); without them an existing
// assets/icon.png is used as is.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const fullBleed = path.join(root, 'assets', 'icon-macos.svg');
const legacy = path.join(root, 'icon.svg');
const svg = fs.existsSync(fullBleed) ? fullBleed : legacy;
const out = path.join(root, 'assets', 'icon.png');
// Running from source (npm start), the app sets its Dock icon itself, and macOS doesn't round icons
// set that way, so this copy comes pre-shaped: rounded corners on the standard 824 px Dock grid.
const dock = path.join(root, 'assets', 'icon-dock.png');
const force = process.argv.includes('--force');

const has = (bin) => { try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; } };

if (!fs.existsSync(svg)) {
  if (!fs.existsSync(out)) { console.error('No assets/icon-macos.svg, icon.svg or assets/icon.png: the app would have no icon.'); process.exit(1); }
  process.exit(0);
}
if (svg === fullBleed && fs.existsSync(legacy) && fs.statSync(legacy).mtimeMs > fs.statSync(fullBleed).mtimeMs) {
  console.warn('  ! icon.svg is newer than assets/icon-macos.svg: copy any glyph changes into icon-macos.svg (the app icon is rendered from it).');
}
if (!force && fs.existsSync(out) && fs.existsSync(dock) && fs.statSync(out).mtimeMs >= fs.statSync(svg).mtimeMs && fs.statSync(out).mtimeMs >= fs.statSync(__filename).mtimeMs) {
  console.log('  • app icon is up to date (assets/icon.png)');
  process.exit(0);
}
const magick = has('magick') ? 'magick' : null;
if (!has('rsvg-convert') || !magick) {
  const msg = 'Rendering icon.svg needs rsvg-convert and ImageMagick: brew install librsvg imagemagick';
  if (fs.existsSync(out)) { console.warn(`  ! ${msg}. Using the existing assets/icon.png, which is older than icon.svg.`); process.exit(0); }
  console.error(msg); process.exit(1);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-icon-'));
try {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (svg === fullBleed) {
    execFileSync('rsvg-convert', ['-w', '1024', '-h', '1024', svg, '-o', out]);
    console.log('  • rendered assets/icon-macos.svg → assets/icon.png (1024×1024, full-bleed)');
    // Apple's app icon shape: 824 px wide with ~185 px corners, plus the soft shadow the Dock expects.
    const shaped = path.join(tmp, 'shaped.png');
    execFileSync(magick, [out, '-alpha', 'set', '-resize', '824x824',
      '(', '-size', '824x824', 'xc:none', '-fill', 'white', '-draw', 'roundrectangle 0,0,823,823,185,185', ')',
      '-compose', 'DstIn', '-composite', shaped]);
    execFileSync(magick, ['-size', '1024x1024', 'xc:none',
      '(', shaped, '-background', 'black', '-shadow', '28x12+0+10', ')', '-gravity', 'center', '-compose', 'over', '-composite',
      shaped, '-gravity', 'center', '-compose', 'over', '-composite', dock]);
    console.log('  • made assets/icon-dock.png (rounded, for the Dock when running from source)');
  } else {
    const art = path.join(tmp, 'art.png');
    execFileSync('rsvg-convert', ['-w', '824', '-h', '824', '--keep-aspect-ratio', svg, '-o', art]);
    execFileSync(magick, ['-size', '1024x1024', 'xc:none', art, '-gravity', 'center', '-composite', out]);
    console.log('  • rendered icon.svg → assets/icon.png (1024×1024, legacy 824 px grid)');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
