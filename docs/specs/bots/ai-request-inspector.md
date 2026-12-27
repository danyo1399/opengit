---
status: implemented
tags: ["#bots", "#ai", "#sqlite", "#migrations", "#retention", "#settings", "#ux"]
created: 2026-12-26
updated: 2026-12-27
related: [docs/specs/bots/bots.md, docs/specs/app/sqlite-migrations.md]
---

# Bot AI request and response capture with activity-log inspector

## Context

The Bots activity log records mutating tool actions and errors, but not the exact requests sent to AI providers or the complete responses returned. Bot authors and users cannot inspect which system prompt sections, `AGENTS.md` / context files, persona/origin prompt additions, rules/skills guidance, tool declarations, messages, or user-prompt additions (quotes, origin wrappers, attachment manifests, inline text) were sent on a given model call, nor can they see the complete assistant response (text, thinking/reasoning, tool calls with full arguments, usage, stop reason, HTTP response attempts, and errors) or size breakdowns across restarts.

This spec defines read-only capture of every bot-scoped AI provider exchange, bounded local persistence in `bots.sqlite` with retention and privacy rules, per-exchange trigger and new-message delta derivation, activity-log summary entries and post-restart hydration, a Bots preference toggle, and an interactive request/response inspector opened from the Bots activity log (see [issue #112](https://github.com/danyo1399/opengit/issues/112) and [issue #149](https://github.com/danyo1399/opengit/issues/149)).

## Goals

- Capture every AI provider exchange made on behalf of a bot—including multi-step tool-loop follow-ups, retries/multiple HTTP attempts, errors/aborts, compaction summary requests, and bot-scoped helper completions such as image descriptions—without altering or failing bot runs.
- Preserve both the exact provider request payload and the full canonical request context (so continuation transports that omit earlier turns still record complete context) alongside the full assistant response without truncating text, system prompts, tools, tool arguments, or tool results.
- Persist captured exchanges locally in `bots.sqlite` with bounded per-bot retention, cascade deletion on bot removal, activity-log clear support, and lightweight persisted trigger/delta metadata, surfacing lightweight summary entries in the Bots activity log across restarts.
- Provide an activity-log inspector showing a clear **Triggered by** summary, **New in this request** vs collapsible **Earlier context** message grouping, concise inline help explaining the request/context model, structured request/response views grouped by source with per-section, per-message, and per-tool character counts and estimated token counts, raw JSON views, in-viewer search, copy actions, and JSON download.
- Give users a Bots preferences toggle (enabled by default) to disable new capture without deleting existing exchanges.

## Non-goals

- Automatic redundant-text detection, duplicate highlighting, or full cross-exchange text diffing beyond identifying newly added input messages and triggers.
- Recording Agent Chat, durable workflows, CLI agents, or non-bot AI calls (commit messages, stash messages, connection tests, session naming).
- Capturing request or response HTTP headers, authorization values, API keys, cookies, raw provider stream chunk events, or base64 image payloads.
- Exposing the inspector over remote web access.

## Functional requirements

- **FR-1** — Every bot-scoped AI model call must be recorded as one logical exchange capturing:
  - the exact provider request payload as prepared immediately before dispatch;
  - the full canonical request context (complete system prompt sections, context files/`AGENTS.md`, persona/origin prompt additions, rules/skills guidance, tool declarations, and full conversation history), even when the provider transport sends only an incremental continuation payload;
  - every HTTP response attempt status received for that logical exchange (including error responses and retried attempts) without any request or response headers;
  - the complete assistant response (text, thinking/reasoning, tool calls with full arguments, usage, stop reason, response model/id, and error/abort status);
  - diagnostic metadata: bot identifier/name, session identifier, source/purpose, model, provider, API protocol, reasoning level, start/completion timestamps, duration, message count, tool count, request/response character counts, and estimated token counts.
- **FR-2** — Exchanges must be labeled by source/purpose so callers and the UI distinguish normal bot chat turns (`chat`), compaction summary requests (`compaction`), and bot-scoped helper completions such as attachment image descriptions (`image_description`).
- **FR-3** — Multi-step tool-loop follow-ups within a single bot turn must each be recorded as their own logical exchange, while retries and multiple HTTP attempts for the same logical model request must be recorded on that single exchange with every attempt status/error visible.
- **FR-4** — Exact final user prompt content sent to the model must be preserved verbatim, including `<attachments-manifest>` blocks, inline attachment text, quoted-message wrappers, and bot-origin/system-notification wrappers.
- **FR-5** — Captured request and response text, system prompts, tool declarations, tool call arguments, and tool results must never be truncated.
- **FR-6** — Base64 image payloads in captured requests and responses must be elided and replaced with structured metadata recording MIME type, decoded byte size, SHA-256 hex digest, and an attachment/source label when available.
- **FR-7** — Each captured exchange must emit a lightweight `bot`-scoped activity-log entry referencing the exchange by opaque identifier (`aiExchangeId`) with bot attribution, concise label (`AI request` / `AI request failed`, or source-specific qualifier), summary detail (bot name, source, model, status, size/token estimate, duration), and redacted error message when failed. Full request/response payloads must never be embedded in activity-log entries or broadcast over live IPC events.
- **FR-8** — Retained exchange summary entries must hydrate into the Bots activity log after an application restart even though non-AI activity lines are in-memory only, ordered chronologically and deduplicated against live in-memory entries by `aiExchangeId`.
- **FR-9** — Clearing the Bots activity log must delete persisted exchanges for the cleared scope (all bots when clearing the all-bots log, or only the selected bot when a bot scope filter is passed). Deleting a bot must cascade-delete all of its persisted exchanges.
- **FR-10** — Clicking an AI exchange entry in the Activity log's **Bots** scope must open an inspector (drawer or modal) that lazily fetches only that exchange's full payload (including persisted trigger/delta metadata when present) by identifier without loading full payloads for other rows.
- **FR-11** — The inspector Overview must display bot, timestamp, source/purpose, model, provider, API protocol, reasoning level, status and HTTP attempt list, duration, full context message count (with new-message delta count when earlier context exists), tool count, and total estimated request/response character counts and estimated token counts. Immediately below the Overview, the inspector must display:
  - a compact **Triggered by** summary card identifying what caused the API call (user prompt with user-text preview and wrapper pills, tool continuation with added tool names/call IDs/error flags, system-origin wake such as routine/background job/sub-bot settle or bot-to-bot message with origin label, steered prompt alongside tool results, or compaction/image-description helper call explicitly stating that no chat user prompt triggered the request), with a distinct icon/accent and a `Jump to message #N` action (scrolling to, expanding, and highlighting the triggering message even from another tab) or a `No chat user prompt` note for helper calls;
  - concise inline orientation text and a toggleable **How to read this** legend explaining that one entry equals one provider API call (multi-step tool loops create multiple entries), Request displays the full context replayed to the model with earlier user prompts retained until compaction and newly added input marked **New in this request**, `compactionSummary` replaces older history while compaction/helper source entries have no chat user prompt, system/background/routine/bot wakes appear as `user` rows with an Origin wrapper, and `~tok` estimates use `chars ÷ 4` (with actual provider usage under **Response → Usage**).
- **FR-12** — The inspector **Request** view must present collapsible structured sections with per-section, per-message, and per-tool character counts and estimated token counts: system prompt sections, `AGENTS.md`/context files, persona/origin prompt additions, rules/skills guidance, tool declarations (name, description, and parameter schema size), and full-context messages with user-prompt additions (attachments manifest, inline file blocks, quote wrapper, origin/routine wrapper, and user text) broken out clearly. `compactionSummary` and `branchSummary` messages must display their summary text and accurate character/token counts rather than zero characters. For chat requests with prior history, messages newly added for the request must be marked **New in this request** and kept visible/expanded while preceding messages are grouped under a collapsible **Earlier context (N messages)** section (collapsed by default, with every historical message including historical `user` rows clearly labelled **Earlier context** and remaining fully inspectable and searchable, auto-expanding on search match). For tool continuations, newly added `toolResult` messages must be marked new while the driving `user` message remains in earlier context.
- **FR-13** — The inspector **Response** view must present assistant text, thinking/reasoning, tool calls with complete arguments, tool results visible in the transcript, usage breakdown, stop reason, response model/id, and error/abort details.
- **FR-14** — The inspector **Raw JSON** view and actions must provide the complete untruncated provider payload, canonical request context, and response, alongside in-viewer search (covering all sections and both new and earlier context messages, auto-expanding matching cards/earlier context, and showing new vs earlier message match counts where applicable), collapse/expand controls, per-section/block copy, raw JSON copy, and JSON download (including trigger metadata when present).
- **FR-15** — Profile-level Bots preferences must include a boolean toggle (`Record full AI requests and responses`, defaulting to `true`) under **Preferences › Bots** explaining that full AI requests and responses are recorded locally in the bot activity log for diagnostics. Disabling the setting must suppress new exchange rows and AI-request activity entries immediately without deleting existing stored exchanges; re-enabling must resume capture.
- **FR-16** — Each captured exchange must persist lightweight trigger and new-message delta metadata computed deterministically at capture time against the previous chat exchange in the same bot session (without relying on timestamps or client-side guessing), safely handling new sessions, multi-result tool continuations, queued/steered prompts, system/bot origins, compaction boundaries, and helper calls. Legacy exchanges recorded without stored trigger metadata must degrade gracefully by deterministically deriving trigger and delta boundaries from the captured context.

## Technical requirements

- **TR-1** — Capture for bot chat sessions must observe provider calls strictly read-only without mutating payloads, headers, context, or responses, and without altering Agent Chat or other non-bot AI sessions. Any failure during capture, image elision, or persistence must be swallowed safely and must never block, alter, or fail the provider request or bot run.
- **TR-2** — `bots.sqlite` must advance via a forward migration from v14 to v15 creating a `bot_ai_exchanges` table with: opaque primary key `id`, `bot_id` foreign key with `ON DELETE CASCADE`, timestamps (`created_at`, `completed_at`), `source`, `provider`, `model`, `api`, `reasoning_level`, `status` (`ok` | `error` | `aborted`), `duration_ms`, `http_statuses_json`, `canonical_context_json`, `provider_payload_json`, `response_json`, `error`, `message_count`, `tool_count`, `request_chars`, `response_chars`, `request_est_tokens`, `response_est_tokens`, and an index on `(bot_id, created_at DESC)`. Forward-only, idempotent migration v21 must add a nullable `trigger_json TEXT` column to `bot_ai_exchanges` storing bounded serialized trigger/delta metadata while preserving legacy pre-v21 rows with `NULL` values.
- **TR-3** — Stored exchanges must be bounded per bot to at most 200 exchanges and at most 7 days old (whichever limit is hit first), pruned on insert and on database startup.
- **TR-4** — When `bots.sqlite` is degraded or unavailable, capture persistence and activity hydration/clearing must degrade silently without throwing or affecting bot execution, while preserving existing in-memory activity logging.
- **TR-5** — Typed IPC APIs must expose lazy single-exchange retrieval by identifier (returning the full detail record or `null`), summary listing/hydration for the Bots activity log, and scoped deletion when clearing the Bots activity log.
- **TR-6** — Request/response HTTP headers, authorization values, API keys, and cookies must never be stored in `bot_ai_exchanges`. Error and status strings written to activity entries and stored error fields must pass through the application's credential redaction.
- **TR-7** — Automated unit, UI, and Electron E2E tests must verify:
  - chat-session capture hooks (`context_with_system`, `before_provider_request`, `after_provider_response`, `message_end`), exact untruncated content, tool-loop follow-ups, multi-attempt retries, error/abort paths, continuation-transport canonical context preservation, compaction labeling, helper image-description labeling, and base64 image elision;
  - deterministic trigger and new-message delta derivation and persistence across user prompts (including wrappers), multi-result tool continuations, system-origin wakes (routines, background jobs, sub-bot settle), bot-to-bot messages, queued/steered prompts, compaction boundaries and `compactionSummary` text parsing, compaction/image-description helper calls, new sessions, and graceful fallback for legacy exchanges without `trigger_json`;
  - `bots.sqlite` v15 and v21 migrations (preserving legacy rows with null `trigger_json`), cascade deletion, 200-row and 7-day retention pruning, scoped clearing, restart hydration deduplication, degraded-DB resilience, and preference toggle normalization/suppression;
  - activity-log summaries, inspector **Triggered by** summary cards for every trigger type, **New in this request** markers, collapsible **Earlier context** with searchable historical user messages and match-count breakdown, jump-to-triggering-message navigation, inline help legend, structured views, raw JSON copy/download without regressions, in-viewer search, size/token breakdowns, and reload persistence;
  - an Electron E2E test against a stand-in AI endpoint verifying a multi-step bot turn captures full untruncated request/response exchanges (with request 1 triggered by the user message and request 2 triggered by tool results, plus a manual compaction helper call), exercises earlier-context collapse/expand/search, jump-to-message, and inline help legend, persists across app restart, and clears when the Bots activity log is cleared.

## Constraints

### Functional constraints

- **C-1** — Captured AI exchanges must be stored strictly locally inside the active profile's `bots.sqlite` database; no captured exchange content may be transmitted over the network.
- **C-2** — Non-bot AI callers (Agent Chat, workflows, CLI agents, commit/stash/merge helpers) must remain unaffected and must not be captured into `bot_ai_exchanges`.

### Technical constraints

- **C-3** — Persistence must use the existing per-profile `bots.sqlite` migrator and WAL/foreign-keys configuration with no additional external runtime dependencies.
- **C-4** — Live IPC event broadcasts (`activity:entry`) must stay lightweight and must not carry raw request or response payloads.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2, FR-3, FR-4, FR-5, TR-1 | Unit tests exercising bot chat turns, tool loops, retries, errors/aborts, continuation payloads, compaction, and image descriptions verify untruncated canonical context, provider payload, attempt statuses, response blocks, and non-blocking error handling; Electron E2E verifies a real multi-step bot turn against a stand-in AI endpoint. |
| FR-6, TR-6 | Unit tests verify base64 images across provider formats are replaced with `{ mimeType, bytes, sha256, label? }`, HTTP headers/auth/cookies are absent, and error strings are redacted. |
| FR-7, FR-8, FR-9, TR-5 | Unit tests and Electron E2E verify lightweight activity entries with `aiExchangeId`, post-restart hydration deduplicated against live entries, bot cascade delete, and scoped activity-log clearing. |
| FR-10, FR-11, FR-12, FR-13, FR-14 | UI unit tests and Electron E2E verify lazy detail loading, overview metadata, **Triggered by** summary cards across trigger types, `Jump to message #N` / `No chat user prompt` actions, **New in this request** vs collapsible **Earlier context** grouping with searchable historical user rows, `compactionSummary` text rendering, inline help/legend, structured request/response sections with char and estimated-token breakdowns, search, copy, and JSON download. |
| FR-15 | Unit tests verify `BotsSettings` default/normalization and live suppression/resumption without deleting existing rows; UI/E2E tests verify the Preferences › Bots control. |
| FR-16, TR-2, TR-3, TR-4 | Unit tests verify v14 → v15 and v20 → v21 migrations (preserving legacy rows with null `trigger_json`), deterministic trigger/delta derivation across user/tool/system/bot/steered/queued/compaction/helper/new-session/legacy cases, index creation, 200-entry count pruning, 7-day age pruning on insert and startup, and silent degradation when `bots.sqlite` is unavailable. |
