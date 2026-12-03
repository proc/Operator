// Settings modal: providers, model behavior, instructions, MCP, appearance.
import { h, icon, fmtBytes, fill, add } from './util.js';
import { FONTS, WIDTH, transcriptWidth, applyTypography } from './typography.js';
import { SCENES } from './visualizer-bg.js';
import { THEMES, themeVars, onAccent, findTheme, DEFAULT_LIGHT, DEFAULT_DARK } from './themes.js';
let themeQuery = '';

const PRESETS = [
  // Native Messages API via the official SDK: tool use, visible thinking, prompt caching, context windows.
  { name: 'Claude (Anthropic API)', type: 'anthropic', baseURL: 'https://api.anthropic.com', defaultModel: 'claude-opus-5-5' },
  { name: 'OpenAI', baseURL: 'https://api.openai.com/v1', defaultModel: 'gpt-4.1', maxTokensParam: 'max_completion_tokens' },
  { name: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', defaultModel: 'anthropic/claude-sonnet-4.5' },
  { name: 'Groq', baseURL: 'https://api.groq.com/openai/v1', defaultModel: 'moonshotai/kimi-k2-instruct' },
  { name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat' },
  { name: 'Together', baseURL: 'https://api.together.xyz/v1', defaultModel: 'Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8' },
  { name: 'Fireworks', baseURL: 'https://api.fireworks.ai/inference/v1', defaultModel: '' },
  { name: 'Mistral', baseURL: 'https://api.mistral.ai/v1', defaultModel: 'devstral-medium-latest' },
  { name: 'xAI', baseURL: 'https://api.x.ai/v1', defaultModel: 'grok-code-fast-1' },
  { name: 'Google Gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultModel: 'gemini-2.5-pro' },
  { name: 'Ollama', baseURL: 'http://localhost:11434/v1', defaultModel: '' },
  { name: 'LM Studio', baseURL: 'http://localhost:1234/v1', defaultModel: '' },
  { name: 'vLLM / custom', baseURL: 'http://localhost:8000/v1', defaultModel: '' },
];

function field(label, control, help) {
  return h('div.field', h('label', label), control, help ? h('div.help', help) : null);
}
function inline(label, sub, control) {
  return h('div.field-inline', h('div.fi-text', label, sub ? h('small', sub) : null), control);
}

export function openSettings({ api, config, onSaved, onDataChanged, onConnectorsChanged, toast, initialTab = 'providers' }) {
  const draft = structuredClone(config);
  const newKeys = {}; // providerId -> key typed this session
  let tab = initialTab;
  let selProvider = draft.activeProviderId || draft.providers[0]?.id;

  const content = h('div.modal-content');
  const nav = h('div.modal-nav');
  const tabs = [
    ['providers', 'Providers', 'plug'],
    ['general', 'Model & behavior', 'sparkle'],
    ['instructions', 'Instructions', 'file'],
    ['connectors', 'Connectors', 'mail'],
    ['mcp', 'MCP servers', 'bot'],
    ['voice', 'Voice', 'mic'],
    ['appearance', 'Appearance', 'gear'],
    ['storage', 'Storage', 'folder'],
    ...(api.isWeb ? [] : [['web', 'Web access', 'globe']]), // set up at the computer itself
  ];
  function renderNav() {
    nav.textContent = '';
    for (const [id, label, ic] of tabs) add(nav, h('button' + (tab === id ? '.active' : ''), { on: { click: () => { tab = id; renderNav(); render(); } } }, icon(ic), label));
  }

  function renderProviders() {
    const list = h('div.provider-list');
    for (const p of draft.providers) {
      add(list, h('button.provider-pill' + (p.id === selProvider ? '.active' : ''), { on: { click: () => { selProvider = p.id; render(); } } },
        p.id === draft.activeProviderId ? h('span.star', '●') : null, p.name || p.baseURL));
    }
    const presetSel = h('select.select.select-sm', { on: { change: (e) => {
      const pr = PRESETS[+e.target.value];
      if (!pr) return;
      const id = Math.random().toString(36).slice(2, 10);
      draft.providers.push({ id, ...pr, apiKey: undefined, hasKey: false });
      selProvider = id;
      render();
    } } }, h('option', { value: '' }, '+ Add provider…'), PRESETS.map((p, i) => h('option', { value: i }, p.name)));
    add(list, presetSel);
    add(content, list);

    const p = draft.providers.find((x) => x.id === selProvider);
    if (!p) { add(content, h('div.insp-empty', 'Add a provider to get started.')); return; }
    const bind = (key, el, parse = (v) => v) => { el.value = p[key] ?? ''; el.addEventListener('input', () => { p[key] = parse(el.value); }); return el; };
    const name = bind('name', h('input.input', { spellcheck: false }));
    name.addEventListener('change', () => renderNav());
    const keyInput = h('input.input.mono', { type: 'password', placeholder: p.hasKey || newKeys[p.id] ? '•••••••• (saved — type to replace)' : 'sk-…', spellcheck: false, autocomplete: 'off' });
    if (newKeys[p.id]) keyInput.value = newKeys[p.id];
    keyInput.addEventListener('input', () => { newKeys[p.id] = keyInput.value; });
    const modelSel = h('select.select.mono');
    const fillModels = () => {
      const list = [...new Set([p.defaultModel, ...(p.models || [])].filter(Boolean))];
      modelSel.textContent = '';
      if (!list.length) add(modelSel, h('option', { value: '' }, 'Fetch models to choose…'));
      for (const m of list) add(modelSel, h('option', { value: m }, m));
      modelSel.value = p.defaultModel || '';
    };
    modelSel.addEventListener('change', () => (p.defaultModel = modelSel.value));
    const fetchModels = async (quiet) => {
      fetchBtn.disabled = true;
      try {
        if (!quiet) await persist(false);
        p.models = await api.models.list(p.id);
        if (!p.defaultModel && p.models.length) p.defaultModel = p.models[0];
        fillModels();
        scheduleSave(); // the fetched list (and a first default model) are settings too
        if (!quiet) toast(`Found ${p.models.length} models`);
      } catch (e) { if (!quiet) toast(e.message, true); }
      fetchBtn.disabled = false;
    };
    const fetchBtn = h('button.btn.btn-sm', { on: { click: () => fetchModels(false) } }, 'Fetch models');
    fillModels();
    if (!p.models?.length && p.baseURL && !p._triedModels && config.providers.some((x) => x.id === p.id)) { p._triedModels = true; fetchModels(true); }
    const testOut = h('div');
    const testBtn = h('button.btn.btn-sm', { on: { click: async () => {
      testBtn.disabled = true; testOut.textContent = '';
      add(testOut, h('div.test-result', 'Testing…'));
      try {
        const r = await api.provider.test({ ...p, apiKey: newKeys[p.id] || undefined });
        testOut.textContent = '';
        add(testOut, h('div.test-result.ok', `✓ ${r.ms}ms — “${r.reply.trim()}”${r.reasoning ? ' (reasoning model)' : ''}${r.usage ? ` · ${r.usage.prompt_tokens}/${r.usage.completion_tokens} tokens` : ''}`));
      } catch (e) { testOut.textContent = ''; add(testOut, h('div.test-result.err', e.message)); }
      testBtn.disabled = false;
    } } }, 'Test connection');
    const headers = h('textarea.textarea', { rows: 3, placeholder: '{"HTTP-Referer": "https://example.com"}' });
    headers.value = p.headers ? JSON.stringify(p.headers, null, 2) : '';
    headers.addEventListener('input', () => { try { p.headers = headers.value.trim() ? JSON.parse(headers.value) : undefined; headers.style.borderColor = ''; } catch { headers.style.borderColor = 'var(--red)'; } });
    const extra = h('textarea.textarea', { rows: 3, placeholder: '{"top_p": 0.95}' });
    extra.value = p.extraBody ? JSON.stringify(p.extraBody, null, 2) : '';
    extra.addEventListener('input', () => { try { p.extraBody = extra.value.trim() ? JSON.parse(extra.value) : undefined; extra.style.borderColor = ''; } catch { extra.style.borderColor = 'var(--red)'; } });
    const maxParam = h('select.select', h('option', { value: 'max_tokens' }, 'max_tokens'), h('option', { value: 'max_completion_tokens' }, 'max_completion_tokens'));
    maxParam.value = p.maxTokensParam || 'max_tokens';
    maxParam.addEventListener('change', () => (p.maxTokensParam = maxParam.value));
    const streamUsage = h('input.toggle', { type: 'checkbox' });
    streamUsage.checked = p.streamUsage !== false;
    streamUsage.addEventListener('change', () => (p.streamUsage = streamUsage.checked));
    const thinkStyle = h('select.select', [
      ['auto', 'Auto-detect'], ['reasoning_effort', 'reasoning_effort (OpenAI, most servers)'], ['openrouter', 'reasoning: {effort} (OpenRouter)'],
      ['thinking', 'thinking: {type, budget_tokens} (Anthropic, GLM, Kimi)'], ['chat_template_kwargs', 'chat_template_kwargs.enable_thinking (vLLM/SGLang Qwen)'], ['none', "Don't send"],
    ].map(([v, l]) => h('option', { value: v }, l)));
    thinkStyle.value = p.reasoningStyle || 'auto';
    thinkStyle.addEventListener('change', () => (p.reasoningStyle = thinkStyle.value));
    const parallel = h('input.toggle', { type: 'checkbox' });
    parallel.checked = p.parallelToolCalls !== false;
    parallel.addEventListener('change', () => (p.parallelToolCalls = parallel.checked));

    const isClaude = p.type === 'anthropic';
    if (isClaude && !p.hasKey && !newKeys[p.id]) keyInput.placeholder = 'sk-ant-…';
    add(content, 
      isClaude ? h('div.conn-scope', { style: { margin: '0 0 12px' } }, 'Claude through the Anthropic API (Messages API, official SDK): tool use, visible thinking, prompt caching and automatic context windows. Billed per use to an Anthropic API account (platform.claude.com) — a claude.ai Pro/Max subscription can’t be used here.') : null,
      isClaude ? anthropicSignIn(p) : null,
      field('Name', name),
      field('Base URL', bind('baseURL', h('input.input.mono', { spellcheck: false, placeholder: isClaude ? 'https://api.anthropic.com' : 'https://api.example.com/v1' })), isClaude ? 'Leave as is unless you use a proxy or gateway in front of the Anthropic API.' : 'Any OpenAI-compatible endpoint exposing /chat/completions (and optionally /models).'),
      isClaude && p.auth === 'anthropic-signin' ? null : field(isClaude ? 'Or use an API key' : 'API key', keyInput, isClaude ? 'Stored encrypted with your OS keychain. Leave empty to use ANTHROPIC_API_KEY.' : 'Stored encrypted with your OS keychain. Leave empty for local servers.'),
      field('Default model', h('div', { style: { display: 'flex', gap: '6px' } }, modelSel, fetchBtn), isClaude ? 'Loaded from the Anthropic Models API, with each model\'s context window.' : 'Models are loaded from the endpoint\'s /models list.'),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '6px' } }, testBtn,
        p.id !== draft.activeProviderId ? h('button.btn.btn-sm', { on: { click: () => { draft.activeProviderId = p.id; render(); } } }, 'Make default') : h('span', { style: { fontSize: '12px', color: 'var(--text-3)' } }, 'Default provider for new sessions'),
        h('div.spacer'),
        h('button.btn.btn-sm.btn-danger', { disabled: draft.providers.length < 2, on: { click: () => {
          draft.providers = draft.providers.filter((x) => x.id !== p.id);
          if (draft.activeProviderId === p.id) draft.activeProviderId = draft.providers[0]?.id;
          selProvider = draft.providers[0]?.id;
          render();
        } } }, 'Remove')),
      testOut,
      h('details', { style: { marginTop: '14px' } }, h('summary', { style: { fontSize: '13px', fontWeight: 600, cursor: 'default', marginBottom: '10px' } }, 'Advanced'),
        field('Context window override (tokens)', bind('contextWindowOverride', h('input.input', { type: 'number', min: 1024, placeholder: 'Auto-detect' }), (v) => (v === '' ? undefined : Number(v))), 'Leave empty to detect automatically from the endpoint, or from a table of known models.'),
        // OpenAI-compatible request details don't apply to the native Claude provider.
        isClaude ? null : field('Thinking control', thinkStyle, 'How the thinking level is sent to this endpoint. If it rejects it, Operator retries without it.'),
        isClaude ? null : field('Max tokens parameter', maxParam, 'Newer OpenAI models require max_completion_tokens.'),
        isClaude ? null : inline('Request usage in stream', 'Sends stream_options.include_usage for accurate token counts', streamUsage),
        isClaude ? null : inline('Parallel tool calls', 'Sends parallel_tool_calls: true', parallel),
        field('Extra headers (JSON)', headers),
        isClaude ? null : field('Extra request body (JSON)', extra, 'Merged into every chat/completions request.'),
      ),
    );
  }

  /** "Sign in with Anthropic" for a Claude provider: browser sign-in to an API account via the ant CLI. */
  function anthropicSignIn(p) {
    const box = h('div.anth-signin', h('div.conn-note', 'Checking sign-in…'));
    const status = h('div.conn-status');
    const usingSignIn = p.auth === 'anthropic-signin';
    const draw = async () => {
      const st = await api.anthropic.status().catch(() => ({ antInstalled: false }));
      if (usingSignIn && st.signedIn && !st.needsSignIn) {
        const signOut = h('button.btn.btn-sm.btn-danger', { on: { click: async () => {
          if (!confirm('Sign out of Anthropic? Operator’s sign-in will be revoked.')) return;
          await api.anthropic.logout().catch((e) => toast(e.message, true));
          delete p.auth; delete p.profile;
          await persist(false); render();
        } } }, 'Sign out');
        const useKey = h('button.btn.btn-sm', { on: { click: async () => { delete p.auth; delete p.profile; await persist(false); render(); } } }, 'Use an API key instead');
        fill(box, 
          h('div.anth-who', icon('check'), h('span', 'Signed in to Anthropic as ', h('b', st.email || 'your account'), st.organization ? ` · ${st.organization}` : '', st.workspace ? ` · ${st.workspace}` : '')),
          h('div.conn-actions', useKey, signOut));
        return;
      }
      const btn = h('button.btn.btn-primary.btn-sm', { disabled: !st.antInstalled }, icon('sparkle'), st.signedIn && !st.needsSignIn ? 'Use my Anthropic sign-in' : 'Sign in with Anthropic');
      const cancel = h('button.btn.btn-sm.hidden', { on: { click: () => api.anthropic.cancelLogin() } }, 'Cancel');
      btn.addEventListener('click', async () => {
        btn.disabled = true; cancel.classList.remove('hidden');
        status.className = 'conn-status'; status.textContent = 'Finish signing in to Anthropic in your browser…';
        try {
          const now = st.signedIn && !st.needsSignIn ? st : await api.anthropic.login();
          p.auth = 'anthropic-signin'; p.profile = now.profile || 'operator';
          await persist(false);
          toast(`Signed in to Anthropic${now.email ? ` as ${now.email}` : ''}`);
          render();
        } catch (e) {
          status.className = 'conn-status err'; status.textContent = e.message;
          btn.disabled = false; cancel.classList.add('hidden');
        }
      });
      const parts = [h('div.conn-actions', btn, cancel), h('div.conn-note', 'Opens Anthropic in your browser: choose your organization and allow access. Uses your API account (pay per use), not a claude.ai subscription.')];
      if (!st.antInstalled) {
        const cmd = 'brew install anthropics/tap/ant';
        parts.push(h('div.conn-note.warn', 'Sign in with Anthropic uses the Anthropic CLI, which isn’t installed. Install it, then reopen Settings: ',
          h('code.inline', cmd), ' ', h('button.btn.btn-sm.btn-ghost', { on: { click: () => { navigator.clipboard.writeText(cmd); toast('Copied'); } } }, 'Copy')));
      }
      fill(box, ...parts);
    };
    draw();
    return h('div', box, status);
  }

  function renderGeneral() {
    const bindNum = (key, el) => { el.value = draft[key] ?? ''; el.addEventListener('input', () => (draft[key] = el.value === '' ? '' : Number(el.value))); return el; };
    const toggle = (key, def = true) => { const t = h('input.toggle', { type: 'checkbox' }); t.checked = draft[key] ?? def; t.addEventListener('change', () => (draft[key] = t.checked)); return t; };
    const effort = h('select.select', [['default', "Model default (not sent)"], ['off', 'Off'], ['minimal', 'Minimal'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']].map(([v, l]) => h('option', { value: v }, l)));
    effort.value = draft.reasoningEffort || 'default';
    effort.addEventListener('change', () => (draft.reasoningEffort = effort.value));
    const mode = h('select.select', [['default', 'Ask before edits & commands'], ['acceptEdits', 'Auto-accept edits'], ['plan', 'Plan (read-only)'], ['bypass', 'Bypass permissions']].map(([v, l]) => h('option', { value: v }, l)));
    mode.value = draft.defaultMode || 'default';
    mode.addEventListener('change', () => (draft.defaultMode = mode.value));
    add(content, 
      h('div.field-row',
        field('Temperature', bindNum('temperature', h('input.input', { type: 'number', step: 0.1, min: 0, max: 2, placeholder: 'Provider default' }))),
        field('Max output tokens', bindNum('maxTokens', h('input.input', { type: 'number', min: 256, step: 256 })))),
      h('div.field-row',
        field('Default thinking level', effort, 'For new sessions; change per session from the composer.'),
        field('Default permission mode', mode)),
      h('div.field-row',
        field('Auto-compact threshold', bindNum('compactThreshold', h('input.input', { type: 'number', min: 0.3, max: 0.98, step: 0.05 })), 'Fraction of the context window that triggers compaction.'),
        field('Fallback context window', bindNum('contextWindow', h('input.input', { type: 'number', min: 1000 })), 'Used only when a model\'s window can\'t be detected.')),
      inline('Auto-compact', 'Summarize the conversation automatically when the context fills up', toggle('autoCompact')),
      inline('Sub-agents', 'Allow the agent to launch sub-agents with the task tool', toggle('enableSubagents')),
      inline('Built-in browser', 'Let the agent open, read and use web pages in the browser pane (⌘⇧B). It asks before using each new site.', toggle('enableBrowser')),
      inline('Web search and deep research', 'Let the agent search the web and write cited research reports (/research). It asks before going online.', toggle('enableResearch')),
      inline('Search provider', 'DuckDuckGo needs no setup but limits automated use; SearXNG is a search server you run; Brave needs an API key; Google needs a Gemini API key (from aistudio.google.com/apikey, or the key of a Gemini provider you already added) and runs each search through a Gemini model.', (() => {
        const sel = h('select.select', [['duckduckgo', 'DuckDuckGo'], ['searxng', 'SearXNG'], ['brave', 'Brave Search'], ['google', 'Google (Gemini API)']].map(([v, l]) => h('option', { value: v }, l)));
        sel.value = draft.searchProvider || 'duckduckgo';
        const url = h('input.input.mono', { placeholder: 'http://localhost:8080', value: draft.searchUrl || '', spellcheck: false, style: { marginTop: '6px' } });
        const key = h('input.input.mono', { type: 'password', placeholder: draft.hasSearchKey ? 'API key saved (type to replace)' : 'Brave Search API key', spellcheck: false, style: { marginTop: '6px' } });
        const hasGemini = (draft.providers || []).some((p) => p.hasKey && /generativelanguage\.googleapis\.com/i.test(p.baseURL || ''));
        const gkey = h('input.input.mono', { type: 'password', placeholder: draft.hasGoogleSearchKey ? 'API key saved (type to replace)' : hasGemini ? 'Key (optional)' : 'Gemini API key', spellcheck: false, style: { marginTop: '6px' } });
        const gmodel = h('input.input.mono', { placeholder: 'Model (optional)', title: 'Gemini model that runs the searches. Default: gemini-4-hydrogen', value: draft.googleSearchModel || '', spellcheck: false, style: { marginTop: '6px' } });
        gkey.addEventListener('input', () => { if (gkey.value.trim()) draft.googleSearchKey = gkey.value.trim(); else delete draft.googleSearchKey; });
        gmodel.addEventListener('input', () => (draft.googleSearchModel = gmodel.value.trim()));
        const show = () => { url.style.display = sel.value === 'searxng' ? '' : 'none'; key.style.display = sel.value === 'brave' ? '' : 'none'; gkey.style.display = gmodel.style.display = sel.value === 'google' ? '' : 'none'; };
        sel.addEventListener('change', () => { draft.searchProvider = sel.value; show(); });
        url.addEventListener('input', () => (draft.searchUrl = url.value.trim()));
        key.addEventListener('input', () => { if (key.value.trim()) draft.searchApiKey = key.value.trim(); else delete draft.searchApiKey; });
        show();
        return h('div', sel, url, key, gkey, gmodel);
      })()),
      inline('Research sources', 'How many pages a deep research run reads (2 to 12). More is slower and more thorough.', bindNum('researchSources', h('input.input', { type: 'number', min: 2, max: 12, step: 1, placeholder: '6', style: { width: '80px' } }))),
      inline('Follow up on background work', 'When a background task or command finishes while Operator is idle, let it pick up the result right away', toggle('backgroundResume')),
      inline('Generate session titles', 'Uses one short model call after the first reply', toggle('generateTitles')),
      inline('Summary and next steps', 'After a task that used tools, show what changed and suggested follow-ups (one short model call)', toggle('recap')),
      inline('Open files in', 'Where file links in replies open with ⌘-click (or “Open” in the file viewer)', (() => {
        const sel = h('select.select', [['system', 'The file’s default app'], ['vscode', 'Visual Studio Code'], ['cursor', 'Cursor'], ['zed', 'Zed'], ['sublime', 'Sublime Text'], ['webstorm', 'WebStorm'], ['custom', 'Custom command…']].map(([v, l]) => h('option', { value: v }, l)));
        sel.value = draft.editor || 'system';
        const cmd = h('input.input.mono', { placeholder: 'e.g. nvim-qt +{line} {file}', value: draft.editorCommand || '', spellcheck: false, style: { marginTop: '6px', display: sel.value === 'custom' ? '' : 'none' } });
        sel.addEventListener('change', () => { draft.editor = sel.value; cmd.style.display = sel.value === 'custom' ? '' : 'none'; });
        cmd.addEventListener('input', () => (draft.editorCommand = cmd.value));
        return h('div.editor-pick', sel, cmd);
      })()),
      inline('Prompt suggestions', 'Suggest your likely next message in the message box; press Tab to use it', toggle('promptSuggestions')),
    );
  }

  function renderInstructions() {
    const ta = h('textarea.textarea', { rows: 16, placeholder: 'e.g. Prefer TypeScript. Use pnpm. Always run tests before finishing.' });
    ta.value = draft.customInstructions || '';
    ta.addEventListener('input', () => (draft.customInstructions = ta.value));
    add(content, 
      field('Custom instructions', ta, 'Appended to the system prompt for every session.'),
      h('div.help', { style: { fontSize: '12.5px', color: 'var(--text-3)', lineHeight: 1.6 } },
        'Operator also loads ', h('code.inline', '~/.operator/AGENTS.md'), ' and the nearest ', h('code.inline', 'AGENTS.md'), ' / ', h('code.inline', 'CLAUDE.md'), ' / ', h('code.inline', '.operator/INSTRUCTIONS.md'), ' from your workspace and its parents. Use ', h('code.inline', '/init'), ' to generate one.'),
    );
  }

  async function renderConnectors() {
    const box = h('div');
    add(content, 
      h('p.help', { style: { margin: '0 0 14px' } }, 'Connectors let Operator work with outside services. Connect one here, then add it to a conversation from the + menu or by typing @ and its name.'),
      box,
    );
    const draw = async () => {
      const list = await api.connectors.list().catch(() => []);
      const g = list.find((c) => c.id === 'gmail');
      const gh = list.find((c) => c.id === 'github');
      const gc = list.find((c) => c.id === 'gcal');
      fill(box, g ? gmailCard(g) : null, gc ? calendarCard(gc, g) : null, gh ? githubCard(gh) : null);
    };
    // Google Calendar: the same Google sign-in as Gmail, its own connection.
    const calendarCard = (c, gmail) => {
      const status = h('div.conn-status');
      const cancel = h('button.btn.btn-sm.hidden', { on: { click: () => api.connectors.gcalCancel() } }, 'Cancel');
      const signIn = async (btn) => {
        btn.disabled = true; cancel.classList.remove('hidden');
        status.className = 'conn-status'; status.textContent = 'Finish signing in to Google in your browser…';
        try { const r = await api.connectors.gcalConnect(); toast(`Google Calendar connected as ${r.email}`); onConnectorsChanged?.(); await draw(); }
        catch (e) { status.className = 'conn-status err'; status.textContent = e.message; btn.disabled = false; cancel.classList.add('hidden'); }
      };
      const googleBtn = (label) => { const b = h('button.google-btn', h('span.g-mark', 'G'), h('span', label)); b.addEventListener('click', () => signIn(b)); return b; };
      const canSignIn = c.configured || gmail?.customClient;
      let main;
      if (c.connected) {
        const other = h('button.btn.btn-sm', 'Use a different account');
        other.addEventListener('click', () => signIn(other));
        main = h('div.conn-actions', other, h('button.btn.btn-sm.btn-danger', { on: { click: async () => {
          if (!confirm(`Disconnect Google Calendar (${c.email})? Operator's access will be revoked.`)) return;
          await api.connectors.gcalDisconnect().catch((e) => toast(e.message, true));
          onConnectorsChanged?.(); await draw();
        } } }, 'Disconnect'), cancel);
      } else if (canSignIn) {
        main = h('div', h('div.conn-actions', googleBtn('Sign in with Google'), cancel),
          h('div.conn-note', 'Opens Google in your browser. Choose your account and allow calendar access, then come back here.'));
      } else {
        main = h('div.conn-note.warn', 'Sign in with Google isn’t set up in this build of Operator. Set up your own Google OAuth client in the Gmail card above (enable the Google Calendar API in the same project), then sign in here.');
      }
      return h('div.conn-card',
        h('div.conn-head', h('span.conn-icon', icon('calendar')),
          h('div.conn-title', h('b', 'Google Calendar'), h('small', c.connected ? `Connected as ${c.email}` : 'Read your schedule, find free time, create and change events')),
          c.connected ? h('span.conn-badge', 'Connected') : null),
        h('div.conn-scope', 'Operator asks to see your calendars and to view and edit events. Every change (new events, moves, cancellations, invitations and answers) is shown to you for approval first, in every permission mode. Add it to a conversation from the + menu or by typing @calendar.'),
        main, status);
    };

    const githubCard = (g) => {
      const status = h('div.conn-status');
      const fail = (e) => { status.className = 'conn-status err'; status.textContent = e.message; };
      const connected = async (r) => { toast(`GitHub connected as @${r.login}`); onConnectorsChanged?.(); await draw(); };
      const via = { oauth: 'GitHub sign-in', token: 'a personal access token', gh: 'the GitHub CLI' }[g.source] || '';
      const head = h('div.conn-head', h('span.conn-icon', icon('branch')),
        h('div.conn-title', h('b', 'GitHub'), h('small', g.connected ? `Connected as @${g.login}${via ? ` · via ${via}` : ''}` : 'Issues, pull requests, reviews and CI checks')),
        g.connected ? h('span.conn-badge', 'Connected') : null);

      // GitHub sign-in: show the code, open github.com/login/device, wait for the user.
      const codeBox = h('div.gh-code.hidden');
      const signIn = async (btn) => {
        btn.disabled = true; status.className = 'conn-status'; status.textContent = '';
        let start;
        try { start = await api.connectors.githubStart(); } catch (e) { btn.disabled = false; return fail(e); }
        fill(codeBox,
          h('div.gh-code-label', 'Enter this code on GitHub:'),
          h('div.gh-code-row', h('code.gh-code-value', start.userCode),
            h('button.btn.btn-sm', { on: { click: () => { navigator.clipboard.writeText(start.userCode); toast('Code copied'); } } }, icon('copy'), 'Copy'),
            h('button.btn.btn-sm.btn-primary', { on: { click: () => api.shell.openExternal(start.verificationUri) } }, 'Open GitHub'),
            h('button.btn.btn-sm.btn-ghost', { on: { click: () => { api.connectors.githubCancel(); codeBox.classList.add('hidden'); btn.disabled = false; } } }, 'Cancel')),
          h('div.gh-code-wait', h('span.sched-spin'), 'Waiting for you to approve on GitHub…'));
        codeBox.classList.remove('hidden');
        navigator.clipboard.writeText(start.userCode).catch(() => {});
        api.shell.openExternal(start.verificationUri).catch(() => {});
        try { await connected(await api.connectors.githubFinish()); }
        catch (e) { codeBox.classList.add('hidden'); btn.disabled = false; if (!/cancelled/i.test(e.message)) fail(e); }
      };

      const token = h('input.input.mono', { type: 'password', placeholder: 'github_pat_… or ghp_…', spellcheck: false, autocomplete: 'off' });
      const saveToken = h('button.btn.btn-sm', 'Connect');
      saveToken.addEventListener('click', async () => {
        saveToken.disabled = true;
        try { await connected(await api.connectors.githubToken(token.value)); } catch (e) { fail(e); saveToken.disabled = false; }
      });
      const tokenSetup = h('details.conn-setup', { open: !g.connected && !g.signIn && !g.gh },
        h('summary', 'Use a personal access token'),
        h('ol.conn-steps',
          h('li', 'On GitHub, open ', h('b', 'Settings → Developer settings → Personal access tokens'), '.'),
          h('li', 'Create a fine-grained token for the repositories you want, with read and write access to ', h('b', 'Contents, Issues, Pull requests'), ' and read access to ', h('b', 'Actions, Checks, Metadata'), '.'),
          h('li', 'Paste it here.')),
        h('div.web-pw', token, saveToken),
        h('div.help', 'Stored encrypted with your system keychain.'));

      let main;
      if (g.connected) {
        main = h('div.conn-actions',
          h('button.btn.btn-sm.btn-danger', { on: { click: async () => {
            if (!confirm(`Disconnect GitHub (@${g.login})?${g.source === 'oauth' ? '\n\nTo revoke Operator’s access completely, also remove it under GitHub → Settings → Applications.' : g.source === 'token' ? '\n\nThe token is removed from Operator; you can delete it on GitHub too.' : ''}`)) return;
            await api.connectors.githubDisconnect().catch((e) => toast(e.message, true));
            onConnectorsChanged?.(); await draw();
          } } }, 'Disconnect'));
      } else {
        const signBtn = g.signIn ? h('button.btn.btn-sm.btn-primary', icon('branch'), 'Sign in with GitHub') : null;
        signBtn?.addEventListener('click', () => signIn(signBtn));
        const ghBtn = g.gh ? h('button.btn.btn-sm', 'Use my GitHub CLI account') : null;
        ghBtn?.addEventListener('click', async () => { ghBtn.disabled = true; try { await connected(await api.connectors.githubUseGh()); } catch (e) { fail(e); ghBtn.disabled = false; } });
        main = h('div',
          signBtn || ghBtn ? h('div.conn-actions', signBtn, ghBtn) : null,
          g.gh ? h('div.conn-note', 'The GitHub CLI option uses the account you signed in to with ', h('code', 'gh auth login'), '. Operator asks gh for it each time and doesn’t keep a copy.') : null,
          !g.signIn && !g.gh ? h('div.conn-note', 'Connect with a personal access token below.') : null,
          codeBox);
      }
      return h('div.conn-card',
        head,
        h('div.conn-scope', 'The agent can read repositories, issues, pull requests and CI checks. Everything it posts (issues, comments, pull requests, reviews, merges) is shown to you for approval first, in every permission mode. Add GitHub to a conversation from the + menu or by typing @github.'),
        main,
        status,
        g.connected ? null : tokenSetup);
    };
    const gmailCard = (g) => {
      const status = h('div.conn-status');
      const cancel = h('button.btn.btn-sm.hidden', { on: { click: () => api.connectors.gmailCancel() } }, 'Cancel');
      // Starts the browser sign-in; creds only when the user set up their own OAuth client.
      const signIn = async (btn, creds = {}) => {
        btn.disabled = true;
        cancel.classList.remove('hidden');
        status.className = 'conn-status';
        status.textContent = 'Finish signing in to Google in your browser…';
        try {
          const r = await api.connectors.gmailConnect(creds);
          toast(`Gmail connected as ${r.email}`);
          onConnectorsChanged?.();
          await draw();
        } catch (e) {
          status.className = 'conn-status err';
          status.textContent = e.message;
          btn.disabled = false;
          cancel.classList.add('hidden');
        }
      };
      const googleBtn = (label) => {
        const b = h('button.google-btn', h('span.g-mark', 'G'), h('span', label));
        b.addEventListener('click', () => signIn(b));
        return b;
      };

      const head = h('div.conn-head', h('span.conn-icon', icon('mail')),
        h('div.conn-title', h('b', 'Gmail'), h('small', g.connected ? `Connected as ${g.email}` : 'Search, read, draft, organize and send email')),
        g.connected ? h('span.conn-badge', 'Connected') : null);

      let main;
      if (g.connected) {
        const disconnect = h('button.btn.btn-sm.btn-danger', { on: { click: async () => {
          if (!confirm(`Disconnect Gmail (${g.email})? Operator's access will be revoked.`)) return;
          await api.connectors.gmailDisconnect().catch((e) => toast(e.message, true));
          onConnectorsChanged?.();
          await draw();
        } } }, 'Disconnect');
        const other = h('button.btn.btn-sm', 'Use a different account');
        other.addEventListener('click', () => signIn(other));
        main = h('div.conn-actions', other, disconnect, cancel);
      } else if (g.configured) {
        main = h('div',
          h('div.conn-actions', googleBtn('Sign in with Google'), cancel),
          h('div.conn-note', 'Opens Google in your browser. Choose your account and allow access, then come back here.'));
      } else {
        main = h('div.conn-note.warn', 'Sign in with Google isn’t set up in this build of Operator. You can connect with your own Google OAuth client below.');
      }

      // Advanced: the user's own OAuth client (needed only when the build has none, or by choice).
      const clientId = h('input.input.mono', { placeholder: '1234-abc.apps.googleusercontent.com', spellcheck: false, value: g.clientId || '' });
      const secret = h('input.input.mono', { type: 'password', placeholder: g.customClient ? '•••••••• (saved)' : 'GOCSPX-…', spellcheck: false });
      const ownBtn = h('button.btn.btn-sm', 'Sign in with this client');
      ownBtn.addEventListener('click', () => signIn(ownBtn, { clientId: clientId.value.trim(), clientSecret: secret.value.trim() || undefined }));
      const own = h('details.conn-setup', { open: !g.builtin && !g.customClient },
        h('summary', 'Use your own Google OAuth client'),
        h('ol.conn-steps',
          h('li', 'In the Google Cloud console, create a project (or pick one) and enable the ', h('b', 'Gmail API'), '.'),
          h('li', 'Configure the OAuth consent screen. While it is in testing, add your own Google account as a test user.'),
          h('li', 'Create credentials → OAuth client ID → application type ', h('b', 'Desktop app'), '.'),
          h('li', 'Paste the client ID and secret below and sign in.')),
        field('Client ID', clientId),
        field('Client secret', secret, 'Stored encrypted with your system keychain.'),
        h('div.conn-actions', ownBtn));

      return h('div.conn-card',
        head,
        h('div.conn-scope', 'Operator asks for permission to read, compose, send and organize your mail (it can’t permanently delete mail). Every email is shown to you for approval before it is sent, in every permission mode.'),
        main,
        status,
        own);
    };
    await draw();
  }

  async function renderMcp() {
    const ta = h('textarea.textarea', { rows: 12, spellcheck: false });
    ta.value = JSON.stringify(draft.mcpServers || {}, null, 2);
    const err = h('div.help');
    ta.addEventListener('input', () => {
      try { draft.mcpServers = JSON.parse(ta.value || '{}'); err.textContent = ''; ta.style.borderColor = ''; }
      catch (e) { err.textContent = e.message; ta.style.borderColor = 'var(--red)'; }
    });
    const statusBox = h('div');
    const refresh = async () => {
      statusBox.textContent = '';
      const st = await api.mcp.status().catch(() => []);
      if (!st.length) add(statusBox, h('div.insp-empty', 'No MCP servers running.'));
      for (const s of st) {
        const color = s.status === 'ready' ? 'var(--green)' : s.status === 'error' ? 'var(--red)' : 'var(--yellow)';
        add(statusBox, h('div.mcp-row', h('span.mcp-dot', { style: { background: color } }), h('span.name', s.name), h('span.meta', s.status === 'ready' ? `${s.tools.length} tools: ${s.tools.join(', ')}` : s.error || s.status)));
      }
    };
    add(content, 
      field('Servers (JSON)', ta, 'Format: { "name": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path"], "env": {} } } or { "name": { "url": "https://…/mcp", "headers": {} } }. Saved changes restart servers.'),
      err,
      h('div', { style: { display: 'flex', alignItems: 'center', margin: '14px 0 6px' } }, h('b', { style: { fontSize: '13px', flex: 1 } }, 'Status'), h('button.btn.btn-sm', { on: { click: async () => { await api.mcp.restart().catch((e) => toast(e.message, true)); refresh(); } } }, 'Restart all')),
      statusBox,
    );
    refresh();
  }

  function themeCard(t, active, onPick) {
    const c = t.c;
    const prev = h('div.theme-prev', { style: { background: c.bg } },
      h('div.tp-side', { style: { background: c.side } },
        h('div.tp-line', { style: { background: c.accent, width: '70%' } }),
        h('div.tp-line', { style: { background: c.text3, opacity: 0.5 } }),
        h('div.tp-line', { style: { background: c.text3, opacity: 0.5, width: '80%' } })),
      h('div.tp-main',
        h('div.tp-line', { style: { background: c.text, width: '75%', opacity: 0.85 } }),
        h('div.tp-line', { style: { background: c.text2, width: '55%', opacity: 0.7 } }),
        h('div.tp-code', { style: { background: c.sunk } },
          h('i', { style: { background: c.kw, width: '18px' } }), h('i', { style: { background: c.fn, width: '24px' } }), h('i', { style: { background: c.str, width: '30px' } }),
          h('i', { style: { background: c.type, width: '14px' } }), h('i', { style: { background: c.num, width: '10px' } }), h('i', { style: { background: c.com, width: '26px' } })),
        h('div.tp-btn', { style: { background: c.accent } })));
    return h('button.theme-card' + (active ? '.active' : ''), { title: t.name, 'data-theme': t.id, on: { click: onPick } }, prev, h('div.theme-name', h('span', t.name), active ? icon('check') : null));
  }

  function renderAppearance() {
    const mode = () => draft.theme || 'system';
    // Picking a mode or theme updates the page in place: re-rendering would reset the
    // scroll position and could swap the light/dark sections under the cursor.
    const sync = () => {
      themeSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode()));
      for (const sec of content.querySelectorAll('.theme-heading')) {
        const dark = sec.dataset.dark === '1';
        const usedNow = mode() === 'system' ? null : (mode() === 'dark') === dark;
        sec.querySelector('small').textContent = usedNow === false ? `(used when mode is ${dark ? 'Dark' : 'Light'} or System)` : dark ? 'Used in dark mode' : 'Used in light mode';
        const cur = findTheme(draft[dark ? 'themeDark' : 'themeLight'] || (dark ? DEFAULT_DARK : DEFAULT_LIGHT), dark).id;
        for (const card of sec.nextElementSibling.children) {
          const on = card.dataset.theme === cur;
          if (card.classList.contains('active') === on) continue;
          card.classList.toggle('active', on);
          const name = card.querySelector('.theme-name');
          name.querySelector('.icon')?.remove();
          if (on) add(name, icon('check'));
        }
      }
    };
    const themeSeg = h('div.segmented', ['system', 'light', 'dark'].map((t) => h('button' + (mode() === t ? '.active' : ''), { 'data-mode': t, on: { click: () => { draft.theme = t; applyTheme(draft); sync(); } } }, t[0].toUpperCase() + t.slice(1))));
    const fs = h('input', { type: 'range', min: 12, max: 18, step: 1, value: draft.fontSize || 14 });
    const fsLabel = h('span', { style: { fontSize: '12px', color: 'var(--text-3)', width: '36px', textAlign: 'right' } }, `${draft.fontSize || 14}px`);
    fs.addEventListener('input', () => { draft.fontSize = +fs.value; fsLabel.textContent = `${fs.value}px`; document.documentElement.style.setProperty('--fs', fs.value + 'px'); });
    // A font: one of the built-in choices, or the name of any font installed on this computer.
    const fontPicker = (key, sameLabel) => {
      const cur = draft[key] || (sameLabel ? '' : 'system');
      const custom = !!cur && !FONTS.some((f) => f.id === cur);
      const sel = h('select.select.select-sm', [...(sameLabel ? [['', sameLabel]] : []), ...FONTS.map((f) => [f.id, f.name]), ['__custom', 'Other…']].map(([v, l]) => h('option', { value: v }, l)));
      sel.value = custom ? '__custom' : cur;
      const name = h('input.input' + (custom ? '' : '.hidden'), { type: 'text', placeholder: 'Font name, e.g. Georgia', value: custom ? cur : '', spellcheck: false, style: { width: '170px' }, 'aria-label': 'Font name' });
      const set = (v) => { draft[key] = v; applyTypography(draft); };
      sel.addEventListener('change', () => {
        name.classList.toggle('hidden', sel.value !== '__custom');
        if (sel.value === '__custom') { name.focus(); set(name.value.trim() || (sameLabel ? '' : 'system')); } else set(sel.value);
      });
      name.addEventListener('input', () => set(name.value.trim() || (sameLabel ? '' : 'system')));
      return h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, name, sel);
    };
    const tw = h('input', { type: 'range', min: WIDTH.min, max: WIDTH.max, step: WIDTH.step, value: transcriptWidth(draft.transcriptWidth) });
    const twLabel = h('span', { style: { fontSize: '12px', color: 'var(--text-3)', width: '48px', textAlign: 'right' } }, `${transcriptWidth(draft.transcriptWidth)}px`);
    tw.addEventListener('input', () => { draft.transcriptWidth = +tw.value; twLabel.textContent = `${tw.value}px`; applyTypography(draft); });
    const toggleKey = (key, def) => { const t = h('input.toggle', { type: 'checkbox' }); t.checked = draft[key] ?? def; t.addEventListener('change', () => (draft[key] = t.checked)); return t; };
    const tv = draft.transcriptView || 'normal';
    const viewSeg = h('div.segmented', [['verbose', 'Verbose'], ['normal', 'Normal'], ['summary', 'Summary']].map(([id, label]) =>
      h('button' + (tv === id ? '.active' : ''), { on: { click: () => { draft.transcriptView = id; render(); } } }, label)));
    add(content, 
      inline('Default transcript view', 'How much detail new sessions show: Verbose expands every tool call and its output; Summary shows only final replies. Change any session from the eye button in its header.', viewSeg),
      inline('Mode', 'System follows your OS light/dark setting', themeSeg),
      inline('Visualizer background', 'A Soundwave visualizer behind the app, played by what you type and what the model writes: always, or only while an agent is working or you’re typing', (() => {
        const seg = (key, def, opts) => h('div.segmented', opts.map(([id, label]) =>
          h('button' + ((draft[key] || def) === id ? '.active' : ''), { on: { click: (e) => {
            draft[key] = id;
            for (const b of e.currentTarget.parentNode.children) b.classList.toggle('active', b === e.currentTarget);
          } } }, label)));
        return h('div.viz-bg-pick',
          seg('vizBackground', 'off', [['off', 'Off'], ['agent', 'Working'], ['always', 'Always']]),
          (() => {
            const sel = h('select.select.select-sm', { 'aria-label': 'Visualizer' }, SCENES.map(([id, label]) => h('option', { value: id }, label)));
            sel.value = draft.vizScene || 'nebula';
            sel.addEventListener('change', () => (draft.vizScene = sel.value));
            return sel;
          })());
      })()),
      inline('Dynamic conversations', 'Load and unload messages as you scroll in long conversations. This improves performance, but screen readers can’t reach messages while they’re unloaded.', toggleKey('dynamicConversations', false)),
      inline('Interface font', 'Menus, the sidebar and your messages', fontPicker('uiFont')),
      inline('Response font', 'The agent’s replies; code stays monospace', fontPicker('responseFont', 'Same as interface')),
      inline('Font size', null, h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, fs, fsLabel)),
      inline('Transcript width', 'How wide the conversation and message box are', h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } }, tw, twLabel)),
    );
    const section = (dark) => {
      const key = dark ? 'themeDark' : 'themeLight';
      const cur = findTheme(draft[key] || (dark ? DEFAULT_DARK : DEFAULT_LIGHT), dark).id;
      const usedNow = mode() === 'system' ? null : (mode() === 'dark') === dark;
      add(content, 
        h('div.theme-heading', { 'data-dark': dark ? '1' : '0' }, dark ? 'Dark themes' : 'Light themes', h('small', usedNow === false ? `(used when mode is ${dark ? 'Dark' : 'Light'} or System)` : dark ? 'Used in dark mode' : 'Used in light mode')),
        h('div.theme-grid', THEMES.filter((t) => t.dark === dark).map((t) => themeCard(t, t.id === cur, () => {
          draft[key] = t.id;
          // Switch mode so the user sees what they picked.
          if (mode() !== 'system' && (mode() === 'dark') !== dark) draft.theme = dark ? 'dark' : 'light';
          applyTheme(draft);
          sync();
        }))),
      );
    };
    const search = h('input.theme-search', { type: 'search', placeholder: `Search ${THEMES.length} themes…`, value: themeQuery, spellcheck: false });
    add(content, search);
    const preferDark = mode() === 'dark' || (mode() === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    section(preferDark);
    section(!preferDark);
    const applyFilter = () => {
      themeQuery = search.value;
      const q = themeQuery.trim().toLowerCase();
      for (const grid of content.querySelectorAll('.theme-grid')) {
        let shown = 0;
        for (const card of grid.children) { const ok = !q || card.title.toLowerCase().includes(q); card.hidden = !ok; shown += ok; }
        grid.hidden = !shown;
        grid.previousElementSibling.hidden = !shown;
      }
    };
    search.addEventListener('input', applyFilter);
    applyFilter();
  }

  async function renderVoice() {
    const v = (draft.voice ||= {});
    const wst = await api.voice.whisper.status().catch(() => ({ available: false, models: [] }));
    if (tab !== 'voice') return; // switched tabs while loading
    const engine = v.engine === 'api' || v.engine === 'local' ? v.engine : (wst.available ? 'whisper' : 'local');
    const engineSeg = h('div.segmented', [['whisper', 'Whisper'], ['local', 'Vosk'], ['api', 'Provider API']].map(([id, label]) =>
      h('button' + (engine === id ? '.active' : ''), { on: { click: () => { v.engine = id; render(); } } }, label)));
    const auto = h('input.toggle', { type: 'checkbox' });
    auto.checked = !!v.autoSend;
    auto.addEventListener('change', () => (v.autoSend = auto.checked));
    const sub = {
      whisper: 'Whisper, on this computer: most accurate. Text appears when you stop speaking. Audio never leaves your machine.',
      local: 'Vosk, on this computer: words appear live as you speak, less accurate. Audio never leaves your machine.',
      api: 'Audio is sent to the provider below for transcription.',
    }[engine];
    add(content, inline('Speech recognition', sub, engineSeg));
    const punctToggle = () => { const t = h('input.toggle', { type: 'checkbox' }); t.checked = v.spokenPunctuation !== false; t.addEventListener('change', () => (v.spokenPunctuation = t.checked)); return t; };

    if (engine === 'whisper') {
      if (!wst.available) {
        add(content, h('div.conn-card', { style: { marginTop: '10px' } },
          h('b', 'The Whisper engine isn’t built on this machine.'),
          h('div.help', { style: { marginTop: '6px' } }, 'Run ', h('span.kbd', 'npm run build:whisper'), ' in the Operator folder (needs CMake and the Xcode command line tools), then reopen Settings. Until then, dictation uses Vosk.')));
        return;
      }
      const box = h('div.voice-models');
      const progress = new Map();
      const draw = async () => {
        const st = await api.voice.whisper.status().catch(() => wst);
        const installed = st.models.filter((m) => m.installed);
        const active = (installed.find((m) => m.id === v.whisperModel) || installed.find((m) => m.default) || installed[0])?.id;
        fill(box, ...st.models.map((m) => {
          const p = progress.get(m.id);
          const actions = [];
          if (m.installed) {
            actions.push(m.id === active ? h('span.vm-active', icon('check'), 'In use') : h('button.btn.btn-sm', { on: { click: () => { v.whisperModel = m.id; draw(); } } }, 'Use'));
            actions.push(h('button.btn.btn-sm.btn-ghost', { on: { click: async () => {
              if (!confirm(`Remove the Whisper ${m.name} model?`)) return;
              await api.voice.whisper.remove(m.id).catch((e) => toast(e.message, true));
              if (v.whisperModel === m.id) delete v.whisperModel;
              draw();
            } } }, 'Remove'));
          } else if (m.downloading || p) {
            actions.push(h('span.dl-bar', h('i', { style: { width: `${p ? Math.min(100, (p.received / p.total) * 100) : 0}%` } })),
              h('button.btn.btn-sm.btn-ghost', { on: { click: () => api.voice.whisper.cancel(m.id) } }, 'Cancel'));
          } else {
            actions.push(h('button.btn.btn-sm', { on: { click: async () => {
              progress.set(m.id, { received: 0, total: m.size * 1e6 });
              draw();
              const off = api.on('voice:progress', (ev) => { if (ev.engine === 'whisper' && ev.id === m.id && ev.total) { progress.set(m.id, ev); draw(); } });
              try {
                await api.voice.whisper.download(m.id);
                if (!installed.length) v.whisperModel = m.id;
                toast(`Whisper ${m.name} installed`);
              } catch (e) { toast(e.message, true); }
              finally { off(); progress.delete(m.id); draw(); }
            } } }, `Download · ${m.size} MB`));
          }
          return h('div.vm-row' + (m.installed ? '.installed' : ''),
            h('div.vm-name', h('b', m.name, m.default ? h('small', { style: { display: 'inline', marginLeft: '6px', fontFamily: 'var(--font)' } }, 'default') : null),
              h('small', m.installed ? `${(m.bytes / 1e6).toFixed(0)} MB on disk` : m.file),
              m.note ? h('small', { style: { fontFamily: 'var(--font)', whiteSpace: 'normal' } }, m.note) : null),
            h('div.vm-actions', actions));
        }));
      };
      const lang = h('input.input', { placeholder: 'Auto-detect (or e.g. de, fr, ja)', spellcheck: false, value: v.language || '' });
      lang.addEventListener('input', () => (v.language = lang.value.trim() || undefined));
      add(content, 
        h('div.theme-heading', 'Whisper models', h('small', 'Downloaded once from huggingface.co (whisper.cpp); used offline after that')),
        box,
        field('Language (Large v3 Turbo only)', lang, 'The English models always transcribe English.'),
        inline('Show words while you talk', 'Transcribe as you speak (draft text updates about once a second, then a final pass when you stop). Uses more CPU/GPU while recording; with the larger models the draft may lag behind.', (() => { const t = h('input.toggle', { type: 'checkbox' }); t.checked = v.whisperLive !== false; t.addEventListener('change', () => (v.whisperLive = t.checked)); return t; })()),
        inline('Spoken punctuation', 'Whisper adds punctuation itself; this also turns spoken “period”, “comma”, “new line”… into marks', punctToggle()),
        inline('Send automatically', 'Send the message as soon as transcription finishes', auto),
        h('div.help', { style: { fontSize: '12.5px', color: 'var(--text-3)', marginTop: '10px', lineHeight: 1.6 } },
          'Click the microphone in the message box or press ', h('span.kbd', '⌘⇧D'), ', speak, then click again or press ', h('span.kbd', '⌘⇧D'), ' to finish; ', h('span.kbd', 'Esc'), ' cancels. The model loads while you talk.'),
      );
      draw();
      return;
    }

    if (engine === 'local') {
      const punct = punctToggle();
      const box = h('div.voice-models', h('div.insp-empty', 'Loading models…'));
      const progress = new Map();
      const drawModels = async () => {
        const list = await api.voice.models().catch((e) => { fill(box, h('div.help', e.message)); return null; });
        if (!list) return;
        const installed = list.filter((m) => m.installed);
        const active = installed.find((m) => m.id === v.localModel)?.id || installed[0]?.id;
        const row = (m) => {
          const p = progress.get(m.id);
          const actions = [];
          if (m.installed) {
            if (m.id === active) actions.push(h('span.vm-active', icon('check'), 'In use'));
            else actions.push(h('button.btn.btn-sm', { on: { click: () => { v.localModel = m.id; drawModels(); } } }, 'Use'));
            actions.push(h('button.btn.btn-sm.btn-ghost', { title: 'Remove this model', on: { click: async () => {
              if (!confirm(`Remove the ${m.name} speech model?`)) return;
              await api.voice.removeModel(m.id).catch((e) => toast(e.message, true));
              if (v.localModel === m.id) delete v.localModel;
              drawModels();
            } } }, 'Remove'));
          } else if (m.downloading || p) {
            actions.push(h('span.dl-bar', h('i', { style: { width: `${p ? Math.min(100, (p.received / p.total) * 100) : 0}%` } })),
              h('button.btn.btn-sm.btn-ghost', { on: { click: () => api.voice.cancelDownload(m.id) } }, 'Cancel'));
          } else {
            actions.push(h('button.btn.btn-sm', { on: { click: async () => {
              progress.set(m.id, { received: 0, total: m.size * 1e6 });
              drawModels();
              const off = api.on('voice:progress', (ev) => { if (ev.id === m.id && ev.total) { progress.set(m.id, ev); drawModels(); } });
              try {
                await api.voice.download(m.id);
                if (!installed.length) v.localModel = m.id;
                toast(`${m.name} speech model installed`);
              } catch (e) { toast(e.message, true); }
              finally { off(); progress.delete(m.id); drawModels(); }
            } } }, `Download · ${m.size} MB`));
          }
          return h('div.vm-row' + (m.installed ? '.installed' : ''),
            h('div.vm-name', h('b', m.name), h('small', m.installed ? `${m.imported ? 'Imported · ' : ''}${(m.bytes / 1e6).toFixed(0)} MB on disk` : m.file), m.note ? h('small.vm-note', m.note) : null),
            h('div.vm-actions', actions));
        };
        fill(box, 
          ...installed.map(row),
          installed.length ? h('div.vm-sep', 'More languages') : null,
          ...list.filter((m) => !m.installed).map(row));
      };
      add(content, 
        h('div.theme-heading', 'Speech models', h('small', 'Downloaded once from alphacephei.com (Vosk); used offline after that')),
        box,
        h('div', { style: { display: 'flex', gap: '8px', margin: '8px 0 14px' } },
          h('button.btn.btn-sm', { on: { click: async () => {
            try { const r = await api.voice.importModel(); if (r) { v.localModel = r.id; toast(`Imported ${r.name}`); drawModels(); } }
            catch (e) { toast(e.message, true); }
          } } }, 'Import model…'),
          h('span.help', { style: { alignSelf: 'center' } }, 'Any Vosk model folder, .zip or .tar.gz, including larger, more accurate ones from alphacephei.com/vosk/models.')),
        inline('Spoken punctuation', 'Say “comma”, “period”, “question mark”, “new line” or “new paragraph”', punct),
        inline('Send automatically', 'Send the message when you stop dictating', auto),
        h('div.help', { style: { fontSize: '12.5px', color: 'var(--text-3)', marginTop: '10px', lineHeight: 1.6 } },
          'Click the microphone in the message box or press ', h('span.kbd', '⌘⇧D'), '. Words appear as you speak; click again or press ', h('span.kbd', '⌘⇧D'), ' to finish, ', h('span.kbd', 'Esc'), ' to cancel.'),
      );
      drawModels();
      return;
    }

    const prov = h('select.select', h('option', { value: '' }, 'Auto (OpenAI or Groq if set up, otherwise default provider)'),
      draft.providers.map((p) => h('option', { value: p.id }, p.name || p.baseURL)));
    prov.value = v.providerId || '';
    prov.addEventListener('change', () => (v.providerId = prov.value || undefined));
    const model = h('input.input.mono', { list: 'voice-models', placeholder: 'whisper-1 (OpenAI) · whisper-large-v3-turbo (Groq)', spellcheck: false });
    model.value = v.model || '';
    model.addEventListener('input', () => (v.model = model.value.trim() || undefined));
    const dl = h('datalist#voice-models', ['whisper-1', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-large-v3-turbo', 'whisper-large-v3', 'distil-whisper-large-v3-en'].map((m) => h('option', { value: m })));
    const lang = h('input.input', { placeholder: 'Auto-detect (or e.g. en, de, ja)', spellcheck: false });
    lang.value = v.language || '';
    lang.addEventListener('input', () => (v.language = lang.value.trim() || undefined));
    add(content, 
      field('Speech-to-text provider', prov, 'Uses the provider’s OpenAI-compatible /audio/transcriptions endpoint (Whisper API). OpenAI and Groq support it; most chat-only servers don’t.'),
      field('Transcription model', model, 'Leave empty for whisper-1, or whisper-large-v3-turbo on Groq.'), dl,
      field('Language', lang, 'Setting it improves accuracy and speed.'),
      inline('Send automatically', 'Send the message as soon as transcription finishes', auto),
      h('div.help', { style: { fontSize: '12.5px', color: 'var(--text-3)', marginTop: '10px', lineHeight: 1.6 } },
        'Click the microphone in the message box or press ', h('span.kbd', '⌘⇧D'), ' to start; click again or press ', h('span.kbd', '⌘⇧D'), ' to transcribe; ', h('span.kbd', 'Esc'), ' cancels. Audio is sent only to the provider above.'),
    );
  }

  async function renderStorage() {
    const box = h('div', h('div.insp-empty', 'Measuring…'));
    add(content, box);
    let info;
    try { info = await api.storage.info(); } catch (e) { box.textContent = e.message; return; }
    if (tab !== 'storage') return;
    box.textContent = '';
    const seg = (bytes, color, label) => h('div.storage-seg', { title: `${label}: ${fmtBytes(bytes)}`, style: { flex: `${Math.max(bytes, info.total * 0.01)} 1 0`, background: color } });
    const legend = (color, label, bytes) => h('span.storage-legend', h('i', { style: { background: color } }), `${label} ${fmtBytes(bytes)}`);
    const s = info.sessions;
    const run = (kind, btn, confirmText) => async () => {
      if (confirmText && !confirm(confirmText)) return;
      btn.disabled = true;
      try {
        // Browsing data goes through the browser's own (desktop-only) action, which also reloads open tabs.
        const r = kind === 'browser' ? await api.browser.clearData() : await api.storage.clear(kind);
        toast(kind === 'cache' ? 'Cache cleared · GPU shader caches are removed the next time Operator starts'
          : kind === 'models' ? `${r.count} speech model${r.count === 1 ? '' : 's'} removed`
          : kind === 'browser' ? 'Cleared Operator’s browsing data'
          : `${r.count} session${r.count === 1 ? '' : 's'} ${kind === 'history' ? 'trimmed' : 'deleted'}${r.skipped ? ` · ${r.skipped} running, skipped` : ''}`);
        if (kind !== 'cache' && kind !== 'models' && kind !== 'browser') onDataChanged?.(kind);
      } catch (e) { toast(e.message, true); }
      if (tab === 'storage') render();
    };
    const row = (title, desc, bytes, label, kind, confirmText, danger, disabled) => {
      const btn = h('button.btn.btn-sm' + (danger ? '.btn-danger' : ''), { disabled }, label);
      btn.addEventListener('click', run(kind, btn, confirmText));
      return h('div.field-inline', h('div.fi-text', h('span', title, h('span.storage-size', fmtBytes(bytes))), h('small', desc)), btn);
    };
    add(box, 
      h('div.storage-total', h('div', h('div.storage-big', fmtBytes(info.total)), h('div', { style: { fontSize: '12.5px', color: 'var(--text-3)' } }, 'Used by Operator on this computer')),
        h('button.btn.btn-sm', { on: { click: () => api.storage.reveal() } }, icon('folder'), document.body.classList.contains('platform-darwin') ? 'Show in Finder' : 'Open folder')),
      h('div.storage-bar', seg(s.bytes, 'var(--accent)', 'Sessions'), seg(info.cache, 'var(--blue)', 'Cache'), seg(info.models, 'var(--green, #3fa66a)', 'Speech models'), seg(info.browser, 'var(--orange, #d9893b)', 'Browser data'), seg(info.other, 'var(--text-3)', 'Other')),
      h('div.storage-legends', legend('var(--accent)', 'Sessions', s.bytes), legend('var(--blue)', 'Cache', info.cache), legend('var(--green, #3fa66a)', 'Speech models', info.models), legend('var(--orange, #d9893b)', 'Browser data', info.browser), legend('var(--text-3)', 'Other', info.other)),
      row('App cache', info.pendingGpuClear ? 'Web and code caches cleared. GPU shader caches will be removed when Operator next starts.' : 'Web, code and GPU shader caches, including the built-in browser’s. Safe to clear any time; rebuilt as needed.', info.cache, 'Clear cache', 'cache', null, false, false),
      row('Speech models', 'Downloaded and imported dictation models. They can be downloaded again in Settings → Voice.', info.models, 'Remove', 'models', 'Remove all dictation speech models?\n\nDownloaded models can be fetched again in Settings → Voice; imported models have to be imported again.', false, !info.models),
      row('Browser data', 'Cookies and site data in Operator’s built-in browser. Clearing signs you out of sites there.', info.browser, 'Clear', 'browser', 'Clear cookies and site data in Operator’s built-in browser?\n\nYou’ll be signed out of sites there. This cannot be undone.', false, !info.browser),
      row('Rewind snapshots & compacted history', `File snapshots for rewinding code (${fmtBytes(s.snapshots)}) and full history kept after compaction (${fmtBytes(s.archived)}). Conversations are kept; past messages can no longer restore files.`, s.history, 'Clear', 'history', 'Clear rewind snapshots and compacted history from all sessions?\n\nConversations stay, but rewinding to past messages will no longer restore files. This cannot be undone.', false, !s.history),
      row(`Sessions older than ${s.oldDays} days`, `${s.oldCount} session${s.oldCount === 1 ? '' : 's'} not opened in ${s.oldDays} days (pinned sessions are kept).`, s.oldBytes, 'Delete', 'old', `Permanently delete ${s.oldCount} session(s) older than ${s.oldDays} days? This cannot be undone.`, true, !s.oldCount),
      row('All sessions', `${s.count} session${s.count === 1 ? '' : 's'}. Settings and provider keys are kept.`, s.bytes, 'Delete all', 'all', `Permanently delete all ${s.count} session(s)? Running sessions are skipped. This cannot be undone.`, true, !s.count),
      h('div', { style: { marginTop: '12px', wordBreak: 'break-all', fontSize: '11.5px', color: 'var(--text-3)', fontFamily: 'var(--mono)' } }, info.path),
    );
  }

  // Web access: sign in from a browser, here or anywhere the computer can be reached.
  async function renderWeb() {
    const box = h('div', h('div.insp-empty', 'Loading…'));
    add(content, box);
    let st;
    try { st = await api.web.status(); } catch (e) { box.textContent = e.message; return; }
    if (tab !== 'web') return;
    box.textContent = '';
    const act = (fn, done) => async (e) => {
      const btn = e?.currentTarget; if (btn) btn.disabled = true;
      try { await fn(); if (done) toast(done); } catch (err) { toast(err.message, true); }
      if (tab === 'web') render();
    };

    const on = h('input.toggle', { type: 'checkbox', checked: st.enabled, disabled: !st.hasPassword && !st.enabled });
    on.addEventListener('change', act(() => api.web.update({ enabled: on.checked }), null));
    const state = st.enabled
      ? (st.running ? h('span.web-state.on', 'On') : h('span.web-state.err', st.error || 'Not running'))
      : h('span.web-state', 'Off');

    const pw = h('input.input', { type: 'password', placeholder: st.hasPassword ? 'New password' : 'At least 10 characters', autocomplete: 'new-password' });
    const pw2 = h('input.input', { type: 'password', placeholder: 'Type it again', autocomplete: 'new-password' });
    const setPw = h('button.btn.btn-sm', st.hasPassword ? 'Change password' : 'Set password');
    setPw.addEventListener('click', act(async () => {
      if (pw.value !== pw2.value) throw new Error('The passwords don’t match');
      await api.web.setPassword(pw.value);
    }, st.hasPassword ? 'Password changed · every browser was signed out' : 'Password set'));

    const port = h('input.input.mono', { type: 'number', min: 1024, max: 65535, value: st.port, style: { width: '110px' } });
    port.addEventListener('change', act(() => api.web.update({ port: port.value })));
    const lan = h('input.toggle', { type: 'checkbox', checked: st.lan });
    lan.addEventListener('change', act(() => api.web.update({ lan: lan.checked })));
    const cert = h('input.input.mono', { placeholder: '/path/to/cert.pem', value: st.tlsCert || '', spellcheck: false });
    const key = h('input.input.mono', { placeholder: '/path/to/key.pem', value: st.tlsKey || '', spellcheck: false });
    const saveTls = h('button.btn.btn-sm', 'Use certificate');
    saveTls.addEventListener('click', act(() => api.web.update({ tlsCert: cert.value, tlsKey: key.value }), cert.value ? 'HTTPS on' : 'HTTPS off'));

    // Tailscale: an HTTPS address for your devices or the internet, no router setup.
    const tsBox = h('div.ts-box', h('div.ts-head', h('strong', 'Tailscale'), h('span.ts-sub', 'Checking…')));
    (async () => {
      let ts;
      try { ts = await api.web.tailscale(); } catch (e) { ts = { installed: false, error: e.message }; }
      if (tab !== 'web') return;
      renderTailscale(tsBox, ts, st);
    })();

    const urls = st.urls.length
      ? h('div.web-urls', st.urls.map((u) => h('div.web-url', h('code', u),
        h('button.btn.btn-sm.btn-ghost', { on: { click: () => { navigator.clipboard.writeText(u); toast('Copied'); } } }, icon('copy'), 'Copy'))))
      : null;

    add(box,
      h('div.web-warn', icon('lock'), h('div',
        h('strong', 'Anyone who signs in has full control of Operator on this computer.'),
        ' They can chat with the agent, approve commands and edit files, just as if they were sitting here. Use a long, unique password.')),
      inline(h('span', 'Web access ', state), st.hasPassword ? 'Use Operator from a browser' : 'Set a password first', on),
      urls,
      st.enabled && st.running ? inline('Signed-in browsers', `${st.signedIn} signed in · ${st.connected} connected now`,
        h('button.btn.btn-sm', { disabled: !st.signedIn, on: { click: act(() => api.web.signOutAll(), 'Every browser was signed out') } }, 'Sign out all')) : null,
      h('h3.web-h', 'Password'),
      h('div.web-pw', pw, pw2, setPw),
      h('div.help', 'Changing the password signs out every browser.'),
      h('h3.web-h', 'Connection'),
      inline('Port', null, port),
      tsBox,
      inline('Allow other devices', 'Listen on this computer’s network addresses, not just on this computer. Leave off when using a tunnel.', lan),
      h('div.help.web-help',
        h('strong', 'Not using Tailscale? '), 'Any tunnel that gives you an HTTPS address works, such as ',
        h('code', `cloudflared tunnel --url http://localhost:${st.port}`),
        '. Don’t forward the port on your router without a certificate: the password would travel unencrypted.'),
      h('h3.web-h', 'HTTPS certificate (optional)'),
      h('div.web-pw', cert, key, saveTls),
      h('div.help', 'Only needed when browsers connect directly instead of through a tunnel. Leave both empty for plain HTTP.'),
    );
  }

  function renderTailscale(box, ts, st) {
    box.textContent = '';
    box.classList.remove('busy');
    const open = (u) => api.shell.openExternal(u);
    const head = (sub) => h('div.ts-head', h('strong', 'Tailscale'), sub ? h('span.ts-sub', sub) : null);
    if (!ts.installed) {
      add(box, head('Not installed'),
        h('div.help', 'Tailscale gives Operator an HTTPS address, for just your own devices or for anyone on the internet, with no ports to open on your router. It’s free for personal use.'),
        h('div.ts-actions', h('button.btn.btn-sm', { on: { click: () => open('https://tailscale.com/download/mac') } }, 'Get Tailscale'),
          h('button.btn.btn-sm.btn-ghost', { on: { click: () => render() } }, 'Check again')));
      return;
    }
    if (!ts.running) {
      add(box, head(ts.state === 'NeedsLogin' ? 'Signed out' : ts.state === 'Stopped' ? 'Not connected' : ts.state || 'Not running'),
        h('div.help', ts.state === 'NeedsLogin' ? 'Sign in to Tailscale, then come back here.' : 'Connect Tailscale from its menu bar icon, then come back here.'),
        h('div.ts-actions', ts.loginUrl ? h('button.btn.btn-sm', { on: { click: () => open(ts.loginUrl) } }, 'Sign in to Tailscale') : null,
          h('button.btn.btn-sm.btn-ghost', { on: { click: () => render() } }, 'Check again')));
      return;
    }
    const mode = ts.mode || 'off';
    const choose = async (next) => {
      if (next === mode) return;
      if (next === 'funnel' && !confirm('Share Operator on the internet?\n\nAnyone with the address can reach the sign-in page. The web access password is all that stands between them and full control of this computer.')) return;
      box.classList.add('busy');
      try { const r = await api.web.setTailscale(next); renderTailscale(box, r, st); if (r.result?.ok) toast(next === 'off' ? 'Stopped sharing through Tailscale' : 'Shared through Tailscale'); }
      catch (e) { toast(e.message, true); box.classList.remove('busy'); }
    };
    const retry = async () => {
      box.classList.add('busy');
      try { renderTailscale(box, await api.web.setTailscale(mode), st); } catch (e) { toast(e.message, true); box.classList.remove('busy'); }
    };
    const opt = (id, title, sub) => h('button.ts-opt' + (mode === id ? '.on' : ''), { disabled: !st.enabled && id !== 'off', on: { click: () => choose(id) } }, h('strong', title), h('span', sub));
    const res = ts.result || {};
    add(box, head(ts.dnsName || 'Connected'),
      h('div.ts-opts',
        opt('off', 'Off', 'Not shared through Tailscale'),
        opt('serve', 'Your devices', 'Private: only devices signed in to your Tailscale'),
        opt('funnel', 'Internet', 'Public HTTPS address (Tailscale Funnel)')),
      !st.enabled ? h('div.help', 'Turn on web access above to share it.') : null,
      ts.url && mode !== 'off' ? h('div.web-url', h('code', ts.url),
        h('div.ts-actions', h('button.btn.btn-sm.btn-ghost', { on: { click: () => { navigator.clipboard.writeText(ts.url); toast('Copied'); } } }, icon('copy'), 'Copy'),
          h('button.btn.btn-sm.btn-ghost', { on: { click: () => open(ts.url) } }, icon('globe'), 'Open'))) : null,
      mode !== 'off' && res.approveUrl ? h('div.ts-note',
        h('div', res.needs === 'funnel' ? 'Tailscale needs you to allow Funnel for your tailnet (once).' : 'Tailscale needs you to turn on HTTPS certificates for your tailnet (once).'),
        h('div.ts-actions', h('button.btn.btn-sm.btn-primary', { on: { click: () => open(res.approveUrl) } }, 'Allow in Tailscale'),
          h('button.btn.btn-sm', { on: { click: () => retry() } }, 'Try again'))) : null,
      mode !== 'off' && res.error ? h('div.ts-note.err', res.error) : null,
      mode === 'funnel' && ts.url ? h('div.help', 'Anyone with this address can reach the sign-in page. Keep the password long.') : null,
      mode === 'serve' && ts.url ? h('div.help', 'Open it on any device signed in to your Tailscale. It isn’t reachable from the internet.') : null,
    );
  }

  let renderedTab = null;
  function render() {
    // Re-rendering the same tab keeps its scroll position.
    const keep = renderedTab === tab ? content.scrollTop : 0;
    content.textContent = '';
    ({ voice: renderVoice, storage: renderStorage, providers: renderProviders, general: renderGeneral, instructions: renderInstructions, mcp: renderMcp, connectors: renderConnectors, appearance: renderAppearance, web: renderWeb })[tab]();
    renderedTab = tab;
    content.scrollTop = keep;
  }

  // Every edit saves on its own, shortly after it is made: there is no Save button.
  // Saves run one at a time, in order, so a slow one can't land after a newer one.
  let saving = Promise.resolve();
  let lastSaved = null;
  const snapshot = () => JSON.stringify([draft, newKeys]);
  function persist(close = false, { quiet = true } = {}) {
    saving = saving.then(async () => {
      const providers = draft.providers.map((p) => {
        const out = { ...p };
        delete out.hasKey;
        delete out._triedModels;
        out.apiKey = newKeys[p.id] !== undefined && newKeys[p.id] !== '' ? newKeys[p.id] : undefined;
        if (out.contextWindowOverride) out.contextWindowOverride = Number(out.contextWindowOverride); else delete out.contextWindowOverride;
        return out;
      });
      const { recentWorkspaces, lastWorkspace, windowBounds, ...rest } = draft;
      setStatus('Saving…');
      const saved = await api.config.update({ ...rest, providers });
      // Keep the draft's hasKey flags fresh
      for (const p of draft.providers) { const s = saved.providers.find((x) => x.id === p.id); if (s) p.hasKey = s.hasKey; }
      lastSaved = snapshot();
      onSaved(saved, { quiet });
      setStatus('All changes saved');
    }).catch((e) => { setStatus('Couldn’t save', true); toast(e.message, true); });
    if (close) saving.then(remove);
    return saving;
  }
  let saveTimer = 0;
  /** Save soon if anything changed; a burst of edits (typing, dragging a slider) saves once. */
  function scheduleSave(delay = 500) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = 0; if (snapshot() !== lastSaved) persist(); }, delay);
  }
  /** Save now if anything is still unsaved (closing, ⌘S). */
  function flush() {
    clearTimeout(saveTimer); saveTimer = 0;
    return snapshot() !== lastSaved ? persist() : saving;
  }
  lastSaved = snapshot();

  const status = h('span.settings-status', 'Changes save automatically');
  function setStatus(text, err = false) { status.textContent = text; status.classList.toggle('err', err); }

  const backdrop = h('div.modal-backdrop');
  const modal = h('div.modal',
    h('div.modal-head', h('h2', 'Settings'), h('button.btn.btn-icon', { on: { click: () => close() } }, icon('x'))),
    h('div.modal-body', nav, content),
    h('div.modal-foot', status, h('button.btn.btn-primary', { on: { click: () => close() } }, 'Done')),
  );
  add(backdrop, modal);
  // Edits happen in each control's own handlers, which change `draft`. Watching the events that
  // cause them catches every control, including ones added later. Handlers run first (bubble phase),
  // and the save waits a moment, so it sees the change. API keys save when you leave the field,
  // not on every keystroke.
  modal.addEventListener('input', (e) => { if (e.target.type !== 'password') scheduleSave(); });
  modal.addEventListener('change', () => scheduleSave(150));
  modal.addEventListener('click', () => scheduleSave(150));
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
    if (e.key === 's' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); flush(); }
  };
  function remove() {
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
  }
  /** Closing keeps every change: anything not yet saved is saved first. */
  function close() {
    remove();
    flush();
  }
  document.addEventListener('keydown', onKey, true);
  document.getElementById('modal-root').append(backdrop);
  renderNav();
  render();
}

let mql;
let lastCfg = {};
/** Apply mode (system/light/dark) + chosen light/dark palettes. Accepts a config object (or a bare mode string). */
export function applyTheme(cfg = {}) {
  if (typeof cfg === 'string') cfg = { theme: cfg };
  lastCfg = cfg;
  mql ||= window.matchMedia('(prefers-color-scheme: dark)');
  const set = () => {
    const mode = lastCfg.theme || 'system';
    const dark = mode === 'dark' || (mode === 'system' && mql.matches);
    const t = findTheme(dark ? lastCfg.themeDark : lastCfg.themeLight, dark);
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.palette = t.id;
    for (const [k, v] of Object.entries(themeVars(t))) root.style.setProperty(k, v);
    root.style.setProperty('--on-accent', onAccent(t));
    document.body.style.background = t.c.bg;
  };
  mql.onchange = set;
  set();
}
