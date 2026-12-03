# Side chat for OpenCode Rune

**Ask beside the thread you are in.** A side chat forks the session you are looking at and opens it as a page next to the original, so the question stays out of the conversation you are working in.

## What it does

- **Fork, not reply.** The side chat is a copy of the session at the moment you open it. What you ask there never goes back to the main thread.
- **A real session page.** Timeline, composer, agent and model pickers, Add for context, Send and Stop: the same furniture as a normal chat.
- **Beside the thread.** It lives in the side panel of the session it came from, so you can read both at once.
- **The main thread keeps working.** The fork is a separate session in the OpenCode server; the original continues untouched.

## Install

1. Copy this folder into the Rune plugins folder:
   - Windows: `%APPDATA%\rune-opencode\plugins\sidechat`
2. Open **Settings › Extensions › Plugins** and enable **Side chat**.
3. Reload the app if the tab does not appear.

Requires OpenCode Rune 1.13 or later. The plugin ships the `.js` modules that Rune dev-1391 and later load, next to the `.luau` tree that older builds load; each build picks its own language.

## Privacy

The plugin talks only to the OpenCode server the app is already connected to. Nothing is sent anywhere else, and it keeps no data of its own beyond the side chat session the server stores.

## License

MIT. See [LICENSE](LICENSE).
