'use strict';
// The parts of the built-in browser that don't need Electron: which URLs it may open, turning the
// page's accessibility tree into text with element refs, and parsing key names for key events.

/** A URL the agent may open, or an Error saying why not. Bare hosts get https:// (http:// for localhost). */
function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) return new Error('No URL given.');
  if (s === 'about:blank') return s;
  if (!/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s)) { // "localhost:3000" is a host and port, not a scheme
    const local = /^(localhost|127\.0\.0\.1|\[::1\]|[\w-]+\.localhost|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(s);
    s = (local ? 'http://' : 'https://') + s;
  }
  let u;
  try { u = new URL(s); } catch { return new Error(`Not a valid URL: ${input}`); }
  if (!/^https?:$/.test(u.protocol)) return new Error(`The browser only opens http and https pages (not ${u.protocol}).`);
  return u.href;
}

/** "https://a.example.com/x" -> "https://a.example.com" (what site approvals are keyed by). */
function originOf(url) {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; }
}

const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'listbox', 'treeitem', 'textField', 'TextField',
  'PopUpButton', 'ComboBoxMenuButton', 'ComboBoxSelect', 'ToggleButton', 'DisclosureTriangle', 'ListBoxOption',
]);
// Wrappers that add nothing on their own: their children are shown in their place.
const FLATTEN = new Set([
  'generic', 'none', 'presentation', 'paragraph', 'group', 'Section', 'LineBreak', 'InlineTextBox', 'div',
  'LayoutTable', 'LayoutTableRow', 'LayoutTableCell', 'Pre', 'Abbr', 'Ruby', 'time', 'emphasis', 'strong',
  'subscript', 'superscript', 'mark', 'code', 'deletion', 'insertion', 'blockquote', 'figure', 'Figcaption',
  'DescriptionList', 'DescriptionListTerm', 'DescriptionListDetail', 'term', 'definition', 'caption', 'label',
  'LabelText', 'legend', 'IframePresentational', 'sectionheader', 'sectionfooter',
]);
const SHOWN_PROPS = ['checked', 'pressed', 'selected', 'expanded', 'disabled', 'required', 'invalid', 'focused', 'level', 'readonly'];

const clean = (s, n = 300) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const quote = (s) => JSON.stringify(s);

/**
 * Text form of a CDP Accessibility.getFullAXTree result.
 * @param nodes   the `nodes` array
 * @param refFor  (backendDOMNodeId) => 'ref_N'  (keeps refs stable across reads)
 * @param o.interactive  only list elements you can act on, flat
 * @param o.maxChars
 * @returns {{ text, count, truncated }}
 */
function formatAXTree(nodes, refFor, { interactive = false, maxChars = 30000 } = {}) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId) || nodes[0];
  const lines = [];
  let size = 0, truncated = false, count = 0;
  const push = (line) => {
    if (truncated) return;
    if (size + line.length + 1 > maxChars) { truncated = true; return; }
    lines.push(line);
    size += line.length + 1;
  };
  const walk = (n, depth, parentName) => {
    if (!n || truncated) return;
    const role = n.role?.value || '';
    const name = clean(n.name?.value);
    const kids = (n.childIds || []).map((id) => byId.get(id)).filter(Boolean);
    if (role === 'StaticText') {
      if (!interactive && name && name !== parentName) push(`${'  '.repeat(depth)}text ${quote(name)}`);
      return;
    }
    const skip = n.ignored || role === 'RootWebArea' || role === 'WebArea' || (FLATTEN.has(role) && !(name && role === 'group'));
    if (skip || (interactive && !INTERACTIVE.has(role))) {
      for (const k of kids) walk(k, depth, skip ? parentName : name);
      return;
    }
    const props = [];
    for (const p of n.properties || []) {
      if (!SHOWN_PROPS.includes(p.name)) continue;
      const v = p.value?.value;
      if (v === false || v === 'false' || v == null) continue;
      props.push(v === true || v === 'true' ? p.name : `${p.name}=${v}`);
    }
    const value = n.value?.value != null && String(n.value.value) !== '' ? clean(n.value.value, 200) : null;
    const ref = n.backendDOMNodeId != null ? refFor(n.backendDOMNodeId) : null;
    count++;
    push(`${interactive ? '' : '  '.repeat(depth)}${role}${name ? ' ' + quote(name) : ''}${value != null ? ` value=${quote(value)}` : ''}${props.length ? ' ' + props.join(' ') : ''}${ref ? ` [${ref}]` : ''}`);
    // A link's or button's own text is already its name.
    const childNameSame = kids.length && kids.every((k) => k.role?.value === 'StaticText' || k.role?.value === 'InlineTextBox');
    if (childNameSame && name) return;
    for (const k of kids) walk(k, depth + 1, name);
  };
  walk(root, 0, '');
  return { text: lines.join('\n'), count, truncated };
}

// ------------------------------------------------------------------ keys

const NAMED = {
  enter: ['Enter', 'Enter', 13, '\r'], return: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
  space: [' ', 'Space', 32, ' '], arrowup: ['ArrowUp', 'ArrowUp', 38], up: ['ArrowUp', 'ArrowUp', 38],
  arrowdown: ['ArrowDown', 'ArrowDown', 40], down: ['ArrowDown', 'ArrowDown', 40], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], left: ['ArrowLeft', 'ArrowLeft', 37],
  arrowright: ['ArrowRight', 'ArrowRight', 39], right: ['ArrowRight', 'ArrowRight', 39], home: ['Home', 'Home', 36], end: ['End', 'End', 35],
  pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
};
for (let i = 1; i <= 12; i++) NAMED['f' + i] = ['F' + i, 'F' + i, 111 + i];
const MODS = { alt: 1, option: 1, opt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, super: 4, win: 4, shift: 8 };
// Editing shortcuts are handled by the app menu, not the page, so send them as editor commands.
const COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' };

/**
 * "cmd+a" / "Enter" / "shift+Tab" -> { key, code, keyCode, text, modifiers, commands }.
 * `platform` decides whether cmd or ctrl is the shortcut key for editor commands.
 */
function parseKey(combo, platform = process.platform) {
  const parts = String(combo).split('+').map((p) => p.trim()).filter(Boolean);
  if (String(combo).endsWith('++')) parts.push('+');
  if (!parts.length) throw new Error(`Empty key: "${combo}"`);
  let modifiers = 0;
  for (const p of parts.slice(0, -1)) {
    const m = MODS[p.toLowerCase()];
    if (!m) throw new Error(`Unknown modifier "${p}" in "${combo}". Use cmd, ctrl, alt or shift.`);
    modifiers |= m;
  }
  const last = parts.at(-1);
  let key, code, keyCode, text;
  const named = NAMED[last.toLowerCase()];
  if (named) [key, code, keyCode, text] = named;
  else if (last.length === 1) {
    const ch = last;
    const upper = ch.toUpperCase();
    key = modifiers & 8 ? upper : ch;
    if (/[a-z]/i.test(ch)) { code = 'Key' + upper; keyCode = upper.charCodeAt(0); }
    else if (/\d/.test(ch)) { code = 'Digit' + ch; keyCode = ch.charCodeAt(0); }
    else keyCode = 0;
    text = key;
  } else throw new Error(`Unknown key "${last}". Use a single character or a name like Enter, Tab, Escape, ArrowDown, PageDown, F5.`);
  if (modifiers & (1 | 2 | 4)) text = undefined; // shortcuts type nothing
  const commands = [];
  const shortcut = platform === 'darwin' ? 4 : 2;
  if ((modifiers & ~8) === shortcut && COMMANDS[last.toLowerCase()]) commands.push(modifiers & 8 && last.toLowerCase() === 'z' ? 'redo' : COMMANDS[last.toLowerCase()]);
  return { key, code, keyCode, text, modifiers, commands };
}

/** Viewport presets for browser_resize. */
const PRESETS = { mobile: { width: 375, height: 812, mobile: true }, tablet: { width: 768, height: 1024, mobile: true }, desktop: null };

module.exports = { normalizeUrl, originOf, formatAXTree, parseKey, PRESETS, INTERACTIVE };
