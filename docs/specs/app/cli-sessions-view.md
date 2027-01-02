---
status: implemented
tags: ["#app", "#agents", "#sqlite", "#migrations", "#terminal", "#profiles"]
created: 2026-12-26
updated: 2027-01-03
related: [docs/specs/cli-agent-event-persistence.md, docs/specs/app/cli-agent-conversations.md, docs/specs/app/sqlite-migrations.md]
---

# Global CLI Sessions view, launch configuration snapshots, and transcript detail

## Context

`opengit.sqlite` records CLI agent lifecycle events in `cli_agents` ([cli-agent-event-persistence.md](docs/specs/cli-agent-event-persistence.md)) and full untruncated conversations in `cli_agent_messages` ([cli-agent-conversations.md](docs/specs/app/cli-agent-conversations.md)), but previously no UI consumed these recorded sessions. Users could only see active or paused sessions for the current repository in the Agents panel or active runs in the Running Agents popover, with no profile-wide history, no captured launch configuration snapshot, no projected exit metadata, and no transcript viewer.

This spec defines the profile-wide **CLI Sessions** view, frozen secret-redacted launch configuration snapshots and exit metadata projection (`opengit.sqlite` schema v7), extended list filtering and backward/tail transcript pagination, and the read-only session detail and transcript inspector.

## Goals

- Provide a top-level **CLI Sessions** view listing all recorded CLI agent sessions for the active profile across repositories and worktrees, sorted by most recent activity, with live updates and rich filtering/search.
- Capture a frozen, secret-redacted launch configuration snapshot at agent creation time and project launch configuration and exit metadata (`exitCode`, `exitReason`) into `cli_agents` via a non-destructive v6 → v7 migration with deterministic rebuild-from-events support.
- Provide a read-only session detail view displaying lifecycle summary, frozen launch configuration (with a clear fallback for historical sessions recorded before config capture), and a full untruncated transcript timeline with collapsible thinking blocks, paired tool calls/results, turn markers, copy actions, backward pagination, and live updates.
- Expose entry points from the application menu, the Agents left panel, and the Running Agents popover (including deep-linking directly to a recorded session by its identifier).

## Non-goals

- Resuming, stopping, messaging, renaming, deleting, or clearing CLI sessions from the CLI Sessions view.
- Full-text search across conversation message bodies.
- Editing recorded launch configurations or backfilling historical configurations that were never captured.
- Cross-profile or remote viewing of CLI sessions.
- Introducing retention or pruning policies for `cli_agents` or `cli_agent_messages`.

## Functional requirements

- **FR-1** — The application must provide a dedicated top-level **CLI Sessions** tab opened from the application View menu (alongside Activity log and Background jobs), the in-window application menu, the Agents left-panel view, and the Running Agents popover.
- **FR-2** — When a live CLI agent session in the Agents panel or Running Agents popover has a persisted session identifier, users must be able to open the **CLI Sessions** view directly selected on that session.
- **FR-3** — The session list must show all recorded CLI agent sessions for the active profile across repositories and worktrees, ordered by most recent activity (`lastMessageAt`, falling back to `updatedAt`, then `createdAt`), and update live as lifecycle and conversation events commit.
- **FR-4** — Each session list row must summarize the session title (session name or task preview), agent/harness display name and icon, lifecycle badge (`working`, `idle`, or `ended` with non-zero exit indication when exited non-zero), repository/worktree and branch context, activity preview, recorded message count, and relative last-activity time.
- **FR-5** — Users must be able to filter and search the session list by repository, worktree/checkout, harness/agent, lifecycle status (`all`, `working`, `idle`, `ended`), date range (over last activity or creation time), and case-insensitive text query matching session name, task, branch, repository path/name, worktree/working directory, harness identifier/display name, and harness session identifier.
- **FR-6** — When launching a CLI agent through a managed terminal session, the application must capture a frozen launch configuration snapshot recording harness identifier, agent display name, custom command and arguments (without duplicating task text), actual launch command line, model override or default-model indicator, optional reasoning effort/variant (normalized without duplicating `#variant` across model and reasoning fields for OpenCode, while non-destructively parsing and displaying any already-persisted `#variant` model strings cleanly in the detail view and formatted configuration text), allow-all-tools setting, setup commands, trusted workspace paths, initial attachments (name and path metadata), initial task, session name, harness session identifier, resumed-session flag, and hook/plugin integration kind and settings status. When an ended session is resumed, the existing session record must be reopened in place (no duplicate session row) and its launch configuration snapshot must be updated via `agent_resumed` to reflect the resumed launch (`resumed: true`, latest redacted launch command, permissions, trust paths, hooks, and origin) while preserving prior launch details not re-specified on resume (such as original model, reasoning effort/variant, setup commands, and attachments).
- **FR-7** — Credential-looking values (URL userinfo, authorization headers, secret environment assignments, secret CLI flags, and known provider token shapes) must be redacted before persisting the launch configuration snapshot and whenever displaying or copying formatted configuration text.
- **FR-8** — Historical sessions created before launch configuration capture (or discovered without launch metadata) must remain listed and viewable, displaying an explicit `"Configuration not recorded"` notice instead of substituting current Preferences values.
- **FR-9** — Selecting a session must display a read-only detail view containing: (a) a lifecycle header with session title, task, harness, status badge, repository/worktree/branch/working directory, created/updated/ended timestamps, duration, message count, last message time, exit code/reason when ended, and an optional navigation action to open the repository or worktree; (b) the frozen launch configuration section (including any creation-time session name) with copy actions; and (c) the full untruncated transcript timeline.
- **FR-10** — The transcript timeline must group messages chronologically into turns with turn headers and timestamps, render full untruncated user prompts, collapsible thinking/reasoning blocks (collapsed by default with preview and length metadata), intermediate and final assistant responses, tool calls paired with their matching tool results by tool call identifier (preserving unpaired calls and orphan results), and turn completion markers (`done`, `failed`, `aborted` with error text).
- **FR-11** — The detail view must load recent transcript messages lazily, provide a control to load older pages when earlier messages exist without losing newer messages, append new messages and turn completion markers live while the selected session runs without reloading the full transcript, and provide copy actions for individual messages/blocks, configuration, launch command, and full transcript.
- **FR-12** — Sessions without recorded transcript messages (such as when conversation recording is disabled in Preferences or for older sessions) must remain viewable with their lifecycle and configuration details alongside a clear empty-transcript notice; existing recording behavior and Preferences controls must remain unchanged.
- **FR-13** — When `opengit.sqlite` is in degraded mode, the CLI Sessions view must display a degraded-database banner and empty state without crashing.

## Technical requirements

- **TR-1** — Schema migration v7 (`OPENGIT_SCHEMA_VERSION = 7`) must non-destructively upgrade v6 `opengit.sqlite` databases in place by adding nullable `config_json`, `exit_code`, and `exit_reason` columns to `cli_agents` along with harness and activity ordering indexes, leaving existing rows with `NULL` values.
- **TR-2** — `agent_created` events may include the redacted launch configuration snapshot, `agent_resumed` events must clear `ended_at`/`exit_code`/`exit_reason` and update lifecycle/activity/config metadata on the reopened row, and `agent_exited` events must project `exitCode` and `reason` into `exit_code` / `exitCode` and `exit_reason` / `exitReason`. Both the transactional projector and pure shared event folder must fold these events identically, and rebuilding projections from `events` must converge deterministically to the identical state, keeping legacy rows' `config` as `null` until resumed.
- **TR-3** — The session list and snapshot IPC read APIs must accept repository, worktree, harness, lifecycle status, date range, and text search filters while preserving existing `repoPath`, `status`, and `liveOnly` filtering semantics.
- **TR-4** — The message pagination IPC read API must support backward and tail-first pagination (`beforeId`, `order: 'asc' | 'desc'`, `nextBeforeId`) and return turn completion markers for the session while preserving existing forward `afterId` pagination semantics for all existing callers.
- **TR-5** — Live updates for the selected session must fold committed event batches directly into renderer detail state (deduplicating by event sequence and source key) without issuing full transcript reloads or polling timers, and transcript rendering must isolate row/turn updates with memoization so long transcripts remain responsive.
- **TR-6** — Unit and component tests must verify v6 → v7 migration, projection and rebuild-from-events equivalence, launch config capture and secret redaction for known and custom agents, list filter/search parity, backward/tail and forward message pagination, config formatting and missing-config fallback, turn grouping and tool call/result pairing, renderer store live appends and degraded handling, and rendered UI states.
- **TR-7** — End-to-end tests against a real Electron app and Git repository must verify launching a fully configured CLI agent in a worktree, inspecting frozen redacted config and live untruncated transcript updates via the CLI Sessions view opened from the application menu, verifying final ended/exit metadata, restarting and resuming a paused/ended session onto the same single CLI Sessions row with continuous transcript history, verifying legacy sessions without config display `"Configuration not recorded"`, verifying filters/search and restart persistence, and verifying degraded-database banner handling.

## Constraints

### Functional constraints

- **C-1** — All session records, launch configuration snapshots, and transcripts must remain strictly local to the active opengit profile; no network access or cross-profile sharing is performed.
- **C-2** — The v1 CLI Sessions view must be strictly read-only with respect to session data (no delete, prune, edit, rename, or resume mutations).

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron using the existing SQLite driver and forward-only migration framework without introducing new native dependencies.
- **C-4** — Must preserve backward compatibility for existing `opengit.sqlite` v6 databases, existing `events:batch` watermark reconciliation, and existing forward `cliAgents.messages` callers.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test opening CLI Sessions from the View menu and component/unit checks for view rendering |
| FR-2 | Deep-link state wiring verified by unit tests and navigation entry points in Agents panel and Running Agents popover |
| FR-3 | Unit tests verifying activity-descending order and live event folding, plus E2E live session updates |
| FR-4 | Renderer component tests and E2E test verifying row title, icon, status/exit badge, repo/worktree/branch, preview, message count, and timestamps |
| FR-5 | Unit tests covering every filter and search criterion in SQLite and client selectors, plus E2E harness filter and text search verification |
| FR-6 | Unit tests covering known agents, custom agent command/args, model override/default, allowAllTools, setup commands, trustPaths, attachments, hooks/settings, and resumed launches, plus E2E verification |
| FR-7 | Unit tests and E2E test confirming URL credentials, auth headers, secret env/flag values, and provider tokens are replaced with `[redacted]` while preserving non-secret flags |
| FR-8 | Unit tests, component tests, and E2E test seeding a legacy session with `config_json = NULL` and verifying `"Configuration not recorded"` and viewable messages |
| FR-9 | Component tests and E2E test verifying lifecycle header, exit metadata, frozen config section, and transcript section |
| FR-10 | Unit tests, component tests, and E2E test verifying turn grouping, collapsed thinking blocks, untruncated text, paired tool call/result payloads, and turn completion markers |
| FR-11 | Unit tests, component tests, and E2E test verifying tail-first load, load-older pagination, live append without reload, and copy actions |
| FR-12 | Component tests verifying empty-transcript notice alongside preserved lifecycle/config info and existing recording-toggle tests remaining green |
| FR-13 | Component test and Electron E2E test with a future-version `opengit.sqlite` verifying the degraded-database banner and empty state without crashing |
| TR-1 | Unit test migrating a real v6 `opengit.sqlite` database to v7 and inspecting new columns, indexes, and preserved legacy rows |
| TR-2 | Unit tests verifying `agent_created` / `agent_resumed` / `agent_exited` SQLite projection, pure folder parity, and deterministic rebuild-from-events equivalence |
| TR-3 | Unit tests verifying all new list/snapshot filters alongside preserved `repoPath`, `status`, and `liveOnly` behavior |
| TR-4 | Unit tests verifying `beforeId`, `order`, `nextBeforeId`, and `turnCompletions` alongside preserved forward `afterId` pagination |
| TR-5 | Unit tests verifying zero extra message fetches on live event batch arrival, sourceKey/seq deduplication, and memoized UI components |
| TR-6 | Passing desktop unit and component test suites |
| TR-7 | Passing Electron E2E test suite against a real Git repository |
