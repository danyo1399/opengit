---
status: implemented
tags: ["#agents", "#sqlite", "#migrations", "#terminal", "#profiles"]
created: 2026-12-22
updated: 2026-12-26
related: [docs/specs/app/sqlite-migrations.md, docs/specs/app/cli-agent-conversations.md, docs/specs/global-agents-indicator.md]
---

# General opengit database and CLI agent event persistence

## Context

CLI agent session state has historically been ephemeral and scattered: live status lived only in terminal tab state and temporary filesystem notes, while resumable sessions were stored in a flat JSON list with no durable identity or lifecycle history. Closing the application discarded session history, and there was no general-purpose per-profile database capable of hosting ordered, replayable domain events.

This spec defines the per-profile `opengit.sqlite` database, its kind-agnostic event-sourcing spine, the transactional `cli_agents` projection, the main-process single-writer contract, and watermark-reconciled renderer subscriptions.

## Goals

- Provide a general-purpose per-profile SQLite database (`opengit.sqlite`) managed by the shared forward-only migration and recovery framework.
- Establish a kind-agnostic event-sourcing spine (`event_streams` + `events`) with globally ordered sequence watermarks so future domain entity kinds can join without schema changes.
- Maintain a `cli_agents` snapshot table projected atomically from each agent's event stream in the same transaction as event appends.
- Deliver incremental event batches to renderer subscribers with watermark-based gap reconciliation and no polling.
- Recover lagging or missing projection rows on startup by replaying only events after each row's recorded watermark.

## Non-goals

- Storing full agent conversation transcripts (covered separately in [cli-agent-conversations.md](docs/specs/app/cli-agent-conversations.md); this spec covers the v1 lifecycle registry spine).
- Importing existing saved agent session entries from the legacy JSON list.
- Rewiring the global agents indicator or running-agents panel derivation to read from `cli_agents`.
- Event retention or pruning policies (events are retained unbounded in v1).
- Retiring, modifying, or migrating the separate `bots.sqlite` database.

## Functional requirements

- **FR-1** — Each opengit profile must maintain an independent `opengit.sqlite` database inside that profile's data directory, opened and migrated forward with pre-migration backups, newer-version protection, and quarantine/auto-restore as defined in [sqlite-migrations.md](docs/specs/app/sqlite-migrations.md).
- **FR-2** — Every entity stored in the event spine must be identified by an RFC 9562 UUIDv7 that serves as both its stream identifier and its projection row primary key.
- **FR-3** — Appending events to a stream must validate per-stream sequence continuity, rejecting duplicate, out-of-order, gapped, or non-positive sequence numbers and rejecting stream kind mismatches without persisting any partial state.
- **FR-4** — The database must support multiple stream kinds concurrently in the same event spine, sharing a global monotonically increasing sequence watermark while keeping per-stream ordering independent.
- **FR-5** — Launching a CLI agent in the built-in terminal must open a `'cli_agent'` event stream and emit `agent_created` with the full initial snapshot (and `agent_started` when starting active).
- **FR-6** — Harness lifecycle hooks and terminal lifecycle transitions must emit the lifecycle event taxonomy (`agent_created`, `agent_started`, `agent_resumed`, `agent_status_changed`, `agent_activity_updated`, `agent_metadata_updated`, and `agent_exited`) through the single main-process writer.
- **FR-7** — Persisted agent status must be constrained to `'idle'` (turn ended or session exited) or `'working'` (live turn active, including waiting for user approval). Session liveness must be tracked via `ended_at` (`NULL` while live, set on `agent_exited`, cleared again on `agent_resumed`), and projecting `agent_exited` or reading an ended record must normalize `status` to `'idle'` so an ended session is never reported as `'working'`.
- **FR-8** — `agent_activity_updated` must be appended only when the normalized activity text changes from the stream's current activity value.
- **FR-9** — "Needs attention" must be derived at query time from snapshot state and live git checkout status rather than stored as a database column.
- **FR-10** — When a coding agent reports hook notes from a plain terminal that did not start as a managed agent session, the writer must lazily open a `'cli_agent'` stream and persist the resulting lifecycle events.
- **FR-11** — Closing or exiting a terminal mapped to a live CLI agent must emit `agent_exited` at most once (if not already exited by a harness hook).
- **FR-12** — On startup, if any projection row is missing or has a `last_seq` behind the event log, the application must replay only the unapplied events after the projection watermark and converge to the exact snapshot state.
- **FR-13** — Renderer subscribers must receive committed event batches carrying the pre-batch global watermark (`fromSeq`) and appended events, applying contiguous batches incrementally and reconciling gaps via `eventsAfter(lastSeq)` across reloads and disconnects without polling.
- **FR-14** — When `opengit.sqlite` enters degraded mode, read requests must return an empty result with degraded metadata, explicit metadata writes must reject with a clear degraded-mode error, and passive terminal/hook notifications must fail safely without breaking terminal operation.
- **FR-15** — Stale, post-exit, or already-consumed hook notes arriving for an ended managed CLI agent terminal, as well as standalone session-end or already-ended session hook notes arriving for a plain terminal with no live agent, must not lazily create a duplicate `'cli_agent'` stream.
- **FR-16** — Resuming an ended managed CLI agent session must append `agent_resumed` to the existing `'cli_agent'` stream rather than creating a new stream/row; projecting `agent_resumed` must clear `ended_at`, `exit_code`, and `exit_reason`, update `status`, `activity`, refreshed checkout/session metadata, launch configuration snapshot (when provided), `updated_at`, and `last_seq`, and preserve `created_at`, prior events, `seq_in_stream` continuity, and recorded messages across repeated resume/exit cycles and crash recovery/rebuild replay.

## Technical requirements

- **TR-1** — Migration v1 must create `event_streams(stream_id PK, kind, created_at)`, `events(seq AUTOINCREMENT PK, stream_id FK, seq_in_stream, type, payload JSON, at)` with `UNIQUE(stream_id, seq_in_stream)` and index `idx_events_stream_seq`, and `cli_agents` with `status CHECK (status IN ('idle', 'working'))`, `last_seq`, `ended_at`, and indexes on `repo_path` and `status`.
- **TR-2** — All writes to `opengit.sqlite` must pass through the single main-process writer inside a single `BEGIN IMMEDIATE` transaction that appends events and updates the projection atomically. Harness hooks must never write SQL directly.
- **TR-3** — Stream tails must be derived on demand from `MAX(seq_in_stream)` via the stream sequence index rather than stored as a cached column on `event_streams`. Snapshot rows must store `last_seq` to bound crash recovery replay.
- **TR-4** — Generated UUIDv7 identifiers must encode a 48-bit Unix epoch millisecond timestamp, version `7`, variant `10`, and a monotonic intra-millisecond sequence counter so lexicographical ordering tracks creation order.
- **TR-5** — Event batch broadcasts must be emitted only after the enclosing SQLite transaction commits, carrying `{ fromSeq, events }` where `fromSeq` equals the committed global watermark immediately prior to the batch.
- **TR-6** — Renderer subscription state must buffer incoming batches during initial snapshot hydration and during active gap reconciliation, ignoring already-applied events (`seq <= lastSeq`), and must not rely on periodic polling timers.
- **TR-7** — Unit tests must cover UUIDv7 generation, v1 schema and constraints, migration backup/failure behavior, writer atomicity, duplicate/out-of-order rejection, multi-kind event streams, hook status mapping and activity deduplication, query-time attention derivation, degraded-mode handling, crash recovery convergence, and renderer watermark reconciliation.
- **TR-8** — End-to-end tests against a real Git repository and Electron app must verify full CLI agent lifecycle persistence, activity deduplication, contiguous event batch broadcast, reload persistence, simulated disconnect reconciliation, and crash recovery across relaunch.

## Constraints

### Functional constraints

- **C-1** — All event streams, snapshots, backups, and recovery operations must stay strictly local to the user's machine and isolated per opengit profile; no network access or account is required.
- **C-2** — Adding future domain event kinds must not require altering `event_streams` or `events`.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron using the shared SQLite driver abstraction (`node:sqlite` with `better-sqlite3` fallback), introducing no new native dependencies.
- **C-4** — Must reuse the shared migration runner and recovery pipeline without duplicating backup, quarantine, or newer-version guard logic.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests and Electron E2E test confirming `opengit.sqlite` opens per profile at schema v1 with WAL/FK enabled and destructive migration backup/failure sidecar behavior intact |
| FR-2 | Unit tests and E2E test verifying UUIDv7 format, embedded timestamps, monotonicity, and `cli_agents.id === event_streams.stream_id` |
| FR-3 | Unit tests verifying atomic rollback and typed rejection of duplicate, out-of-order, invalid `seq_in_stream`, and stream kind mismatches |
| FR-4 | Unit test appending `'cli_agent'` and a second custom stream kind concurrently with shared global `seq` and independent `seq_in_stream` |
| FR-5 | Unit tests and E2E test verifying `agent_created` and `agent_started` events on agent terminal launch |
| FR-6 | Unit tests and E2E test verifying the full 7-event lifecycle taxonomy through the single main-process writer |
| FR-7 | Unit test verifying SQLite `CHECK` constraint enforcement, hook mapping (`working`/`waiting` → `'working'`, `ready`/`done`/`failed`/`ended` → `'idle'`), `ended_at` staying `NULL` while live, setting on `agent_exited`, clearing on `agent_resumed`, and `agent_exited` / ended-row reads normalizing `status` to `'idle'` |
| FR-8 | Unit test and E2E test verifying consecutive identical activity strings append only one `agent_activity_updated` event |
| FR-9 | Unit test verifying query-time attention derivation against checkout status without any stored attention column |
| FR-10 | Unit test verifying lazy stream creation and lifecycle recording from hook notes in a plain terminal |
| FR-11 | Unit test verifying `agent_exited` emits once when both `SessionEnd` hook and terminal close fire |
| FR-12 | Unit test and E2E relaunch test lagging `cli_agents.last_seq` behind `events.seq` (and dropping a snapshot row) and confirming replay converges to the exact final snapshot |
| FR-13 | Unit test exercising buffered hydration, contiguous updates, duplicate skipping, and gap reconciliation via `eventsAfter`, plus E2E test covering reload and simulated disconnect |
| FR-14 | Unit test seeding a corrupt `opengit.sqlite` and confirming degraded snapshot reporting, write rejection, and non-throwing terminal/hook hooks |
| FR-15 | Unit tests verifying post-exit and stale hook notes on an ended managed CLI agent terminal, plus standalone session-end or already-ended session notes on a plain terminal, do not create duplicate `'cli_agent'` streams while genuine plain-terminal discovery remains intact |
| FR-16 | Unit tests and E2E tests verifying `agent_resumed` append, projection clearing `ended_at`/`exit_code`/`exit_reason`, updating status/activity/config/`updated_at`/`last_seq`, preserving prior messages and `seq_in_stream`, repeated exit/resume cycles, and exact replay/rebuild convergence |
| TR-1 | Unit test inspecting SQLite schema tables, indexes, foreign keys, and `CHECK` constraints |
| TR-2 | Unit test confirming projector errors roll back stream and event writes inside one `BEGIN IMMEDIATE` transaction |
| TR-3 | Unit test confirming `event_streams` has no cached tail column while `cli_agents` persists `last_seq` |
| TR-4 | Unit test verifying RFC 9562 UUIDv7 bit layout and strict intra-millisecond ordering |
| TR-5 | Unit test and E2E test verifying emitted `{ fromSeq, events }` watermarks match committed global sequences |
| TR-6 | Unit test verifying buffering during hydration/reconciliation and zero polling timers |
| TR-7 | Passing desktop unit test suite |
| TR-8 | Passing Electron E2E test suite against a real Git repository |
