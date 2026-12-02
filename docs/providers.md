# Providers

[← Back to README](../README.md)

## OpenAI-compatible endpoints

Operator works with any **OpenAI-compatible** `/chat/completions` endpoint: OpenAI, OpenRouter, Groq, DeepSeek, Together, Mistral, xAI, Gemini, Ollama, LM Studio, vLLM, etc.

Open **Settings → Providers**, pick a preset or enter a base URL, API key and model, then **Test connection**.

## Claude (Anthropic API)

Claude is a native provider (Settings → Providers → Add provider → Claude) using the official `@anthropic-ai/sdk` and the Messages API rather than an OpenAI-compatible shim. Tool use with streamed inputs, visible (summarized) thinking that is replayed with its signatures on later turns, automatic prompt caching, context windows from the Models API, refusal handling with server-side fallbacks on the models that support them, and the thinking level mapped per model (adaptive thinking + effort; `between_tools` / `disabled` / budgets where those apply). Uses an API key from platform.claude.com, ANTHROPIC_API_KEY, or **Sign in with Anthropic**: a browser sign-in to your Anthropic API account through the official [`ant` CLI](https://github.com/anthropics/anthropic-cli) (`brew install anthropics/tap/ant`), stored as its own `operator` profile so your default `ant` profile is untouched; tokens refresh automatically and Sign out revokes only that profile. Either way usage is billed to the API account. claude.ai Pro/Max subscriptions can't be used as an API provider.
