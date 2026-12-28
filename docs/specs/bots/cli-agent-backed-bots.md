---
status: implemented
tags: ["#agents", "#attachments", "#bots", "#mcp", "#migrations", "#tools"]
created: 2026-12-28
updated: 2026-12-28
related: [docs/specs/bots/bots.md, docs/specs/bots/cli-agent-management.md, docs/specs/bots/message-attachments.md, docs/specs/app/cli-agent-conversations.md, docs/specs/app/sqlite-migrations.md]
---

# CLI-agent-backed bots and sub-bots

## Context

Persistent profile-scoped bots and sub-bots originally ran exclusively on the built-in Pi SDK backend, which only exposes capabilities wired through bot tools (text, images, and extracted documents — not native video inspection, browser automation, or computer control). Meanwhile, managed CLI agent sessions are repository- and worktree-oriented coding sessions rather than conversational bot participants.

This specification adds a per-bot implementation backend so any top-level bot or direct sub-bot can be backed by a CLI agent harness instead of Pi SDK. The first supported harness is Antigravity CLI, running inside the bot's own home folder with no repository, Git worktree, or branch, and accessing opengit bot tools through a scoped local MCP bridge while preserving the existing bot identity, durable inbox, messaging protocols, channels, routines, rules/skills, attachments, and mirrored conversation history.

## Goals

- Allow any top-level bot or direct sub-bot to select Antigravity CLI as its implementation backend while keeping full bot identity and participation (generated instructions, durable inbox, channels, direct messaging, routines, rules and skills, attachments, mirrored transcript history, workflows, and background jobs).
- Allow configuring the CLI model and reasoning/thinking effort per CLI-backed bot and passing those settings to the CLI harness on launch and conversation resume.
- Enable parent bots (including Pi-backed bots) to create and message Antigravity CLI-backed sub-bots with attachments (such as video clips) and continue follow-up turns in the same conversation context.
- Expose eligible opengit bot tools to CLI-backed bots through a scoped local MCP server that enforces identical tool policies, communication guards, lineage, and auditing without exposing bot tools to non-bot sessions.

## Non-goals

- Changing existing managed CLI agent worktree lifecycle tooling or its repository/worktree UX (`docs/specs/bots/cli-agent-management.md`).
- Supporting CLI harnesses other than Antigravity CLI in v1, or arbitrary custom CLI commands for CLI-backed bots (the adapter boundary must remain ready for future harnesses while rejecting unsupported harnesses clearly).
- Creating Git worktrees or branches for CLI-backed bots.
- Video or audio transcoding, frame extraction, or media-processing pipelines inside opengit (native multimodal, browser, and computer capabilities belong to the CLI harness and model).
- Mid-turn steering for CLI-backed bots (mid-turn inbound messages remain durably queued for the next turn).
- Native CLI-harness LLM token/cost capture or Pi-style context compaction controls for CLI-backed bots.
- Changing an existing bot's implementation backend or harness after creation in v1.
- Building per-harness native tool plugins instead of MCP.

## Functional requirements

- **FR-1** — Every bot must persist a per-bot implementation backend configuration with a backward-compatible default of Pi (`backend = 'pi'`). CLI-backed bots must persist `backend = 'cli-agent'`, a supported `harnessId` (`antigravity` in v1), an optional CLI model identifier, an optional CLI reasoning effort level, a persisted harness conversation/session identifier when available, and a secret-redacted launch configuration snapshot. Legacy bots must remain Pi-backed with no behavior change.
- **FR-2** — Desktop and Remote Web bot creation and editing dialogs must support backend selection:
  - Creating a bot must allow choosing between the default Pi backend and Antigravity CLI, dynamically showing Antigravity harness identity plus CLI model and reasoning effort inputs while hiding Pi model/reasoning and Pi-only MCP server controls when CLI-backed.
  - Editing an existing bot must keep its implementation backend and harness fixed at creation while allowing CLI model and reasoning effort edits for CLI-backed bots.
  - Bots list rows and chat headers must clearly indicate when a bot is CLI-backed (harness and effective model/effort), hide or disable Pi-only model/reasoning pickers, context compaction controls, and mid-turn Steer affordances, and display a clear unavailable-configuration warning/banner when Antigravity CLI is not installed or unavailable.
- **FR-3** — The `create_bot` bot tool must accept optional implementation fields (`backend`, `harnessId`, `model`, and `reasoningEffort`) for creating direct sub-bots (defaulting to Pi when omitted) and reject unsupported backends, unsupported harnesses, invalid reasoning efforts, or mismatched Pi/CLI fields with actionable errors. Parent bots must be able to create an Antigravity CLI-backed sub-bot and message it via normal bot messaging.
- **FR-4** — Configured CLI model and reasoning effort values must be passed to Antigravity CLI on both initial launch and conversation resume (omitting blank values), captured alongside the secret-redacted launch command in the bot's launch configuration snapshot, persisted across restarts, and applied on the next turn after editing (including updating an idle live session cleanly before the next prompt).
- **FR-5** — CLI-backed bots must run directly in their bot home directory with no Git repository requirement, worktree, branch creation, managed CLI agent registration, or worktree cleanup. They must never appear as managed CLI agent sessions in the Agents panel, CLI Sessions view, or global Running Agents indicator; their bot chat transcript is the sole user-facing conversation view.
- **FR-6** — CLI-backed bots must preserve the bot turn and inbox contract:
  - all inbound user, bot, channel, routine, background-job, CLI-watch, and system prompts serialize through the durable per-bot FIFO inbox with attachments preserved;
  - idle CLI-backed bots dispatch queued prompts automatically and stream normalized assistant output, thinking (when emitted), tool activity, and turn completion or failure into `bot_messages` and live Desktop/Remote Web events;
  - while a CLI turn is active, additional inbound prompts remain durably queued in FIFO order with mid-turn steering rejected and hidden;
  - stopping or deleting a CLI-backed bot terminates its active CLI process and revokes session credentials cleanly, while app exit preserves conversation state for resume where supported.
- **FR-7** — CLI-backed bot sessions must reuse and resume the Antigravity conversation across follow-up turns, idle session disposal, and app restarts whenever a resumable harness conversation identifier is available. If a session cannot be resumed, its live session must be retained across idle sweeps rather than silently dropping context, surfacing a clear error only when recovery is genuinely impossible.
- **FR-8** — Attachments sent to CLI-backed bots via user messaging or bot-to-bot messaging (`message_bot` / `respond_to_message`) must be accessible on disk without base64-inlining media into prompts or extracting video frames:
  - user-attached video, audio, image, and document files stored in the bot's attachments directory must be referenced by their accessible stored path in the prompt manifest;
  - bot-to-bot path-only attachments pointing outside the recipient CLI bot's home directory must be copied and staged safely into the recipient's attachments store so mutable external originals are not exposed directly in the prompt manifest;
  - attachment manifests must include kind, name, MIME type, size, and stored path, and follow the existing bot attachment retention and deletion lifecycle.
- **FR-9** — CLI-backed bots must support normal bot capabilities through the local MCP bridge, including direct-message responses (`respond_to_message` with reply or `{ noResponse: true }`), channels (`post_channel_message`/`read_channel`), routines (`create_routine`/`complete_routine`), rules and skills, `notify_user`, background jobs, workflows, attachment tools, history lookup, and existing communication/sub-bot policies. Per-turn active-origin guidance must be injected into each CLI prompt so CLI-backed bots follow the same direct, channel, routine, and watch protocols as Pi-backed bots.
- **FR-10** — Direct bot-origin response obligations must be enforced for CLI-backed bots at the backend turn-settlement boundary: when a CLI turn completes with an unsatisfied direct-message response obligation, the backend must issue a bounded internal reminder continuation prompt to the same CLI conversation (default maximum of 2 retries) before fail-safe settlement, exempting aborted, errored, shutting-down, and non-direct turns per the existing obligation contract.
- **FR-11** — Generated `AGENTS.md`, rules, skills, and mirrored history semantics must be preserved for CLI-backed bots:
  - `AGENTS.md` remains generated in the bot home directory and reflects CLI backend metadata, rules, skills, attachment path guidance, and mirrored history lookup tools without referencing Pi session files;
  - conversation history tools (`bot_search_history` and `bot_read_message`) operate over the mirrored `bot_messages` transcript;
  - Antigravity's native conversation owns the model context, and Pi session/compaction files are not created or maintained for CLI-backed bots.
- **FR-12** — A local loopback MCP bridge must expose the calling bot's eligible bot tools from the shared tool catalog to each CLI-backed bot session:
  - each session receives a unique scoped bearer token bound strictly to that bot and session;
  - only tools eligible for that bot and its current scope/policy are listed and executable;
  - tool calls execute through the shared bot tool execution path so permission/policy checks, communication budgets, lineage, and mutating `scope: 'bot'` activity auditing behave identically to Pi-backed bots;
  - unauthenticated, wrong-token, cross-bot, and revoked requests must be rejected without leaking another bot's tools or data;
  - MCP tool calls and results must be captured and normalized into the mirrored bot transcript and Antigravity transcript parsing pipeline.
- **FR-13** — Antigravity MCP configuration for CLI-backed bots must be isolated per bot session so non-bot Antigravity sessions (human sessions and managed CLI coding agents) never receive working opengit bot tools and global user MCP configuration is never modified to grant ambient bot-tool access. Per-bot credential files must use restrictive owner-only permissions on POSIX platforms and be removed on session disposal and bot deletion.
- **FR-14** — MCP tool calls during CLI-backed bot turns must execute non-interactively under bots' full-access mode without stalling on interactive approval prompts, and Antigravity transcript parsing must capture MCP tool calls, arguments, and results accurately.
- **FR-15** — End-to-end capability delegation must work for both direct user interactions and parent-to-sub-bot delegation: a user can attach a video to an Antigravity CLI-backed bot and receive analysis via the file path without opengit frame extraction, and a parent Pi-backed bot can create an Antigravity CLI-backed sub-bot, send it a video attachment via `message_bot`, receive its `respond_to_message` reply over MCP, and continue follow-up questions in the same CLI conversation.

## Technical requirements

- **TR-1** — Introduce a backend selection boundary in the bots service that drives live bot sessions through either the Pi SDK backend or a CLI-agent bot backend while reusing the single durable inbox, serialization, communication-guard, channel, routine, attachment, and event-broadcast pipeline without duplication. Isolate harness-specific availability detection, workspace MCP wiring, command/argument construction, stream parsing, resume, and termination behind a reusable CLI harness adapter interface.
- **TR-2** — Extend shared CLI agent definitions and command builders to support optional per-session model and reasoning effort arguments for Antigravity without altering default managed CLI agent behavior. Frozen launch configuration snapshots must redact tokens, API keys, credentials, and MCP session tokens and bound command/argument length before persistence or IPC exposure; Remote Web bot summaries must omit local filesystem paths and raw launch command snapshots.
- **TR-3** — Persist CLI backend configuration and session resume state via a forward-only, non-destructive `bots.sqlite` schema migration (v25) defaulting existing bots to `backend = 'pi'` with nullable CLI columns, and extend typed bot IPC, Remote Web HTTP/SSE APIs, session status mapping (`starting`, `working`, `idle`, `ended`, `error`), validation errors, and bot-deletion cleanup (active process termination, MCP token revocation, and home-directory removal).
- **TR-4** — Availability probing for installed CLI harnesses must avoid adding repeated filesystem or process-spawning latency on hot list/status broadcasts while remaining responsive to environment or configuration changes.
- **TR-5** — Automated unit tests must cover: v24-to-v25 migration and legacy Pi defaults, backend/harness/model/reasoning validation and fixed-at-creation update rejection, `create_bot` CLI sub-bot creation, launch and resume CLI argument construction and secret redaction, durable inbox queueing and Steer/compaction rejection, attachment path materialization and external-path staging isolation, local MCP bridge bearer token scoping/cross-bot rejection/revocation/tool filtering/policy enforcement/mutating activity auditing, direct response-obligation reminder retries, transcript mirroring and `bot_search_history` over mirrored turns, `AGENTS.md` rendering without Pi session files, idle retention for non-resumable sessions and conversation resume across restart and model/effort edits, unavailable CLI error handling, deletion cleanup, Antigravity MCP transcript parsing, and unchanged Pi-backed bot behavior.
- **TR-6** — Automated Electron and Remote Web E2E tests using a deterministic stand-in CLI executable wired to the real local MCP bridge must verify: creating and editing an Antigravity CLI-backed bot in Desktop and Remote Web UIs, hiding Pi-only controls and Steer affordances, sending normal and video-attachment prompts with live transcript mirroring and MCP tool execution, parent Pi bot creating and delegating a video attachment to an Antigravity CLI sub-bot with `respond_to_message` round-trip and follow-up conversation continuity, zero managed CLI Sessions entries, and unavailable-CLI error display.

## Constraints

### Functional constraints

- **C-1** — All CLI-backed bot execution, MCP bridging, attachment staging, and transcript persistence remain strictly local to the active profile on the user's machine with no external proxy or cloud relay.
- **C-2** — Existing Pi-backed bots, managed CLI agent worktree sessions, and non-bot Antigravity CLI sessions must remain unaffected by CLI-backed bot sessions.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using Node's built-in HTTP/child-process/crypto primitives with no new runtime dependencies and a forward-only, non-destructive `bots.sqlite` migration (v25).
- **C-4** — The local MCP bridge must bind exclusively to the loopback interface on an ephemeral port and verify per-session credentials in constant time.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests verifying v24-to-v25 `bots.sqlite` migration preserves legacy bots as `pi` and persists CLI backend, harness, model, reasoning effort, session ID, and launch snapshot cleanly across restarts |
| FR-2 | Electron and Remote Web E2E tests verifying Create/Edit Bot backend selection, fixed backend on edit, editable CLI model and reasoning effort, CLI badges in list and header, hidden Pi model/reasoning/compaction/Steer controls, and unavailable-CLI warning/banner display |
| FR-3 | Unit tests and Electron E2E test verifying `create_bot` creates Antigravity CLI-backed sub-bots with optional model/reasoning, defaults to Pi when omitted, and rejects unsupported backends/harnesses/fields |
| FR-4 | Unit tests and Electron/Remote Web E2E tests verifying CLI model and reasoning effort arguments on initial launch and resume, redacted launch config persistence, and updated flags applied after editing an idle bot |
| FR-5 | Unit tests and Electron E2E tests verifying CLI-backed bots execute in their bot home directory with no worktree/branch, stripped managed-CLI hook env vars, and zero entries in managed CLI Sessions / Agents |
| FR-6 | Unit tests and Electron/Remote Web E2E tests verifying durable inbox FIFO queueing during active CLI turns, live streaming/persistence into `bot_messages`, Steer/compaction rejection, and clean process termination on stop/delete |
| FR-7 | Unit tests and Electron/Remote Web E2E tests verifying conversation resume across turns and restarts, plus retention of non-resumable live sessions across idle sweeps |
| FR-8 | Unit tests and Electron E2E tests verifying user video attachments reference accessible stored paths without base64 media inlining, and external bot-to-bot path-only attachments are copied into the CLI bot's attachments directory without exposing external original paths in the prompt manifest |
| FR-9 | Unit tests and Electron E2E tests verifying MCP tool execution (`add_rule`, `notify_user`, `respond_to_message`), active-origin prompt guidance injection, and policy enforcement |
| FR-10 | Unit test verifying unsatisfied direct bot-origin turns trigger bounded internal reminder continuation prompts on the same CLI conversation until `respond_to_message` satisfies the obligation |
| FR-11 | Unit tests verifying generated CLI `AGENTS.md` includes backend metadata, rules, and skills without Pi session file guidance, no `chat-history.jsonl` is created, and `bot_search_history` finds mirrored CLI messages |
| FR-12 | Unit tests verifying loopback MCP bridge bearer token scoping, 401 rejection for missing/wrong/cross-bot/revoked tokens, eligible tool filtering, policy blocking, and `scope: 'bot'` activity-log auditing |
| FR-13 | Unit tests verifying per-bot workspace MCP plugin isolation under the bot home with `0o600` permissions on POSIX, zero global MCP config modification, and cleanup on disposal and bot deletion |
| FR-14 | Unit tests verifying non-interactive full-access launch flags and Antigravity transcript parser capture of `call_mcp_tool` / `MCP_TOOL` calls and results, plus manual/live probe verification against installed Antigravity CLI |
| FR-15 | Unit test and Electron E2E test verifying direct user video prompt and parent Pi bot delegating a video attachment to an Antigravity CLI sub-bot with `respond_to_message` reply and follow-up conversation continuity |
| TR-1–TR-6 | Passing typecheck, desktop unit test suites, and Electron and Remote Web E2E test suites |
