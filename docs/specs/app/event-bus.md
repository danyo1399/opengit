---
status: implemented
tags: ["#app", "#events", "#sqlite", "#migrations", "#profiles", "#retention"]
created: 2026-12-25
updated: 2026-12-25
related: [docs/specs/app/sqlite-migrations.md, docs/specs/app/queue-core.md, docs/specs/app/background-jobs.md, docs/specs/cli-agent-event-persistence.md]
---

# Typed main-process event bus with optional durable topics

## Context

Main-process services previously communicated domain facts through ad-hoc callback plumbing threaded through API startup (such as per-service `onUpdated`, `onChanged`, `onProgress`, `emitEvent` callbacks and global listener setters) or by invoking renderer broadcast calls directly. Adding a cross-service listener required wiring new callback paths across unrelated modules, and there was no restart-safe durable event subscription mechanism for features such as workflow event waits or event-triggered automation.

This spec defines a typed, cross-cutting publish/subscribe event bus in the main process with opt-in SQLite-backed durable topics and cursors, plus a single explicit whitelist bridge to the existing renderer event contract.

## Goals

- Provide a strongly typed, dot-namespaced publish/subscribe event bus in the main process so services emit domain facts without threading callbacks or calling renderer broadcast primitives directly.
- Guarantee non-blocking, never-throwing synchronous publish semantics with asynchronous fan-out, per-topic ordered delivery per subscriber, wildcard prefix subscriptions, `once`, and `waitFor` (with predicate, timeout, and abort support).
- Isolate subscriber errors so a failing handler never affects producers or other subscribers, while recording redacted errors in the diagnostic and Application activity logs.
- Support opt-in durable topics backed by the active profile's `opengit.sqlite` event spine and a persistent subscriber cursor table so durable subscribers and durable `waitFor` waiters resume across restarts with at-least-once delivery and retention pruning.
- Route main-to-renderer domain events through one explicit, whitelisted bridge that preserves the existing renderer event names, payload shapes, and unlogged-event rules.
- Expose a small read-only recent-events inspection API for diagnostics and future tooling.

## Non-goals

- Building a dedicated Event Bus or Event Inspector UI in v1.
- Providing competing-consumer work distribution, acknowledgements, or retry scheduling on the bus (those belong to the durable message queues and background jobs services).
- Replacing pure UI/window/transport broadcasts (such as terminal output streams, menu actions, context menus, deep links, notification clicks, or RPC busy indicators) with bus topics.
- Supporting cross-machine or multi-process distributed event delivery (opengit enforces a single instance per profile).

## Functional requirements

- **FR-1** — Services must be able to publish typed domain facts onto dot-namespaced topics via a synchronous `publish` call that fans out asynchronously without blocking or re-entering the producer and never throws to the caller.
- **FR-2** — Subscribers must be able to register handlers for exact topic names, prefix wildcards (e.g. `repo.*`, `bot.*`, `workflow.*`), or global wildcard (`*`), receiving typed payloads and event metadata, and receiving an unsubscribe function that prevents any further deliveries.
- **FR-3** — The bus must provide a `once` helper that delivers at most one matching event to a handler and automatically unsubscribes before invoking the handler.
- **FR-4** — The bus must provide a `waitFor` helper accepting a topic or wildcard pattern, an optional predicate, and optional timeout (`timeoutMs`) and `AbortSignal` (`signal`), resolving with the first matching payload and rejecting cleanly on timeout, abort, predicate error, or bus disposal without leaking subscriptions or timers.
- **FR-5** — By default, events published to the same topic must be delivered to a given subscriber in publish order (sequentially awaiting async handlers), while deliveries across different topics or different subscribers may interleave.
- **FR-6** — Errors thrown synchronously or rejected asynchronously by any subscriber must be isolated so producers and other subscribers are unaffected, and must be logged and recorded in the Application activity log with secrets redacted.
- **FR-7** — Topics must be ephemeral (in-memory only) by default and may opt in to durability at publish time, bus configuration time, or subscribe time, persisting durable events to the active profile's `opengit.sqlite` event spine.
- **FR-8** — Durable subscriptions (`subscribeDurable`) and durable `waitFor` waiters must persist per-subscriber sequence cursors in `opengit.sqlite`, catch up pending durable events after restart before continuing live without missing or duplicating events during the catch-up transition, and advance the cursor only after handler success (at-least-once delivery).
- **FR-9** — Retention pruning for durable bus events must delete events older than the configured age limit (default 7 days) and trim excess events beyond the per-topic count cap (default 1,000 per topic) without deleting non-bus event streams (such as CLI agent streams), while keeping cursors coherent and logging a notice (plus invoking an optional callback) whenever a subscriber cursor falls behind pruned history.
- **FR-10** — The bus must expose a `recent(topic?, limit?)` debug read API returning recent events from durable storage and/or the bounded in-memory ephemeral ring buffer in chronological order.
- **FR-11** — A single explicit renderer bridge must subscribe to a declarative whitelist of bus topics and forward them to the existing renderer event channel with their existing event names and payload shapes; non-whitelisted internal domain topics must not be forwarded to the renderer.
- **FR-12** — Disposing the bus on application shutdown must remove all subscribers, cancel active timers (retention and `waitFor`), reject pending `waitFor` promises cleanly, and ignore subsequent publishes without throwing.
- **FR-13** — When `opengit.sqlite` is unavailable or in degraded mode, ephemeral publishing and subscribing must continue functioning normally, durable publishes must degrade safely to in-memory delivery without throwing to producers, and durable subscriptions must fail safely without crashing the application.

## Technical requirements

- **TR-1** — Migration v5 of `opengit.sqlite` must be non-destructive, preserving existing v1–v4 data while creating the `event_cursors(subscriber_id, stream_id, last_seq, updated_at)` table with primary key `(subscriber_id, stream_id)`, adding `pruned_through_seq INTEGER NOT NULL DEFAULT 0` to `event_streams`, and adding indexes supporting durable bus topic queries and retention pruning.
- **TR-2** — Durable bus events must reuse the existing `event_streams` and `events` tables under a dedicated stream kind (`bus`), persisting synchronously inside a `BEGIN IMMEDIATE` transaction before returning from `publish` so committed durable events survive immediate process termination.
- **TR-3** — The bus must support injectable clock, async dispatch scheduler, and timer implementations for deterministic unit testing.
- **TR-4** — The bus must be initialized during application API startup before feature services are constructed, injected into services via options, and disposed cleanly during shutdown.
- **TR-5** — Existing renderer broadcast logging rules (such as unlogged high-frequency events) and diagnostic/activity credential redaction must continue to apply; bus error logs and activity entries must never include unredacted secrets.
- **TR-6** — In non-production builds, the bus must validate published topics and payloads (rejecting/logging non-serializable durable payloads without throwing to producers).
- **TR-7** — Core pub/sub behavior, wildcard matching, per-topic ordering, error isolation, `waitFor` resolve/timeout/abort/disposal, listener leak prevention, durable persistence/cursor resume/at-least-once redelivery/retention pruning/cursor-behind notices, v4-to-v5 migration, renderer bridge whitelist mapping, and migrated producer payload compatibility must be covered by unit tests; cross-restart durable event delivery and bridged renderer flows must be covered by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — All durable event logs and subscriber cursors must remain strictly local to the active opengit profile on the user's machine; no network access or external broker is required.
- **C-2** — Published event payloads and error logs must not persist or expose raw secrets or credentials.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron using the shared SQLite driver abstraction (`node:sqlite` / `better-sqlite3` fallback) without introducing new native dependencies.
- **C-4** — Shared event map and pattern-matching utilities must remain free of Node, Electron, and DOM APIs.
- **C-5** — Existing renderer event names and payload contracts must remain backward compatible with renderer consumers.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying synchronous non-throwing publish, asynchronous non-reentrant fan-out, and typed topic payloads |
| FR-2 | Unit tests verifying exact topics, prefix wildcards (`repo.*`, `bot.*`, `workflow.*`), global wildcard (`*`), and immediate stop after unsubscribe |
| FR-3 | Unit tests verifying `once` delivers at most one matching event even when multiple events are queued |
| FR-4 | Unit tests verifying `waitFor` resolution with/without predicate, timeout rejection, `AbortSignal` cancellation, predicate throw rejection, and zero leaked listeners/timers |
| FR-5 | Unit tests verifying strict per-topic sequential ordering for async handlers while different topics and different subscribers interleave |
| FR-6 | Unit tests verifying synchronous throws and async rejections in one subscriber do not affect producers or sibling subscribers and record redacted errors in logs/activity |
| FR-7 | Unit tests verifying ephemeral topics stay in-memory while opt-in durable publishes and durable subscriptions persist to `opengit.sqlite` |
| FR-8 | Unit tests and Electron E2E test verifying cursor persistence, restart catch-up, seamless catch-up-to-live transition, cursor advancement only after handler success, and at-least-once redelivery after handler failure |
| FR-9 | Unit tests verifying age-based and per-topic-count retention pruning, preservation of non-bus (`cli_agent`) streams, cursor coherence, and logged/callback notices when a cursor falls behind pruning |
| FR-10 | Unit tests verifying `recent(topic?, limit?)` across ephemeral ring buffer and durable SQLite events |
| FR-11 | Unit bridge tests and Electron E2E tests verifying whitelisted topics map to expected renderer event names/payloads while non-whitelisted topics are excluded |
| FR-12 | Unit tests verifying `dispose()` clears listeners, cancels timers, rejects pending `waitFor` waiters, and ignores further publishes |
| FR-13 | Unit tests verifying degraded/unavailable SQLite mode falls back safely without throwing |
| TR-1 | Unit tests migrating a real v4 `opengit.sqlite` to v5 and verifying preserved rows, `event_cursors` schema, `event_streams.pruned_through_seq`, and indexes |
| TR-2 | Unit tests verifying `bus` stream kind persistence in `event_streams`/`events` inside `BEGIN IMMEDIATE` transactions prior to returning from `publish` |
| TR-3 | Unit tests exercising injectable clock, scheduler, and timers deterministically |
| TR-4 | Code verification and Electron E2E startup/shutdown test confirming bus initialization before feature services and clean disposal on exit |
| TR-5 | Unit tests verifying secret redaction in bus error logs/activity entries and preserved unlogged renderer event behavior |
| TR-6 | Unit tests verifying dev payload validation logs without throwing on invalid/unserializable payloads |
| TR-7 | Passing desktop unit suite and Electron E2E event-bus and renderer-flow suites |
