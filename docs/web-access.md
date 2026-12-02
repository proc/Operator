# Web access and security

[← Back to README](../README.md)

## Web access

use Operator from a browser on another computer or phone. Turn it on in Settings → Web access and set a password (10+ characters, stored as a scrypt hash in `web.json`). Signing in gives **full control** (chat, approve commands, edit files on this computer), so it's off by default and listens only on this computer unless *Allow other devices* is on. **Tailscale** is built in: with Tailscale installed and signed in, pick *Your devices* (private, `tailscale serve`: only devices on your tailnet) or *Internet* (`tailscale funnel`: a public `https://<machine>.<tailnet>.ts.net` address) in Settings → Web access. No router setup or certificates; Operator finds Tailscale's CLI, skips HTTPS ports another service already uses, shows Tailscale's one-time approval link when Funnel or HTTPS isn't allowed for the tailnet yet, follows port changes, and removes only its own mapping when turned off (never `tailscale serve reset`). Other tunnels work too (`cloudflared tunnel --url http://localhost:8710`), or a TLS certificate; don't forward the port without one. Sign-ins are rate-limited (5 tries, then a growing wait), last a week in an HttpOnly, SameSite=Strict cookie, and end when Operator restarts or the password changes. Things that open windows on the computer itself (folder pickers, Finder, browser sign-ins) and the web-access settings stay in the app; in a browser you type a folder path instead.

## Security

context-isolated sandboxed renderer, strict CSP, model HTML escaped, API keys encrypted via the OS keychain (`safeStorage`).
