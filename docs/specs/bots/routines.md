---
status: implemented
tags: ["#bots", "#jobs", "#tools", "#notifications", "#remote-web", "#ux"]
created: 2026-12-26
updated: 2026-12-27
related: [docs/specs/bots/bots.md, docs/specs/app/background-jobs.md, docs/specs/app/queue-core.md, docs/specs/app/sqlite-migrations.md]
---

# Bot scheduled routines

## Context

Persistent bots need to execute future or recurring tasks on a schedule — for example, checking repository status every morning at 09:00, reminding the user at a specific local date and time, or running a one-off follow-up that dynamically reschedules itself based on what it finds. Schedules must be interpreted and displayed in the active profile's timezone (`AppSettings.userContext.timezone`), execute durably while OpenGit is running without bursting missed occurrences after downtime, verify semantic completion through an explicit tool call, retry failures with bounded backoff and attempt context, and remain inspectable and controllable from both the Desktop Bots pane and Remote Web.

Routines are first-class bot-owned entities backed by `bots.sqlite` and scheduled on OpenGit's durable background jobs service, rather than code-mode workflows or an external OS daemon.

## Goals

- Persist per-bot scheduled routines (one-off absolute instants and 5-field recurring cron expressions) and bounded run history in `bots.sqlite`, owned strictly by a single bot (including sub-bots) with cascade deletion.
- Evaluate and display all schedules in the active profile's IANA timezone with well-defined DST and timezone-change semantics.
- Schedule and dispatch routine fires through the existing durable background jobs service with startup reconciliation, catch-up-once recovery, idempotent at-most-once dispatch, and per-routine busy-bot overlap coalescing.
- Expose a bot-scoped `routines` tool category (`create_routine`, `list_routines`, `get_routine`, `update_routine`, `set_routine_enabled`, `delete_routine`, `run_routine_now`, and `complete_routine`) supporting dynamic one-off rescheduling and follow-up routine creation.
- Track semantic run completion via `complete_routine`, apply a fixed retry policy (3 total attempts; 1 minute then 5 minute backoff) with retry context and per-run `retryable: false` opt-out, and notify the user on final failure.
- Render routine trigger prompts as collapsed thinking-style blocks hidden in simplified view (while keeping assistant responses visible normally) and provide per-bot **Routines** sub-views in both Desktop and Remote Web with timezone-aware schedules, accessible enable/pause toggles, manual **Run now**, and confirmed deletion.

## Non-goals

- Running a separate background or OS daemon to fire routines while OpenGit is closed.
- Implementing routines as durable code-mode workflows.
- Per-routine timezone overrides (all routines use the profile timezone).
- Per-routine configurable retry counts or custom backoff policies in v1 (fixed defaults plus per-run `retryable: false` opt-out only).
- Manual create/edit routine forms in the Desktop or Remote Web UI in v1 (bots create and edit routines through tools).
- Parsing structured JSON completion blocks out of final assistant prose (explicit `complete_routine` tool call only).
- A full historical run-log browser UI in v1 (runs are retained internally and last-run metadata/summary/error are shown on each routine row).

## Functional requirements

- **FR-1** — Every routine must belong to exactly one bot (top-level bot or sub-bot). A bot may only inspect, create, update, toggle, delete, manually trigger, or complete its own routines; cross-bot access must be rejected with a clear error. Deleting a bot must cascade-delete its routines and runs and cancel any pending fire jobs.
- **FR-2** — Routines must support two schedule kinds evaluated in the active profile's IANA timezone (`settings.userContext.timezone`):
  - **One-off (`once`)**: local profile-timezone date/time (`YYYY-MM-DDTHH:mm` or `YYYY-MM-DDTHH:mm:ss`) or ISO-8601 timestamp with an explicit UTC offset, stored as an absolute UTC instant. Past times (at or before now) and nonexistent local times falling in a spring-forward DST gap must be rejected with an actionable error that includes the current profile timezone and local time. Ambiguous fall-back local times must resolve deterministically once (the earlier occurrence).
  - **Recurring (`cron`)**: a standard 5-field cron expression (`minute hour day-of-month month day-of-week`) evaluated in the profile timezone. Non-5-field expressions, macros, and invalid syntax must be rejected with actionable errors. Nonexistent spring-forward local cron occurrences must be skipped (never shifted to another hour), and ambiguous fall-back local occurrences must fire once rather than twice.
- **FR-3** — When the profile timezone changes, enabled recurring routines must recompute their next scheduled occurrence in the new timezone (without clobbering an active retry backoff), while one-off routines must retain their absolute UTC instant and re-render in the new timezone. All open Desktop and Remote Web clients must receive updated routine display data.
- **FR-4** — Routines fire only while OpenGit is running. On startup or sleep recovery, each overdue enabled routine must catch up at most once: an overdue one-off routine fires once flagged as catch-up; an overdue recurring routine fires once flagged as catch-up and then advances to the next future cron slot strictly after current time (no backlog burst). Any run left `running` whose trigger is still queued in the durable per-bot inbox (`bot.inbox`, not yet dispatched to an active turn — including manual queued runs) must remain pending and drain on startup rather than being marked `interrupted`. Any run left `running` that was already dispatched to an actively running turn from a prior process must be recovered as `failed` (`interrupted`) and scheduled for retry if enabled, non-manual, and attempts remain.
- **FR-5** — Routine triggers must enqueue onto the durable per-bot inbox (`bot.inbox`) and wake the owning bot in its normal persistent conversation session via the headless system-wake path without consuming bot-to-bot communication budgets. When the bot is busy or compacting, routine triggers queue durably behind the active turn FIFO across distinct routines, while each individual routine may have at most one queued occurrence evaluated against durable inbox state; a newer occurrence arriving while one is already queued for the same routine must be skipped and recorded as `skipped`.
- **FR-6** — The trigger prompt delivered to the model must include the routine name and ID, run ID and attempt (`n` of `maxAttempts`), human-readable schedule with timezone, local scheduled time with timezone (marked catch-up or manual when applicable), retry context on `attempt > 1` (previous error/reason, previous summary, and guidance to check existing work and transcript before repeating non-idempotent actions), routine instructions, one-off reschedule guidance when `scheduleKind === 'once'`, and explicit instructions to finish by calling `complete_routine` after any schedule updates.
- **FR-7** — Bots must expose eight bot-scoped tools under the `routines` category: `create_routine`, `list_routines` (including current local time and timezone `Now: ...`), `get_routine`, `update_routine`, `set_routine_enabled`, `delete_routine`, `run_routine_now`, and `complete_routine`. Validation must enforce trimmed names of 1–80 characters, trimmed instructions of 1–20,000 characters, and a cap of 50 routines per bot, returning upcoming-run previews for cron schedules.
- **FR-8** — `complete_routine({ routineId, runId, outcome: 'success' | 'failed', summary?, error?, retryable? })` must validate bot ownership and active running state, reject stale or conflicting outcomes, and behave idempotently for repeated identical outcomes. Finalization must occur when the correlated bot turn settles:
  - Explicit `success` finalizes as `succeeded`; explicit `failed` finalizes as `failed` (`retryable` defaults to `true`).
  - Missing `complete_routine` by turn settle finalizes as `failed` (`completion_not_reported`, retryable). Model errors and non-manual aborts finalize as `failed` (retryable).
  - Manual user stop/abort finalizes the active (and any cleared queued) routine run as `cancelled` with no automatic retry and advances recurring schedules normally.
- **FR-9** — Failed non-manual runs on enabled routines with `retryable !== false` and `attempt < 3` must schedule a retry run using fixed backoff (1 minute after attempt 1, 5 minutes after attempt 2). Retries take precedence over regular cron occurrences (cron slots crossed during retry backoff are skipped/coalesced). If the bot updated the routine's schedule during the turn, the bot's schedule update wins over automatic retry or schedule advancement.
- **FR-10** — When retries are exhausted (or `retryable === false`), the user must be notified with error context; individual intermediate retry attempts must not emit failure notifications. After final failure, a recurring routine remains enabled for its next normal cron occurrence, while a one-off routine transitions to an auto-finished `failed` state (visible and disabled, distinct from explicit user pause). After a one-off routine succeeds, it transitions to an auto-finished `completed` state (visible and disabled). Updating a completed or failed one-off routine with a future schedule clears the auto-finished state and re-arms it unless the user explicitly paused it.
- **FR-11** — `run_routine_now` (from tool or UI) must immediately trigger a run with `trigger_kind = 'manual'`, recording the run without shifting the routine's next scheduled occurrence, altering one-off completion state, or triggering automatic retries.
- **FR-12** — Disabling or deleting a routine while a turn is active must not abort the in-flight turn, must cancel pending future fires and retries, and must allow the active run to finalize cleanly.
- **FR-13** — Routine trigger messages must persist as system-origin transcript items (`source: 'routine'`) and render in both Desktop and Remote Web as collapsed thinking-style `<details>` blocks (showing `Routine · <name> · <time>` and expanding to show routine ID, run/attempt, schedule/timezone, and instructions) with no user bubble, quote, or pin actions. When `showThinkingAndTools` is `false` (default simplified view), routine trigger blocks must be hidden and counted in `hiddenCount`; assistant thinking, tool calls, and final responses must render normally and must never be hidden by routine trigger hiding. Bot list previews and normal completion notifications must reflect the bot's response with notification context `Routine: <name>`.
- **FR-14** — Both Desktop (Bots pane sub-view alongside Attachments and Knowledge) and Remote Web (bot header toggle and overflow menu) must provide a per-bot **Routines** sub-view listing routines sorted by next run / updated, showing name, human-readable schedule labeled with the profile timezone, next/last run, status (`active`, `paused`, `completed`, `failed`, `running`, `retrying`), expandable instructions preview, last summary/error, an accessible `role="switch"` toggle (disabling while saving, reverting with an error toast on failure, and showing disabled state for auto-finished one-offs), **Run now**, confirmed **Delete**, empty/loading/error states, and a profile timezone caption (linking to **Preferences › Bots → About me** on Desktop) that updates live on routine mutations and timezone changes.

## Technical requirements

- **TR-1** — Forward-only `bots.sqlite` migration v20 must create `bot_routines` (with `bot_id REFERENCES bots(id) ON DELETE CASCADE`, `schedule_kind CHECK IN ('once', 'cron')`, `enabled`, `next_run_at`, `completed_at`, `failed_at`, last-run metadata, `schedule_revision`, timestamps, and indexes on `(bot_id, enabled, next_run_at)` and `(bot_id, updated_at)`) and `bot_routine_runs` (with `routine_id REFERENCES bot_routines(id) ON DELETE CASCADE`, `status CHECK IN ('running', 'succeeded', 'failed', 'cancelled', 'skipped')`, `UNIQUE (routine_id, scheduled_for, attempt)`, and index `(routine_id, started_at DESC)`). Finished runs must be pruned per routine beyond 100 rows or 30 days while retaining last-run metadata on `bot_routines` and never deleting `running` rows.
- **TR-2** — Routine firing must reuse the durable background jobs service (`routine.fire` job kind, `schedulerKey: routine.fire:<routineId>`, `mutexKey: routine:<routineId>`, `runAt: next_run_at`) paired with the durable per-bot inbox (`bot.inbox`, deduplicated per occurrence/run), guaranteeing at-most-once dispatch per `(routine_id, scheduled_for, attempt)` occurrence even across job or inbox queue retries and crash recovery, preserving queued (undispatched) scheduled and manual triggers across restart while keeping interrupted recovery for actively dispatched runs, and cleanly skipping orphaned or disabled jobs.
- **TR-3** — Cron evaluation must rely on a standard IANA-timezone-capable cron parser library (`cron-parser`) paired with wall-clock verification for DST gap skipping and fall-back deduplication, plus human-readable schedule formatting (`cronstrue` + `Intl.DateTimeFormat`).
- **TR-4** — All `routines` tools must be registered in the shared bot tool catalog under category `routines` (`scope: 'bot'`, `approval: 'none'`, `workflowEligible: false`, `botEligible: true`; `list_routines`/`get_routine` read-only safe and non-mutating, mutating tools audited under `scope: 'bot'`). User-initiated routine mutations (create, update, enable/pause, delete, run now) must also record `scope: 'bot'` activity-log entries.
- **TR-5** — Routine updates and final failure alerts must publish over typed event bus topics (`bot.routines` → `bots:routines`, `bot.routineFailure` → `bots:routine-failed`) bridged to Electron renderer IPC and Remote Web SSE (`bots:routines`), with Remote Web transcript sanitization preserving routine origin metadata while stripping local paths and keeping strict CSP compliance (zero inline styles).
- **TR-6** — Unit tests must cover `bots.sqlite` migration v20 (constraints, indexes, uniqueness, cascade deletes, schema version), schedule and DST/timezone math (one-off local/offset/past/DST-gap/fall-back, 5-field cron/DST-skip/fall-back-once, timezone-change behavior, human formatting), scheduler/service lifecycle (job upsert/cancel, startup reconciliation, catch-up once, idempotent no-double-fire, busy-bot one-queued-per-routine skipping, validation caps, run pruning), completion/retry state machine (explicit success/failed, missing completion, model error, manual abort, `retryable: false`, 1m/5m backoff and 3-attempt cap, retry context, mid-turn schedule update precedence, one-off re-arm vs user pause, `run_routine_now` isolation, interrupted run recovery), bot tools (scoping, auditing, summaries, zero bot-to-bot budget consumption), and transcript projection/sanitization. Electron E2E tests (against stand-in AI endpoints) and Remote Web E2E tests (verifying zero CSP violations and live SSE updates) must cover end-to-end tool creation, firing, simplified vs revealed transcript rendering, toggle/run-now/delete/cascade, dynamic one-off rescheduling and follow-up creation, retry context and exhaustion notification, restart catch-up, and profile timezone changes.

## Constraints

### Functional constraints

- **C-1** — All routine definitions, run history, durable fire jobs, and notifications remain strictly local to the active profile on the user's machine; no external scheduler or cloud service is required.
- **C-2** — Routines execute only while OpenGit is running and never spawn a background OS daemon.

### Technical constraints

- **C-3** — Must reuse the existing durable jobs service (`opengit.sqlite`), event bus, headless bot-wake transport, shared transcript projection, and Remote Web strict CSP (`style-src 'self'`, no inline styles).
- **C-4** — Must rely on profile-level `settings.userContext.timezone` as the single timezone source without adding per-routine timezone overrides.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying per-bot tool scoping, cross-bot rejection, cascade delete of routines/runs on bot delete, and cancellation of pending fire jobs; Electron E2E bot-delete cascade test |
| FR-2 | Unit tests verifying local/offset one-off parsing, past and DST spring-forward gap rejection, fall-back determinism, 5-field cron validation, DST gap skipping, and fall-back single execution |
| FR-3 | Unit tests and Electron E2E test verifying recurring routine rescheduling on profile timezone change, one-off UTC instant preservation, and live UI schedule/timezone label updates |
| FR-4 | Unit tests and Electron E2E restart catch-up test verifying overdue one-off/recurring catch-up once (no backlog burst), queued scheduled/manual routine triggers surviving restart in durable `bot.inbox` (not marked `interrupted`), and actively dispatched interrupted running-run recovery with retry context |
| FR-5 | Unit tests verifying headless wake via durable `bot.inbox` without bot-to-bot budget consumption, FIFO queueing across distinct routines, and per-routine single-queued-occurrence skip recording evaluated from durable inbox state |
| FR-6 | Unit tests and Electron E2E tests verifying prompt metadata (routine ID, run ID, attempt, schedule/timezone, catch-up/manual labels, retry context, one-off reschedule note, and `complete_routine` instruction) |
| FR-7 | Unit tests verifying all eight `routines` tools, validation bounds (name 1–80, instructions 1–20,000, max 50), `Now:` grounding in `list_routines`, cron next-run previews, and `scope: 'bot'` auditing |
| FR-8 | Unit tests verifying `complete_routine` validation/idempotency/conflict rejection, turn-settle finalization, missing-completion failure, model error failure, and manual abort cancellation without retry |
| FR-9 | Unit tests and Electron E2E test verifying 3-attempt cap, 1m/5m backoff delays, retry precedence over cron slots, `retryable: false` opt-out, and mid-turn schedule update precedence |
| FR-10 | Unit tests and Electron E2E test verifying retry-exhaustion failure notification (with no intermediate retry failure notifications), recurring routine remaining enabled, one-off auto-finished visible/disabled state, and re-arming on schedule update while respecting explicit user disable |
| FR-11 | Unit tests and Electron E2E test verifying `run_routine_now` records a `manual` run without shifting `next_run_at`, auto-finishing one-offs, or auto-retrying |
| FR-12 | Unit tests verifying mid-turn disable/delete does not abort the active turn, cancels pending fires/retries, and lets the run finalize cleanly |
| FR-13 | Unit tests, Electron E2E test, and Remote Web E2E test verifying routine trigger hiding and `hiddenCount` in simplified view, collapsed `<details>` reveal without user-bubble/quote/pin actions, normal assistant response visibility, and bot-list preview/notification context |
| FR-14 | Electron E2E test and Remote Web E2E test verifying Routines sub-view list, timezone label/link, accessible switch toggle persistence, Run now, confirmed Delete, live SSE/IPC updates, and zero CSP violations |
| TR-1 | Unit tests verifying `bots.sqlite` migration v19→v20 schema, constraints, indexes, unique occurrence key, cascade deletes, and run retention pruning |
| TR-2 | Unit tests verifying durable `routine.fire` job upsert/cancel, at-most-once occurrence idempotency across retries/recovery, and orphan job skipping |
| TR-3 | Unit tests verifying `cron-parser` + DST wall-clock guards and `cronstrue` human-readable schedule formatting |
| TR-4 | Unit tests verifying `routines` catalog category metadata, `workflowEligible: false`, read-only vs mutating classification, and `scope: 'bot'` activity logging |
| TR-5 | Unit tests and Remote Web E2E test verifying `bots:routines` IPC/SSE delivery, `bots:routine-failed` notifications, origin metadata preservation in Remote Web sanitization, and CSP compliance |
| TR-6 | Passing workspace typecheck, desktop unit test suite, Electron E2E routines suite, and Remote Web E2E routines suite |
