---
name: prompt-cache-timer
description: Explain or configure the Prompt Cache Timer plugin, which shows each bb thread's prompt-cache countdown (composer chip, context card, Info tab, sidebar badge) and per-thread TTL overrides.
---

# Prompt Cache Timer

Shows how long a thread's provider prompt cache stays warm. Reply before the
timer runs out and the next turn reads the context from cache.

## States

- **active**: a turn is running and every request refreshes the cache.
- **warm**: idle with time left.
- **expiring**: shown in amber, from `max(warnMinSeconds, warnPercent% of the TTL)` before expiry.
- **expired**: the next turn will likely be uncached.
- **reset**: the thread was compacted or its context was cleared.
- **no cache**: the last turn read and wrote no cached tokens.

A `~` prefix marks an estimated TTL, taken from a table because the provider
doesn't report one (Codex, ACP).

## TTL sources, in order

1. Per-thread override, set from the thread menu ("Prompt cache TTL") or the composer chip.
2. The TTL the provider reports (`promptCacheTtlMs`, from Claude Code and Pi).
3. The `ttlTable` setting.
4. Built-in defaults: Codex 30m for GPT-5.6 and later, otherwise 5m. Claude Code and Pi 5m.

## Settings

Change these with `bb plugin config prompt-cache-timer set <key> <value>`, or in Settings → Installed plugins:

| key | default | meaning |
| --- | --- | --- |
| `showComposerChip` | true | Composer clock chip |
| `showContextItem` | true | Context row and card item |
| `showInfoRow` | true | Info tab row |
| `sidebarBadge` | `warmAndRecent` | `off`, `warm`, `warmAndRecent` or `always`. Needs Organize → Rows → Metadata |
| `recentExpiredMinutes` | 30 | How long `warmAndRecent` keeps showing expired badges |
| `warnPercent` | 20 | Share of the TTL left at which the timer turns amber |
| `warnMinSeconds` | 60 | Minimum lead time for amber |
| `showEstimates` | true | Show table-derived timers |
| `ttlTable` | `[]` | JSON array of `{ "provider", "model"?, "ttl" }`, where `ttl` is `5m`, `30m`, `1h`, `12h`, `24h` or ms |

## Limits

- The countdown is an estimate and an upper bound, because providers can evict entries early.
- It tracks the main conversation only, not subagent caches.
- Switching models or effort levels can still miss the cache on the next turn, even while the timer is warm.
