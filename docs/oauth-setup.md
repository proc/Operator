# OAuth setup (for whoever builds Operator)

[← Back to README](../README.md)

## GitHub sign-in

*Sign in with GitHub* uses GitHub's device flow, which needs only an OAuth App's client id (no secret ships in the app). Create an OAuth App at github.com/settings/developers, tick **Enable Device Flow**, and provide its client id as `OPERATOR_GITHUB_CLIENT_ID` or in `github-oauth.json` at the project root (`{"client_id": "…"}`; git-ignored, bundled by `npm run dist`). Without it the button is hidden and people use a token or the GitHub CLI.

## Google sign-in

"Sign in with Google" needs one Google OAuth client for the app, created once:

1. In the Google Cloud console, create a project, enable the **Gmail API** and the **Google Calendar API**, and configure the **OAuth consent screen** (app name, support email, and the `gmail.modify`, `calendar.events` and `calendar.readonly` scopes).
2. Create credentials → **OAuth client ID** → application type **Desktop app**, and download its JSON.
3. Save it as `google-oauth.json` in the project root (git-ignored; packaged into the app by `npm run dist`), or set `OPERATOR_GOOGLE_CLIENT_ID` / `OPERATOR_GOOGLE_CLIENT_SECRET`.

The calendar scopes are *sensitive* scopes (they need Google's verification to drop the "unverified app" warning, but no security assessment). Gmail's `gmail.modify` scope is a *restricted* scope: until Google verifies the app (including a security assessment), sign-in shows an "unverified app" warning and is limited to the test users you list on the consent screen (up to 100).
