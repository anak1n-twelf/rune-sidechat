# Contributing

Side chat is licensed under the MIT License in `LICENSE`. By submitting a contribution you agree that it may be distributed under that license, and that you have the rights needed to submit it.

## Changes

- Keep the diff small.
- The plugin is JS only (`init.js`, Psychoscript runtime); there is no `.luau` tree.
- Add every user-facing string to both `sidechat/locales/en.json` and `sidechat/locales/es.json`.
- There is no automated UI test. Load the plugin and look at the app (`dev/check.ps1 -Only sidechat`).
- `plugin.toml` `version` and the `CHANGELOG.md` heading move together.
- Do not commit credentials, real session ids, unscrubbed session recordings, or personal absolute paths. Test fixtures use placeholder ids (`ses_fixture0001`, …).

## Reports

Use the issue templates for bugs and features. Report vulnerabilities through GitHub Security Advisories, as described in `SECURITY.md`.