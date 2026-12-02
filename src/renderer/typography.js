// Typography settings: the interface font, the font of the agent's replies, and how wide the
// conversation column is. Pure helpers plus one function that applies them to the page.

const SYSTEM = '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif';

/** Built-in choices. Any other value is the name of a font installed on this computer. */
export const FONTS = [
  { id: 'system', name: 'System', stack: SYSTEM },
  { id: 'serif', name: 'Serif', stack: 'ui-serif, "New York", "Iowan Old Style", Charter, Georgia, "Times New Roman", serif' },
  { id: 'rounded', name: 'Rounded', stack: `ui-rounded, "SF Pro Rounded", "Nunito", ${SYSTEM}` },
  { id: 'humanist', name: 'Humanist', stack: `"Avenir Next", Avenir, "Segoe UI Variable", Optima, ${SYSTEM}` },
  { id: 'mono', name: 'Monospace', stack: '"SF Mono", ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace' },
];

export const WIDTH = { min: 560, max: 1400, step: 20, default: 736 };

/** The CSS font-family for a setting: a built-in id, or an installed font's name (falls back to the system font). */
export function fontStack(value) {
  const v = String(value ?? '').trim();
  if (!v) return SYSTEM;
  const preset = FONTS.find((f) => f.id === v);
  if (preset) return preset.stack;
  // A name typed by the user: keep it to characters a font name has, so it can't break out of the declaration.
  const name = v.replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 80);
  return name ? `"${name}", ${SYSTEM}` : SYSTEM;
}

/** The conversation column's width in px, kept within sensible limits. */
export function transcriptWidth(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return WIDTH.default;
  return Math.max(WIDTH.min, Math.min(WIDTH.max, n));
}

/** CSS variables for a config: { uiFont, responseFont ('' = same as the interface), transcriptWidth }. */
export function typographyVars(cfg = {}) {
  const ui = fontStack(cfg.uiFont);
  return { '--font': ui, '--font-response': cfg.responseFont ? fontStack(cfg.responseFont) : ui, '--col': transcriptWidth(cfg.transcriptWidth) + 'px' };
}

export function applyTypography(cfg, root = document.documentElement) {
  for (const [k, v] of Object.entries(typographyVars(cfg))) root.style.setProperty(k, v);
}
