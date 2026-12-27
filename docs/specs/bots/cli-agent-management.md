---
status: implemented
tags: ["#bots", "#agents", "#tools", "#terminal", "#worktrees", "#cleanup"]
created: 2026-12-26
updated: 2026-12-27
related: [docs/specs/bots/bots.md, docs/specs/cli-agent-event-persistence.md, docs/specs/app/cli-agent-conversations.md, docs/specs/app/cli-sessions-view.md, docs/specs/bots/repository-metadata.md, docs/specs/worktree-removal-tab-settlement.md]
---

# Bot tools and shared main-process runtime for managed CLI agents

## Context

Previously, launching, resuming, and cleaning up managed CLI coding agents (Claude Code, Codex, Cursor, Antigravity CLI, pi, OpenCode, GitHub Copilot, and custom commands) was orchestrated in the desktop renderer. Bots executing in the main process could only invoke raw shell commands, losing managed worktree isolation, effective default-branch resolution, agent status hooks, structured transcript recording, Agents panel adoption, saved paused-session persistence, and bot-scoped auditing.

This spec defines a shared main-process CLI agent lifecycle runtime used by both the desktop UI and bot tools, together with a dedicated `cli-agents` tool category giving bots full read and lifecycle management capabilities over managed CLI agents under clear safety, concurrency, and audit guardrails.

## Goals

- Unify managed CLI agent launch, resume, stop, follow-up messaging, saved-session persistence, and linked worktree cleanup in a single main-process runtime shared by the desktop UI and bots so behavior cannot drift.
- Expose a dedicated `cli-agents` tool category with read-only inspection/waiting tools (`list_cli_agents`, `get_cli_agent`, `read_cli_agent_messages`, `wait_cli_agent`) and mutating lifecycle tools (`start_cli_agent`, `send_cli_agent_message`, `resume_cli_agent`, `stop_cli_agent`, `remove_cli_worktree`).
- Ensure bot-launched and bot-resumed CLI agent sessions adopt seamlessly into open desktop windows (terminal tabs, Agents panel cards, global Running Agents indicator, notifications, and saved paused sessions) while continuing to run and record normally when no desktop window or repository tab is open.
- Enforce concurrency, path-containment, main-checkout, dirty/unmerged/running-agent, and secret-redaction guardrails alongside full bot-scoped activity auditing.

## Non-goals

- Arbitrary raw keystroke or control-sequence injection, or automating interactive TUI approval prompts (`send_cli_agent_message` submits prompts only when idle and refuses when working or waiting on approval).
- Deleting or forging CLI agent conversation history or exposing raw terminal scrollback/ANSI streams.
- Per-call `model` or `allowAllTools` overrides in v1 (sessions inherit user Preferences only).
- Automatically waking the launching bot with an asynchronous callback message when a CLI agent finishes (bots observe completion via `wait_cli_agent` and read tools).
- Managing remote/cloud agent services, installing missing CLI harnesses, or adding remote Web UI CLI agent controls.

## Functional requirements

- **FR-1** — Both the desktop UI and bots must launch, resume, stop, and clean up managed CLI agents through one shared main-process runtime that resolves repositories by path, linked worktree path, or configured repository alias.
- **FR-2** — Launching a CLI agent must validate installed known agents and support custom commands (with `{task}` placeholder or trailing task), inheriting user Preferences without per-call `model` or `allowAllTools` overrides: per-agent default model, per-agent allow-all-tools mode, repository setup commands for new worktrees, workspace pre-trust, and automatic status plugin installation.
- **FR-3** — `start_cli_agent` must support two workspace modes matching the desktop Start Agent Session workflow:
  1. New worktree mode (default when no existing target is provided and local branches exist): branches from an explicit `baseBranch`/`baseCommit` or the repository's canonical effective default branch, creates a new unique branch (`newBranch` or generated) and sibling `<repo>.worktrees/<branch>` worktree, and fails cleanly on invalid refs, branch collisions, or existing folders.
  2. Existing checkout mode (`worktreePath`): validates the path exists and belongs to the repository (main checkout or any linked worktree) and runs on its currently checked-out branch without silently switching branches.
- **FR-4** — Every managed CLI agent launch must persist a frozen secret-redacted launch configuration snapshot including launcher origin (`'user' | 'bot'`) and `launchedByBotId` (when bot-launched), wait for shell readiness in the main process before writing the startup command, and broadcast a launch event so open desktop windows adopt the session into terminal tabs, the Agents panel, the global Running Agents indicator, and notifications—even when the repository tab is not open yet.
- **FR-5** — Paused resumable CLI agent sessions (known harness with a recorded harness session identifier and existing working directory) must be persisted in the active profile's main-process saved-sessions store on session exit/close and synchronized to open windows, so headlessly bot-launched sessions remain resumable and appear paused when the UI opens.
- **FR-6** — `list_cli_agents` must list profile CLI agent sessions with optional `repoPath`, `worktreePath`, `status` (`idle`/`working`), `liveOnly`, `includeEnded`, and `search` filters plus pagination (`limit`/`offset`), returning summary metadata (`cliAgentId`, harness id/name, custom indicator, paths, branch, title/task, status/lifecycle/activity, live/ended/resumable flags, message count, timestamps, exit metadata, origin/bot attribution) alongside `availableAgents` (currently installed known harnesses).
- **FR-7** — `get_cli_agent` must return full session metadata, frozen secret-redacted launch configuration, lifecycle/status/activity, exit details, transcript recording availability, resumability (with reason when not resumable), and live terminal binding status without exposing raw secrets.
- **FR-8** — `read_cli_agent_messages` must return paginated structured recorded messages (`user`, `assistant`, `thinking`, `tool_call`, `tool_result`, and `turn_completed` markers) supporting `afterId`, `beforeId`, `order`, `limit`, `kinds`, and `roles`, flushing pending transcript updates before reading, explaining clearly when conversation recording is disabled, and stripping ANSI escapes and secrets.
- **FR-9** — `wait_cli_agent` must perform a bounded long-poll (default 30 seconds, maximum 120 seconds) supporting `until: 'idle_or_ended'` (default) and `'status_change'`, returning a single coherent post-sync snapshot of status, lifecycle, activity, live terminal binding state, `timedOut`, `changed`, exit details, recent sanitized message excerpts, and recent sanitized turn completion statuses (so failed or aborted turns are visible even when no assistant message was recorded, and noting clearly when conversation recording is disabled); ended or non-live sessions must never be reported as working (including across terminal teardown and timeout races).
- **FR-10** — `send_cli_agent_message` must safely submit a non-empty follow-up prompt to a live idle interactive CLI agent PTY (normalizing line endings, sanitizing embedded bracketed-paste markers, using bracketed paste for multiline prompts, and submitting with Enter), transitioning status to working so an immediate `wait_cli_agent` waits for completion, and must reject with structured status/resumable details when the session is not found, actively working, waiting on interactive approval, or ended.
- **FR-11** — `resume_cli_agent` and desktop paused-session resume must reopen an ended/paused session that has a recorded harness session identifier, installed known agent, and existing checkout directory on the same `cli_agents` record and event stream (via `agent_resumed`, clearing `ended_at`/`exit_code`/`exit_reason` and updating status, activity, timestamps, sequence watermark, and the redacted launch configuration snapshot while keeping prior messages and transcript sync state intact), bind a new live terminal to that record, remove the paused saved-session entry while live, broadcast UI adoption, and optionally submit an initial follow-up message once ready. When resuming from a saved-session descriptor without an explicit `cliAgentId`, the runtime must resolve the latest matching ended (or non-live) record by canonical `(cwd, harnessId, harnessSessionId)` and create a new record only when no matching record exists (legacy fallback), while rejecting live or non-resumable sessions with actionable errors.
- **FR-12** — `stop_cli_agent` must cleanly terminate a live CLI agent terminal, record `agent_exited` with reason, update UI status, and preserve conversation history and resumability, acting idempotently when the session has already ended.
- **FR-13** — `remove_cli_worktree` must clean up a linked worktree matching desktop Agents tab removal: rejecting the main repository checkout and paths outside the repository; refusing without `force: true` when dirty, unmerged/unpushed (when `deleteBranch: true`), or when CLI agents or built-in agent chats are running; and when safe or forced, closing live CLI agent terminals, stopping and relocating built-in agent chats to the main checkout, dismissing paused saved sessions for that worktree, clearing main-managed pinned-worktree metadata, removing the worktree and optionally its local branch and explicitly named remote branches (never deleting unnamed remote branches), preserving historical CLI agent records/transcripts, broadcasting UI settlement/refresh events, and reporting any partial failures.
- **FR-14** — Bot-launched CLI agents must enforce a configurable per-bot concurrent live session cap (default 5 per bot, plus a profile-wide bot cap) with actionable errors, while leaving human/UI launches exempt.
- **FR-15** — Both the desktop Start Agent Session dialog and `start_cli_agent` must support optional creation-time session naming (`sessionName`) using shared single-line normalization and validation (stripping line breaks, ANSI escapes, and control characters, trimming/collapsing whitespace, and enforcing a maximum length of 100 characters with inline UI validation and actionable `invalid_input` rejection before creating any worktree):
  - When a preset initial session name is provided to the desktop dialog (such as Issue Assign or a workflow launch), the field must be prefilled and editable before starting.
  - When a valid name is provided, it must be persisted on the session record and frozen launch configuration, passed via the harness display-name flag where supported, surfaced in terminal tabs, the Agents panel, Running Agents, CLI Sessions, UI adoption events, and `start_cli_agent`/`resume_cli_agent` readable text (`Session name: …`) and structured details, and must never be overwritten by AI session metadata generation (which must generate only any still-needed branch name).
  - When omitted or blank after normalization, existing fallback auto-naming (AI/prompt-derived in the desktop dialog, task-derived title in `start_cli_agent`) must remain unchanged, and post-creation rename behavior and paused/ended session name preservation across resume must remain intact.

## Technical requirements

- **TR-1** — Register a dedicated `cli-agents` category in the shared tool catalog with default approval `'none'` and default scope `'workspace'`. Read tools (`list_cli_agents`, `get_cli_agent`, `read_cli_agent_messages`, `wait_cli_agent`) must declare `readOnlySafe: true` and `mutating: false` and emit zero mutating activity-log entries; mutating tools (`start_cli_agent`, `send_cli_agent_message`, `resume_cli_agent`, `stop_cli_agent`, `remove_cli_worktree`) must declare `readOnlySafe: false` and `mutating: true` and emit bot-attributed `scope: 'bot'` activity-log entries.
- **TR-2** — Default workflow permissions (`opengit-read:*`) must exclude all `cli-agents` tools; workflows must explicitly declare `cli-agents:*` or exact tool names to invoke them. Full-access bots must execute `cli-agents` tools without approval prompts while preserving explicit per-tool approval overrides in the catalog.
- **TR-3** — Launcher origin (`origin`, `launchedByBotId`) and reopen transitions (`agent_resumed`) must persist within the existing `cli_agents` launch configuration snapshot and `events` stream without requiring a new `opengit.sqlite` schema migration.
- **TR-4** — Canonical path resolution (`realpath`/ancestor containment) must guard all repository and worktree inputs, and all tool text and structured details must redact secrets and strip raw ANSI escape codes while bounding large message outputs to existing line/byte limits.
- **TR-5** — Main-process saved-session persistence must perform serialized atomic writes scoped to the active profile and broadcast updates to open windows over the typed event bus alongside launch adoption and worktree removal events.
- **TR-6** — Desktop unit tests against real `git` and SQLite must cover new-worktree and existing-checkout launch modes, default-branch override resolution, alias resolution, Preferences inheritance and secret redaction, shared creation-time session-name normalization/validation (including pre-worktree rejection, harness name flag, fallback when omitted/blank, and preservation across resume), main-side shell-ready startup and safe PTY prompt formatting, per-bot concurrency cap and UI exemption, `send_cli_agent_message` busy/waiting/ended guards, idempotent stop, main-side saved-session persistence, single-record resume (including saved-session resolution, legacy fallback, repeated resume/exit cycles, and optional initial message), `remove_cli_worktree` guards/cleanup/history preservation, renderer session adoption, `cli-agents` category/policy/workflow permissions/auditing, and bounded/redacted read/wait tools.
- **TR-7** — Electron E2E tests against a real Git repository, stand-in AI endpoint, and interactive fake CLI harness must verify desktop creation-time session naming (manual name winning over AI metadata, blank fallback, editable issue-assign preset, cancel and over-length validation, and reflection across terminal, Agents, and CLI Sessions), plus a bot discovering installed agents, launching named and fallback-named sessions in a new worktree and in the main checkout, desktop UI adoption, waiting for idle, inspecting redacted launch config, sending a follow-up prompt and reading the updated transcript, stopping, resuming with a follow-up message while preserving the session name, and removing the worktree + branch with guard refusal before `force: true` and main-checkout rejection.

## Constraints

### Functional constraints

- **C-1** — All CLI agent execution, persistence, worktree operations, and transcript capture remain strictly local to the active profile on the user's machine.
- **C-2** — Historical `cli_agents` records and `cli_agent_messages` transcripts must never be deleted by stop or worktree removal operations.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows with no new runtime dependencies and no `opengit.sqlite` or `bots.sqlite` schema migrations.
- **C-4** — Must preserve existing desktop Agents tab, Start Agent Session dialog, Running Agents indicator, CLI Sessions view, and terminal behaviors.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying shared main-process runtime path/alias resolution and Electron E2E tests exercising both UI and bot flows through the runtime |
| FR-2 | Unit tests and Electron E2E test confirming known/custom agent validation, Preferences inheritance (model, allowAllTools, setup commands, pre-trust, plugin auto-install), and rejection of per-call overrides |
| FR-3 | Unit tests against real `git` and Electron E2E test covering effective default-branch override worktree creation, explicit `baseBranch`/`newBranch`, collisions/invalid refs, existing main/linked checkout execution, and refusal to silently switch branches |
| FR-4 | Unit tests verifying redacted config + `origin`/`launchedByBotId` persistence, main-side shell-ready startup, adoption broadcast, and renderer adoption with or without an open repo tab, plus E2E verification |
| FR-5 | Unit tests verifying main-process saved-session persistence on headless session exit, cleanup on resume/worktree removal, and event-bus broadcast |
| FR-6 | Unit tests and E2E test verifying `list_cli_agents` filters, pagination, summary fields, and `availableAgents` |
| FR-7 | Unit tests and E2E test verifying `get_cli_agent` metadata, redacted frozen config, live binding, recording status, and resumability |
| FR-8 | Unit tests and E2E test verifying `read_cli_agent_messages` pagination, role/kind filters, recording-disabled notice, transcript sync flush, and ANSI/secret stripping |
| FR-9 | Unit tests and E2E test verifying `wait_cli_agent` bounded timeout (`timedOut: true`), immediate idle/ended resolution, status-change wakeups, recent message excerpts, recent turn completion statuses (including failed turns without assistant prose), recording-disabled notice, and coherent normalized post-sync snapshots when a session stops during wait, teardown, or timeout |
| FR-10 | Unit tests and E2E test verifying single-line and multiline bracketed-paste PTY prompt formatting, embedded escape stripping, working/waiting/ended rejections, and follow-up turn completion |
| FR-11 | Unit tests and E2E tests verifying single-record `resume_cli_agent` and saved-session resume (`cliAgentId` reused, row count unchanged, history preserved), saved-session resolution and legacy fallback, optional initial message, saved-session cleanup, and non-resumable error handling |
| FR-12 | Unit tests and E2E test verifying `stop_cli_agent` PTY termination, `agent_exited` recording, idempotent repeat call, and preserved history/resumability |
| FR-13 | Unit tests against real `git` and E2E test verifying main-checkout rejection, external-path rejection, dirty/unmerged/unpushed/running-agent guard refusals, forced cleanup (terminals, chats, saved sessions, pins, local + explicit remote branches), preserved history, and UI settlement |
| FR-14 | Unit test verifying per-bot concurrency cap blocks excess bot launches while allowing human/UI launches |
| FR-15 | Unit tests verifying shared session-name normalization/validation (100-char cap, control-char/newline cleanup, blank fallback), runtime `--name` launch/persistence/resume preservation, AI branch-only metadata generation, and `start_cli_agent`/`resume_cli_agent` text & details output, plus Electron E2E tests covering desktop dialog manual/blank/preset/invalid/cancel flows and bot-named session launch/adoption/resume |
| TR-1 | Unit tests verifying `cli-agents` category registration, `readOnlySafe`/`mutating` flags, zero read-tool audits, and bot-attributed `scope: 'bot'` audits for mutating tools |
| TR-2 | Unit tests verifying workflow default-permission exclusion, explicit `cli-agents:*` / exact grants, and unprompted full-access bot policy |
| TR-3 | Unit tests verifying v7 `opengit.sqlite` compatibility without schema migration |
| TR-4 | Unit tests verifying canonical path containment, secret redaction, ANSI stripping, and bounded output truncation |
| TR-5 | Unit tests verifying serialized atomic saved-session persistence and event-bus broadcasts |
| TR-6 | Passing desktop unit test suites |
| TR-7 | Passing Electron E2E test suites |
