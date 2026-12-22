# Prompt Cache Timer

A bb plugin that shows how long each thread's provider prompt cache stays
warm. If you reply after it expires, the next turn re-reads the whole context
uncached: slower and more expensive.

## Where it shows

- **Composer**: a clock chip beside the send button (`42m`, `3:12`). Click it
  for details and a per-thread TTL override.
- **Thread context**: a segment in the context row above the composer, or a
  row in the thread context card on wide panes.
- **Thread Info tab**: a "Prompt cache" row.
- **Sidebar**: a badge on thread rows. It needs Organize → Rows → Metadata.
- **Thread menu**: "Prompt cache TTL" (Auto, 5m, 30m, 1h, 12h, 24h, Hide).

Each spot can be turned off in Settings → Installed plugins → Prompt Cache Timer.

## Where the TTL comes from

1. The thread's override, if you set one.
2. The TTL the provider reports. bb's Claude Code and Pi providers report
   `promptCacheTtlMs` (5 min or 1 h) when the usage data says which TTL was
   written, which is normally the case.
3. Your `ttlTable` setting.
4. Built-in defaults, shown with a `~` because they are estimates. Codex:
   30 min for GPT-5.6 and later, 5 min for older models. Claude Code and Pi:
   5 min when the provider doesn't report one.

Whether a cache read refreshes the TTL depends on the provider. Anthropic and
OpenAI's 30-minute caches refresh on every read; OpenAI's 12-hour entries do
not. The countdown starts from the estimated start of the thread's last model
request, because the cache lifetime counts from when a request starts, not
when it ends. Providers can evict entries early, so treat the countdown as an
upper bound.

### `ttlTable` example

```json
[
  { "provider": "codex", "model": "gpt-6*", "ttl": "30m" },
  { "provider": "acp-opencode", "ttl": "5m" }
]
```

`ttl` is one of `5m`, `30m`, `1h`, `12h`, `24h`, or a number of milliseconds
(up to 7 days). `model` is a case-insensitive glob.

## Develop

```sh
npm install
npm test
npm run typecheck
bb plugin build
bb plugin install .
```

See [SPEC.md](SPEC.md) for the design and sources.
