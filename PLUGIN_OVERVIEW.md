# Prompt Cache Timer

See how long each thread's prompt cache stays warm. Reply before the countdown
runs out, and the next turn reads its context from cache. Wait too long, and
the next turn re-reads the whole context uncached: slower and more expensive.

## Where it shows

- **Composer**: a clock chip beside the send button (`42m`, `~18m`, `3:12`, `Expired`).
  Click it for the TTL, where the TTL came from, when the last request started,
  when the cache expires, last-turn cache tokens, and a per-thread override.
- **Thread context**: in the context row above the composer, or as a row in the
  thread context card.
- **Info tab**: a "Prompt cache" row.
- **Sidebar**: a badge on thread rows while the cache is warm or recently
  expired. You can change when it shows in settings. It needs Organize → Rows → Metadata.
- **Thread menu**: "Prompt cache TTL" (Auto, 5 min, 30 min, 1 hour, 12 hours, 24 hours, Hide).

## Providers

- **Claude Code and Pi**: exact. bb reports the TTL each turn used (5 min or 1 hour).
- **Codex**: estimated, marked `~`. 30 min for GPT-5.6 and later, from OpenAI's
  documented minimum, and 5 min for older models.
- **Others**: add rows to the TTL table setting, for example
  `[{"provider":"acp","ttl":"5m"}]`.

Each cache read refreshes the TTL. The countdown starts at the estimated start
of the last model request and is an upper bound: providers can evict entries
early.

## Settings

Each spot can be turned on or off. You can also set the warning threshold
(amber), how long expired badges stay in the sidebar, whether estimated timers
show at all, and the TTL table.
