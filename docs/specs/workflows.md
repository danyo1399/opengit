---
status: implemented
tags: ["#workflows", "#queues", "#jobs", "#events", "#tools", "#issues"]
created: 2026-12-25
updated: 2026-12-27
related: [docs/specs/app/queue-core.md, docs/specs/app/background-jobs.md, docs/specs/app/event-bus.md, docs/specs/app/sqlite-migrations.md, docs/specs/bots/bots.md]
---

# Code-mode durable workflows and custom issue actions

## Context

Users and bots need a safe, programmable way to automate multi-step OpenGit tasks—such as fetching issue context, summarizing with AI, waiting on timers, user answers, or domain events, and invoking workspace tools—without losing progress across restarts or re-executing already completed side effects. Custom UI actions bind workflows directly to application placements so both shipped flows and user- or agent-authored automations use one durable execution engine.

This spec defines the code-mode durable workflow engine (built on the durable message queues, event bus, and background jobs services in each profile's `opengit.sqlite`), the workspace-level shared tool catalog, custom UI actions starting with the issue context-menu placement, bot workflow authoring tools, and the dogfooded **Assign to Agent** system workflow.

## Goals

- Execute user-, bot-, and system-authored JavaScript workflows in an isolated, deterministic QuickJS-WASI sandbox with durable step and tool-call journaling and replay from cache.
- Drive all workflow lifecycle transitions (`start`, `timer_fired`, `user.answer`, `event.match`, `pause`, `resume`, `cancel`) through durable message queues and serialize per-run execution slices as background jobs.
- Refactor the bot tool registry into a workspace-level shared tool catalog with a generalized `ToolContext`, declared per-workflow tool permissions, optional `runAsBotId` context, and mutating-action activity auditing.
- Support custom UI actions binding workflows to placements (v1: `issue.context-menu`) across issue lists and issue detail views, with a dedicated **Workflows** view for authoring, permissions, actions, manual execution, and run inspection.
- Replace the bespoke renderer **Assign to Agent** flow with a shipped system workflow-backed issue action while preserving full behavioural parity.

## Non-goals

- Allowing workflows to invoke Pi sandbox built-ins (`bash`, `read`, `edit`, `write`, `powershell`, `grep`, `find`, `ls`), raw filesystem/network APIs, raw secrets, or MCP tools in v1 (the catalog leaves room for future MCP bridging).
- Adding UI placements beyond `issue.context-menu` in v1.
- Providing cron/recurring workflow schedules or multi-machine distributed execution.

## Functional requirements

- **FR-1** — Workflows must be persisted as versioned JavaScript definitions (`workflows` and `workflow_revisions`) supporting ES `async`/`await` and top-level `await`, with author metadata (`system`, `user`, or `bot`), optional `runAsBotId`, enabled flag, and declared tool permission rules.
- **FR-2** — Editing a workflow's code or permissions must create a new monotonic revision; starting a run must snapshot its code revision, permissions, `runAsBotId`, and input so subsequent edits never affect in-flight runs. System workflows must be read-only and non-deletable.
- **FR-3** — Workflows must run inside a deterministic QuickJS-WASI sandbox without Node APIs, filesystem, network, ambient `Date`, `performance`, `Math.random`, `eval`/`Function`, or real timers; `ctx.now()` and `ctx.random()` must be journaled so replays yield identical values.
- **FR-4** — `ctx.step(name, fn, { retries?, timeoutMs? })` must checkpoint JSON-serializable results in `workflow_steps`; on replay, completed steps must return cached results without re-running `fn`.
- **FR-5** — Every `ctx.tools.<identifier>(args)` and `ctx.tools.call(name, args)` invocation must automatically journal as a `tool_call` step (recording tool name, args summary, normalized `{ text, details }` result or error, attempts, and timings) and return cached results on replay without re-executing the tool. `ctx.tools.list()`, `ctx.searchTools(query)`, and `ctx.describeTool(name)` must expose workflow-eligible catalog tools.
- **FR-6** — `ctx.sleep(ms | iso)`, `ctx.askUser(prompt, options?)`, and `ctx.waitFor(event, predicate?, { timeoutMs? })` must suspend the run as `waiting` without holding a worker slot, and resume deterministically once the delayed timer fires, the user submits an answer, or a matching durable event arrives (or times out).
- **FR-7** — Every run transition (`start`, `timer_fired`, `user.answer`, `event.match`, `pause`, `resume`, `cancel`) must arrive as a durable inbox message on the #103 message queue, tolerate duplicate/stale deliveries idempotently, and schedule serialized `workflow.advance` jobs via #105. `workflow.advance` jobs must be classified as internal (`internal: true`, hidden by default in **Background jobs** per `docs/specs/app/background-jobs.md`), persist `createdBy` creator provenance by precedence (`trigger.actorBotId` → `run_as_bot_id` → bot workflow author when `author_kind === 'bot'` → `user` for manual/action/rerun runs → `system`, with legacy row derivation from `workflow_runs`/`workflows`), carry safe non-secret display context (workflow name, trigger/action context, repository slug, issue reference, and run ID) rendered with a unique short run suffix (with graceful legacy fallback), and report readable outcome summaries including redacted failure reasons with a warning tone on failed slices while keeping job-level state `done` so workflow retries and cancellations remain in **Workflows** (and bot `cancel_job`/`retry_job` reject internal `workflow.advance` jobs with actionable guidance to workflow controls).
- **FR-8** — Users and callers must be able to **Pause** active/waiting runs (preventing new slices while buffering incoming wakes until resumed), **Resume** paused runs, **Cancel** non-terminal runs (transitioning to `cancelled`, aborting active slices, and cancelling scheduled wake timers/subscriptions), **Retry** failed/cancelled runs (preserving already-succeeded steps), and **Rerun** any run with the same input.
- **FR-9** — The workspace-level shared tool catalog must register OpenGit read/action tools, bot retrieval/attachment/communication/sub-bot tools, workflow capability tools, and workflow authoring tools once so bot sessions and workflow runs share single-source names, descriptions, and schemas without regressing existing bot behavior.
- **FR-10** — Workflow tool execution must enforce declared permissions at runtime (supporting exact tool names, `<category>:*`, `<prefix>*`, and `*`), default newly created workflows to read-only grants (`opengit-read:*`), reject undeclared calls and sandbox/MCP tools, require `runAsBotId` for bot-scoped tools with a clear error otherwise, and audit mutating calls in the application activity log with workflow, run, and author attribution.
- **FR-11** — Custom actions (`workflow_actions`) must bind a workflow to a UI placement (v1: `issue.context-menu`) with name, description, icon, order, enabled state, and author metadata. Invoking an issue action must pass normalized issue context (`repoPath`, `repoSlug`, `provider`, `issue`, optional `details`) to the bound workflow.
- **FR-12** — Enabled `issue.context-menu` actions must appear across GitHub/GitLab/Azure Issues (including saved filter groups), Jira and Trello tracker menus, Launchpad My Issues and issue cards, and the issue detail action bar (excluding Bitbucket).
- **FR-13** — The application View menu must open a closable **Workflows** view providing a workflow list with author badges and enabled toggles, a JS code editor with `ctx`/tool API documentation, a permissions editor highlighting mutating tools, a placement/action binding editor, manual run with JSON input, live run history with step/tool timeline, inline `askUser` response controls, and Pause/Resume/Cancel/Retry/Rerun actions.
- **FR-14** — Bots must have access to workflow authoring tools (`list_workflows`, `get_workflow`, `create_workflow`, `update_workflow`, `run_workflow`, `cancel_workflow_run`, `list_workflow_actions`, `create_workflow_action`) returning actionable validation errors. Agent-created or edited workflows and actions must start disabled/draft until the user enables them, default `runAsBotId` to the authoring bot, and remain runnable directly via `run_workflow` within declared permissions. Concise workflow tool guidance must be included in generated bot `AGENTS.md` files.
- **FR-15** — A shipped system workflow and `issue.context-menu` action (**Assign to agent…**) must replace the bespoke renderer `assignIssueToAgent` implementation while preserving full parity: placement directly under **Triage with agent…** (and beside it in the issue view), non-fatal issue detail fetching via `view_issue`, bounded AI summarization when configured (showing a sticky `Summarizing <ref>…` progress toast only when summarization exceeds ~250 ms and dismissing it on completion, failure, or cancellation before opening the dialog, with silent unconfigured fallback and one non-blocking warning toast on AI failure), deterministic prompt/branch/session-name generation, and opening the pre-filled agent session dialog via a host UI capability tool.
- **FR-16** — Workflow host UI toast capability tools (`ui_show_toast` and `ui_dismiss_toast`) must support both backward-compatible non-keyed toasts and run-scoped keyed/sticky toast lifecycles: calling `ui_show_toast` with a `key` updates an existing toast for the same run in place (supporting `sticky` and optional auto-dismiss `durationMs`), `ui_dismiss_toast` dismisses one keyed toast or all keyed toasts for the run, and the renderer must automatically dismiss any remaining sticky workflow toasts when a run reaches a terminal state (`succeeded`, `failed`, or `cancelled`) or when the UI unmounts so no orphaned progress toast remains.

## Technical requirements

- **TR-1** — Forward migration v6 of `opengit.sqlite` must preserve existing v1–v5 data and create `workflows`, `workflow_revisions`, `workflow_actions`, `workflow_runs`, and `workflow_steps` with foreign-key cascades, `CHECK` constraints on `author_kind`, run `status`, step `kind`, and step `status`, and lookup indexes.
- **TR-2** — Run inbox messages must use the #103 durable queue (`workflow.inbox`) with per-run partition ordering for immediate control/signal messages and a separate delayed-timer partition so future `sleep`/timeout timers never head-of-line block immediate `pause`, `cancel`, or `user.answer` messages. Execution slices must run as internal (`internal: true`) #105 `workflow.advance` jobs with `mutexKey: workflow.run:<runId>` (`<= 1` concurrent slice per run), persist `createdBy` attribution resolved from the run trigger/`run_as_bot_id`/workflow author (with legacy derivation via `workflow_runs`/`workflows`), carry safe redacted display metadata, and return `{ status: 'failed', error }` (with redacted error text) on failed slices.
- **TR-3** — `ctx.waitFor` must register durable subscriptions on the #104 event bus using per-wait subscriber IDs and re-attach them on startup so durable events emitted across restarts resume waiting workflows cleanly; optional timeouts must schedule delayed `timer_fired` inbox messages.
- **TR-4** — The QuickJS-WASI sandbox must enforce bounded resource limits: maximum code size (128 KiB), maximum step/run JSON output size (256 KiB), per-slice wall-clock timeout (default 30s), maximum step count per run (500), VM memory cap (32 MiB), and VM stack cap (256 KiB).
- **TR-5** — Terminal workflow runs (`succeeded`, `failed`, `cancelled`) and their cascaded steps must be pruned by retention (default 30 days age limit and 500 retained terminal runs) while never pruning active, waiting, or paused runs.
- **TR-6** — The typed main-to-renderer IPC contract must expose `workflows.*` CRUD, action invocation, run control, `answerWait`, and `listTools` methods, and bridge `workflows:changed` and `workflow:host-action` (including dialog, keyed/sticky toast, and toast-dismiss actions) through the event bus renderer whitelist.
- **TR-7** — Sandbox determinism/limits, step and tool-call memoization, revision snapshot isolation, queue/inbox transitions, internal `workflow.advance` classification/`createdBy` attribution precedence/legacy derivation/enriched target formatting/legacy fallback/redacted failure summaries, pause/resume/cancel/retry recovery, durable `waitFor`, permission gating/auditing, run-as-bot enforcement, tool catalog compatibility, v5-to-v6 migration, custom action CRUD, host toast lifecycle and cleanup, and Assign to Agent parity (including delayed progress toast and dismissal) must be verified with unit tests; UI workflow/action authoring, tool execution, pause/resume across restart, Assign to Agent dogfooding parity (including delayed progress toast display and dismissal), and bot draft-disabled authoring must be verified with Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — All workflow definitions, revisions, actions, runs, and steps must remain strictly local to the active opengit profile on the user's machine; no external orchestrator or cloud service is required.
- **C-2** — Workflows must never have access to raw secrets, raw filesystem APIs, or arbitrary shell execution; mutating tool errors and activity entries must pass through credential redaction.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron using the bundled `quickjs-wasi` WebAssembly runtime and the shared `opengit.sqlite` connection without adding native binary dependencies.
- **C-4** — Must document the at-least-once side-effect caveat: a crash between an external tool side effect and its journal write replays the call on recovery, so mutating workflows should isolate side effects in named `ctx.step` checkpoints or use idempotent calls.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2 | Unit tests verifying workflow creation, revision increments, snapshot isolation across in-flight runs, and system workflow read-only protection |
| FR-3, TR-4 | Unit tests verifying absence of ambient `Date`/`Math.random`/timers, deterministic `ctx.now()`/`ctx.random()` replay, and code size, output size, step count, and slice timeout enforcement |
| FR-4, FR-5 | Unit tests verifying `ctx.step` memoization and automatic `ctx.tools.*` journaling skip re-execution on replay |
| FR-6, FR-7, TR-2, TR-3 | Unit tests and Electron E2E test verifying `sleep`, `askUser`, `waitFor` via #104 durable topics (including predicate filtering, timeout, and restart cursor recovery), and duplicate inbox message tolerance |
| FR-8 | Unit tests and Electron E2E test verifying Pause, Resume across app restart, Cancel (dropping scheduled timers), Retry preserving completed steps, and Rerun |
| FR-9 | Existing bot tool platform and OpenGit tool unit tests passing against the refactored workspace tool catalog |
| FR-10, C-2 | Unit tests verifying permission gating, sandbox/MCP exclusion, mutating tool activity auditing with workflow/run/author attribution, and `runAsBotId` enforcement |
| FR-11, FR-12 | Unit tests for action CRUD/context mapping and Electron E2E tests running custom and system actions from issue context menus and issue detail views |
| FR-13, TR-6 | Electron E2E tests opening **Workflows**, creating/editing workflows, configuring permissions and actions, running manually, inspecting the step/tool timeline, and answering `askUser` prompts |
| FR-14 | Unit tests and Electron E2E test verifying bot tools list/create/update/run workflows with drafts disabled until user enables them |
| FR-15 | Unit tests and migrated `issue-assign` Electron E2E tests verifying the shipped workflow-backed **Assign to agent…** action, including the delayed sticky `Summarizing <ref>…` progress toast, dismissal on completion/failure/cancellation, fallback warning, and unconfigured silence |
| FR-16 | Unit tests verifying `ui_show_toast` (`key`, `sticky`, `durationMs`) and `ui_dismiss_toast` host actions, in-place keyed updates, run-scoped isolation, and automatic sticky toast cleanup on terminal run status or unmount |
| TR-1, TR-5 | Unit tests migrating a real v5 `opengit.sqlite` to v6 preserving data and verifying all 5 workflow tables, constraints, indexes, and retention pruning |
