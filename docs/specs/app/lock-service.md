---
status: implemented
tags: ["#app", "#profiles", "#locks", "#concurrency", "#diagnostics"]
created: 2026-12-29
updated: 2026-12-29
related: [docs/specs/app/background-jobs.md, docs/specs/app/queue-core.md, docs/specs/app/event-bus.md, docs/specs/bots/bots.md, docs/specs/bots/bot-appearance.md]
---

# Main-process keyed lock service

## Context

Main-process services frequently need to serialize asynchronous read-modify-write critical sections keyed by a resource or domain operation (for example concurrent bot creation and auto-avatar selection, per-bot file refreshes, or store mutations). Ad-hoc promise chains and per-feature maps drift in fairness, cancellation, timeout handling, error cleanup, and diagnostics, and leave uncoordinated call sites vulnerable to stale reads and duplicate outcomes.

This spec defines a reusable, profile-scoped, in-memory keyed lock service in the main process so feature services share one well-tested mutual-exclusion primitive with strict FIFO fairness, synchronous handoff, cancellable waiting, clean teardown, and bounded internal diagnostics. It coordinates strictly within a single profile's running main process and complements — rather than replaces — Electron's single-instance profile lock, SQLite transactions and unique partial indexes, and durable jobs/queues `mutexKey` coordination (`docs/specs/app/background-jobs.md`, `docs/specs/app/queue-core.md`).

## Goals

- Provide an exclusive, async, keyed mutual-exclusion service in the main process with `withLock`, `acquire`, `tryAcquire`, bounded `getDiagnostics`, `dispose`, and a collision-free canonical `lockKey(namespace, ...parts)` helper.
- Guarantee strict per-key FIFO fairness and synchronous ownership handoff on release so newly arriving callers cannot barge ahead of queued waiters.
- Support cancellable waiting via `AbortSignal` and `timeoutMs` with deterministic race resolution against handoff, structured named errors with stable `code` fields, and complete timer/listener cleanup.
- Ensure error-safe, idempotent, handle-scoped releases and automatic disposal of idle per-key state so long-running profiles do not leak memory, timers, or listeners.
- Scope one lock service instance per active profile in main-process API startup, inject it into feature services alongside the event bus, queues, and jobs services, and dispose it cleanly on profile teardown.

## Non-goals

- Cross-process, distributed, crash-durable, or database locking (Electron's single-instance lock, SQLite transactions/unique partial indexes, and durable jobs/queues `mutexKey` remain authoritative for cross-process, durable, and scheduler coordination).
- Read/write (shared/exclusive) locks, multi-key atomic lock acquisition, lock stealing, or force-expiring an active lock holder.
- Mass migration of existing ad-hoc promise chains or feature queues in this change; existing feature locks remain behaviorally unchanged until feature issues opt in incrementally.
- Exposing lock acquisition or diagnostics over renderer IPC, preload bridges, or Remote Web HTTP/SSE endpoints, or adding a user-facing lock management UI.

## Functional requirements

- **FR-1** — The lock service must expose:
  - `withLock<T>(key, fn, options?)` to acquire the exclusive lock for `key`, execute synchronous or asynchronous `fn`, always release in `finally`, and resolve to `fn`'s return value or propagate its exact thrown error or rejection;
  - `acquire(key, options?)` to resolve a `LockHandle` exposing `key`, `acquiredAt`, optional `label`, `active` state, and an idempotent `release()` method;
  - `tryAcquire(key, options?)` to synchronously acquire `key` and return a `LockHandle` when free or `null` when currently held without queueing;
  - `getDiagnostics(filter?)` to return a read-only bounded snapshot of active lock state and cumulative counters without sensitive payloads;
  - `isDisposed()` and `dispose()` to close the service for new acquisitions and reject queued waiters cleanly; and
  - a canonical key builder `lockKey(namespace, ...parts)` that validates `namespace` and parts and encodes parts so delimiter collisions (such as IDs containing `:` or `%`) cannot occur (for example `lockKey('bots.create')`, `lockKey('bot.agents-md', botId)`, and `lockKey('skill-source.scan', sourceId)`).
- **FR-2** — Lock acquisition options must support optional `signal?: AbortSignal`, `timeoutMs?: number`, and `label?: string` (for bounded diagnostics only), with deterministic validation and cancellation semantics:
  - invalid keys (empty or whitespace-only), invalid options (negative, `NaN`, or infinite `timeoutMs`; non-`AbortSignal` `signal`; non-string `label`), invalid callbacks, or invalid key builder inputs must fail immediately with `LockValidationError` (`code: 'LOCK_VALIDATION'`) before mutating any lock state;
  - an already-aborted `signal` must reject immediately with `LockAbortedError` (`code: 'LOCK_ABORTED'`, preserving key and abort reason/cause) without queueing or acquiring the lock even when the key is free;
  - abort or timeout while queued must remove the waiter, detach abort listeners and clear timeout timers immediately, and reject with `LockAbortedError` or `LockTimeoutError` (`code: 'LOCK_TIMEOUT'`, preserving key and `timeoutMs`);
  - `timeoutMs: 0` must acquire immediately when the key is free and reject immediately with `LockTimeoutError` without queueing or arming timers when the key is held; and
  - races between abort/timeout and ownership handoff must resolve deterministically so a granted waiter is never also rejected (and never leaks the lock) and a rejected waiter can never later receive the lock.
- **FR-3** — Exclusion, FIFO fairness, and ownership safety must hold for every key:
  - at most one active holder may hold any exact key at any instant, while distinct keys execute concurrently without blocking one another;
  - queued waiters for a key must be granted ownership in strict FIFO enqueue order with no barging by newly arriving `acquire`, `withLock`, or `tryAcquire` calls;
  - releasing a handle must hand ownership synchronously to the next eligible FIFO waiter (skipping any waiter whose signal has already aborted) before returning or invoking external hooks;
  - handle release must be idempotent and strictly handle-scoped so repeated releases of an old handle can never release a subsequent holder's lock; and
  - callback return, synchronous throw, asynchronous rejection, non-Error throw, callback-internal abort, or explicit handle release must always release/hand off the key without leaving a permanently held lock.
- **FR-4** — Lock ownership must be strictly non-reentrant: attempting to re-acquire the same key while holding it must wait (or fail via its own `signal`/`timeoutMs`) rather than re-entering or stealing the lock. `signal` and `timeoutMs` govern acquisition waiting only and must never steal or force-expire an active holder.
- **FR-5** — Idle cleanup and service disposal must prevent memory, timer, listener, and promise leaks:
  - once a key has neither an active holder nor queued waiters, all per-key state (holder record, queue nodes, timers, listeners) must be removed immediately;
  - `dispose()` must be idempotent, reject all queued waiters with `LockClosedError` (`code: 'LOCK_CLOSED'`), detach all abort listeners and clear all timeout timers, clear internal key collections, reject subsequent `acquire`/`withLock` calls with `LockClosedError`, throw `LockClosedError` synchronously from subsequent `tryAcquire` calls, reflect `disposed: true` in diagnostics, and treat subsequent releases of already-released or in-flight handles as safe no-ops; and
  - cancellations, timeouts, disposal, and stale waiters must never produce unhandled promise rejections.
- **FR-6** — Diagnostics and observability must remain internal, bounded, and fault-isolated:
  - `getDiagnostics({ namespace? })` must return immutable snapshots containing `disposed`, `capturedAt`, `activeKeyCount`, `totalWaiting`, bounded per-key metadata (`key`, `held`, optional trimmed/length-capped `label`, `heldSince`, `heldDurationMs`, `waitingCount`, `oldestWaitSince`, `oldestWaitAgeMs`), and cumulative counters (`acquires`, `tryAcquires`, `tryAcquireMisses`, `releases`, `waits`, `timeouts`, `aborts`, `closedRejections`), and must never include callback payloads, user content, or secrets;
  - `namespace` filtering must match exact keys, `:`-part-delimited keys produced by `lockKey`, and `.`-delimited sub-namespaces without false prefix matches; and
  - factory options must support injectable clock (`now`), injectable timers (`timers`), and optional structured lifecycle event (`onEvent`) and logger (`onLog`) hooks that are defensively wrapped so hook throws or re-entrant calls cannot corrupt lock state or break handoff.
- **FR-7** — Main-process lifecycle and dependency injection must provide per-profile isolation:
  - main-process API startup must construct one profile-scoped lock service instance, inject it via service options into services that accept it, and dispose it during normal profile shutdown/teardown;
  - services accepting an optional injected lock service must fall back to an isolated internal instance when omitted (such as in direct unit-test construction) and dispose only instances they own, never disposing a caller-injected shared profile instance; and
  - independent profile lock service instances must not contend on each other's keys.

## Technical requirements

- **TR-1** — The lock service must be implemented as a self-contained main-process foundation module with zero dependencies on Electron, renderer code, IPC, Remote Web, or feature modules, avoiding circular dependencies. Waiting must be purely event/handoff-driven with zero busy-wait timers or polling, and wait timeout scheduling must clamp delays exceeding the runtime's 32-bit signed integer timer limit (`2,147,483,647` ms) without premature firing.
- **TR-2** — Public interfaces (`LockService`, `LockHandle`, acquire/diagnostics/factory options, event/counter/diagnostics types) and structured error classes (`LockError`, `LockAbortedError`, `LockTimeoutError`, `LockClosedError`, `LockValidationError`) with stable `code` fields must be exported from the foundation module. All internal state transitions (acquisition, handoff, removal, disposal) must complete atomically before invoking user hooks or settling waiter callbacks.
- **TR-3** — Main-process API startup must wire construction and disposal of the profile-scoped lock service alongside existing profile foundation services and expose it for dependency injection into feature services (including bots) without altering existing behavior for services or callers that omit it or for existing ad-hoc locks not yet migrated.
- **TR-4** — Automated unit tests (using deterministic injectable clocks, timers, and tracked abort signals) must verify: canonical `lockKey` collision freedom and namespace matching; exclusivity under high concurrency per key; independent concurrent keys; strict FIFO ordering and no-barging synchronous handoff; `withLock` success/sync-throw/async-rejection/non-Error propagation and release; handle idempotency and handle-scoped ownership; `tryAcquire` free vs held; non-reentrancy without stealing; validation errors leaving state untouched; pre-aborted signals, queued aborts, timeouts (`0`, positive, and `> 2,147,483,647` ms), timer/listener cleanup, abort-vs-handoff and timeout-vs-release races, and head/middle/tail waiter removal; `dispose()` queue rejection, closed-state rejection, and safe in-flight release; idle key cleanup, bounded diagnostics, namespace filtering, counters, and throwing/re-entrant hook isolation; a seeded randomized stress/fuzz test proving per-key max concurrency ≤ 1, fair FIFO ordering of granted operations, and zero state/listener leaks; and per-profile isolation plus service DI injection/fallback lifecycle wiring.
- **TR-5** — Callers adopting the lock service must follow documented lock discipline: keep critical sections short and local (in-memory/SQLite/local atomic file steps), never await user input, LLM calls, or unbounded network I/O while holding a lock, never acquire the same key nested inside a critical section, and construct keys via canonical `lockKey(namespace, ...parts)` namespaces rather than ad-hoc string concatenation.

## Caller guidance

- **Keep critical sections short:** hold a lock only around the minimal read-modify-write or atomic file/DB coordination step (for example reading existing avatar usage, picking defaults, and inserting the bot row).
- **Never await slow external work under a lock:** do not await user prompts, approval cards, LLM completions, shell commands, or network requests while holding a key; perform slow I/O before acquiring or after releasing.
- **Avoid nested same-key acquisition:** locks are strictly non-reentrant; structure helpers with an inner unlocked function called by an outer locked entry point when composition is needed.
- **Use canonical namespaces:** build every key with `lockKey(namespace, ...parts)` (for example `lockKey('bots.create')`, `lockKey('bot.agents-md', botId)`, `lockKey('skill-source.scan', sourceId)`) and keep optional diagnostic `label` values short and free of user content or secrets.
- **Choose the right primitive:** use the lock service for in-process async coordination only; continue using SQLite transactions/unique indexes for durable data integrity and durable jobs/queues `mutexKey` for crash-safe background scheduling.

## Constraints

### Functional constraints

- **C-1** — Lock coordination must remain strictly local and in-memory within the active profile's main process; no network access, external broker, or disk persistence is required or used.
- **C-2** — Diagnostics, error messages, and lifecycle hooks must never capture or expose callback payloads, user content, or credentials.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron main process using standard JavaScript/TypeScript primitives with zero new external or native dependencies.
- **C-4** — Assumes a single running application instance per profile (enforced by Electron's single-instance lock); cross-process safety remains owned by that lock and by SQLite durability mechanisms.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying `withLock`, `acquire`, `tryAcquire`, `getDiagnostics`, `isDisposed`, `dispose`, and collision-free `lockKey` encoding across single-part, multi-part, delimiter-containing, percent-encoded, numeric, and Unicode inputs |
| FR-2 | Unit tests verifying `LockValidationError`, `LockAbortedError`, `LockTimeoutError` stable codes and metadata, pre-aborted immediate rejection without queueing, `timeoutMs: 0`, timer and abort-listener cleanup, and deterministic abort-vs-handoff and timeout-vs-release races |
| FR-3 | Unit tests verifying mutual exclusion across concurrent tasks on one key, concurrency across distinct keys, strict FIFO queueing, no-barging synchronous handoff against immediate `tryAcquire`/`acquire`, idempotent handle-scoped release, and release across sync/async return and throw paths |
| FR-4 | Unit test verifying nested same-key acquisition waits/times out without stealing or disturbing the active holder |
| FR-5 | Unit tests verifying idle key state removal across thousands of ephemeral keys, `dispose()` waiter rejection and closed-state enforcement, safe no-op release of in-flight handles after close, and zero leaked timers, abort listeners, or unhandled rejections |
| FR-6 | Unit tests with injectable clock/timers verifying bounded diagnostics fields, label trimming/truncation, exact and sub-namespace filtering, snapshot immutability, cumulative counters, and isolation of throwing and re-entrant event/logger hooks |
| FR-7 | Unit tests verifying per-profile instance isolation, injected lock service wiring without premature disposal on service shutdown, and independent fallback creation/disposal when omitted, plus static verification of main-process API startup and shutdown lifecycle wiring |
| TR-1 | Typecheck and unit tests confirming zero Electron/feature dependencies, zero busy polling, and safe clamping/re-arming for wait timeouts exceeding `2,147,483,647` ms |
| TR-2 | Typecheck and unit tests verifying all exported public types, structured error classes/codes, and atomic pre-hook state transitions |
| TR-3 | Typecheck and existing main-process service unit tests confirming optional `locks` DI wiring introduces no regressions for callers omitting it or for unmigrated ad-hoc locks |
| TR-4 | Passing deterministic unit and seeded randomized stress/fuzz test suite proving per-key max concurrency ≤ 1, fair FIFO ordering of granted operations, and zero leaks |
| TR-5 | Spec review confirming caller discipline rules (short critical sections, no user/LLM/network awaits under locks, non-reentrancy guidance, canonical `lockKey` namespaces, and primitive boundaries) are documented |
