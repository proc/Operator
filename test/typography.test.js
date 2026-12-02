'use strict';
// Appearance settings: interface font, response font and transcript width.
const test = require('node:test');
const assert = require('node:assert');
const { DEFAULT_CONFIG } = require('../src/main/store');

let m;
test.before(async () => { m = await import('../src/renderer/typography.js'); });

test('a font setting is a built-in choice or an installed font name', () => {
  assert.match(m.fontStack('system'), /^-apple-system/);
  assert.match(m.fontStack('serif'), /^ui-serif/);
  assert.match(m.fontStack('mono'), /monospace$/);
  assert.equal(m.fontStack(''), m.fontStack('system'));
  assert.equal(m.fontStack(undefined), m.fontStack('system'));
  // An installed font by name, with the system font behind it in case it's missing.
  assert.equal(m.fontStack('Georgia'), `"Georgia", ${m.fontStack('system')}`);
  assert.ok(m.fontStack('  IBM Plex Sans ').startsWith('"IBM Plex Sans", '));
});

test('a typed font name cannot break out of the CSS declaration', () => {
  const s = m.fontStack('Evil"; } body { display: none } x {');
  assert.ok(!/[;{}]/.test(s));
  assert.equal((s.match(/"/g) || []).length % 2, 0);
  assert.equal(m.fontStack('";{}'), m.fontStack('system'));
});

test('transcript width is clamped and falls back to the default', () => {
  assert.equal(m.transcriptWidth(900), 900);
  assert.equal(m.transcriptWidth('1000'), 1000);
  assert.equal(m.transcriptWidth(100), m.WIDTH.min);
  assert.equal(m.transcriptWidth(99999), m.WIDTH.max);
  for (const bad of [undefined, null, '', 'wide', NaN, 0, -5]) assert.equal(m.transcriptWidth(bad), m.WIDTH.default);
});

test('the response font follows the interface font unless set', () => {
  const same = m.typographyVars({ uiFont: 'rounded' });
  assert.equal(same['--font-response'], same['--font']);
  const split = m.typographyVars({ uiFont: 'system', responseFont: 'serif', transcriptWidth: 880 });
  assert.match(split['--font'], /^-apple-system/);
  assert.match(split['--font-response'], /^ui-serif/);
  assert.equal(split['--col'], '880px');
});

test('applying sets the CSS variables, and the defaults match the stylesheet', () => {
  const set = {};
  m.applyTypography(DEFAULT_CONFIG, { style: { setProperty: (k, v) => { set[k] = v; } } });
  assert.deepEqual(Object.keys(set).sort(), ['--col', '--font', '--font-response']);
  assert.equal(set['--col'], '736px');
  const css = require('fs').readFileSync(require('path').join(__dirname, '../src/renderer/styles.css'), 'utf8');
  assert.ok(css.includes(`--font: ${set['--font']};`), 'default interface font is the stylesheet one');
  assert.ok(css.includes('--col: 736px'));
});
