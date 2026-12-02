# Packaging

[← Back to README](../README.md)

## macOS

```bash
npm run dist
```

Builds `dist/Operator-<version>-arm64.dmg`, a disk image with the app and an Applications shortcut to drag it onto, plus `dist/mac-arm64/Operator.app` itself (Apple Silicon); `npm run dist:dir` makes just the app. It uses electron-builder: patches the Vosk bundle, builds the Whisper engine if needed, packs `src/` into `app.asar`, ships `whisper-server` in `Contents/Resources/whisper/`, declares local network use (macOS asks once before the app can reach a model server on your LAN, e.g. `10.x` / `192.168.x`; Operator connects to a LAN provider at startup so macOS asks right away, and if access is blocked it shows a dialog that opens the Local Network settings, keeps checking, and retries the failed message once allowed), adds the app icon (`assets/icon.icns`: the logo, `operator-logo.svg`, on a full-bleed background, since current macOS rounds a full 1024×1024 square itself and shrinks framed icons onto a grey tile; `scripts/build-icon.js` rebuilds the in-app logo `src/renderer/logo.svg`, the favicon and the macOS, Windows and Dock icons from `operator-logo.svg` whenever it changes, `npm run icon` forces it, and it needs `brew install librsvg imagemagick`) and the microphone permission text. Without a Developer ID certificate the app is **ad-hoc signed** (`scripts/adhoc-sign.js`): it runs on the Mac that built it, but on other Macs, after copying it from the DMG to Applications, macOS blocks it as from an unidentified developer. Right-click → Open, or System Settings → Privacy & Security → Open Anyway, or `xattr -dr com.apple.quarantine /Applications/Operator.app`. To distribute it, set `CSC_NAME` (or `CSC_LINK`) to a Developer ID Application certificate, enable `hardenedRuntime`, and notarize.

## Windows

Build on a Windows PC (x64), in PowerShell or cmd:

```bash
npm install
```

```bash
npm run dist:win
```

You need Node.js 20+ and Git for Windows. The build makes `dist/Operator-Setup-<version>-x64.exe`, an installer that lets you choose the install folder and adds Start menu and desktop shortcuts. It also makes `dist/Operator-<version>-win-x64.zip`, a portable copy you just unzip. For Windows on ARM, run `npm run dist:win:arm64`. For an old 32-bit PC, run `npx electron-builder --win --ia32` after a `dist:win` run.

- **Offline Whisper dictation is optional.** With [CMake](https://cmake.org/download/) and Visual Studio Build Tools ("Desktop development with C++") installed, `npm install` and `dist:win` build `whisper-server.exe` and bundle it. Without them the build still succeeds: Vosk dictation and a provider's transcription API still work.
- **Commands run in Git Bash** when Git for Windows is installed, so the agent's bash commands work as written. Otherwise they run in PowerShell 7, then Windows PowerShell, then `cmd`. The system prompt names the shell so the model writes matching commands. `OPERATOR_SHELL` picks one by path.
- **The installer is unsigned,** so Windows SmartScreen shows "Windows protected your PC" the first time (More info → Run anyway). To sign it, set `CSC_LINK` and `CSC_KEY_PASSWORD` to a code-signing certificate before building.
- **On Windows, Operator quits when its window closes,** and scheduled tasks only run while it's open.
- **`npm test` needs Git for Windows,** because some tests run bash commands. The tests that use stand-in shell scripts for `gh` and Tailscale skip themselves on Windows.
