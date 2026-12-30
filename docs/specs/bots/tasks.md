---
status: implemented
tags: ["#bots", "#jobs", "#queues", "#tools", "#ux", "#remote-web"]
created: 2026-12-29
updated: 2026-12-30
related: [docs/specs/bots/bots.md, docs/specs/bots/cli-agent-management.md, docs/specs/bots/cli-agent-backed-bots.md, docs/specs/app/background-jobs.md, docs/specs/bots/background-tool-execution.md, docs/specs/workflows.md, docs/specs/bots/routines.md, docs/specs/app/remote-web.md, docs/specs/app/queue-core.md, docs/specs/app/sqlite-migrations.md]
---

# Unified per-bot Tasks view, durable wait tracking, and task tools

## Context

Asynchronous work owned by a bot spans several independent primitives: durable background jobs (such as `bot.command`), durable one-shot CLI agent watches (`cli_agent_watches`), durable code-mode workflow runs, direct bot-to-bot message exchanges (`message_bot` / `respond_to_message`), and channel mention delegations (`post_channel_message` / `bot.turn.settled`). Previously, jobs, watches, and workflow runs lived in disconnected surfaces, while delegated direct and channel waits had no durable sender-side tracking, visibility, or cancellation path at all. As a result, an idle bot waiting on another bot, sub-bot, or CLI agent looked identical to a genuinely idle bot, and neither users nor bots could inspect or cancel what a bot was waiting on from one place.

This spec defines lightweight durable wait records for delegated direct and channel waits, a unified main-process per-bot Tasks read model projecting those wait records alongside existing background jobs, CLI watches, and workflow runs, precision-scoped cancellation that delegates to each owning primitive, shared bot tools (`list_tasks`, `get_task`, `cancel_task`), and a per-bot **Tasks** sub-view with waiting indicators across Desktop and Remote Web.

Existing durable jobs, message queues/inbox, CLI agent watches, workflow runtimes, routines, and direct/channel messaging protocols remain authoritative for execution and delivery semantics; this feature projects them into one unified surface rather than replacing or migrating them.

## Goals

- Persist lightweight durable delegated-wait records for accepted direct bot-to-bot message waits and channel mention waits, correlated precisely with target delivery and target turns without altering model-visible prompts, communication guards, budgets, or idle-compaction anchors.
- Provide a unified main-process per-bot Tasks read model projecting five canonical v1 task kinds (`direct_wait`, `channel_wait`, `cli_watch`, `background_job`, `workflow_run`) with canonical statuses, sanitized DTOs, bounded terminal history, and zero duplicate rows across primitives.
- Expose live **Tasks** sub-views and idle-waiting indicators across Desktop (top-level bots, sub-bot detail views, bot list rows, and channel participant rosters) and Remote Web with full CSP and sanitization parity.
- Provide precision-scoped cancellation through both UI confirmation dialogs and shared bot tools (`list_tasks`, `get_task`, `cancel_task`), dispatching to each owning primitive and ensuring delegated-wait cancellation never aborts unrelated target turns or unrelated queued work.
- Enforce self-or-owner→direct-sub-bot authorization consistently across task tools, while preserving existing source-specific tools (`list_jobs`/`cancel_job`, `cancel_background`, `list_cli_agent_watches`/`cancel_cli_agent_watch`, `cancel_workflow_run`, `stop_bot`).

## Non-goals

- Replacing, migrating, or unifying the execution engines of durable background jobs, durable `bot.inbox` queues, `cli_agent_watches`, durable workflows, or scheduled routines; those primitives remain authoritative and are only projected into Tasks.
- Including scheduled future routines, routine run history, inbound queued prompts, human user turns, plain channel posts without mentions, internal `workflow.advance` engine jobs, or wake-coalescing jobs in v1 Tasks (routines remain in **Routines**, inbound prompts remain in the queued dock, and internal jobs remain behind **Background jobs**).
- Automatic wait timeouts or automatic LLM wake turns on wait failure or cancellation in v1.
- Injecting dynamic task lists into bot persona prompts or `AGENTS.md`.
- Stopping a managed CLI agent process or removing its worktree when cancelling a `cli_watch` task (`stop_cli_agent` and `remove_cli_worktree` remain separate).

## Functional requirements

### Durable delegated wait records

- **FR-1** — When a `message_bot` direct request is accepted for delivery (delivered immediately or queued in the target's durable inbox), the system must atomically persist a durable `direct_wait` record owned by the sender bot linked to the target bot, outgoing direct message record, correlation/lineage metadata, and target inbox delivery reference. Rejected, failed, denied, budget-blocked, or validation-errored sends must create no wait task. Delivering a `respond_to_message` reply or calling `respond_to_message({ noResponse: true })` must create no reciprocal outgoing `direct_wait` task and must close the corresponding incoming wait task (if present) as `completed` with a `replied` or `no_response` outcome; a follow-up that requires a guaranteed answer uses `message_bot`, which creates a new `direct_wait` task normally.
- **FR-2** — When a direct-wait target delivers a `respond_to_message` reply to the owner or closes the exchange via `{ noResponse: true }`, the originating wait task must transition to `completed` atomically and idempotently (and silent settlement of the owner's subsequent optional reply turn must never fail any wait task with `no_reply`). Late replies or duplicate deliveries arriving after the task is already terminal must not reopen or corrupt the task while preserving normal message delivery. If the target turn of a required `message_bot` request fails, aborts, or settles without satisfying the obligation under existing retry/settle behavior, or if the target bot is deleted or reset, or if the unstarted target inbox item is removed, the wait task must transition to `failed` with a safe redacted reason and without triggering an automatic sender wake.
- **FR-3** — When `post_channel_message` or textual/attachment `respond_to_channel_message` is accepted with one or more woken recipients (the replied-to active non-self author and/or body-mentioned channel members, deduplicated by canonical bot ID, including FYI mentions), the system must persist one independent durable `channel_wait` record per woken recipient owned by the sending bot, keyed by `(owner_bot_id, channel_id, channel_seq, target_bot_id)` and linked to the channel ID, channel event sequence, target bot, target inbox item, and sender turn/lineage. Zero-recipient channel posts, `respond_to_channel_message({ noResponse: true })`, human channel messages, and rejected posts must create no wait task.
- **FR-4** — Each per-recipient `channel_wait` task must correlate strictly with the specific channel event, recipient, and target turn it triggered (never colliding across multiple recipients of the same event or matching an unrelated turn), transitioning to `completed` (`outcome: 'replied'` with `responseChannelSeq`, or `outcome: 'no_response'`) **only** when that recipient's `respond_to_channel_message` call succeeds, and transitioning to `failed` (`outcome: 'no_reply'` when the target turn settles without calling `respond_to_channel_message`, or on target error, abort, leave, delete, reset, or queued-item removal). Precision cancellation of one recipient's `channel_wait` must leave sibling recipients' deliveries and wait tasks untouched. On startup restart reconciliation, active `channel_wait` records must never complete from `bot.turn.settled` alone and must reconcile strictly from exact persisted response evidence tied to `targetTurnId` (either a persisted `message.posted` reply with `replyToSeq === channelSeq` and `sourceTurnId === targetTurnId` or a persisted `respond_to_channel_message` tool result from that turn), otherwise failing as interrupted.
- **FR-5** — Internal task correlation metadata carried across durable inbox items, channel events, and target turn associations must never be injected into model-visible prompt text, user-facing message text, or communication guard/budget calculations beyond existing protocol metadata, and task UI, status updates, reconciliation, or cancellation must never advance a bot's idle-compaction anchor.

### Unified read model and adapters

- **FR-6** — The main-process Tasks service must project a unified per-bot task list returning sanitized `BotTaskSummary` records carrying an opaque namespaced `taskId` (`wait:<id>`, `job:<id>`, `watch:<id>`, `workflow-run:<id>`), canonical `kind`, canonical `status`, safe title/summary, `ownerBotId`, target descriptor (resolved name/avatar with snapshot/ID fallback), timestamps (`createdAt`, `updatedAt`, optional `startedAt`/`finishedAt`), `cancellable` flag and optional non-cancellable reason, safe redacted outcome/error, and optional lineage/trace/source references. Raw payloads, secrets, shell command lines, file contents, and private local filesystem paths must never be exposed.
- **FR-7** — The unified read model must compose exactly five v1 task kinds through thin adapters without duplicating any underlying work item:
  - `direct_wait` and `channel_wait` from the durable wait store;
  - `cli_watch` from `cli_agent_watches` owned by the bot (active plus bounded recent terminal);
  - `background_job` from non-internal jobs owned by the bot (such as `bot.command`), excluding internal `workflow.advance` engine jobs and `routine.fire` schedule jobs;
  - `workflow_run` from durable workflow runs owned by or executed as the bot.
  Active tasks must always be returned before bounded recent terminal tasks, and wait-record terminal history must be pruned by retention (bounded to the latest 100 terminal records per bot and 7 days) without pruning active tasks.
- **FR-8** — Canonical statuses must cover `queued`, `waiting`, `running`, `waiting_approval`, `paused`, `completed`, `failed`, `cancelled`, and `timed_out`, mapped accurately per kind:
  - delegated waits (`direct_wait` / `channel_wait`): queued target inbox item → `queued`; target actively processing the matching turn → `running` (or `waiting_approval` when awaiting tool approval); delivered and awaiting explicit response → `waiting`; explicit `respond_to_message` / `respond_to_channel_message` reply or `{ noResponse: true }` → `completed`; error/delete/reset/unanswered settle (`no_reply`)/removed queue item → `failed`; cancellation → `cancelled`;
  - `cli_watch`: active → `waiting` (or `waiting_approval` when target is awaiting approval); fired outcomes → `completed` / `failed` / `timed_out` / `cancelled`;
  - `background_job` and `workflow_run`: mapped faithfully from existing queued, running, waiting, paused, and terminal states.
- **FR-9** — Task creation, status transitions, completion, cancellation, and underlying source primitive changes (background jobs, CLI watches, workflow runs, target turns, inbox removals, channel settles, bot deletes, and conversation resets) must broadcast sanitized live task update/invalidation events over Desktop IPC and Remote Web SSE so open Tasks views and waiting indicators update without polling.

### Desktop and Remote Web UI and indicators

- **FR-10** — Both the standard top-level bot detail view and the full sub-bot detail view must provide a **Tasks** sub-view (sharing components and DTOs across top-level and sub-bot views) listing active tasks first and bounded recent terminal tasks with kind/icon, safe summary, target avatar/name (with snapshot/ID fallback), status pill, elapsed/duration display, lineage/source context where available, target navigation links where supported (Desktop), and an explanatory empty state describing which task kinds appear.
- **FR-11** — Non-terminal cancellable tasks must offer a **Cancel** action behind a confirmation dialog clearly explaining the kind-specific effect (cancelling a background job, cancelling only the CLI watch without stopping the CLI agent, cancelling a workflow run, or cancelling a direct/channel wait and aborting only the target's matching active turn if running). Terminal tasks must display their safe outcome/error with no cancel action. Cancellation must be idempotent and surface errors or partial failures clearly.
- **FR-12** — Bot list rows and Channel participant rosters/headers must display an active-tasks indicator badge whenever a bot has non-terminal tasks so an idle bot waiting on async work is visibly distinguishable from a genuinely idle bot, with a tooltip summarizing top active tasks while preserving existing busy, queued, approval, and sub-bot visibility rules.
- **FR-13** — Remote Web must provide full parity for the **Tasks** sub-view (for both top-level bots and parent-accessible sub-bots), active-task waiting indicators, live SSE updates, and confirmed cancellation under existing session authentication, CSRF protection, DTO path/secret sanitization, and strict `style-src 'self'` CSP with zero horizontal overflow on mobile and desktop viewports.

### Precision-scoped cancellation and authorization

- **FR-14** — Task cancellation must dispatch to the owning primitive rather than duplicating execution logic:
  - `background_job` invokes the jobs service cancel operation (rejecting internal engine jobs);
  - `cli_watch` invokes CLI watch cancellation only and must never stop the CLI agent or remove its worktree;
  - `workflow_run` invokes workflow run cancellation;
  - `direct_wait` / `channel_wait` atomically and idempotently marks the wait record `cancelled`, removes or suppresses the matching unstarted target inbox item if still queued, and—only if the target is actively running the exact matching turn—aborts that turn and clears its pending response obligation while preserving unrelated queued prompts and unrelated target turns.
- **FR-15** — Delegated-wait cancellation must verify active-turn ownership against persisted task/turn correlation before aborting any target bot, must leave unrelated target turns and unrelated target queued prompts/jobs/channel events untouched, must return an idempotent already-terminal result with no side effects when the task is already terminal, and must return structured partial-failure details if the wait record was cancelled but target inbox removal or turn abort could not be confirmed.
- **FR-16** — Authorization must be enforced server-side before any read or mutation:
  - a bot may list, inspect, and cancel its own tasks or tasks owned by a **direct sub-bot** it owns (the shared self-or-owner→direct-sub-bot rule);
  - sub-bots must be rejected when targeting their parent, siblings, or any other bot; top-level bots must be rejected when targeting other top-level peers or foreign sub-bots; cross-channel targets must be rejected;
  - Desktop and Remote Web users may list, inspect, and cancel tasks for bots they are authorized to manage under existing user permissions.

### Shared bot tools and guidance

- **FR-17** — The shared tool catalog (exposed to both Pi-backed bots and CLI-backed bots via the local MCP bridge) must register three bot-scoped management tools:
  - `list_tasks` (`readOnlySafe: true`, `mutating: false`): lists tasks for the calling bot or an authorized direct sub-bot (`botId?`), supporting active/all, kind, status, and bounded limit filters, returning sanitized summaries;
  - `get_task` (`readOnlySafe: true`, `mutating: false`): resolves a `taskId` under the same authorization and returns sanitized task detail, timeline, outcome, and source references;
  - `cancel_task` (`readOnlySafe: false`, `mutating: true`, `approval: 'none'`, audited under `scope: 'bot'`): cancels a permitted non-terminal task per FR-14/FR-15 and returns structured status and source-effect details.
  Existing source-specific tools remain compatible and unchanged.
- **FR-18** — Tool descriptions, prompt snippets, input/summary formatters, and concise static bot guidance must instruct bots to use `list_tasks`/`get_task` instead of guessing waits from `bot_status`, explain that `cancel_task` provides unified cancellation while source-specific tools remain valid, clarify that cancelling a CLI watch does not stop the CLI agent, and clarify that cancelling a bot/channel wait aborts only the matching target turn without affecting unrelated target work. Dynamic task lists must never be injected into persona prompts.

### Lifecycle: New conversation, deletion, and restart recovery

- **FR-19** — On **New conversation**, active delegated waits owned by the reset bot must be cancelled (applying precision-scoped cleanup without aborting unrelated target turns), references to cleared source messages on retained wait rows must be detached so no task points to deleted transcript messages as live links, and active delegated waits owned by other bots targeting the reset bot must transition to `failed` with a target-reset reason because the target's queued inbox and conversation context were cleared. Existing CLI watches, background jobs, and workflow runs continue under their own lifecycle rules and remain accurately projected in Tasks.
- **FR-20** — Deleting a bot must cascade-delete all durable wait records owned by that bot (including across root-to-sub-bot cascade deletion with zero orphans), and active delegated waits owned by other bots targeting the deleted bot must transition to `failed` with a target-deleted reason while retaining target name/ID snapshot fallback. On application restart, startup reconciliation must idempotently reconcile active wait records against durable inbox, target bot, and live-turn state so orphaned, completed, or target-missing waits settle accurately with zero duplicates, zero spurious wakes, and zero idle-compaction anchor advancement.

## Technical requirements

- **TR-1** — Forward-only `bots.sqlite` schema migration v28 must preserve all v1–v27 data while creating the durable `bot_wait_tasks` table (`owner_bot_id REFERENCES bots(id) ON DELETE CASCADE`, `CHECK` constraints on `kind` and `status`, lookup indexes for owner/status/updated time, target/status, and target inbox ID, and partial unique deduplication indexes). Forward-only schema migration v31 must widen `idx_bot_wait_tasks_channel_event_unique` to `(owner_bot_id, channel_id, channel_seq, target_bot_id)` so multi-recipient channel posts persist independent per-recipient `channel_wait` rows without collision, and add nullable `response_channel_seq` for correlating textual `respond_to_channel_message` completions. All creation, completion, failure, cancellation, detachment, and retention pruning operations must run transactionally with idempotency guards.
- **TR-2** — Direct and channel wait creation, active-turn association, completion, failure, and precision-scoped cancellation must hook into shared main-process delivery, inbox, turn-lifecycle, channel-settle, conversation-reset, bot-deletion, and startup-reconciliation paths so both Pi-backed and CLI-backed bots behave identically without duplicating backend hooks.
- **TR-3** — The unified main-process Tasks service must compose durable wait records with thin read/cancel adapters over the existing jobs service, CLI agent watch service, and workflows service without cross-database state duplication; source primitives remain authoritative for execution state while `bot_wait_tasks` is authoritative for delegated waits.
- **TR-4** — Task cancellation must verify authorization before side effects, handle concurrent completion/cancellation and turn start/stop races deterministically, preserve unrelated target queued prompts when a precision-scoped wait abort occurs, and surface partial-failure metadata whenever wait cancellation succeeds but downstream target cleanup cannot be confirmed.
- **TR-5** — Task tools (`list_tasks`, `get_task`, `cancel_task`) must register in the shared tool catalog (`scope: 'bot'`, `botEligible: true`, `workflowEligible: false`, `approval: 'none'`), enforce shared self-or-owner→direct-sub-bot authorization, expose through the CLI-backed bot MCP bridge, redact all outputs/audit entries, and preserve backward compatibility for existing tools.
- **TR-6** — Desktop IPC (`bots.listTasks`, `bots.getTask`, `bots.cancelTask`, `bots:tasks` broadcast) and Remote Web REST/SSE (`GET /api/bots/:id/tasks`, `GET /api/bots/:id/tasks/:taskId`, `POST /api/bots/:id/tasks/:taskId/cancel`, `bots:tasks` SSE) must transmit strictly sanitized DTOs omitting raw payloads, credentials, command lines, and local filesystem paths, while preserving strict CSP (`style-src 'self'`, zero inline styles) and degraded-database safety.
- **TR-7** — Active task summaries (`activeTasks` on bot summaries and channel participant projections) must update live from both wait-task transitions and source primitive events without polling or leaking unauthorized bot events across clients.
- **TR-8** — Verification must include:
  - Unit tests covering v27→v28 migration and retention pruning, atomic direct/channel wait creation/deduplication/completion/failure/late-reply/delete/reset/restart reconciliation, channel multi-event correlation, all five source adapters and status/dedup/sanitization mapping, precision-scoped cancellation (matching vs unrelated target turn, unstarted inbox removal, watch-only cancel, races/idempotency/partial failure), full authorization matrix (self, owner→direct-sub-bot, sub-bot→parent/sibling, peer→peer/foreign-sub-bot), tool schemas/policies/auditing/MCP parity, model-context/guard/budget/idle-anchor invariants, renderer store/indicator/confirmation logic, and Remote Web REST/SSE/sanitization/405/403 behavior;
  - Electron and Remote Web Playwright E2E tests covering top-level and sub-bot Tasks sub-views, idle-waiting indicators on bot rows and channel rosters, direct wait and channel wait lifecycles, background job/CLI watch/workflow run display and confirmed cancellation, tool inspection (`list_tasks`), live IPC/SSE updates, restart persistence, mobile/desktop layout without horizontal overflow, and zero CSP violations.

## Constraints

### Functional constraints

- **C-1** — All task tracking, wait persistence, read-model projection, and cancellation remain strictly local to the active profile on the user's machine with no external broker or cloud dependency.
- **C-2** — Existing durable jobs, message queues/inbox, CLI agent watches, workflow runtimes, routines, and direct/channel messaging protocols must remain authoritative and backward compatible.
- **C-3** — Task projections, tooltips, tool outputs, and Remote Web responses must never disclose raw secrets, credentials, shell command lines, file contents, or local filesystem paths.

### Technical constraints

- **C-4** — Must run on Node 22+ and Electron across macOS, Linux, and Windows over existing SQLite connections without adding runtime dependencies.
- **C-5** — Schema changes must be strictly forward-only and non-destructive (`bots.sqlite` v28) using the shared SQLite migration framework, requiring no schema changes to `opengit.sqlite`.
- **C-6** — Remote Web UI must comply with strict `style-src 'self'` CSP with zero inline styles and zero Electron/preload imports.
- **C-7** — Static bot `AGENTS.md` guidance must stay concise within the existing instruction word budget without injecting dynamic task lists into persona prompts.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2 | Unit tests and Electron E2E test verifying atomic direct wait creation on accepted delivered/queued `message_bot` requests, zero reciprocal wait tasks on `respond_to_message` replies or `noResponse` or failed/rejected sends, `completed` transition on reply and `noResponse` (with late replies leaving terminal tasks intact and silent reply turns never producing `no_reply` failures), and `failed` transition on required-request target failure, unanswered settle, inbox removal, delete, or reset without extra wakes |
| FR-3, FR-4 | Unit tests and Electron E2E test verifying per-recipient `channel_wait` creation for multi-mention and reply posts (zero waits on zero-recipient posts or `noResponse`), v31 widened unique index on `(owner_bot_id, channel_id, channel_seq, target_bot_id)`, strict obligation-based completion (`replied` with `responseChannelSeq` / `no_response`), `failed` (`no_reply`) on unsettled channel turns, sibling-safe precision cancellation, and restart reconciliation from exact persisted response evidence with zero false completion from `bot.turn.settled` alone |
| FR-5 | Unit tests verifying internal correlation metadata never enters model-visible prompts or alters communication guards/budgets, and task reads/updates/reconciliation/cancellation never advance `idle_compaction_anchor_at` |
| FR-6, FR-7, FR-8 | Unit tests and Remote Web E2E test verifying all five task kinds, opaque namespaced IDs, canonical status mapping, exclusion of internal `workflow.advance` and `routine.fire` jobs (zero duplicates), target snapshot fallback, bounded terminal retention, and redaction/stripping of command lines, secrets, and local paths |
| FR-9 | Unit tests and Desktop + Remote Web E2E tests verifying live task creation, status transition, completion, and cancellation updates over IPC and SSE without polling |
| FR-10, FR-11, FR-12 | Unit tests and Electron E2E tests verifying shared Tasks sub-view on top-level bots and sub-bots, active-first ordering, empty state, kind-specific cancel confirmation dialogs, terminal outcomes without cancel actions, and idle-waiting badges/tooltips on bot list rows and channel rosters |
| FR-13 | Unit tests and Remote Web Playwright E2E tests (desktop and mobile `390×844`) verifying all five task kinds, waiting indicators, sub-bot Tasks view, confirmed cancel with live SSE updates, path/secret sanitization, zero horizontal overflow, and zero CSP violations |
| FR-14, FR-15 | Unit tests and Electron + Remote Web E2E tests verifying primitive-delegated cancellation per kind (jobs cancel, CLI watch-only cancel leaving the CLI agent live, workflow run cancel, delegated wait inbox removal + matching-turn-only abort preserving unrelated target turns and unrelated queued prompts), idempotent already-terminal responses, and structured partial-failure reporting |
| FR-16 | Unit tests verifying the full authorization matrix (self, owner→direct-sub-bot, rejection of sub-bot→parent/sibling, peer→peer/foreign-sub-bot, cross-channel, and unauthorized remote requests before any mutation) |
| FR-17, FR-18 | Unit tests and Electron E2E test verifying `list_tasks`, `get_task`, and `cancel_task` catalog registration, read-only vs mutating/audit flags, MCP bridge parity, input/summary formatting, tool guidance, compatibility with existing source-specific tools, and absence of dynamic task lists in persona prompts |
| FR-19, FR-20 | Unit tests and Electron E2E test verifying New conversation wait cancellation/source-message detachment/target-reset failure, bot delete and root cascade cleanup with target-deleted snapshot fallback, and startup reconciliation across app restart with zero duplicates or orphaned active tasks |
| TR-1–TR-8 | Passing workspace typecheck, unit test suites, Electron E2E suite, and Remote Web Playwright E2E suite |
