---
status: implemented
tags: ["#app", "#jobs", "#queues", "#sqlite", "#migrations", "#profiles", "#retention"]
created: 2026-12-25
updated: 2026-12-29
related: [docs/specs/app/queue-core.md, docs/specs/app/sqlite-migrations.md, docs/specs/bots/background-tool-execution.md, docs/specs/bots/tasks.md]
---

# Background jobs service and queue view

## Context

Desktop features such as attachment extraction, image description, session compaction, and workflow advancement need a durable main-process background execution service that survives restarts, prevents duplicate or conflicting work, backs off on transient errors, and gives users visibility and control over active and recent background tasks.

This spec defines the durable background jobs service in each profile's `opengit.sqlite` database—built on the shared durable queue core (`docs/specs/app/queue-core.md`)—together with the user-visible **Background jobs** view. The jobs service remains authoritative for executable background job state; per-bot non-internal jobs (such as `bot.command`, excluding internal `workflow.advance` engine jobs and `routine.fire` schedule jobs) are projected read-only into each bot's unified **Tasks** view (`docs/specs/bots/tasks.md`), where cancellation delegates back to `jobs.cancel` while internal jobs remain uncancellable directly.

## Goals

- Provide a durable, per-profile background jobs service in the main process with registered job kinds, global `uniqueKey` idempotency, sliding `schedulerKey` scheduling, `mutexKey` serialization, priorities, per-kind and global concurrency caps, timeouts, retries with exponential backoff, lease expiry reclaim, startup recovery, graceful shutdown requeue, and retention pruning.
- Reuse the durable queue core's worker scheduling, lease heartbeat, backoff, and error-redaction primitives rather than duplicating claim/timer/lease infrastructure.
- Provide a live **Background jobs** tab opened from the application View menu so users can inspect running, queued, and recent jobs, see why queued jobs are waiting, and cancel or retry jobs.

## Non-goals

- Implementing the durable queue core, message queues, event bus, or workflow engine themselves (handled in their own specs).
- Migrating existing background work (such as bot attachment extraction or session compaction) onto the jobs service in this change.
- Recurring or cron-style schedules, job dependency graphs or chains, progress percentages, pause/resume controls, or multi-process workers.
- Adding a Preferences section for background jobs.

## Functional requirements

- **FR-1** — Main-process feature services must be able to register named job kinds with a friendly label, optional description, optional `internal` flag (default `false`; unregistered kinds must be treated as non-internal), per-kind concurrency cap (default `1`), optional per-key concurrency grouping (`concurrencyKey` and `concurrencyPerKey` limiting concurrent running jobs per derived key while excess jobs stay queued), optional per-attempt timeout, default `maxAttempts` (default `3`), optional default `mutexKey`, optional target/result summarizers, result outcome tone classifier, legacy creator provenance resolver (`resolveCreatedBy`), and an async handler receiving `(payload, ctx)` where `ctx` provides `jobId`, `kind`, 1-based `attempt`, an `AbortSignal`, and `defer(runAtOrDelayMs)`.
- **FR-2** — Callers must be able to enqueue durable jobs with JSON-serializable payloads and optional `uniqueKey`, `mutexKey`, `runAt`, integer `priority` (default `0`, higher claimed first), `maxAttempts`, and `createdBy` creator provenance (defaulting to `{ kind: 'system' }`).
- **FR-3** — `uniqueKey` must be globally unique across all retained jobs including terminal rows (`done`, `failed`, `cancelled`): enqueuing an existing `uniqueKey` with the same `kind` must return `{ job, created: false }` without mutating the row, while reusing an existing `uniqueKey` with a different `kind` must fail with a validation error. Once a terminal row is pruned by retention, its `uniqueKey` must become reusable.
- **FR-4** — Callers must be able to schedule or reschedule a job by `schedulerKey` (`schedule`): at most one `queued` and at most one `running` job may exist per `schedulerKey`. Scheduling when a `queued` job already exists for that key must update its payload, `runAt`, `mutexKey`, `priority`, `maxAttempts`, and (when supplied) `createdBy` in place; scheduling while one is `running` must create or update a single `queued` follow-up that does not run concurrently with the active run.
- **FR-5** — Jobs carrying a `mutexKey` must allow at most one `running` job per `mutexKey` at a time; eligible queued jobs sharing a held `mutexKey` must wait FIFO until the active job finishes, fails, is cancelled, or has its lease reclaimed.
- **FR-6** — The worker must claim ready `queued` jobs (`run_at <= now`) in `priority DESC, run_at ASC, created_at ASC` order while respecting per-kind concurrency limits, per-key concurrency caps (`concurrencyKey` / `concurrencyPerKey`), a small global concurrency cap, `mutexKey` exclusion, and `schedulerKey` exclusion. Claiming must atomically set `state = 'running'`, increment `attempts`, set `started_at`, and assign a visibility lease.
- **FR-7** — Successful handler completion (including structured skip results for missing targets) must transition the job to `done` with an optional small JSON `result` and release coordination locks.
- **FR-8** — Retryable handler errors (including per-kind timeouts) must requeue the job with bounded exponential backoff and redacted `last_error` until `attempts >= max_attempts`, at which point the job must transition to `failed` and record an error in the Application activity log. Throwing `NonRetryableJobError` must transition the job directly to `failed` without further retries (persisting any optional small structured `result` attached to the error) and record an Application activity log error.
- **FR-9** — Calling `ctx.defer(runAtOrDelayMs)` before returning must requeue the job for the requested future time without consuming an attempt.
- **FR-10** — Callers and users must be able to retry terminal jobs (`failed`, `cancelled`, `done`) via `retry(id)`, resetting `state` to `queued` and `attempts` to `0` on the same row/ID/keys while rejecting retries of `queued` or `running` jobs.
- **FR-11** — Callers and users must be able to cancel jobs via `cancel(id)` (transitioning `queued` jobs to `cancelled`, and aborting `running` jobs via `ctx.signal` before transitioning to `cancelled`), `cancelScheduled(schedulerKey)`, and `cancelByUniqueKey(uniqueKey)`.
- **FR-12** — Callers must be able to look up jobs via `list({ states?, kinds?, includeInternal?, createdByKind?, createdByBotId?, limit? })`, full-dataset `querySummaries({ search?, states?, kinds?, includeInternal?, createdByKind?, createdByBotId?, sortBy?, sortDir?, limit?, offset? })`, `getSummary(id)`, `getByUniqueKey(uniqueKey)`, and `getScheduled(schedulerKey)`. `includeInternal` must default to `true` on `list`/`listSummaries` for backward compatibility and `false` on `querySummaries`; when `false`, internal job kinds must be excluded prior to applying `limit` so hidden internal jobs cannot crowd out user-facing jobs. Full-dataset `search` must match case-insensitively over safe summary fields only (including creator bot name/id) and never search raw payloads or secrets.
- **FR-13** — Startup must follow a two-phase lifecycle: feature services register handlers before `start()` runs; `start()` must recover orphaned `running` rows from a prior process (requeuing those with `attempts < max_attempts` and failing those with `attempts >= max_attempts` with error `"Interrupted"` recorded in the Application activity log) before claiming begins. Queued rows whose `kind` is not registered must remain `queued` with a warning rather than failing.
- **FR-14** — Graceful shutdown must stop claiming new jobs, abort running handlers via their `AbortSignal`, requeue in-flight rows (preserving `attempts` counted at claim), and clear pending timers before closing the database.
- **FR-15** — Running jobs whose visibility lease expires must be reclaimed automatically (requeued if `attempts < max_attempts`, otherwise transitioned to `failed`), and stale executions must not overwrite subsequent state transitions. Healthy long-running jobs must renew their leases automatically.
- **FR-16** — Retention pruning must delete terminal (`done`, `failed`, `cancelled`) rows older than 7 days and trim excess terminal rows beyond 500 per kind (both configurable), while never pruning `queued` or `running` rows.
- **FR-17** — Job state transitions must emit structured events (bridged to event-bus topic `job.changed` when available) with listener error isolation and broadcast updated job summaries to renderers over `jobs:changed`.
- **FR-18** — The application View menu must offer **Background jobs** next to **Activity log**, opening a closable **Background jobs** tab (with no Preferences entry). The view must load initial summaries via `jobs.list`, stay live via `jobs:changed`, and provide a **Show internal jobs** toggle defaulting **off** each time the view opens. Both initial loads and live `jobs:changed` updates must apply the same internal-job visibility filter so hidden internal jobs never leak or flash while off; when off, internal jobs must be excluded from the **Running**, **Queued**, and **Recent** sections, filter chip counts (`All`, `Queued`, `Running`, `Failed`), the running/queued summary text, and empty-state decisions (showing a dedicated empty state pointing to **Show internal jobs** when only hidden internal jobs exist), while user-facing kinds such as `bot.command` and `routine.fire` remain visible by default. Each row must display friendly kind labels, descriptive target context (including owning bot name and command summary for `bot.command` jobs, and workflow name, optional action/repository/issue context, and a unique short run suffix for `workflow.advance` jobs), the registered job description, creator provenance (`Created by <bot>`, `Created by you`, or `Created by system`, handling long names with truncation/tooltip, missing or deleted bots via `botName`-to-`botId` fallback, and legacy rows via derived/system fallback), state badges (visually distinguishing a completed job whose inner task failed with a warning tone rather than an unqualified green success while preserving job-state and retry semantics), `attempts/maxAttempts`, timings, errors/readable result summaries, and queued waiting reasons (`scheduled for HH:MM`, `waiting on <key>`, or `waiting on <key> (<limit> running)`), and provide **Cancel** (queued/running) and **Retry** (failed/cancelled/done) actions.
- **FR-19** — When `opengit.sqlite` enters degraded mode, background jobs startup and read calls must fail safely without crashing the application, and write calls must reject with a clear degraded-mode error.
- **FR-20** — Every durable job must expose a single `createdBy` actor (`{ kind: 'bot', botId, botName? }`, `{ kind: 'user' }`, or `{ kind: 'system', source? }`) on both stored records and renderer-safe `JobSummary` objects. Attribution must follow kind precedence: `bot.command` uses the creating bot, `routine.fire` uses the routine's owning bot, `workflow.advance` resolves from `trigger.actorBotId` → `run_as_bot_id` → bot workflow author → `user` (manual/action/rerun) → `system`, generic jobs use the caller-supplied actor or default to `system`, and legacy rows with null creator columns derive best-effort provenance from existing payload/workflow records with a `system` fallback.

## Technical requirements

- **TR-1** — Forward migration v4 of `opengit.sqlite` must preserve existing v1–v3 data while creating `jobs` with `CHECK (state IN ('queued', 'running', 'done', 'failed', 'cancelled'))`, `unique_key TEXT UNIQUE`, `idx_jobs_claim (state, run_at, priority)`, partial unique `idx_jobs_scheduler_queued (scheduler_key) WHERE scheduler_key IS NOT NULL AND state = 'queued'`, partial unique `idx_jobs_scheduler_running (scheduler_key) WHERE scheduler_key IS NOT NULL AND state = 'running'`, and partial unique `idx_jobs_mutex_running (mutex_key) WHERE mutex_key IS NOT NULL AND state = 'running'`.
- **TR-2** — All write transitions against `jobs` must run inside `BEGIN IMMEDIATE` transactions on the profile's shared `opengit.sqlite` connection and emit change events and broadcasts only after transaction commit.
- **TR-3** — Worker claim scheduling, exponential backoff, lease heartbeat renewal, and error redaction must reuse the shared durable queue core primitives (`docs/specs/app/queue-core.md`) without busy polling; idle queues must hold zero armed wake-up timers.
- **TR-4** — Delivery is at-least-once; job handlers must be idempotent. Payloads must never contain raw secrets; persisted `last_error` values and activity log failure entries must pass through credential redaction; IPC `JobSummary` records must omit raw payloads.
- **TR-5** — The typed main-to-renderer IPC contract must expose `jobs.list`, `jobs.cancel`, and `jobs.retry` alongside the `jobs:changed` broadcast event.
- **TR-6** — All job service behaviors (v3-to-v4 and v8-to-v9 migrations, `uniqueKey` idempotency and kind collision, `schedule` upsert and concurrency exclusion, `mutexKey` serialization and waiting-reason reporting, retries/backoff/activity logging, `ctx.defer`, timeout abort, `NonRetryableJobError`/skip result, startup recovery, graceful shutdown requeue, cancellation, retention pruning, unknown-kind handling, `internal` kind classification and `includeInternal` limit filtering, `createdBy` persistence/legacy derivation/filtering/safe search, result outcome tones, priority ordering, concurrency limits, event broadcasts, lease expiry reclaim/heartbeat, and degraded mode) must be verified with deterministic injectable-clock unit tests, and the **Background jobs** view (including internal-job hiding/toggling, live update filtering, descriptive workflow rows, creator provenance for bot/user/system/legacy jobs, and non-internal visibility) plus cross-restart survival/recovery/shutdown requeue must be verified with Electron E2E tests.
- **TR-7** — Forward migration v9 of `opengit.sqlite` must preserve existing v1–v8 `jobs` rows while adding nullable creator metadata columns (`created_by_kind` with `CHECK (created_by_kind IS NULL OR created_by_kind IN ('bot', 'user', 'system'))`, `created_by_bot_id`, and `created_by_name`) and lookup indexes for creator kind and creator bot ID filtering.

## Constraints

### Functional constraints

- **C-1** — All background job state must remain strictly local to the active opengit profile on the user's machine; no external broker or network connection is required.
- **C-2** — Job payloads and summaries must never store or expose unredacted secrets or credentials.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron over the shared `node:sqlite` / `better-sqlite3` driver abstraction in `opengit.sqlite` without adding native dependencies.
- **C-4** — Must coordinate database startup and graceful shutdown through the shared managed `opengit.sqlite` lifecycle for the single application instance per profile.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying handler registration, `internal` metadata default/override, result tone classification, context fields (`jobId`, `kind`, `attempt`, `signal`, `defer`), and defaults |
| FR-2 | Unit tests verifying enqueue with payload, `uniqueKey`, `mutexKey`, `runAt`, `priority`, and `maxAttempts` |
| FR-3 | Unit tests verifying `uniqueKey` idempotency across active and terminal rows, kind-collision error, and reuse after pruning |
| FR-4 | Unit tests verifying `schedule` upsert in-place, handler-default `mutexKey`, <=1 queued + <=1 running per `schedulerKey`, and non-concurrent follow-up execution |
| FR-5 | Unit tests verifying FIFO `mutexKey` serialization, SQLite partial unique index enforcement, and `waiting on <mutexKey>` summary reporting |
| FR-6 | Unit tests verifying `priority DESC, run_at ASC, created_at ASC` claim ordering, per-kind and global concurrency caps, and atomic claim updates |
| FR-7 | Unit tests verifying `done` completion with result summaries and skip results without retry |
| FR-8 | Unit tests verifying exponential backoff retries to `failed`, redacted `last_error`, `NonRetryableJobError` immediate failure, and Application activity log failure entries |
| FR-9 | Unit tests verifying `ctx.defer` with both relative delay and absolute epoch timestamp without consuming an attempt |
| FR-10 | Unit tests and Electron E2E test verifying `retry(id)` on terminal jobs resets `attempts` to `0` and rejects `queued`/`running` jobs |
| FR-11 | Unit tests and Electron E2E test verifying `cancel(id)` on queued and running jobs (signal abort before cancelled), `cancelScheduled`, and `cancelByUniqueKey` |
| FR-12 | Unit tests verifying `list` filtering (including `includeInternal` and limit crowding prevention), `getByUniqueKey`, and `getScheduled` |
| FR-13 | Unit tests and Electron E2E test verifying two-phase startup recovery of orphaned running rows (requeue vs `"Interrupted"` failure) and unknown-kind preservation |
| FR-14 | Unit tests and Electron E2E test verifying graceful shutdown aborts running handlers and requeues in-flight rows preserving `attempts` |
| FR-15 | Unit tests verifying lease expiry reclaim via queue-core wake-up timer, stale-worker fencing, and automatic lease heartbeat renewal |
| FR-16 | Unit tests verifying 7-day age pruning and per-kind count pruning of terminal rows while active rows are preserved |
| FR-17 | Unit tests verifying `job.changed` event-bus bridge, listener error isolation, and live `jobs:changed` broadcasts |
| FR-18 | Electron E2E tests opening **Background jobs** from the View menu, verifying empty states (including hidden-internal hint), **Show internal jobs** toggle default/reveal/hide/live-event filtering, descriptive workflow rows with descriptions and warning-toned failures, creator provenance display (bot with long-name tooltip and missing-bot fallback, user, system, legacy), non-internal `bot.command`/`routine.fire` visibility, sections, filter chips, waiting reasons, and live cancel/retry actions |
| FR-19 | Unit test verifying safe startup/read behavior and clear write rejection in degraded mode |
| FR-20 | Unit tests and Electron E2E tests verifying `createdBy` persistence across `bot.command`, `routine.fire`, `workflow.advance`, and generic jobs, live bot-name enrichment, deleted-bot fallback, legacy row derivation, and creator filtering/search |
| TR-1 | Unit tests migrating a real v3 `opengit.sqlite` to v4+ and verifying preserved data, `jobs` schema, `CHECK` constraint, and required indexes |
| TR-2 | Unit tests verifying transactional updates and post-commit event emission |
| TR-3 | Unit tests exercising queue-core backoff, wake-up scheduler, lease heartbeat, and worker loop with zero idle timers |
| TR-4 | Unit tests verifying credential redaction in persisted `last_error` and activity entries, and payload-free `JobSummary` IPC responses |
| TR-5 | Electron E2E tests invoking `jobs.list`, `jobs.cancel`, and `jobs.retry` over IPC and observing `jobs:changed` updates |
| TR-6 | Passing desktop unit suite and Electron E2E background jobs suite |
| TR-7 | Unit tests migrating a real v8 `opengit.sqlite` to v9 preserving existing jobs and verifying nullable creator columns, `CHECK` constraint, and creator indexes |
