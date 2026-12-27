---
status: implemented
tags: ["#app", "#queues", "#sqlite", "#migrations", "#profiles", "#retention"]
created: 2026-12-25
updated: 2026-12-27
related: [docs/specs/app/sqlite-migrations.md, docs/specs/cli-agent-event-persistence.md, docs/specs/bots/bots.md]
---

# Durable queue core and message queues service

## Context

Background jobs, durable code-mode workflows, durable per-bot prompt/steer inboxes (`bot.inbox`), background-command wakes (`bot.background.wake`), CLI-agent watch wakes (`bot.cli-agent-watch.wake`), and future message-driven features (such as workflow signals and event-triggered work) all require crash-safe scheduling, visibility leases, retries with backoff, deduplication, mutual exclusion, and per-key FIFO ordering. Implementing ad-hoc in-memory queues and timers per feature loses pending work across restarts and duplicates fragile lease/claim logic.

This spec defines the shared SQLite-backed durable queue core and the named message queues service in each profile's `opengit.sqlite` database, establishing the foundation layer for the event bus, background jobs, and durable workflow engine.

## Goals

- Provide SQLite-backed durable queue primitives (enqueue, transactional claim, lease extension, ack, nack with backoff, dead-lettering, startup recovery, graceful shutdown release, and retention pruning) in the active profile's `opengit.sqlite` database.
- Provide reusable, table-agnostic worker scheduling primitives (event-driven wake-up scheduling without busy polling, concurrency-bounded claim loops, lease heartbeats, and exponential backoff policies) so higher-level services such as background jobs can share scheduling and lease mechanics over their own tables.
- Provide a named message queues service with competing consumers, at-least-once delivery, per-partition FIFO ordering, active deduplication, claimed mutex exclusion, two-phase startup, observability events, and read-only diagnostics.

## Non-goals

- Providing a dedicated Queue Management UI in v1 (future views consume the read-only stats/peek diagnostics; background jobs, workflows, and bot chats provide their own UIs).
- Implementing the publish/subscribe event bus, background jobs service, or workflow runtime (those build on this foundation in separate issues).
- Migrating non-inbox in-memory processing (such as background attachment extraction) to message queues in this change (per-bot prompt/steer inboxes are now migrated onto `bot.inbox`; see `docs/specs/bots/bots.md`).
- Supporting multi-process distributed workers across machines (opengit enforces a single application instance per profile).

## Functional requirements

- **FR-1** — Callers must be able to enqueue durable JSON-serializable messages into any named queue with optional `partitionKey`, `dedupeKey`, `mutexKey`, integer `priority` (default `0`, higher claimed first), delay or absolute `availableAt`, and `maxAttempts` (default `5`).
- **FR-2** — Claiming eligible messages must occur atomically, selecting ready messages (`state = 'queued'` and `available_at <= now`) in `priority DESC, available_at ASC, id ASC` order while incrementing `attempts`, setting `state = 'claimed'`, recording `claimed_by`, and assigning a visibility timeout `lease_until = now + leaseMs`.
- **FR-3** — Messages carrying a `partitionKey` must enforce strict single-in-flight serialization and ready-FIFO ordering per `(queue, partitionKey)`: at most one message in a partition may be `claimed` at a time, and among ready messages (`available_at <= now`) in that partition only the earliest by `(available_at ASC, id ASC)` may be claimed. Future-delayed messages (`available_at > now`) in the same partition must not head-of-line block already-ready messages.
- **FR-4** — Messages carrying a `mutexKey` must allow at most one `claimed` message per `(queue, mutexKey)` at any time; queued messages sharing a currently claimed `mutexKey` must wait until the active claim completes, is released, or expires.
- **FR-5** — Enqueuing with a `dedupeKey` must coalesce duplicates when an active (`queued` or `claimed`) message with the same `(queue, dedupeKey)` already exists by returning the existing message ID without inserting a duplicate row. Once that message reaches a terminal state (`acked` or `dead`) or is cancelled, the same `dedupeKey` must be reusable.
- **FR-6** — Claimed messages whose visibility lease (`lease_until`) expires must be reclaimed automatically (or transitioned to `dead` with an error reason if `attempts >= maxAttempts`), and consumers must be able to extend an active lease before expiry. Stale workers whose leases have been reclaimed must not be able to ack, nack, or extend the new claim.
- **FR-7** — Acknowledging a claimed message (`ack`) must transition it to terminal `acked` with `acked_at` recorded; negatively acknowledging (`nack`) must requeue it (`state = 'queued'`) with either an explicit delay or bounded exponential backoff and redacted `last_error`, until `attempts >= maxAttempts` (or explicit dead-lettering) transitions it to terminal `dead`.
- **FR-8** — Competing consumers registered for a named queue must respect per-consumer concurrency limits, auto-ack on successful handler return, automatically retry with backoff on handler throw, expose lease extension and explicit `nack` on the handler context, and invoke configured `onDead` callbacks when messages become `dead`.
- **FR-9** — Queue startup must follow a two-phase lifecycle: consumers registered before start must not claim messages until startup runs; startup must recover all prior `claimed` rows from an ungraceful exit (requeuing those with `attempts < maxAttempts` and dead-lettering those with `attempts >= maxAttempts` to prevent crash loops) before claiming resumes.
- **FR-10** — Graceful shutdown must immediately stop claiming new messages, cancel pending wake-up and retention timers, signal in-flight handlers to abort, and release in-flight claims back to `queued` with cleared lease and owner fields so work resumes cleanly on the next launch.
- **FR-11** — Consumers must wake via event-driven triggers (on enqueue, on completion/ack/nack, at the earliest future `available_at`, and at the earliest claimed `lease_until`) without busy polling; idle queues must hold zero armed timers.
- **FR-12** — Callers must be able to inspect queue health via `stats` (counts for `queued`, `ready`, `delayed`, `claimed`, `acked`, `dead`, plus oldest queued and next available timestamps) and `peek` (with optional state, `partitionKey`, and limit filters), query per-partition active message counts, cancel a single `queued` message (rejecting `claimed`, `acked`, or `dead` messages), atomically update a `queued` message's payload or schedule, claim or release individual claims without consuming retry attempts for non-failure gating, and purge messages in a queue or partition (all states or selected states).
- **FR-13** — Retention pruning must delete terminal (`acked` and `dead`) messages older than the configured age limit (default 7 days) and trim excess terminal messages beyond the per-queue cap (default newest 500 per queue), while never pruning active (`queued` or `claimed`) messages.
- **FR-14** — Queue state transitions must emit structured change events to registered listeners (and an optional event-bus bridge on topic `queue.message`) with listener error isolation, and dead-lettered messages must be recorded in the Application activity log with redacted error details.
- **FR-15** — When `opengit.sqlite` enters degraded mode, queue startup and read operations must fail safely without crashing the application, and write operations must reject with a clear degraded-mode error.

## Technical requirements

- **TR-1** — Migration v3 of `opengit.sqlite` must be non-destructive, preserving existing v1/v2 data while creating `queue_messages` with states constrained to `('queued', 'claimed', 'acked', 'dead')` and indexes `idx_queue_claim`, partial unique `idx_queue_dedupe_active` (`WHERE dedupe_key IS NOT NULL AND state IN ('queued', 'claimed')`), partial unique `idx_queue_mutex_claimed` (`WHERE mutex_key IS NOT NULL AND state = 'claimed'`), and `idx_queue_partition`.
- **TR-2** — All write transitions against `queue_messages` must execute inside `BEGIN IMMEDIATE` transactions on the profile's single shared `opengit.sqlite` connection, emitting change events only after transaction commit.
- **TR-3** — Delivery is at-least-once; consumers must be written to tolerate idempotent redelivery after crash recovery or lease expiry. Message identifiers must be monotonically ordered (UUIDv7) so lexicographical `id ASC` matches enqueue order even within the same millisecond.
- **TR-4** — Wake-up timer scheduling must clamp delays exceeding the runtime's 32-bit signed integer timer limit (`2,147,483,647` ms) and re-arm until the target timestamp is reached, and must never spin when a worker loop is at full concurrency.
- **TR-5** — Backoff, wake-up scheduler, lease heartbeat, and concurrency-bounded worker loop utilities must be decoupled from `queue_messages` so other services (such as background jobs) can reuse them directly over separate tables.
- **TR-6** — Persisted `last_error` values and activity log error entries must pass through credential redaction; message payloads must not contain raw secrets.
- **TR-7** — Read-only queue diagnostics (`queues.stats`, `queues.listQueues`, `queues.peek`) must be exposed over the typed main-to-renderer IPC contract for future UI consumers.
- **TR-8** — All queue core primitives, ordering/dedupe/mutex/lease/backoff/recovery/shutdown/retention/wakeup/degraded-mode behaviors, and v2-to-v3 migration must be verified with deterministic injectable-clock unit tests, and cross-restart recovery, queued survival, crash-loop dead-lettering, and graceful shutdown requeue must be verified with an Electron E2E test.

## Constraints

### Functional constraints

- **C-1** — All durable queue data must stay strictly local to the active opengit profile on the user's machine; no network access or external broker is required.
- **C-2** — Queue message payloads must not store unredacted secrets or credentials.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron using the shared `node:sqlite` / `better-sqlite3` driver abstraction with WAL mode, foreign keys, and busy timeouts enabled, introducing no new native dependencies.
- **C-4** — Assumes a single running application instance per profile (enforced by Electron's single-instance lock); all main-process services sharing `opengit.sqlite` must coordinate through the shared managed database lifecycle.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying enqueue with payload, `partitionKey`, `dedupeKey`, `mutexKey`, `priority`, `delayMs`/`availableAt`, and `maxAttempts` |
| FR-2 | Unit tests verifying atomic claim order (`priority DESC, available_at ASC, id ASC`), attempt increment, lease assignment, and `claimed_by` recording |
| FR-3 | Unit tests verifying single-in-flight serialization per partition, ready-FIFO order even when later messages have higher priority, cross-partition priority ordering, and non-blocking future timers |
| FR-4 | Unit tests verifying `mutexKey` claim exclusion, release upon ack/nack/expiry, and SQLite partial unique index enforcement |
| FR-5 | Unit tests verifying active `dedupeKey` coalescing across `queued` and `claimed` states, queue scoping, and reuse after `acked`, `dead`, or `cancelled` |
| FR-6 | Unit tests verifying lease expiry reclaim, dead-lettering when lease expires at `maxAttempts`, `extendLease` and heartbeat renewal, and fencing-token rejection of stale workers |
| FR-7 | Unit tests verifying `ack` terminal transition and `nack` exponential backoff retries until `maxAttempts` transitions to `dead` with redacted `last_error` |
| FR-8 | Unit tests verifying competing consumers, concurrency limits, auto-ack, throw retry, explicit `ctx.nack`/`ctx.extendLease`, and `onDead` invocation |
| FR-9 | Unit tests and Electron E2E test verifying two-phase startup (no claims before start), recovery of prior `claimed` rows on restart, and dead-lettering of claims already at `maxAttempts` |
| FR-10 | Unit tests and Electron E2E test verifying graceful shutdown stops claiming, aborts handler signals, and releases in-flight claims back to `queued` |
| FR-11 | Unit tests with injectable fake clock verifying zero timers when idle, single timer armed at earliest `available_at` or `lease_until`, and zero busy polling |
| FR-12 | Unit tests and Electron E2E test verifying `stats`, `peek`, `listQueues`, queued-only `cancel`, and `purge` |
| FR-13 | Unit tests verifying age-based and per-queue-count pruning of `acked`/`dead` messages while active `queued`/`claimed` messages are preserved |
| FR-14 | Unit tests and Electron E2E test verifying state-change event emission (`queue.message` bridge), listener error isolation, and Application activity log dead-letter entries |
| FR-15 | Unit test verifying safe startup/read behavior and clear write rejection when `opengit.sqlite` is in degraded mode |
| TR-1 | Unit tests migrating a real v2 `opengit.sqlite` to v3 and verifying preserved data, `queue_messages` schema, `CHECK` constraint, and all four indexes |
| TR-2 | Unit tests verifying transactional consistency and post-commit event emission |
| TR-3 | Unit tests verifying monotonic UUIDv7 IDs and at-least-once redelivery across crash recovery |
| TR-4 | Unit tests verifying far-future delay clamping (`> 2,147,483,647` ms) and zero spinning at full concurrency |
| TR-5 | Unit test exercising reusable backoff, heartbeat, wake-up scheduler, and worker loop over a non-`queue_messages` job source |
| TR-6 | Unit test verifying secret redaction in persisted `last_error` |
| TR-7 | Electron E2E test invoking `queues.stats` and `queues.peek` over IPC from the renderer |
| TR-8 | Passing desktop unit suite and Electron E2E queue persistence/recovery suite |
