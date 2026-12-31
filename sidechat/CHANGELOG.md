# Changelog

## 0.5.3 - 2026-12-31

- **Scripts say what they did.** A finished script reads as its calls ("Explored 2 files · Edited 1 file") instead of
  "Ran 1 command", and opens into the list, with the ones that failed in red.

## 0.5.2 - 2026-12-28

### Changed

- The second chat does less work when it redraws: the timeline and the session list are built again only when they change.

## 0.5.1 - 2026-12-22

- **Clearer menu names.** The side panel's + menu and the session menus now say what each action does: "Fork side chat"
  creates a fork of the thread, and "Open beside" (Ctrl+Alt+D) opens any chat in the column at the right edge.
  "Second chat" and the old "Side chat" menu entries are gone.
- **The dock's edge no longer flickers.** Dragging the second chat's left edge repainted its hover fill on every move;
  the edge now only changes the cursor.
- **Composer fixes.** The card takes the raised fill in dark and the page's own in light, like the session composer;
  a long reply's bubble keeps its width; a draft's words no longer leak into the session it becomes, nor survive a
  plugin reload into another chat's field.

## 0.5.0 - 2026-12-22

- **A second chat, in any project.** A column at the window's right edge keeps its own project and session while the
  main chat moves between tabs. Its list groups every session by project, searches them, and starts a new session in
  any of them or in another folder. Its width is dragged, and the chat and the width come back after a restart.
- **Open beside.** A session's menu opens it in the column; the side panel's + menu and `mod+alt+d` open the column.
- **Swap.** One button trades the two chats.
- **Questions are answered in place.** The agent's questions show their options, several answers, your own words and
  the number keys, where the composer was. Permission requests from subagents show too.
- **Enter sends, Shift+Enter breaks the line.**
- **Reads only what is new.** A reply is drawn from the server's events. The messages are read when it starts and when it
  ends, not every time something changes. Long chats load their earlier messages on request.
- **Errors are said.** A chat that cannot be read says why and offers to retry.
- Fixed: Add never opened the system's file picker; the model's effort disappeared from the composer after the
  catalog changed; side chats came back to the sidebar after a restart.

## 0.4.0 - 2026-12-18

- **OpenCode Rune 1.22 (plugin API contract 1.22).** The plugin now requires Rune 1.22 or later.
- **Side chats are hidden with ownership, not archived.** On creation a fork is marked with
  `Sessions.SetOwner(forkId, { hideFromList: true, badge: "side" })`, so it stays out of the session list while
  remaining an active session. Archiving after a turn and the one-time sweep are kept only as a fallback on hosts
  that lack `SetOwner`. Closing a side chat tab clears its ownership with `Sessions.SetOwner(id, null)`.
- **Ask in side chat from more places.** New `session.message` menu item "Ask in side chat" (forks the message's
  session and asks its text), `session.row` menu item "Side chat" (forks that session), and `composer.add` menu
  item "Side chat" (forks the session of `App.Route()`). `start()` now takes the parent session id and the
  optional question.
- `capabilities` is still just `server-write`: `Sessions.SetOwner`, the new menus and `App.Route()` need no new
  capability.

## 0.3.2 - 2026-12-17

- **Loads and works on OpenCode Rune 1.1.1:** `plugin.toml` now declares `capabilities = ["server-write"]`.
  Rune 1.1.1 default-denies privileged host capabilities to third-party plugins, so without the declaration
  every mutating `Server.RequestAsync` call was refused at runtime (fork, prompt, stop, permission reply,
  model switch, rename and archive) even while the plugin showed as enabled. Read-only GETs,
  `Server.Resource`/`OnEvent`, `Servers.Current`, `Models`, `Sessions`, `System.CopyText`, the optional
  `System.PickFileAsync` probe, `Store` and the UI services need no capability.

## 0.3.1 - 2026-12-03

- **Subagents are named.** A session opened from Task graph has no side chat metadata, so its tab now takes the
  session's own title instead of the generic "Side chat".

## 0.3.0 - 2026-12-03

First public release.

- Side chat for the routed session, drawn as a session page beside the thread it came from: timeline, composer, agent and model pickers, Add, Send and Stop.
- The main thread keeps working and never sees what is asked there: a side chat is a fork, not a reply.
- Ships the JavaScript modules that Rune dev-1391 and later load, next to the Luau tree that 1.13 builds load.
