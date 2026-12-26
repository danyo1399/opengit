---
status: implemented
tags: ["#bots", "#jobs", "#queues", "#tools", "#worktrees", "#agents"]
created: 2026-12-26
updated: 2026-12-26
related: [docs/specs/bots/bots.md, docs/specs/app/background-jobs.md, docs/specs/app/queue-core.md, docs/specs/agent-shell-tool.md, docs/specs/bots/cli-agent-management.md]
---

# Bot background tool execution

## Context

When a bot executes a long-running shell command (such as a full build or test suite) through the synchronous in-turn `bash` or `powershell` tool, the bot's active turn remains occupied for the entire duration of the command. Messages sent by the user in the meantime queue behind the active turn, preventing the bot from answering questions, asking for clarification, or taking other work until the command finishes. Because the underlying agent harness runs tool calls synchronously in-turn, background execution must be built on opengit's durable background jobs service (`docs/specs/app/background-jobs.md`) and durable message queues (`docs/specs/app/queue-core.md`).

This spec defines bot-scoped background command execution (`run_in_background` and `cancel_background`), durable completion wake-ups with coalescing, lifecycle cancellation on session end and worktree removal, and guardrails so bots stay responsive during long-running shell work.

## Goals

- Let a bot offload long-running shell commands via `run_in_background` and return immediately with a durable job handle (`jobId`) so the bot can keep conversing with the user while the command runs.
- Execute background commands on the durable background jobs service (`bot.command`) with working directory, shell selection, and local environment semantics matching the bot's in-turn `bash`/`powershell` tool.
- Capture output with bounded inline previews and domain-data file spill for large output without storing secrets or environment variables in job payloads.
- Wake the owning bot automatically through the durable message queues (`bot.background.wake`) when a background job reaches a terminal state, coalescing multiple completions for the same bot session into one wake turn where practical.
- Provide cancellation from both the bot's companion `cancel_background(jobId)` tool and the desktop **Background jobs** view (with the owning bot named in the row context), and automatically cancel outstanding background jobs when a bot session ends or a worktree is removed.

## Non-goals

- Generalizing background execution to non-command tools (only command-style shell work fits v1).
- Changing the in-turn `bash` or `powershell` tools to be asynchronous (they remain synchronous to keep in-turn semantics predictable).
- Exposing `run_in_background` or `cancel_background` to user Agent Chat or durable code-mode workflows (bot-scope only; workflows already have their own durable runs).
- Sandboxing or privilege separation for background commands (background execution carries the same local-privilege security posture as `bash`/`powershell`).
- Replacing managed interactive CLI coding agent sessions (`start_cli_agent`, `send_cli_agent_message`, `wait_cli_agent`, `stop_cli_agent`), which remain the dedicated mechanism for interactive coding agents in worktrees and terminals (`docs/specs/bots/cli-agent-management.md`).

## Functional requirements

- **FR-1** — Bot sessions must expose a bot-scoped `run_in_background(command, { cwd?, timeoutMs? })` tool that validates a non-empty command, an existing directory `cwd` (defaulting to the bot's home folder, with relative paths resolved against it), and an optional bounded `timeoutMs` (default 5 minutes, minimum 100 ms, maximum 60 minutes), enqueues a durable `bot.command` job on the background jobs service, and returns immediately with the job handle (`jobId`), resolved working directory, timeout, and status.
- **FR-2** — `bot.command` jobs must execute with working directory, active shell selection (`bash` on macOS/Linux; effective profile shell tool `powershell` or `bash` on Windows), and local environment semantics (including active git credential environment variables and `GIT_CONFIG_GLOBAL`) matching the bot's in-turn shell tool, while running with the bot's local privileges (explicitly documented as not sandboxed).
- **FR-3** — Command output (combined stdout and stderr) must be captured with a bounded inline preview cap (default 16 KiB) and a hard disk capture cap (default 5 MiB). When captured output exceeds the inline limit, the full captured output (up to the hard cap, with a truncation marker if exceeded) must be stored in the owning bot's domain data folder and referenced by file path and summary in the job result and wake message.
- **FR-4** — When a `bot.command` job reaches a terminal state (`done`, `failed`, or externally `cancelled`), the system must enqueue a completion wake message for the owning bot onto the durable `bot.background.wake` queue exactly once per terminal transition, containing the `jobId`, redacted command, working directory, exit state (exit code, signal, timeout, or cancellation reason), duration, redacted truncated output summary, and full output file path when truncated.
- **FR-5** — Delivering a completion wake must reuse the existing headless bot-wake path with system origin attribution (`source: 'background-job'`): when the owning bot is idle, it must start a headless run (hydrating the session lazily if needed); when the owning bot is mid-run or compacting, it must arrive as a queued follow-up turn.
- **FR-6** — Multiple completions for the same bot session must coalesce into a single wake turn where practical: near-simultaneous completions on the durable `bot.background.wake` queue must merge into one wake batch before delivery, and completions arriving while a background-job wake is already queued behind an active turn must merge into that single queued follow-up prompt rather than triggering separate LLM turns per job.
- **FR-7** — Bot sessions must expose a companion bot-scoped `cancel_background(jobId)` tool delegating to the jobs service's cancel operation. It must enforce ownership (refusing unknown jobs or jobs belonging to another bot), act idempotently on already-terminal jobs, terminate the running command process tree, and suppress redundant self-wake turns since the tool returns confirmation synchronously.
- **FR-8** — Queued and running `bot.command` jobs must appear in the existing **Background jobs** view naming the owning bot alongside the redacted command summary in the row context, displaying per-bot concurrency waiting reasons when queued behind the per-bot cap, and supporting mid-run cancellation via the view's **Cancel** action (which aborts the process tree and wakes the owning bot with the cancellation state).
- **FR-9** — Background command jobs must enforce a per-bot cap on concurrent running jobs (default 3); excess jobs for the same bot must stay `queued` until a running slot frees up without blocking other bots' jobs (subject to the global jobs concurrency cap).
- **FR-10** — Background command jobs must enforce their resolved timeout (default 5 minutes) by terminating the child process tree, transitioning the job to `failed` without automatic retry (`maxAttempts: 1`), recording the failure via the existing Application activity-log path, and waking the owning bot with the timeout state and any partial output captured before termination. Non-zero exits and spawn failures must likewise transition directly to `failed` with structured result metadata, record an Application activity-log failure, and wake the owning bot once.
- **FR-11** — When a bot session ends permanently (bot deletion or session disposal), all outstanding (`queued` or `running`) `bot.command` jobs owned by that bot must be cancelled with wakes suppressed. When a linked worktree is removed (via Git worktree removal or `remove_cli_worktree`), all outstanding `bot.command` jobs whose working directory equals or lies inside that worktree must be cancelled before removal completes, waking any still-live owning bot with the worktree-removal reason.
- **FR-12** — Completion wakes targeting a deleted/unknown bot or a bot with no configured AI model must be dropped cleanly with a warning log and acknowledged on the durable queue without retrying or dead-lettering.
- **FR-13** — Interaction with managed CLI-agent sessions (`docs/specs/bots/cli-agent-management.md`): `run_in_background` is intended for non-interactive shell commands and is tracked independently of managed CLI-agent sessions (its own per-bot cap of 3 and visibility in **Background jobs**, not in the Agents panel or Running Agents indicator); interactive coding agent sessions must continue using `cli-agents` tools, while `remove_cli_worktree` coordinates worktree cleanup by cancelling any outstanding `bot.command` jobs running inside the removed worktree.

## Technical requirements

- **TR-1** — Background command execution must build exclusively on the existing durable jobs service (`bot.command` job kind, `maxAttempts: 1`, per-key concurrency grouping keyed by `bot:<botId>`) and durable message queues (`bot.background.wake` queue partitioned by `bot:<botId>` with per-transition `dedupeKey`), introducing no separate worker or queue infrastructure and requiring no SQLite schema migrations.
- **TR-2** — `run_in_background` and `cancel_background` must be registered in the shared tool catalog under category `sandbox` with `scope: 'bot'`, `workflowEligible: false`, `botEligible: true`, `approval: 'none'`, `mutating: true`, and `readOnlySafe: false` so full-access bots invoke them without prompting, every call is audited under `scope: 'bot'`, and durable workflows and user Agent Chat cannot invoke them.
- **TR-3** — Persisted `bot.command` job payloads in `opengit.sqlite` must never contain environment variables or credentials; all persisted errors, target labels, result summaries, activity details, and wake outputs must pass through credential redaction and control-character sanitization, and large output must be stored outside SQLite in the bot's own home directory (deleted automatically when the bot is deleted).
- **TR-4** — Process cancellation, timeout, and shutdown must terminate the entire spawned process tree cross-platform (process-group kill on Unix, tree kill on Windows). Commands requeued by graceful app shutdown (`attempt > 1`) must not silently re-execute on restart, while explicit user retries from the **Background jobs** view (which reset attempts to 0) must execute normally.
- **TR-5** — Queue-level coalescing must preserve crash safety: sibling queued wake messages for the same bot must only be cancelled after wake delivery succeeds, so an interrupted delivery loses no completion notifications.
- **TR-6** — Desktop unit tests must verify tool registration/scope/workflow exclusion/auditing, enqueue and execution with bot cwd and inherited env without payload secret leakage, output truncation and domain-data file spill, exact-once wake enqueue per terminal transition, both queue-level and busy-session coalescing, per-bot concurrency cap and waiting reason, timeout and non-zero exit failure/activity logging, cancellation from both `cancel_background` (ownership + no self-wake) and **Background jobs** (`jobs.cancel` + wake), cleanup on bot deletion and worktree removal, and unknown/no-model wake handling. Electron E2E tests must verify a bot launching a slow background command, answering a user message while it runs, and reporting the result when woken, as well as mid-run cancellation from the **Background jobs** view with the owning bot named in the row.

## Constraints

### Functional constraints

- **C-1** — All background command execution, output files, durable jobs, and completion wakes remain strictly local to the active profile on the user's machine; no external broker or network service is required.
- **C-2** — Background execution runs with the bot's local user privileges and is not sandboxed; documentation and tool descriptions must state this clearly.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows without adding new runtime dependencies or SQLite schema migrations.
- **C-4** — Must reuse the shared durable jobs service (#105), message queues service (#103), event bus (`worktree.removed`), and existing headless bot-wake transport without duplicating queue/worker infrastructure.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying `run_in_background` parameter validation (empty command, invalid cwd, timeout bounds), immediate job handle return, and durable `bot.command` enqueue |
| FR-2 | Unit tests verifying default and relative `cwd` resolution, active shell resolution, and inherited environment variables (including git credentials) without persisting env/secrets in payloads |
| FR-3 | Unit tests verifying inline output byte cap, rolling tail preview, full output file spill into bot domain data, hard capture cap truncation marker, and path/summary reporting |
| FR-4 | Unit tests verifying exact-once wake enqueue on `done`, `failed` (non-zero exit and timeout), and external `cancelled` transitions, including repeat-cancel idempotency and wake message contents |
| FR-5 | Unit tests and Electron E2E test verifying idle headless wake delivery and mid-run queued follow-up delivery with `System · Background job` origin attribution |
| FR-6 | Unit tests verifying both durable queue-level burst coalescing and live busy-session `queuedPrompts` coalescing into a single wake LLM turn |
| FR-7 | Unit tests verifying `cancel_background` ownership check, process termination, idempotency on terminal jobs, and suppression of redundant self-wake |
| FR-8 | Unit tests and Electron E2E test verifying **Background jobs** row target names the owning bot, concurrency waiting reason renders, and mid-run **Cancel** transitions to `cancelled` and wakes the bot |
| FR-9 | Unit tests verifying default per-bot cap of 3 running jobs, 4th job queued with `concurrency` waiting reason, unblocking on completion, and independent execution for another bot |
| FR-10 | Unit tests verifying timeout process-tree kill, non-zero exit failure with `maxAttempts: 1` (no retry), persisted structured result + redacted error, Application activity-log error entry, and single wake |
| FR-11 | Unit tests verifying outstanding `bot.command` job cancellation on bot deletion (wake suppressed) and worktree removal (wake delivered with removal reason) |
| FR-12 | Unit tests verifying wakes for unknown/deleted bots and model-less bots are dropped cleanly and acknowledged with zero retries or dead-letter rows |
| FR-13 | Unit tests and specification review confirming isolation from `cli-agents` tools/caps/views and coordinated cancellation on worktree removal |
| TR-1 | Unit tests verifying `bot.command` registration on jobs service and `bot.background.wake` partition/dedupe usage on queues service with existing schema |
| TR-2 | Unit tests verifying `sandbox`/`bot` catalog metadata, `workflowEligible: false` enforcement, and `scope: 'bot'` auditing |
| TR-3 | Unit tests verifying secret-free SQLite payloads, credential redaction in outputs/errors/summaries, and log storage inside the bot home folder |
| TR-4 | Unit tests verifying process-tree kill on timeout/cancel and shutdown-interrupted attempt guard |
| TR-5 | Unit test verifying crash-safe sibling cancellation only after successful wake delivery |
| TR-6 | Passing desktop unit suite and Electron E2E background tool execution suite |
