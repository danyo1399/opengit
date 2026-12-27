---
status: implemented
tags: ["#bots", "#ai", "#sqlite", "#migrations", "#retention", "#settings", "#ux"]
created: 2026-12-27
updated: 2026-12-27
related: [docs/specs/bots/bots.md, docs/specs/bots/ai-request-inspector.md, docs/specs/bots/routines.md, docs/specs/bots/cli-agent-management.md, docs/specs/bots/background-tool-execution.md, docs/specs/app/sqlite-migrations.md]
---

# Bot AI usage/cost metrics and Bots Dashboard with delegation correlation and causation

## Context

Previously, bot token usage and provider cost were visible only inside short-lived diagnostic snapshots (`bot_ai_exchanges`), capped at 200 exchanges or 7 days per bot and coupled to full request/response capture. There was no long-term usage or cost ledger, no aggregated efficiency or trend view, and no way to trace and attribute delegated cost when bots message peer bots, spawn and wake from sub-bots, execute routines, offload background jobs, or wake from CLI agent watches.

This spec defines lightweight local AI usage and cost metric recording (independent of full request/response capture), shared correlation and causation lineage across delegated bot work, bounded raw retention with long-lived hourly/daily rollups in `bots.sqlite`, an independent Preferences › Bots › Diagnostics recording toggle, and a Desktop top-level **Bots Dashboard** view with period comparisons, breakdowns, and an interactive **Causation Explorer** (see [issue #157](https://github.com/danyo1399/opengit/issues/157)).

## Goals

- Record lightweight per-exchange AI usage, normalized token counts, USD cost breakdowns, latency, retries, and error categories for every bot-scoped model call independently of full request/response capture, storing zero prompt text, tool arguments/outputs, HTTP headers, or credentials.
- Track end-to-end correlation (`traceId`) and causation (`turnId`, `parentTurnId`, `causeKind`, `causeRef`, `triggerKind`, `delegationDepth`) across user prompts, steered inputs, queued follow-ups, `message_bot`, sub-bot settle notifications, routines (scheduled, manual, and retries), background-job wakes, and CLI agent watch wakes, surviving app restarts and durable inbox delivery.
- Report both **direct** and **inclusive** (turn plus descendants) token and cost metrics so parent and child bot costs are never double-counted.
- Provide a Desktop top-level **Bots Dashboard** view (opened from the **View** menu or from the Bots pane header) powered by main-process aggregated SQL queries over date ranges, time buckets, period comparisons, multi-dimensional filters, KPI cards, charts, leaderboards, parent-to-child delegation edges, and a Causation Explorer tree with drill-down into retained AI exchanges and the Bots activity log.
- Give users an independent profile-level toggle in **Preferences › Bots › Diagnostics** (enabled by default) to pause or resume new metric recording without deleting stored metrics or affecting full AI exchange capture.

## Non-goals

- Bot implementation/configuration versioning, config fingerprint labels, or version-grouped comparisons (all analyses are date/time-based plus bot, model, provider, source, trigger, cause, and delegation filters).
- Capturing native LLM token usage or cost from external CLI coding agent harnesses (CLI agent sessions may appear as causation links/nodes when registered by a bot turn, while native harness token capture is deferred).
- Remote Web read-only dashboard views in v1 (Desktop top-level view first).
- Custom user-defined model pricing overrides in v1 (provider-reported cost is preferred, falling back to model pricing metadata; unpriced/custom models report `unknown` rather than fake zero).
- Historical backfill beyond optional best-effort recording for new bot turns.

## Functional requirements

- **FR-1** — Every bot turn must carry shared correlation and causation lineage metadata: opaque `traceId` (shared by one root request/trigger and all descendants), unique `turnId`, nullable `parentTurnId` (and parent bot snapshot when delegated), `causeKind` (`user_prompt`, `bot_message`, `sub_bot_settle`, `routine`, `background_job`, `cli_agent_watch`, `queued_followup`, `steer`, or `system`), bounded/redacted `causeRef`, `triggerKind`, and non-negative `delegationDepth`.
- **FR-2** — Turn boundaries must follow active bot execution cleanly:
  - One turn covers an active bot run from prompt dispatch through settle, so all tool-loop exchanges, compactions, and HTTP retries within that run share the same `turnId` and `traceId`.
  - Steered prompts delivered during an active run remain part of that active turn (preserving `traceId` and `turnId` while incrementing the turn's steer count).
  - Queued prompts that begin a new run create a new turn: queued user prompts start a new root trace (`parentTurnId = null`, `delegationDepth = 0`), whereas queued bot/system follow-ups inherit their origin trace and link via `parentTurnId` and `causeKind`.
- **FR-3** — Causation lineage must propagate across every bot delegation and wake transport without altering conversation semantics, model prompts, communication hop/budget guards, or tool permissions:
  - `message_bot` must stamp the target inbox item with the sender turn's `traceId`, `parentTurnId = sender.turnId`, `causeKind = 'bot_message'`, bounded sender/chain `causeRef`, and `delegationDepth = sender.delegationDepth + 1`.
  - Sub-bot settle notifications must wake the parent bot preserving the root `traceId` and linking `parentTurnId` to the settled child turn with `causeKind = 'sub_bot_settle'`.
  - Scheduled routine fires must start a new root trace (`causeKind = 'routine'`); manual routine runs invoked by a bot turn must link to the invoking bot turn; routine retries (including across restarts) must preserve the original run's `traceId` and lineage attribution.
  - Background-job registration (`run_in_background`) and CLI agent watch registration (`watch_cli_agent`) must capture the registering turn's `traceId` and `turnId` in durable state so completion, cancellation, and timeout wakes create linked descendant turns (`causeKind = 'background_job'` or `'cli_agent_watch'`).
  - Lineage must persist through durable per-bot inbox (`bot.inbox`) items, routine runs, background job payloads/wakes, and CLI agent watch records so app restarts and queued delivery neither lose nor duplicate linkage.
- **FR-4** — Every bot-scoped AI model exchange (`chat`, `compaction`, and `image_description` helpers) must record a lightweight metric entry whenever metrics recording is enabled, even when full AI request/response capture is disabled:
  - Identity and execution metadata: opaque exchange ID, source, start/completion timestamps, bot ID and name snapshot, `traceId`, `turnId`, provider, model, API protocol, reasoning level, status (`ok`, `error`, or `aborted`), duration, HTTP attempt count, bounded message and tool counts, and optional error category with credential-redacted bounded error message.
  - Normalized token usage: input, output, cache-read, cache-write, reasoning, and total tokens with `usageSource` (`provider`, `estimated`, or `partial`). When provider usage is omitted, fallback `chars ÷ 4` estimates must be flagged explicitly as `estimated`.
  - Cost breakdown in USD: input, output, cache-read, cache-write, and total cost with `costSource` (`provider`, `model_price`, or `unknown`). Provider-reported cost must be preferred when present; otherwise cost must be computed from model pricing metadata; unpriced or custom models without provider cost must record `costSource = 'unknown'` and `null` total cost rather than fabricating `$0`.
- **FR-5** — Turn and root-trace aggregation rows must persist bot snapshots, lineage fields, start/finish timestamps, status (`running`, `succeeded`, `failed`, `aborted`, or `interrupted`), direct totals (tokens, known/unknown cost counts, estimated usage counts, exchange count, duration, tool calls, steer count), and root-trace summaries sufficient to compute direct and inclusive totals without counting any descendant exchange or turn more than once per trace. Active `running` turns left behind by an unclean exit must be marked `interrupted` on next startup.
- **FR-6** — **Preferences › Bots › Diagnostics** must expose an independent boolean toggle (`Record AI usage & cost metrics`, defaulting to `true`) alongside `Record full AI requests and responses`. Disabling metrics recording must stop new metric writes immediately without deleting existing stored metrics or disabling full exchange capture, and re-enabling must resume recording immediately.
- **FR-7** — The Desktop application must provide a top-level **Bots Dashboard** view reachable from the **View** menu (`Bots Dashboard`) and from a shortcut action in the Bots pane header, opening as a top-level workspace tab.
- **FR-8** — **Bots Dashboard** must support date/time and dimensional filtering with clear-all reset:
  - Date range presets (`Today`, `24h`, `7d`, `30d`, `90d`, and `Custom` start/end dates) and time bucket selection (`Auto`, `Hour`, `Day`, `Week`, `Month`).
  - Period comparison against the previous equal-length range or an arbitrary custom comparison date range, surfacing absolute and percentage deltas.
  - Filters for bots (multi-select), provider, model, API protocol, reasoning level, source (`chat`, `compaction`, `image_description`), trigger kind, cause kind, parent bot, child bot, delegation depth, and an include/exclude helpers toggle.
- **FR-9** — **Bots Dashboard** must display KPI summary cards covering: total known cost with explicit unknown-cost count/badge when any exchange is unpriced; total tokens broken down into input, output, cache read, cache write, and reasoning with an explicit estimated-usage badge when fallback estimates are present; request, turn, and root-trace counts; cache hit rate and estimated cache savings; cost per request, cost per turn, and cost per root trace; tokens per request and per turn; tool calls per turn; latency p50 and p95; error, abort, and retry rates; direct vs delegated/descendant token and cost shares; and average fan-out and max delegation depth.
- **FR-10** — **Bots Dashboard** must present visual time-series and tabular breakdowns computed without double-counting:
  - Time-series chart toggleable between tokens and cost, grouped/stacked by bot, model, cause kind, or trigger kind.
  - Direct vs delegated share visualization.
  - Causation breakdown table by `causeKind`.
  - Bot efficiency leaderboard showing both direct and inclusive (direct + delegated) tokens/cost per bot.
  - Model efficiency leaderboard and parent-to-child bot delegation edges table (showing parent bot, child bot, cause kind, turns, tokens, and cost).
- **FR-11** — **Bots Dashboard** must include a **Causation Explorer** listing root traces matching the active filters and displaying an expandable/collapsible turn tree for the selected trace: each node must show bot name, cause badge and bounded cause reference, trigger, status, CLI agent causation link when triggered by a CLI agent watch, unknown-cost / estimated-usage badges, relative start time and duration, **Direct** tokens/cost, **Inclusive** tokens/cost (equal to direct plus all descendant turns, never double-counted), exchange count, tool calls, steer count, and error summary, plus drill-down actions opening the bot's Activity log or directly inspecting retained AI exchanges in the AI Request Inspector.
- **FR-12** — **Bots Dashboard** must handle empty/zero data, unknown costs, estimated usage badges, loading and query error states, paused-recording status indicator (linking to **Preferences › Bots › Diagnostics**), degraded `bots.sqlite` banner, and live refresh when new bot metrics are recorded, without blocking the UI or loading full exchange payloads into the renderer.

## Technical requirements

- **TR-1** — Forward-only `bots.sqlite` migration v22 must add persistent metrics tables (`bot_traces`, `bot_turns`, `bot_ai_exchange_metrics`, and `bot_metrics_rollups`) with indexes on `(bot_id, created_at)`, `(trace_id)`, `(turn_id)`, `(model)`, and `(created_at)` (plus supporting rollup and parent-turn indexes), and add nullable `trace_id` and `turn_id` columns on `bot_ai_exchanges` and nullable `trace_id` and `lineage_json` columns on `bot_routine_runs`, preserving all legacy rows without destructive changes.
- **TR-2** — Raw `bot_ai_exchange_metrics`, `bot_turns`, and `bot_traces` rows must be retained for a bounded 90-day window while hourly and daily `bot_metrics_rollups` are maintained atomically on exchange insert and retained for 2 years. Historical dashboard queries spanning beyond retained raw rows must seamlessly combine non-overlapping rollup buckets with raw rows without double-counting boundary buckets. Pruning must run on startup and periodically in the background without blocking bot execution.
- **TR-3** — Metric persistence must be idempotent (keyed by exchange ID and turn ID so duplicate or retried capture calls never double-count) and strictly best-effort: any capture, persistence, or rollup error—or a degraded/unavailable `bots.sqlite` database—must be swallowed safely and must never fail, delay, or alter bot inference, turns, or existing diagnostic capture.
- **TR-4** — Privacy and security: metrics tables and IPC DTOs must never store prompts, chat messages, tool arguments or outputs, request/response payloads, HTTP headers, cookies, or credentials. Any stored error message or `causeRef` must be bounded in length and pass through credential redaction.
- **TR-5** — All dashboard aggregations, percentile calculations, period comparisons, leaderboards, delegation edges, trace lists, and trace detail trees must execute in the main process via typed IPC endpoints, returning compact aggregated DTOs rather than streaming raw exchange payloads to the renderer. Live metric updates must broadcast lightweight notification events (`bots:metrics`) that trigger debounced dashboard refreshes.
- **TR-6** — Dashboard UI rendering must remain strictly CSP-safe (SVG and CSS classes only, zero inline `style` attributes and zero unsafe HTML injection), responsive across desktop viewport widths, and keyboard/screen-reader accessible.
- **TR-7** — Automated unit tests must cover: lineage creation, propagation, and persistence across user prompts, `message_bot`, `sub_bot_settle`, steer, queued user vs system follow-ups, scheduled/manual/retried routines, background job wakes, CLI agent watch registration/wakes/timeouts, and durable `bot.inbox` restarts; usage/cost normalization (provider cost, model pricing metadata, custom/unpriced `unknown` cost, omitted usage `chars ÷ 4` estimated fallback, cache savings); idempotent duplicate exchange/turn recording; credential redaction and absence of prompts/secrets in SQLite metrics tables; 90-day raw / 2-year rollup retention pruning and non-overlapping raw+rollup queries; aggregation query accuracy (date ranges, time buckets, period comparisons, direct vs inclusive with no double-counting, filters, parent-child edges, latency p50/p95, error/abort/retry rates); migration v22 schema and indexes; preference toggle independence; and degraded DB handling without throwing.
- **TR-8** — Automated Electron E2E tests against a stand-in AI endpoint must verify: delegated multi-bot turns (`message_bot`, sub-bot settle, routine wake, and omitted-usage estimated fallback) recording metrics; opening **Bots Dashboard** from the **View** menu and Bots pane header; KPI cards, unknown-cost and estimated-usage badges, charts, filters, date presets, time buckets, period comparisons, causation breakdown, bot leaderboard, parent-to-child edges, and Causation Explorer tree verifying direct vs inclusive no-double-counting and drill-down into the AI Request Inspector; live refresh on new turns; independent toggling of full AI capture vs lightweight metrics in **Preferences › Bots › Diagnostics**; strict CSP compliance (zero inline styles and zero CSP console errors); degraded `bots.sqlite` banner handling; and non-regression of the existing AI Request Inspector E2E suite.

## Constraints

### Functional constraints

- **C-1** — All usage/cost metrics, lineage records, and rollups must remain strictly local to the active profile on the user's machine; no telemetry or metric data may be transmitted externally.
- **C-2** — Lineage metadata is strictly observational and must never alter bot conversation history semantics, system/user prompts sent to models, bot-to-bot communication loop guards or budgets, or tool permission policies.
- **C-3** — Unpriced or custom models without provider-reported cost must display as `unknown` and must never fabricate `$0.00` totals.

### Technical constraints

- **C-4** — Persistence must use the existing per-profile `bots.sqlite` migrator (v22) with WAL mode and Node's built-in SQLite runtime without adding external runtime or charting dependencies.
- **C-5** — Correlation metadata flowing through durable queues (`bot.inbox`, `bot.background.wake`, `bot.cli-agent-watch.wake`), `bot.command` jobs, and `cli_agent_watches` baselines must fit within existing JSON payloads in `opengit.sqlite` without requiring an `opengit.sqlite` schema migration.
- **C-6** — Dashboard rendering must comply with the application's strict Content Security Policy (zero inline styles, zero unsafe HTML).

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2, FR-3 | Unit tests and Electron E2E tests verifying trace/turn lineage across user prompts, steer (same turn + steer count), queued user prompts (new root trace), `message_bot`, `sub_bot_settle`, routines (scheduled/manual/retry), background job wakes, CLI agent watch wakes/timeouts, and durable inbox persistence across restart without altering communication guards |
| FR-4, FR-5, TR-3, TR-4 | Unit tests verifying independent lightweight metric recording for chat/compaction/image-description exchanges, provider vs model-price vs unknown cost, provider vs estimated usage, idempotent duplicate recording, interrupted turn recovery on startup, credential redaction, zero prompts/secrets stored, and non-throwing degraded-DB behavior |
| FR-6 | Unit tests and Electron E2E test verifying independent **Preferences › Bots › Diagnostics** toggles (`Record AI usage & cost metrics` vs `Record full AI requests and responses`) preserving existing data when paused |
| FR-7, FR-8, FR-9, FR-10, FR-11, FR-12 | Unit tests for SQL aggregation correctness and Electron E2E test verifying **View → Bots Dashboard** and Bots pane entry point, presets/custom dates/buckets/comparisons/filters/reset, KPI cards, unknown/estimated badges, charts, leaderboards, parent→child edges, Causation Explorer direct vs inclusive no-double-count and AI Request Inspector drill-down, live refresh, paused state, and degraded DB banner |
| TR-1, TR-2 | Unit tests verifying `bots.sqlite` migration v21→v22 tables, columns, and required indexes, 90-day raw / 2-year rollup pruning, and seamless non-overlapping rollup + raw historical queries |
| TR-5, TR-6, TR-7, TR-8 | Passing workspace typecheck, unit test suite, Bots Dashboard E2E suite (with zero inline styles and zero CSP console errors), and existing AI Request Inspector E2E suite |
