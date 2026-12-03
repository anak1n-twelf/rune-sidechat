# Changelog

## 0.3.1 - 2026-12-03

- **Subagents are named.** A session opened from Task graph has no side chat metadata, so its tab now takes the
  session's own title instead of the generic "Side chat".

## 0.3.0 - 2026-12-03

First public release.

- Side chat for the routed session, drawn as a session page beside the thread it came from: timeline, composer, agent and model pickers, Add, Send and Stop.
- The main thread keeps working and never sees what is asked there: a side chat is a fork, not a reply.
- Ships the JavaScript modules that Rune dev-1391 and later load, next to the Luau tree that 1.13 builds load.
