<p align="center"><img src="src/renderer/logo.svg" alt="Operator" width="220"></p>

# Operator

A desktop agentic coding harness (in the spirit of Claude Code / Codex) built on Electron. Works with any **OpenAI-compatible** `/chat/completions` endpoint: OpenAI, OpenRouter, Groq, DeepSeek, Together, Mistral, xAI, Gemini, Ollama, LM Studio, vLLM, etc. It also has a native Claude (Anthropic API) provider.

<p align="center"><img src="screenshot1.png" alt="Operator mid-task: the agent's thinking and bash steps in the chat, with tasks, changed files, context and usage in the side panel" width="900"></p>

## Quick start

```bash
npm install
npm start          # or: npm run dev  (opens DevTools)
npm test           # unit + headless end-to-end agent tests against a mock server
```

Open **Settings → Providers**, pick a preset or enter a base URL, API key and model, then **Test connection**.

## Highlights

- **Agent loop and tools**: streaming, thinking, file and shell tools, MCP, sub-agents, self-healing tool calls, automatic context compaction.
- **Permissions**: Ask / Auto-edit / Plan / Bypass modes, inline diff previews, per-command "always allow" rules.
- **Projects and sessions**: persisted, searchable sessions grouped by project, with change tracking and one-click revert.
- **Connectors**: Gmail, Google Calendar, GitHub, and a built-in browser the agent can drive.
- **Background and scheduled tasks**, **deep research** with citations, and reading of PDF and Office documents.
- **Offline voice input** with Whisper or Vosk.
- **Web access**: use Operator from a browser on another device, with built-in Tailscale support.

## Documentation

| Page | Covers |
| --- | --- |
| [Agent and tools](docs/agent.md) | Agent loop, tools, self-healing calls, permissions, context management, project instructions, background and scheduled tasks, deep research, documents |
| [Interface](docs/interface.md) | Chat window, transcript views, syntax highlighting, file links, composer, attachments, projects, sessions, change tracking |
| [Providers](docs/providers.md) | OpenAI-compatible endpoints and the native Claude provider |
| [Connectors](docs/connectors.md) | Gmail, Google Calendar, GitHub, built-in browser |
| [Voice input](docs/voice.md) | Whisper and Vosk dictation |
| [Web access and security](docs/web-access.md) | Remote access, Tailscale, security model |
| [Development](docs/development.md) | Commands, native dependencies, mock server, source layout |
| [Packaging](docs/packaging.md) | Building for macOS and Windows |
| [OAuth setup](docs/oauth-setup.md) | GitHub and Google sign-in setup for whoever builds Operator |
