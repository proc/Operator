'use strict';
// Self-healing tool calls: repair what models commonly get wrong before a call
// is executed, so a fixable mistake costs nothing instead of a round trip.
//
//  - repairJson:      malformed argument JSON (fences, trailing commas, quotes,
//                     Python literals, raw newlines, missing closing brackets)
//  - resolveToolName: wrong/aliased/doubled tool names ("Read", "functions.bash")
//  - coerceArgs:      aliased keys (file_path → path) and wrong types ("true" → true)
//  - validateArgs:    missing required args → a precise error with the signature
//  - extractTextToolCalls: tool calls written into the message text instead of
//                     native tool_calls (Hermes/Qwen/Llama/Mistral formats)

// ---------------------------------------------------------------- JSON

/**
 * Parse possibly-malformed JSON. Returns { value, fixes: string[], closed: boolean }
 * where `closed` means missing closing quotes/brackets were added (likely truncation).
 * Throws if nothing sensible can be recovered.
 */
function repairJson(raw) {
  if (raw == null || raw === '') return { value: {}, fixes: [], closed: false };
  if (typeof raw === 'object') return { value: raw, fixes: [], closed: false };
  const src = String(raw);
  try { return unwrapString(JSON.parse(src), []); } catch {}

  const fixes = [];
  let s = src.trim();
  const fence = s.match(/^```[a-z]*\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (fence) { s = fence[1].trim(); fixes.push('removed code fence'); }
  const start = s.search(/[{[]/);
  if (start > 0) { s = s.slice(start); fixes.push('removed text before JSON'); }
  if (start === -1) throw new Error('no JSON object found');
  try { return unwrapString(JSON.parse(s), fixes); } catch {}

  const r = tolerantRewrite(s);
  fixes.push(...r.fixes);
  try { return { ...unwrapString(JSON.parse(r.text), fixes), closed: r.closed }; } catch (e) {
    throw new Error(`could not repair JSON (${e.message})`);
  }
}

/** Arguments that were double-encoded as a JSON string. */
function unwrapString(v, fixes) {
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('{')) { try { const inner = repairJson(t); return { value: inner.value, fixes: [...fixes, 'decoded double-encoded JSON', ...inner.fixes], closed: inner.closed }; } catch {} }
  }
  return { value: v, fixes, closed: false };
}

/**
 * Single pass over the text that tracks string state and fixes: single-quoted
 * strings, raw control characters inside strings, unquoted keys, Python
 * literals, trailing commas, stray text after the top-level value, and
 * unclosed strings/brackets at the end.
 */
function tolerantRewrite(s) {
  const fixes = new Set();
  let out = '';
  const stack = [];
  let i = 0;
  let inStr = false, quote = '"';
  let done = false;
  while (i < s.length && !done) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') {
        const nx = s[i + 1];
        if (nx === undefined) { i++; continue; }
        if (quote === "'" && nx === "'") { out += "'"; i += 2; continue; }
        if (!'"\\/bfnrtu'.includes(nx)) { out += '\\\\'; i++; fixes.add('escaped stray backslash'); continue; }
        out += c + nx; i += 2; continue;
      }
      if (c === quote) { out += '"'; inStr = false; i++; continue; }
      if (c === '"') { out += '\\"'; i++; continue; } // a " inside a '...' string
      if (c === '\n') { out += '\\n'; i++; fixes.add('escaped newline in string'); continue; }
      if (c === '\r') { out += '\\r'; i++; continue; }
      if (c === '\t') { out += '\\t'; i++; fixes.add('escaped tab in string'); continue; }
      if (c.charCodeAt(0) < 0x20) { out += '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'); i++; continue; }
      out += c; i++; continue;
    }
    if (c === '"' || c === "'") {
      if (c === "'") fixes.add('converted single quotes');
      inStr = true; quote = c; out += '"'; i++; continue;
    }
    if (c === '{' || c === '[') { stack.push(c === '{' ? '}' : ']'); out += c; i++; continue; }
    if (c === '}' || c === ']') {
      out = out.replace(/,\s*$/, (m) => { fixes.add('removed trailing comma'); return ''; });
      if (stack.length && stack[stack.length - 1] === c) stack.pop();
      else if (stack.length) { fixes.add('fixed mismatched bracket'); out += stack.pop(); i++; if (!stack.length) done = true; continue; }
      out += c; i++;
      if (!stack.length) done = true;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = s.slice(i).match(/^[A-Za-z_$][\w$-]*/)[0];
      const after = s.slice(i + m.length).match(/^\s*:/);
      if (after && stack[stack.length - 1] === '}') { out += JSON.stringify(m); fixes.add('quoted bare keys'); i += m.length; continue; }
      const lit = { True: 'true', False: 'false', None: 'null', true: 'true', false: 'false', null: 'null', undefined: 'null', NaN: 'null' }[m];
      if (lit) { if (lit !== m) fixes.add('converted Python literals'); out += lit; i += m.length; continue; }
      out += JSON.stringify(m); fixes.add('quoted bare value'); i += m.length; continue;
    }
    if (c === '/' && s[i + 1] === '/') { const nl = s.indexOf('\n', i); i = nl === -1 ? s.length : nl; fixes.add('removed comments'); continue; }
    out += c; i++;
  }
  if (done && s.slice(i).trim()) fixes.add('removed trailing text');
  let closed = false;
  if (inStr) { out += '"'; closed = true; }
  if (stack.length) {
    out = out.replace(/,\s*$/, '').replace(/:\s*$/, ': null');
    while (stack.length) out += stack.pop();
    closed = true;
  }
  if (closed) fixes.add('closed unterminated JSON');
  return { text: out, fixes: [...fixes], closed };
}

// ---------------------------------------------------------------- names

const NAME_ALIASES = {
  read_file: ['read', 'readfile', 'cat', 'view', 'view_file', 'open_file', 'openfile', 'get_file', 'file_read', 'read_text_file'],
  write_file: ['write', 'writefile', 'create_file', 'createfile', 'create', 'save_file', 'file_write', 'new_file', 'write_to_file'],
  edit_file: ['edit', 'editfile', 'str_replace', 'str_replace_editor', 'str_replace_based_edit_tool', 'replace', 'replace_in_file', 'apply_edit', 'multiedit', 'multi_edit', 'modify_file', 'update_file', 'patch_file', 'file_edit'],
  list_dir: ['ls', 'list', 'list_files', 'listfiles', 'listdir', 'list_directory', 'dir', 'readdir'],
  bash: ['shell', 'sh', 'run', 'run_command', 'runcommand', 'execute', 'exec', 'execute_command', 'run_shell_command', 'terminal', 'command', 'cmd', 'run_terminal_cmd', 'shell_command', 'zsh'],
  bash_output: ['shell_output', 'get_output', 'read_output', 'check_output'],
  kill_shell: ['kill', 'kill_process', 'stop_shell'],
  grep: ['search', 'rg', 'ripgrep', 'search_files', 'search_code', 'find_in_files', 'grep_search', 'code_search'],
  glob: ['find', 'find_files', 'glob_files', 'file_search', 'findfiles'],
  web_fetch: ['fetch', 'webfetch', 'http_get', 'get_url', 'fetch_url', 'browse', 'open_url', 'curl'],
  todo_write: ['todo', 'todos', 'todowrite', 'update_todos', 'write_todos', 'set_todos', 'task_list', 'update_plan', 'plan'],
  task: ['agent', 'subagent', 'sub_agent', 'dispatch_agent', 'spawn_agent', 'delegate'],
};
const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const snake = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s.-]+/g, '_').toLowerCase();

function lev(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 99;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** Map a model-supplied tool name onto an available tool. Returns { name, fix } or null. */
function resolveToolName(raw, names) {
  if (!raw) return null;
  const set = new Set(names);
  if (set.has(raw)) return { name: raw, fix: null };
  let n = String(raw).trim().replace(/\(\)$/, '').replace(/^["'`]|["'`]$/g, '');
  n = n.replace(/^(functions|function|tools|tool|default_api|api)[.:/]/i, '');
  // Some servers stream the full name in every delta: "read_fileread_file".
  for (let k = 2; k <= 4; k++) if (n.length % k === 0) { const part = n.slice(0, n.length / k); if (part.repeat(k) === n) { n = part; break; } }
  const found = (name) => ({ name, fix: `tool name "${raw}" → ${name}` });
  if (set.has(n)) return found(n);
  const bySquash = new Map(names.map((x) => [squash(x), x]));
  if (bySquash.has(squash(n))) return found(bySquash.get(squash(n)));
  if (set.has(snake(n))) return found(snake(n));
  for (const [target, aliases] of Object.entries(NAME_ALIASES)) {
    if (set.has(target) && (aliases.includes(snake(n)) || aliases.some((a) => squash(a) === squash(n)))) return found(target);
  }
  // MCP tools: allow the bare tool name or server_tool.
  const mcp = names.filter((x) => x.startsWith('mcp__'));
  const mcpHit = mcp.filter((x) => { const [, srv, t] = x.split('__'); return squash(t) === squash(n) || squash(srv + t) === squash(n); });
  if (mcpHit.length === 1) return found(mcpHit[0]);
  // Typos: a unique close match.
  const close = names.map((x) => [x, lev(squash(x), squash(n))]).filter(([, d]) => d <= (squash(n).length <= 3 ? 1 : 2));
  if (close.length === 1) return found(close[0][0]);
  return null;
}

// ---------------------------------------------------------------- arguments

const KEY_ALIASES = {
  path: ['file_path', 'filepath', 'file', 'filename', 'file_name', 'target_file', 'target', 'dir', 'directory', 'dir_path', 'folder', 'absolute_path', 'relative_path', 'pathname', 'uri'],
  command: ['cmd', 'script', 'command_line', 'commandline', 'shell_command', 'code', 'bash', 'input'],
  content: ['contents', 'text', 'data', 'body', 'file_text', 'file_content', 'file_contents', 'new_content', 'code', 'step', 'title', 'task', 'item', 'todo', 'label'],
  old_string: ['old_str', 'old', 'old_text', 'search', 'find', 'original', 'from', 'target_text', 'search_string', 'oldstring'],
  new_string: ['new_str', 'new', 'new_text', 'replace', 'replacement', 'to', 'replace_with', 'replacement_text', 'newstring'],
  replace_all: ['replaceall', 'all', 'global'],
  pattern: ['regex', 'query', 'search', 'glob', 'expression', 'search_pattern', 'pattern_str'],
  offset: ['start', 'start_line', 'line', 'from_line', 'line_start'],
  limit: ['count', 'max_lines', 'num_lines', 'lines', 'n'],
  url: ['link', 'href', 'address', 'website'],
  todos: ['items', 'tasks', 'todo_list', 'list', 'plan', 'steps', 'checklist'],
  description: ['desc', 'summary', 'title'],
  prompt: ['instructions', 'task', 'query', 'message'],
  timeout: ['timeout_ms', 'time_limit'],
};

function parseMaybeJson(s) { try { return JSON.parse(s); } catch { try { return repairJson(s).value; } catch { return undefined; } } }

/** Coerce one value to a JSON-schema type. Returns [value, changed]. */
function coerce(v, schema) {
  if (!schema || v == null) return [v, false];
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;
  switch (type) {
    case 'string':
      if (typeof v === 'string') return [v, false];
      if (typeof v === 'number' || typeof v === 'boolean') return [String(v), true];
      if (Array.isArray(v) && v.every((x) => typeof x === 'string') && !schema.enum) return [v.join('\n'), true];
      if (typeof v === 'object') return [JSON.stringify(v, null, 2), true];
      return [v, false];
    case 'integer':
    case 'number': {
      if (typeof v === 'number') return type === 'integer' && !Number.isInteger(v) ? [Math.round(v), true] : [v, false];
      if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) { const n = Number(v); return [type === 'integer' ? Math.round(n) : n, true]; }
      return [v, false];
    }
    case 'boolean':
      if (typeof v === 'boolean') return [v, false];
      if (v === 'true' || v === 'True' || v === 1 || v === '1' || v === 'yes') return [true, true];
      if (v === 'false' || v === 'False' || v === 0 || v === '0' || v === 'no') return [false, true];
      return [v, false];
    case 'array': {
      let arr = v, changed = false;
      if (typeof v === 'string') { const p = parseMaybeJson(v); if (Array.isArray(p)) { arr = p; changed = true; } else if (schema.items?.type === 'string') { arr = [v]; changed = true; } else return [v, false]; }
      else if (!Array.isArray(v)) { arr = [v]; changed = true; }
      if (schema.items) arr = arr.map((x) => { const [y, c] = coerce(x, schema.items); if (c) changed = true; return y; });
      return [arr, changed];
    }
    case 'object': {
      let obj = v, changed = false;
      if (typeof v === 'string') { const p = parseMaybeJson(v); if (p && typeof p === 'object' && !Array.isArray(p)) { obj = p; changed = true; } else return [v, false]; }
      if (schema.properties && obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const r = coerceArgs(obj, schema);
        if (r.fixes.length) { obj = r.args; changed = true; }
      }
      return [obj, changed];
    }
    default: return [v, false];
  }
}

/** Rename aliased keys and coerce types against the tool's JSON schema. Returns { args, fixes }. */
function coerceArgs(args, schema) {
  const fixes = [];
  if (!schema || !schema.properties || !args || typeof args !== 'object' || Array.isArray(args)) return { args, fixes };
  const props = schema.properties;
  const out = { ...args };
  // Calls wrapped as {"name": "...", "arguments": {...}} or {"arguments": {...}} / {"input": {...}}.
  for (const wrap of ['arguments', 'parameters', 'args', 'input', 'params']) {
    if (!(wrap in props) && out[wrap] && typeof out[wrap] === 'object' && !Array.isArray(out[wrap]) && Object.keys(out).every((k) => k === wrap || k === 'name' || k === 'tool')) {
      fixes.push(`unwrapped "${wrap}"`);
      return { args: coerceArgs(out[wrap], schema).args, fixes: [...fixes, ...coerceArgs(out[wrap], schema).fixes] };
    }
  }
  const bySquash = new Map(Object.keys(props).map((k) => [squash(k), k]));
  for (const key of Object.keys(out)) {
    if (key in props) continue;
    let target = bySquash.get(squash(key)) || bySquash.get(squash(snake(key)));
    if (!target) for (const [t, aliases] of Object.entries(KEY_ALIASES)) if (t in props && aliases.includes(snake(key))) { target = t; break; }
    if (target && !(target in out)) { out[target] = out[key]; delete out[key]; fixes.push(`${key} → ${target}`); }
  }
  for (const [k, sch] of Object.entries(props)) {
    if (!(k in out)) continue;
    if (out[k] === null && !(schema.required || []).includes(k)) { delete out[k]; continue; }
    const [v, changed] = coerce(out[k], sch);
    if (changed) { out[k] = v; fixes.push(`${k} coerced to ${Array.isArray(sch.type) ? sch.type[0] : sch.type}`); }
  }
  return { args: out, fixes };
}

/** One-line signature for error messages: read_file(path: string, offset?: integer). */
function signature(tool) {
  const p = tool.parameters?.properties || {};
  const req = new Set(tool.parameters?.required || []);
  return `${tool.name}(${Object.entries(p).map(([k, s]) => `${k}${req.has(k) ? '' : '?'}: ${s.type || 'any'}`).join(', ')})`;
}

/** Returns an error string if required args are missing or the wrong type; null if OK. */
function validateArgs(args, tool) {
  const schema = tool.parameters;
  if (!schema || schema.type !== 'object') return null;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return `arguments must be a JSON object. Expected ${signature(tool)}.`;
  const missing = (schema.required || []).filter((k) => args[k] === undefined || args[k] === null || args[k] === '');
  const bad = Object.entries(schema.properties || {}).filter(([k, s]) => {
    if (args[k] === undefined) return false;
    const t = Array.isArray(s.type) ? s.type : [s.type];
    const v = args[k];
    const actual = Array.isArray(v) ? 'array' : v === null ? 'null' : Number.isInteger(v) ? 'integer' : typeof v;
    return s.type && !t.some((x) => x === actual || (x === 'number' && actual === 'integer'));
  }).map(([k, s]) => `${k} should be ${s.type}`);
  const unknown = Object.keys(args).filter((k) => schema.properties && !(k in schema.properties));
  if (!missing.length && !bad.length) return null;
  const parts = [];
  if (missing.length) parts.push(`missing required argument${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
  if (bad.length) parts.push(bad.join('; '));
  if (unknown.length) parts.push(`unrecognized: ${unknown.join(', ')}`);
  return `${parts.join('. ')}. Expected ${signature(tool)}.`;
}

// ---------------------------------------------------------------- text tool calls

/**
 * Find tool calls a model wrote as text instead of native tool_calls.
 * Returns { calls: [{name, arguments}], text } with the matched markup removed, or null.
 */
function extractTextToolCalls(content, names) {
  if (!content || !names.length) return null;
  const calls = [];
  let text = content;
  const take = (name, args, whole) => {
    const r = resolveToolName(name, names);
    if (!r) return false;
    let argStr;
    if (typeof args === 'string') argStr = args; else argStr = JSON.stringify(args ?? {});
    calls.push({ name: r.name, arguments: argStr });
    text = text.replace(whole, '');
    return true;
  };
  const fromObj = (o, whole) => {
    if (!o || typeof o !== 'object') return false;
    if (Array.isArray(o)) { let any = false; for (const x of o) any = fromObj(x, '') || any; if (any) text = text.replace(whole, ''); return any; }
    const fn = o.function && typeof o.function === 'object' ? o.function : o;
    const name = fn.name || fn.tool || fn.tool_name;
    const args = fn.arguments ?? fn.parameters ?? fn.args ?? fn.input ?? {};
    return name ? take(name, args, whole) : false;
  };
  const tryJson = (s) => { try { return repairJson(s).value; } catch { return null; } };

  // <tool_call>{...}</tool_call>  (Hermes, Qwen)
  for (const m of content.matchAll(/<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/g)) fromObj(tryJson(m[1]), m[0]);
  // <function=name>{json}</function>  or  <function=name><parameter=k>v</parameter></function>  (Llama 3.x, Qwen3-Coder)
  for (const m of content.matchAll(/<function=([\w.-]+)>\s*([\s\S]*?)\s*<\/function>/g)) {
    const body = m[2];
    const params = [...body.matchAll(/<parameter=([\w.-]+)>\s*\n?([\s\S]*?)\n?\s*<\/parameter>/g)];
    if (params.length) take(m[1], Object.fromEntries(params.map((p) => [p[1], p[2]])), m[0]);
    else take(m[1], tryJson(body) ?? {}, m[0]);
  }
  // [TOOL_CALLS][{...}]  (Mistral)  and  <|python_tag|>{...}  (Llama 3.1)
  for (const m of content.matchAll(/(?:\[TOOL_CALLS\]|<\|python_tag\|>)\s*(\[[\s\S]*\]|\{[\s\S]*\})/g)) fromObj(tryJson(m[1]), m[0]);
  // A fenced JSON block that is just a tool call: ```json {"name": "bash", "arguments": {...}} ```
  if (!calls.length) {
    for (const m of content.matchAll(/```(?:json|tool_call|tool)?\s*\n(\{[\s\S]*?\}|\[[\s\S]*?\])\s*\n```/g)) {
      const o = tryJson(m[1]);
      const looks = (x) => x && typeof x === 'object' && (x.name || x.function?.name) && ('arguments' in x || 'parameters' in x || 'args' in x || 'function' in x);
      if (Array.isArray(o) ? o.every(looks) : looks(o)) fromObj(o, m[0]);
    }
  }
  // The whole message is a bare tool-call object.
  if (!calls.length) {
    const t = content.trim();
    if (/^[{[]/.test(t) && /"name"\s*:/.test(t)) { const o = tryJson(t); if (o && (Array.isArray(o) ? o.every((x) => x?.name && (x.arguments || x.parameters)) : o.name && (o.arguments || o.parameters))) fromObj(o, content); }
  }
  if (!calls.length) return null;
  return { calls, text: text.replace(/<\/?tool_call>/g, '').replace(/\n{3,}/g, '\n\n').trim() };
}

// ---------------------------------------------------------------- transient errors

/** Errors worth one automatic retry (no model involvement) for tools without side effects. */
function isTransient(msg) {
  return /\b(EBUSY|EAGAIN|EMFILE|ENFILE|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|socket hang up|fetch failed|network error|(?:HTTP|Status:) (?:429|50[234])|timed? ?out)\b/i.test(String(msg));
}

module.exports = { repairJson, resolveToolName, coerceArgs, validateArgs, signature, extractTextToolCalls, isTransient };
