# Security

Side chat is local code. It runs inside OpenCode Rune with the privileges of the user who launched the app, and it talks only to the OpenCode server the app is already connected to — it has no network of its own and sends nothing anywhere else.

Its only writes go through that server's API: forking and creating sessions, sending prompts, answering questions and permission requests, and hiding its own side chats from the session list. That is the `server-write` capability declared in `sidechat/plugin.toml`, which the host asks you to approve when you enable the plugin. Reading sessions and models, copying text and the UI need no privileged capability.

The only data it keeps outside a conversation is which chat the right-edge column shows and its width, in the plugin's data folder (via the host Store), outside the plugin folder.

Review the source before you install it. Do not install it into the application directory, and do not enable it both from the profile and from `--plugin-dir`.

## Reporting a vulnerability

Report vulnerabilities privately with a GitHub Security Advisory on this repository. Please do not file a public issue for a problem that is still unfixed. We will acknowledge a report within 7 days.

In the report, include the plugin version, the Rune version, and a minimal way to reproduce the issue. Do not include real session transcripts, session ids, or credentials.