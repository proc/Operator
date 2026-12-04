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
- **Visualizer backgrounds**: 17 animated scenes behind the app, driven by what you type and what the agent does.

## Visualizers

Turn one on in **Settings → Appearance → Visualizer background**, either always or only while an agent is working. Most scenes play the text like music: every character you type or the model streams hits a band of a spectrum, and tool calls hit like kicks.

The **Operator** scene draws the agent itself. The core glows with token throughput and a lattice fires with each streamed chunk. Rings around it show the context window, the cache-hit share and the plan's todos. Running tools orbit as tethered satellites and sub-agents as moons. Changed files appear with their +/- lines, and other running sessions show as planets.

<p align="center"><img src="docs/images/visualizer-operator.png" alt="The Operator visualizer behind a busy session: two background sub-agents, a running bash satellite, changed files, and two other sessions orbiting as planets" width="900"></p>

<table>
  <tr>
    <td><img src="docs/images/visualizer-synthwave.png" alt="Synthwave visualizer"><p align="center">Synthwave</p></td>
    <td><img src="docs/images/visualizer-blackhole.png" alt="Black Hole visualizer"><p align="center">Black Hole</p></td>
  </tr>
  <tr>
    <td><img src="docs/images/visualizer-aurora.png" alt="Aurora visualizer"><p align="center">Aurora</p></td>
    <td><img src="docs/images/visualizer-jellyfish.png" alt="Jellyfish visualizer"><p align="center">Jellyfish</p></td>
  </tr>
  <tr>
    <td><img src="docs/images/visualizer-supernova.png" alt="Supernova visualizer"><p align="center">Supernova</p></td>
    <td><img src="docs/images/visualizer-lightning.png" alt="Lightning visualizer"><p align="center">Lightning</p></td>
  </tr>
</table>

The other scenes are Nebula, Galaxy, Hyperspace, Halo, Ridgeline, Fireworks, Plasma, Kaleidoscope, Flow Field and Ferrofluid.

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
