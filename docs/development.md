# Development

[← Back to README](../README.md)

## Commands

```bash
npm install
npm start          # or: npm run dev  (opens DevTools)
npm test           # unit + headless end-to-end agent tests against a mock server
```

## Native dependencies

`npm install` also builds the Whisper dictation engine and patches the Vosk bundle; see [Voice input → How the engines are built](voice.md#how-the-engines-are-built).

## Working on the UI without a real model

For UI work without a real model: `node test/mock-server.js 8787` and add a provider with base URL `http://127.0.0.1:8787/v1`.

## Source layout

```
src/main/      main process: agent.js (loop), llm.js (client), tools/, permissions.js, mcp.js, prompt.js, store.js, main.js (IPC)
src/preload.js typed IPC bridge
src/renderer/web-api.js  the same bridge for browsers (web access), over src/main/webserver.js
src/renderer/  UI (vanilla ES modules, no build step): app.js, transcript.js, settings.js, markdown.js
test/          node:test suites + scriptable mock OpenAI server
```
