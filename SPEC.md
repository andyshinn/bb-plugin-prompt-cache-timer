# Prompt Cache Timer — Spec

Status: draft v1 (2026-12-21). Target: bb ≥ 0.52, `@get-bb/plugin-sdk` 0.6.255 (the version `bb plugin new` pins for bb 0.52; `promptCacheTtlMs` exists since at least 0.6.216).

## 1. Goal

Show, for each thread, how long its provider prompt cache stays warm. When the
countdown runs out, the next turn likely re-reads the full context uncached,
which is slower and costs more. The countdown appears in the composer, the
thread context card or banner, the thread Info tab and, if the user wants,
the sidebar rows.

Non-goals for v1: notifications, keep-alive or pre-warm turns, cost
estimates, and changing the TTL a provider asks for. The plugin only reads
and displays.

## 2. Background: cache TTLs per provider

| Provider in bb | TTL | Refresh behaviour | How the plugin learns the TTL |
| --- | --- | --- | --- |
| **Claude Code** (Anthropic API, subscription, Bedrock, Vertex) | 5 min or 1 h, chosen per request. Claude Code's default: **1 h** for the main conversation on a subscription within plan usage; **5 min** with an API key, a cloud provider, or a subscription drawing usage credits. Can be overridden with `promptCacheTtl` / `CLAUDE_CODE_PROMPT_CACHE_TTL`, `ENABLE_PROMPT_CACHING_1H`, `FORCE_PROMPT_CACHING_5M`. Subagents default to 5 min. | Every cache read resets the timer at no cost. The lifetime is measured from the **start** of the request that reads or writes the entry, so generation time counts against it. A read of a 5-min entry restarts 5 min, even if that request asked for 1 h. | **Reported.** bb's Claude Code bridge sets `tokenUsage.promptCacheTtlMs` (300000 or 3600000) from `usage.cache_creation.ephemeral_{5m,1h}_input_tokens`, and carries the last value forward across turns that wrote nothing. |
| **Pi** | Pi's default is "short" (Anthropic 5 min, OpenAI in-memory). `PI_CACHE_RETENTION=long` asks for 1 h from Anthropic and `24h` from OpenAI. | Same as the underlying API. | **Reported** for Anthropic-style usage: the bridge reads `usage.cacheWrite1h` / `cacheWrite`. Otherwise the TTL table applies. |
| **Codex** (OpenAI) | GPT-5.6 and later: `prompt_cache_options.ttl` is `30m` (the default) or `12h`. Earlier models: `in_memory` (about 5–10 min idle, at most 1 h) or `24h`. Codex has no documented `config.toml` key for the TTL. The ChatGPT-backend policy is **not documented**. | GPT-5.6+: a read refreshes the entry to at least 30 min; reads on 12 h entries don't restart the clock. Earlier models: inactivity-based (an inference, not stated). | **Not reported.** Usage carries `cachedInputTokens` / `cacheReadInputTokens` but no `promptCacheTtlMs`. The TTL table applies and the UI marks the value as an estimate. |
| **ACP providers** (Gemini and others) | Varies, often unknown. | Unknown. | The TTL table applies. No entry means the timer is hidden. |

Sources:
- Anthropic prompt caching: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- Claude Code prompt caching (TTL buckets, env vars, VS Code clock): https://code.claude.com/docs/en/prompt-caching
- OpenAI prompt caching: https://developers.openai.com/api/docs/guides/prompt-caching
- Pi `PI_CACHE_RETENTION`, third-party only and unverified upstream: https://forums.basehub.com/earendil-works/pi/1, https://pi.dev/packages/@tylerho/pi-long-cache
- I checked bb's TTL derivation in the bb 0.52.0 builtin providers
  (`provider-claude-code` `toPromptCacheTtlMs`, `provider-pi` `toPromptCacheTtlMs`).
  On real threads, Claude Code emitted `promptCacheTtlMs: 3600000` and Codex
  (`gpt-6.3-astra`) emitted none.

Prior art: the Claude Code VS Code extension shows a clock with the minutes
left, which restarts on each response and resets after compaction.

## 3. Data available to the plugin

All of this comes from `bb.sdk.threads.events.list({ threadId, types, order, afterSeq/beforeSeq, limit ≤ 100 })`.
Each event has `{ id, seq, createdAt (ms), type, scope, data }`.

| Event | What it gives |
| --- | --- |
| `thread/tokenUsage/updated` | `tokenUsage.last` / `.total`: `inputTokens`, `cachedInputTokens`, `cacheReadInputTokens?`, `cacheWriteInputTokens?`, `outputTokens`. Also `modelContextWindow` and `promptCacheTtlMs?`. Claude Code and Codex emit it once near the end of each turn. |
| `client/turn/requested` | The turn's `model` and `serviceTier` (for example `"default"`). |
| `turn/started`, `turn/completed` | Turn boundaries. |
| `item/completed` (tool-ish items) | A tool result went back to the model, so a new request starts (see §5.2). |
| `thread/compacted`, `thread/context/cleared` | The old cache prefix is gone. |

Other inputs:
- `bb.events.on("experimental_thread.events", { thread, sequence })`: fires on new events, debounced to once per second per thread. `thread.providerId` and `thread.status` come with it.
- `thread.idle`, `thread.active`, and `experimental_thread.settled`: lifecycle events.
- `threads.getPluginMetadata` / `updatePluginMetadata`: per-thread override storage.
- The frontend uses `experimental_useThread(id)` for status and provider, and `useComposer()` inside composer slots.

## 4. UX

### 4.1 States

| State | Meaning | Display |
| --- | --- | --- |
| `active` | A turn is running, so the cache refreshes with each request. | Pulsing clock, "Cache active" |
| `warm` | Idle, and remaining time is above the warning threshold. | Neutral clock and `42m` / `3:12` |
| `expiring` | Remaining time is at or below `max(warnMinSeconds, warnPercent × TTL)`. Defaults: 60 s and 20%. | Amber |
| `expired` | Remaining time is 0 or less. | Red or muted, "Expired 12m ago" |
| `reset` | Compaction or a context clear happened since the last usage. | Muted, "Cache reset" |
| `none` | The last turn read and wrote 0 cached tokens, so caching is off or failing. | Muted, "No cache" |
| `unknown` | No usage yet, or no TTL from any source. | Hidden |

Formatting: `≥ 10 min` shows whole minutes (`42m`), `< 10 min` shows `m:ss`,
and `≥ 1 h` shows `1h 05m`. When the TTL is an estimate (from the table, not
reported by the provider), the value gets a `~` prefix and the tooltip says
"Estimated (Codex: 30 min table default)".

### 4.2 Surfaces

Each surface has its own on/off setting (§6).

1. **Composer action chip**: `app.composer.customize({ id: "prompt-cache-timer", scopes: thread composers only, actions: [CacheChip] })`.
   - A compact icon button styled like bb's prompt buttons: a clock glyph plus the remaining time, colored by state, with an accessible label such as "Prompt cache: 42 minutes left".
   - Clicking it opens a popover with the TTL, its source (reported, table, or override), when the last request started, when the cache expires (absolute time), the last turn's cache read and write tokens, and the per-thread override picker.
   - Hidden in the new-thread composer, where there is no cache yet. Composer actions don't render in compact layout; the context item (2) covers that case.
2. **Thread context item**: `app.slots.experimental_threadContextItem({ id: "prompt-cache", title: "Prompt cache", group: ROW_GROUPS.<status-like group>, banner: { summary, useVisible }, card: { row } })`.
   - In a banner pane, this is a segment in the context row above the composer.
   - In a card pane, it's a `ThreadContextCardRow` with icon "Clock", label "Prompt cache", and trailing "~42m".
   - `useVisible` returns false for `unknown` and when the setting is off.
3. **Thread Info tab row**: `app.slots.experimental_threadInfoRow({ id: "prompt-cache", group, component })`. Renders an `experimental_DetailRow` with "Prompt cache" and "42m left · 1h TTL (reported)", plus a tooltip with the details.
4. **Sidebar row badge**: `app.slots.experimental_threadRowMetadata({ id: "prompt-cache", useData, component })`.
   - Shows an icon plus a few characters (`42m`).
   - `useData` makes one keyed RPC query for all visible threads.
   - Visibility comes from the `sidebarBadge` setting.
   - Only renders when the user has turned on Organize → Rows → Metadata. Mention this in the setting's description.
5. **Per-thread override**:
   - `app.slots.experimental_threadAction({ id: "prompt-cache-ttl", group: settings, choices: Auto / 5m / 30m / 1h / 12h / 24h / Hide })`, with `detail` showing the current value.
   - The same picker appears in the chip popover.
   - Stored in thread plugin metadata as `{ ttlOverride: "auto" | "5m" | … | "hide" }`.

### 4.3 Colors

Use bb theme tokens, not hard-coded hex values: neutral is muted-foreground,
expiring is the warning token (amber), and expired is the destructive token
at reduced emphasis. There is no animation besides the subtle pulse in
`active`.

## 5. Behaviour

### 5.1 TTL resolution (first match wins)

1. The thread's override in plugin metadata, unless it is `auto`. `hide` hides every surface for that thread.
2. `promptCacheTtlMs` from the most recent `thread/tokenUsage/updated` that has it.
3. The first row of the user's TTL table that matches `providerId` and the model (glob).
4. The built-in default table:

   | provider | model glob | TTL | note |
   | --- | --- | --- | --- |
   | `claude-code` | `*` | 5m | Only used when the TTL isn't reported, such as on old bb versions. |
   | `pi` | `*` | 5m | Pi's "short" default. |
   | `codex` | `gpt-5.6*`, `gpt-6*`, `gpt-7*` | 30m | OpenAI GPT-5.6+ minimum. Estimate. |
   | `codex` | `*` | 5m | Conservative for `in_memory` on older models. Estimate. |
   | anything else | — | none | Hidden. |

5. No match: `unknown`.

### 5.2 Expiry anchor

`expiresAt = lastRequestStartAt + ttl`. bb doesn't record when each API
request starts, so the plugin estimates the start of the final turn's last
request as the later of:

- the turn's `turn/started` (the first request starts with the turn), and
- the `createdAt` of the last tool-ish `item/completed` in that turn (any item
  other than agent message, reasoning, user message, plan or compaction):
  the tool result goes back to the model in a new request right away.

So a turn without tools anchors at `turn/started`. Items from subagents
(`parentToolCallId`) are ignored. If neither event of the final turn is in
view (the usage event is scoped to another turn, or a backfill stopped mid-turn
before any tool), it falls back to the `createdAt` of the
`thread/tokenUsage/updated` event and sets `anchorIsFallback`.

Why not the first agent-message or reasoning `item/started` after the last
tool (the v1 draft rule): Claude Code's bridge emits whole items, so its
`item/started` lands with the completed block, at about the end of generation.
On a captured Claude Code thread it trailed the tool completion by ~4 s, and a
long generation would trail by minutes. Codex streams items, but the rule
above works for both. The estimate can still run slightly early (tool
completion is recorded a moment before the request is sent), which errs toward
expiring sooner. The fallback can overestimate the remaining time by up to the
length of the final turn, so the popover says "≈" for it. Unit tests cover the
estimate with captured event fixtures.

### 5.3 State derivation (pure function, unit-tested)

Input: the thread status, the latest usage event, the anchor, any
reset events after it, the resolved TTL, and `now`.

- Running or pending thread: `active`.
- A reset event after the last usage: `reset`.
- The last usage had `cacheRead + cacheWrite == 0` and `cachedInputTokens == 0`: `none`.
- Otherwise `warm`, `expiring`, or `expired`, by the remaining time.

A model change on the next turn doesn't change the state. Caches are
per-model, so this is a P2 idea: a hint in the popover when the composer's
selected model differs from the last turn's model.

### 5.4 Architecture

**Server (`server.ts`)**
- Keeps a per-thread `CacheSnapshot { threadId, providerId, model, serviceTier, anchorAt, ttlMs, ttlSource, lastUsage, resetAt?, lastSeq }` in `bb.storage`, so it survives restarts.
- On `experimental_thread.events`, it reads new events since `lastSeq`, filtered to the types in §3, recomputes the snapshot, and publishes `bb.realtime.publish("snapshot", { threadId })`.
- On first request for a thread with no snapshot (lazy backfill), it pages backward with `order: "desc"` until it finds the latest usage event, at most 5 pages.
- RPC `snapshots({ keys: threadIds })` returns the snapshots plus `serverNow` so the frontend can correct for clock skew. RPC `setOverride({ threadId, ttl })` writes plugin metadata.
- Deletes a thread's snapshot on `thread.deleted`.

**Frontend (`app.tsx`)**
- One shared hook, `useCacheSnapshots(threadIds)`, wraps `experimental_useRpcKeyedQuery` and is invalidated by `useRealtime("snapshot")`. It resyncs when `useRealtimeConnectionState` reconnects.
- One app-wide 1 Hz ticker drives every countdown through a context or store. Components re-render only when their formatted string changes. The ticker drops to 1/30 Hz while all visible timers show `≥ 10 min`.
- The state function from §5.3 is shared between the frontend and the tests (`src/cache-state.ts`).

**Why server-side:** a single cheap event read per thread change. The
sidebar badge needs data for many threads in one batched request. Snapshots
survive reloads without re-paging history.

## 6. Settings (`bb.settings.define`)

| key | type | default | description |
| --- | --- | --- | --- |
| `showComposerChip` | boolean | true | Composer action chip |
| `showContextItem` | boolean | true | Context row / context card item |
| `showInfoRow` | boolean | true | Thread Info tab row |
| `sidebarBadge` | select `off` / `warm` / `warmAndRecent` / `always` | `warmAndRecent` | `always` also shows `active` and `expired` with no time limit. Needs Organize → Rows → Metadata. |
| `recentExpiredMinutes` | number 1–1440 | 30 | How long `warmAndRecent` keeps showing a dim "expired" badge |
| `warnPercent` | number 0–100 | 20 | When `expiring` starts, as a share of the TTL |
| `warnMinSeconds` | number 0–3600 | 60 | Minimum lead time for `expiring` |
| `showEstimates` | boolean | true | Show table-derived (`~`) timers. Off means only reported or overridden TTLs. |
| `ttlTable` | string (multiline JSON) | `[]` | Rows of `{ provider, model?, ttl: "5m" \| "30m" \| "1h" \| "12h" \| "24h" \| <ms> }`. Validated with a Zod `experimental_schema`. Checked before the built-in table. |
| `keepWarmLogDir` | string | `""` | Folder with `<session id>.jsonl` logs of requests that refreshed a Claude Code cache outside bb, in transcript shape. The countdown starts from the newest one that read the cache, when it is later than the last turn. Looked at every 30 s. |

## 7. Package layout

Modeled on `bb-plugin-open-on`:

```
package.json        bb: { name, description, branding.icon: "Clock", server, app }
server.ts           settings, storage, event listener, rpc, realtime
app.tsx             definePluginApp: composer customize, context item, info row, row metadata, thread action
src/cache-state.ts  pure TTL resolution and state derivation (shared)
src/ttl-table.ts    built-in defaults, table parsing, glob match
src/format.ts       duration formatting
src/rpc-contract.ts
components/ui/      vendored bb shadcn (button, popover/tooltip)
skills/prompt-cache-timer/SKILL.md   documents settings, states, limits
test/*.test.ts      node --test
```

## 8. Testing

- Unit tests:
  - TTL resolution order.
  - Table glob matching and validation.
  - Anchor estimation, using sanitized event fixtures captured from real Claude Code, Codex, and Pi threads.
  - State transitions at the threshold edges.
  - Formatting.
  - Clock-skew correction.
- Slot tests: `renderSlot` for each surface in each state, each setting on and off, and hidden when `unknown`.
- Live check:
  - `bb plugin build`, install, and run a Claude Code turn. Confirm the chip shows `1h` or `5m` and matches `usage.cache_creation`.
  - Run a Codex turn and confirm `~30m`.
  - Compact a thread and confirm `reset`.
  - Toggle each setting.

## 9. Milestones

1. **M1, core:** the server snapshot, RPC, and realtime; the composer chip; the Info row. Claude Code only (reported TTL).
2. **M2:** the context item, the TTL table with Codex and Pi defaults, the `showEstimates` setting, and the per-thread override (thread action plus popover).
3. **M3:** the sidebar badge with its visibility modes, ticker optimisation, the plugin skill doc, marketplace metadata and screenshots.
4. **P2 (later):** a model-switch hint, plus notifications and keep-alive if wanted.

## 10. Risks / open items

- Every slot used is `experimental_*`, and names may change between SDK releases. Pin the SDK and run `bb plugin types` on upgrade.
- The Codex TTL on the ChatGPT backend is unverified, so the plugin labels it as an estimate. Revisit if bb's Codex bridge starts reporting `promptCacheTtlMs`.
- Server-side cache eviction can happen before the TTL ends. Treat the TTL as an upper bound and say so in the tooltip.
- Subagent and child-request caches (Claude Code's 5 min "everything else" bucket) are out of scope. The timer tracks the main conversation only.
- `promptCacheTtlMs` carries forward in the Claude Code bridge, so a turn that only reads the cache keeps the previous TTL. That's correct, because a read keeps the entry's own TTL.
