# Voice input

[← Back to README](../README.md)

Voice input works offline. Click the mic or press ⌘⇧D to dictate. The default engine is **Whisper** (whisper.cpp, native, Metal on Apple Silicon) with the **small.en** model (190 MB, downloaded once from Hugging Face on first use): words appear in the message box as you talk (the draft is re-transcribed about once a second and settled at pauses, so long dictation stays fast), and the final punctuated text is in place well under a second after you stop. Turn the live draft off in Settings → Voice to transcribe only when you stop. **Vosk** (WebAssembly) is the fallback when Whisper isn't built, with smaller models (12 languages), and a provider's Whisper-compatible `/audio/transcriptions` API remains an optional online engine. Choose in Settings → Voice; audio never leaves the machine with the offline engines. Spoken punctuation ("comma", "period", "new line"…) works with all of them.

## How the engines are built

`npm install` also builds the native Whisper engine (`scripts/build-whisper.js`: downloads the pinned, checksummed whisper.cpp release and builds a static `whisper-server` into `vendor/whisper/`; needs CMake and a C++ compiler; rerun with `npm run build:whisper`). If it can't build, dictation falls back to Vosk. For a packaged app, ship `vendor/whisper/<platform>-<arch>/` as `resources/whisper/`. The engine runs as a helper on 127.0.0.1 behind a random secret path, starts on first use, and stops after 10 idle minutes or when the app quits.

`npm install` also runs `scripts/patch-vosk.js`, which builds `src/renderer/vendor/vosk.js`: the vosk-browser bundle with its three code-from-string spots replaced by equivalent closures, so the renderer keeps a strict CSP without `unsafe-eval`.
