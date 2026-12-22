<div align="center">

# Side chat

**Two projects, two chats, one window: fork the session you are in and ask beside it, or keep a second chat in its own column.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/anak1n-twelf/rune-sidechat?label=release)](https://github.com/anak1n-twelf/rune-sidechat/releases/latest)
[![OpenCode Rune](https://img.shields.io/badge/OpenCode%20Rune-1.22%2B-6f42c1)](https://github.com/anomalyco/opencode-rune)
[![Platform](https://img.shields.io/badge/platform-Windows-2ea44f)](sidechat/README.md#install)

[Feature tour](#feature-tour) · [Install](#install) · [Install with an agent](#install-with-an-agent) · [Updating](#updating) · [Repository](#repository-layout) · [Docs](#project-docs) · [Español](sidechat/README.es.md)

</div>

Side chat gives a session a second place to be. **Fork side chat** copies the thread you are looking at and opens the copy beside it, so a side question never enters the conversation you are working in. **Open beside** keeps any other session — from any project — in a column at the right edge while the main chat changes tabs.

It is a thin layer over real OpenCode sessions: no second runtime, no database, no server of its own. The fork is a session on the same OpenCode server, hidden from the session list; the original continues untouched.

- **Fork, not reply.** What you ask in the side chat stays there; the main thread never sees it.
- **Two chats, one window.** The column at the right keeps its own project and session while you work in the main one.
- **Answers in place.** The agent's questions and permission requests are answered where you are reading.

## Feature tour

### Fork side chat

**Fork side chat** (`Ctrl+Alt+S`) — from the side panel's + menu, a session's row, a message's menu or the composer's + menu — forks the session at that moment. The fork carries the whole conversation as context and shows only what comes after, in a tab of the side panel, with a composer of its own. The main thread keeps working without ever seeing the question.

### Open beside

**Open beside** (`Ctrl+Alt+D`), or from any session's menu, opens the column at the window's right edge. Its list groups your sessions by project; continue one or start a new one in any folder. The chat and the column's width persist across tabs and restarts, and one button swaps it with the main chat.

### A real session page

The side chat and the column draw the same furniture as a normal chat: timeline, composer, agent and model pickers, Add for context, Send and Stop. Enter sends and Shift+Enter writes a line; while a turn runs, the composer becomes a follow-up.

### Answers in place

Questions from the agent show their options — several answers, your own words and the number keys — where the composer was, and permission requests from subagents show too, in the column or the panel instead of pulling you back to the main thread.

One limit to know: plugin editors are text fields, so pasting an image into the composer does nothing. Use **Add** to attach files instead.

## Install

1. Copy `sidechat/` into your Rune plugins folder, **or** start Rune with `--plugin-dir` pointing at the folder that contains it. Never both.
   - Plugins folder: `%APPDATA%\rune-opencode\plugins\sidechat`.
   - Or the folder you passed to `--plugin-dir`.
2. Restart Rune and open **Settings › Extensions › Plugins** to enable **Side chat**. On Rune 1.1.1 and later the app asks you to approve the `server-write` capability: it is needed to fork or create sessions, send prompts and answer questions on the OpenCode server.
3. Open a session and run **Fork side chat** (`Ctrl+Alt+S`) or **Open beside** (`Ctrl+Alt+D`).

Requirements: **Windows**, **OpenCode Rune 1.22+**. Full guide in [`sidechat/README.md`](sidechat/README.md).

## Install with an agent

Copy this prompt into OpenCode (or any agent with shell access) on the Windows machine. GitHub adds a copy button to the block.

```text
Install the Side chat plugin for OpenCode Rune on this Windows machine.

Source: https://github.com/anak1n-twelf/rune-sidechat (latest release)
Target: %APPDATA%\rune-opencode\plugins\sidechat

1. Read the latest release with the GitHub API. Pick the asset named sidechat-*.zip and download it to a temp folder.
2. Check that the zip contains sidechat/plugin.toml and sidechat/init.js, and read the version from plugin.toml.
3. If the target exists and is a junction or reparse point, stop and tell me: that is a development checkout and I should update it with git pull instead. Do not replace it.
4. If the target exists as a normal folder, copy it to %APPDATA%\rune-opencode\plugin-backups\sidechat-<timestamp> first.
5. Replace the target with the sidechat/ folder from the zip.
6. Do not touch %USERPROFILE%\.config\opencode. Do not start, restart or reconfigure Rune.
7. Report the installed version and tell me to reload: Settings > Extensions > Plugins > Side chat > Reload (or restart Rune).

If anything fails, stop and show me the error. Do not delete anything outside the target and the backup folder.
```

The agent needs PowerShell and network access; no admin rights.

## Updating

Rune updates the app, not its plugins: a plugin is a folder the host reads at startup. A new release is installed by replacing the `sidechat` folder and reloading (**Settings › Extensions › Plugins › Side chat › Reload**). The dock's chat and width live in the plugin's data folder, outside the plugin, so they survive. From a checkout:

```powershell
powershell -ExecutionPolicy Bypass -File dev/update.ps1 -Check
powershell -ExecutionPolicy Bypass -File dev/update.ps1
```

It downloads the latest release, backs up the installed folder, replaces it and prints the reload step. It refuses to replace a junction (the development setup).

## Repository layout

| Path | What it is |
| --- | --- |
| `sidechat/` | The plugin: `plugin.toml`, JS modules, locales, README (EN/ES), CHANGELOG |
| `sidechat/init.js` | Window half: side panel, commands, menus, server calls |
| `sidechat/chat.js` | The session page both surfaces draw: timeline and composer |
| `sidechat/dock.js` | The second chat: the column at the window's right edge |
| `sidechat/feed.js` | Draws replies from the server's events |
| `sidechat/model.js` | Pure model: rows, metadata, formatting |
| `sidechat/picker.js` | Agent, model and effort pickers and their flyouts |
| `sidechat/question.js` · `sidechat/answers.js` | Questions and approvals answered in place |
| `sidechat/locales/` | Every user-facing string, in English and Spanish |
| `dev/check.ps1` | Loads the plugin in an isolated Rune instance and prints what the host logs about it |
| `dev/update.ps1` | Downloads the latest release, backs up and replaces the installed plugin |
| `plugin.schema.json` | Schema for `plugin.toml` (editor hint) |
| `.github/` | Issue and PR templates |

## Project docs

- [Manual](sidechat/README.md) — features, install, compatibility and privacy.
- [Security](SECURITY.md) — what the plugin can do, and how to report a vulnerability.
- [Contributing](CONTRIBUTING.md) — license of contributions, locales and the test plan.
- [Code of conduct](CODE_OF_CONDUCT.md).
- [Changelog](sidechat/CHANGELOG.md) — release history, newest first.

## Development

```powershell
powershell -ExecutionPolicy Bypass -File dev/check.ps1 -Only sidechat -Root "$env:TEMP\rune-sidechat-check"
```

Use a different `-Root` per run. The isolated instance replaces the OpenCode background service while it runs, so do not run it from inside the app you are using.

There are no automated UI tests: load the plugin and look at the app. Keep changes small, plain JavaScript on the Psychoscript runtime, and add every user-facing string to both locales.

## License

MIT. See [`LICENSE`](LICENSE).