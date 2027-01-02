---
status: implemented
tags: ["#app", "#agents", "#sqlite", "#migrations", "#terminal", "#profiles", "#preferences"]
created: 2026-12-25
updated: 2027-01-03
related: [docs/specs/cli-agent-event-persistence.md, docs/specs/app/sqlite-migrations.md]
---

# CLI agent conversation recording

## Context

`opengit.sqlite` records CLI agent lifecycle events in per-agent `cli_agent` event streams and projects live metadata into `cli_agents`, as defined in [cli-agent-event-persistence.md](docs/specs/cli-agent-event-persistence.md). However, the actual conversation — user prompts, intermediate and final assistant responses, reasoning/thinking blocks, tool calls, and tool results — was previously left solely inside each harness's private storage, while status hooks overwrote a single note file and truncated prompts and details for compact display.

This spec defines the conversation recording pipeline for CLI agents running in opengit terminals: lossless hook event spooling, per-harness transcript adapters with incremental tailing and hook-payload fallback, six conversation event types appended to each agent's `cli_agent` stream, the schema v2 `cli_agent_messages` projection, a paginated IPC read API for downstream GUI and bot-management consumers, and a privacy preference toggle.

## Goals

- Capture full, untruncated CLI agent conversations (user messages, intermediate and final assistant messages, thinking/reasoning when provided, tool calls with full input, tool results with full output/status/error, and turn completion markers) into each agent's `cli_agent` event stream in `opengit.sqlite`.
- Project conversation events atomically into `cli_agent_messages` (schema v2) and maintain list-level summary fields (`messageCount`, `lastMessageAt`) on `cli_agents`.
- Support native transcript adapters for all seven supported harnesses (`claude`, `codex`, `copilot`, `cursor`, `antigravity`, `pi`, `opencode`) with incremental tailing, lossless hook spooling, deduplication across restarts and resumed sessions, and graceful hook-payload fallback when transcripts are unavailable.
- Expose a typed IPC read API (`cliAgents.messages` and `cliAgents.readMessage`) for follow-up GUI and bot-management features.
- Provide a Preferences toggle (enabled by default) to stop recording new CLI agent conversations while preserving existing local rows.

## Non-goals

- Rendering a CLI-agent conversation GUI or session timeline view.
- Adding bot tools to inspect, start, resume, stop, message, or steer CLI agents.
- Full-text search across CLI-agent messages, automatic retention/pruning policies, or clear-history UI.
- Migrating built-in Agent Chat or Bot transcripts (this spec covers CLI agents only).
- Redacting or uploading conversation content to remote services.

## Functional requirements

- **FR-1** — Every recorded CLI agent conversation item must preserve full, untruncated text, thinking content, tool arguments, and tool outputs in both the `events` log and the `cli_agent_messages` projection. Conversation capture must never reuse truncated status summary strings.
- **FR-2** — Conversation capture must record user prompts, intermediate and final assistant messages, thinking/reasoning blocks (as `kind: 'thinking'` when exposed by the harness), tool calls with full inputs, tool results with full outputs/status/error, and turn completion markers (`done`, `failed`, `aborted`). System prompts, developer prompts, and harness housekeeping metadata must be excluded.
- **FR-3** — When a CLI agent session is launched with an initial task (`agent.task`), that task must be recorded once as an initial user message unless the session is resuming an existing harness session or the captured transcript already contains that initial user message (deduplicated).
- **FR-4** — Hook and plugin delivery for CLI agents running in opengit terminals must use an append-only event spool alongside the live status note so rapid back-to-back hook events (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SessionEnd`, etc.) are not lost by overwriting, while live status updates remain backward-compatible.
- **FR-5** — Per-harness transcript adapters must support all seven supported harnesses (`claude`, `codex`, `copilot`, `cursor`, `antigravity`, `pi`, `opencode`), translating native transcript or event-stream records into canonical timeline items with stable native deduplication keys.
- **FR-6** — Transcript synchronization must tail transcript files incrementally using per-agent watermarks and run on hook triggers, debounced filesystem watch updates while live, final sync on `SessionEnd` or terminal close, and startup catch-up on application launch.
- **FR-7** — Resuming a managed CLI agent must reuse the same agent record and `cli_agent_sync_state` row so new messages and turn completions append seamlessly to the existing timeline without creating a fresh empty-transcript session. Deduplication must prevent re-recording previously stored items or duplicating the initial task across repeated sync triggers, application restarts, same-record resumes (whether the harness appends to the same transcript path, switches to a new transcript path, or rewrites/truncates the file), and legacy multi-record sessions sharing a harness session or transcript file.
- **FR-8** — When a harness's transcript file is missing, unreported, unreadable, or unparseable, capture must fall back gracefully to lossless hook payloads without failing terminal operation, and must surface transcript read/parse failures in the activity log.
- **FR-9** — Recording of CLI agent conversations must be enabled by default and controlled by a per-profile Preferences toggle (**Agents › Record CLI agent conversations**). When disabled, new conversation events and `cli_agent_messages` rows must not be appended (while agent lifecycle/status events may continue), and existing stored messages must remain intact.
- **FR-10** — The main process must expose a typed IPC read API supporting cursor-paginated message listing (`cliAgents.messages(agentId, { afterId?, limit? })`) and single-message lookup (`cliAgents.readMessage(agentId, messageId)`), and `cli_agents` snapshots must include `messageCount` and `lastMessageAt`.
- **FR-11** — `cli_agent_messages` and `cli_agents` message summary counts must be fully rebuildable by replaying `cli_agent` streams from `events`.
- **FR-12** — When a harness's transcript parser semantics change, existing sessions for that harness must automatically perform a one-time re-read from byte 0 on the next sync (including startup catch-up, live watcher sync, explicit sync, and ended-session catch-up) to backfill missing conversation items without duplicating already-recorded messages, initial tasks, or turn-completion markers, and without resetting unrelated harnesses unnecessarily.
- **FR-13** — When a harness omits provider tool-call IDs from native transcript entries (such as Antigravity `PLANNER_RESPONSE.tool_calls`, which receive synthetic step-index IDs) while hook payloads carry provider call IDs, transcript and hook consumers must correlate the two streams deterministically (by explicit provider ID when present, or by normalized tool name, canonicalized arguments, and call order when transcript IDs are synthetic) so each underlying tool call produces at most one tool-call/result pair without duplicating rows or leaving hook-origin entries dangling. When `GENERIC` result steps omit `tool_call_id`, pairing must honor explicit `tool_name` (including unwrapped MCP tool calls) before falling back to step-order FIFO pairing.
- **FR-14** — Hook emission, main-process attribution, and renderer live-status updates must isolate terminals by expected harness identity across all seven supported harnesses (`claude`, `codex`, `cursor`, `antigravity`, `copilot`, `pi`, `opencode`) so a nested child process of a different coding-agent harness cannot contaminate the parent terminal's session record, transcript capture, or live UI state:
  - Terminals launched for a known harness must expose `OPENGIT_AGENT_HARNESS=<harnessId>` in the terminal environment; plain and custom terminals must leave `OPENGIT_AGENT_HARNESS` unset and must explicitly clear any inherited value from the parent process environment; CLI-backed bot launches must strip `OPENGIT_AGENT_HARNESS` alongside `OPENGIT_AGENT_HOOK`, `OPENGIT_AGENT_NOTE`, and `OPENGIT_AGENT_SPOOL`.
  - All global hook commands, per-session Claude settings hooks, the Pi status extension, and the OpenCode standalone plugin must verify `OPENGIT_AGENT_HARNESS` before writing status notes or spool entries: emitting normally when unset or matching, and skipping silently with exit code `0` (and preserving required Antigravity stdout JSON replies such as `{"decision":"allow"}` for `PreToolUse` and `{}` for other events) when set to a different harness, while keeping legacy hook detection and uninstall compatible.
  - Even when legacy pre-installed global hooks lack the shell-side marker check, the main-process hook ingestor must reject any hook note identifying a different known harness on an active known-harness record with zero mutations (leaving consumed event IDs, Antigravity PTY waiting state, harness identity, session ID, task, status, activity, ended state, event log, transcript sync, and lifecycle observers untouched) and suppress `agent:status` broadcasts for managed and bound-agent terminals.
  - Renderer live-status handlers (both attached repository tabs and unattached adopted tabs) must ignore mismatched known-harness status events early before state mutation, preventing overwrites of tab harness/session/status fields as well as stray saved-session syncs, auto-naming, or notifications.
  - Legitimate same-harness session ID updates, notes without a conflicting harness name, `custom`/`unknown` record upgrades on first known-harness note, plain-terminal manual discovery (which rejects subsequent different-harness notes once bound), within-harness Antigravity subagent identity handling (#265), and per-bot isolated hook relays (#291, #292) must remain preserved and cleanly composable.

### Per-harness coverage matrix

Coverage applies to sessions running inside opengit terminals with hooks/plugins enabled (or OpenCode launched from opengit with its standalone plugin).

| Harness | Primary source | User prompts | Intermediate + final assistant text | Thinking / reasoning | Tool calls (full input) | Tool results (full output/error) | Known coverage gaps / fallback |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `claude` | Native JSONL (`transcript_path`) | Full | Full | Full (`thinking` blocks) | Full | Full | Falls back to spooled hook payloads (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `StopFailure`) if transcript is unavailable; hook fallback lacks thinking and intermediate assistant messages. |
| `codex` | Native rollout JSONL (`transcript_path`) | Full | Full | Readable reasoning summary/text (`reasoning` items) | Full (`function_call` / `custom_tool_call` / `local_shell_call`) | Full (`*_output` items) | Encrypted-only reasoning blobs without plaintext summary are skipped. Falls back to spooled hook payloads if rollout file is unavailable. |
| `copilot` | Native event JSONL (`transcript_path`) | Full | Full | Full when `assistant.reasoning` / `reasoningText` is present | Full | Full | Hook-only fallback (`UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `ErrorOccurred`) when Copilot does not emit `transcript_path` or transcript file is absent; hook fallback lacks thinking and intermediate assistant text. |
| `cursor` | Native transcript JSONL (`transcript_path`) | Full | Full | Full when `thinking` / `reasoning` content blocks are present | Full | Full | Hook-only fallback (`beforeSubmitPrompt`, `postToolUse`, `stop`) when transcript is absent; Cursor hooks omit `preToolUse` (by design, to avoid answering tool permissions) and omit assistant response body on `stop`. |
| `antigravity` | Native JSONL (`transcript_full.jsonl` preferred over compact `transcript.jsonl` via `transcriptPath` or `artifactDirectoryPath`) | Full (step `USER_INPUT` with `<USER_REQUEST>` unwrapping + legacy role/parts) | Full (step `PLANNER_RESPONSE` `content` + legacy role/parts) | Full (step `PLANNER_RESPONSE` `thinking` + legacy thought parts) | Full (step `PLANNER_RESPONSE` `tool_calls` with explicit or synthetic step-index IDs + legacy calls) | Full (step `GENERIC` tool outputs paired by explicit ID, tool name, or step order with `exit_code` error status + legacy results) | Excludes `SYSTEM_MESSAGE` / `SYSTEM` housekeeping. Canonical transcript entries are authoritative when available; hook events (`PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) carry provider call IDs that must correlate with synthetic transcript step IDs rather than creating duplicate tool rows, and serve as fallback when transcript is unavailable (hook fallback omits thinking and final assistant text). |
| `pi` | Native session JSONL (`transcript_path` from `sessionManager.getSessionFile()`) | Full | Full | Full (`thinking` content blocks) | Full | Full | For ephemeral `--no-session` runs without a session file, falls back to spooled extension events (`before_agent_start`, `tool_execution_start`, `tool_execution_end`, `agent_end` messages, `agent_settled`). |
| `opencode` | Standalone plugin event stream (spooled via `OPENGIT_AGENT_SPOOL`) + optional transcript JSONL | Full | Full (`session.text.ended` + final `Stop`) | Full when `session.reasoning.ended` / `session.thinking.ended` events are emitted | Full | Full when tool completion/failure events are emitted | Limited to OpenCode sessions started from opengit (`--standalone`); externally started OpenCode instances share a background service outside opengit's terminal environment. |

## Technical requirements

- **TR-1** — Migration v2 (`OPENGIT_SCHEMA_VERSION = 2`) must be non-destructive, upgrading v1 `opengit.sqlite` databases in place by creating `cli_agent_messages` with `UNIQUE(agent_id, source_key)` and index `idx_cli_agent_messages_agent(agent_id, id)`, adding `message_count INTEGER NOT NULL DEFAULT 0` and `last_message_at INTEGER` to `cli_agents`, and creating operational watermark storage for incremental transcript tailing.
- **TR-2** — The `cli_agent` event taxonomy must add six event types appended via the existing single-writer `BEGIN IMMEDIATE` transaction and `events:batch` broadcast:
  - `agent_user_message`: `{ text, turnId, sourceKey }`
  - `agent_assistant_message`: `{ text, turnId, intermediate?, sourceKey }`
  - `agent_thinking`: `{ text, turnId, sourceKey }`
  - `agent_tool_call`: `{ toolName, toolCallId, input, turnId, sourceKey }`
  - `agent_tool_result`: `{ toolCallId, toolName?, output, isError, status, error?, turnId, sourceKey }`
  - `agent_turn_completed`: `{ turnId, status: 'done' | 'failed' | 'aborted', error? }`
- **TR-3** — Event insertion into `events`, row insertion into `cli_agent_messages`, and summary updates on `cli_agents` (`message_count`, `last_message_at`, `updated_at`, `last_seq`) must commit atomically in the same SQLite transaction. Tool calls and tool results must be projected as separate rows linked by `tool_call_id`.
- **TR-4** — The shared pure event folder and renderer `cliAgents` store must fold all six new event types deterministically, matching the SQLite projector's `messageCount`, `lastMessageAt`, `updatedAt`, and `lastSeq` without breaking `events:batch` watermark reconciliation.
- **TR-5** — Incremental transcript reads must seek from the stored byte offset rather than re-reading entire files on every trigger, safely handle partial trailing lines during live writes, reset cleanly if a file shrinks/rotates, and debounce live filesystem watch triggers while always flushing immediately on session end or terminal close.
- **TR-6** — Degraded database mode must preserve existing safety guarantees: `cliAgents.messages` returns an empty page, `cliAgents.readMessage` returns `null`, and passive capture triggers fail safely without breaking terminal operation.
- **TR-7** — Unit tests must cover all seven harness transcript fixtures (extraction, ordering, full untruncated large payloads, system/developer exclusion, dedupe keys), incremental multi-trigger sync, restart catch-up, resumed-session cross-agent dedupe, atomic projection and rebuild-from-events equivalence, event folder and store updates, initial `agent.task` recording and dedupe, Preferences toggle gating, paginated read API, v1 → v2 migration, lossless hook spooling, and missing/unparseable transcript fallback.
- **TR-8** — End-to-end tests against a real Electron app and Git repository must launch a CLI agent in a built-in terminal, execute a multi-step turn with thinking/intermediate text/tool call/tool result/final response, verify `events` and `cli_agent_messages` hold untruncated payloads, and verify persistence across app restart through the IPC read API.
- **TR-9** — Non-destructive, replay-safe migration v8 (`OPENGIT_SCHEMA_VERSION = 8`) must add a nullable integer `parser_version` column to `cli_agent_sync_state`. Each harness transcript adapter must declare a monotonic positive integer parser version that is bumped whenever its parsing semantics change for historical transcripts. On sync, if a persisted sync state's `parser_version` is missing or differs from the harness's current parser version, sync must reset the read watermark to byte 0 (clearing line count, active turn, and pending tool-call state), re-read from the start with the current adapter, deduplicate messages and turn-completion markers against persisted records, and persist the current `parser_version` alongside the updated watermark. When the transcript file is missing or fails to read/parse, existing recorded messages and the stored sync state must be preserved untouched.
- **TR-10** — Unit tests must cover the replay-safe v7 → v8 migration and `parser_version` round-trip, one-time backfill from EOF-watermarked pre-upgrade sync states (including ended sessions on startup catch-up and Antigravity step-format transcripts), repeated-sync no-op idempotency, simulated per-harness parser version bumps without resetting unrelated harnesses, turn-completion deduplication across reparses, missing/truncated/corrupt transcript preservation, and bot read/wait tools surfacing backfilled messages.
- **TR-11** — Cross-harness hook isolation must require zero SQLite schema migrations or IPC/API contract changes, validate harness identifiers before interpolating them into POSIX shell hook commands, use POSIX-grouped shell conditionals so unset hook variables still no-op when `OPENGIT_AGENT_HARNESS` matches, preserve direct argv passing in per-session Claude settings hooks for apostrophe/space path safety, and be verified by unit tests across all seven harnesses, env-clearing/stripping tests, main-process rejection + broadcast-suppression tests, renderer early-ignore tests, and an Electron E2E regression test covering both newly installed and legacy unguarded cross-harness hooks.

## Constraints

### Functional constraints

- **C-1** — All recorded CLI agent conversations must remain strictly local to the active profile's `opengit.sqlite` database; no network transmission, telemetry, or automatic redaction is performed.
- **C-2** — Disabling the recording toggle must never delete previously recorded rows or break live agent status reporting.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron using the existing SQLite driver abstraction with no new native dependencies.
- **C-4** — Hook commands installed in external harness configs must continue exiting `0` cleanly and silently outside opengit terminals (and returning valid JSON on stdout for Antigravity CLI hooks) so harness execution is never blocked.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests with multi-kilobyte/100 KB+ prompt, assistant, thinking, tool input, and tool output payloads confirming exact untruncated equality in `events` and `cli_agent_messages`, plus E2E verification |
| FR-2 | Adapter unit tests across all seven harnesses verifying user, intermediate/final assistant, thinking, tool call, tool result, and turn completion capture while excluding system/developer/metadata entries |
| FR-3 | Unit tests verifying initial `agent.task` records once on launch and is deduplicated when the transcript contains the same prompt or when resuming an existing session |
| FR-4 | Unit tests verifying lossless append-only hook spooling delivers rapid back-to-back hook events (`PreToolUse`, `PostToolUse`, `Stop`, etc.) in order while keeping live status intact |
| FR-5 | Per-harness fixture unit tests for `claude`, `codex`, `copilot`, `cursor`, `antigravity`, `pi`, and `opencode` |
| FR-6 | Unit tests covering incremental byte-offset tailing across repeated writes, partial-line safety, debounced live watch, final sync on close/SessionEnd, and startup catch-up |
| FR-7 | Unit tests covering repeated syncs, restart catch-up, same-record resume transcript continuity (growing, path-switched, and rewritten files without duplicate initial tasks/messages), and legacy cross-agent deduplication |
| FR-8 | Unit tests with missing and corrupt transcripts confirming graceful hook-payload fallback and activity error logging without throwing |
| FR-9 | Unit tests verifying default-enabled setting, disabled toggle suppressing new conversation events/rows while keeping existing rows and lifecycle events, and Preferences UI toggle |
| FR-10 | Unit tests and E2E test verifying `cliAgents.messages` pagination (`afterId`, `limit`, `hasMore`, `nextAfterId`), `cliAgents.readMessage`, and `messageCount`/`lastMessageAt` snapshot fields |
| FR-11 | Unit test wiping `cli_agent_messages` / `cli_agents` and rebuilding from `events`, asserting exact row-for-row and snapshot equivalence |
| FR-12 | Unit tests verifying one-time byte-0 reparse backfill on parser version mismatch across live, ended, startup catch-up, and bot read/wait paths with no duplicate messages/tasks/turn markers and no unrelated harness resets |
| FR-13 | Unit tests verifying synthetic Antigravity step-index tool-call ID detection, `GENERIC` tool-name and step-order pairing (including unwrapped MCP calls), and deterministic correlation with provider hook IDs without duplicate tool rows |
| FR-14 | Unit tests across all seven harnesses (hook marker checks, POSIX grouping, Antigravity JSON replies, inherited env clearing, bot env stripping, main-process zero-mutation rejection, broadcast suppression, custom/unknown upgrades, plain discovery, and renderer early-ignore) plus an Electron E2E incident-shape regression test |
| TR-1 | Unit test migrating a real v1 `opengit.sqlite` database to v2 and verifying new tables, columns, indexes, `UNIQUE(agent_id, source_key)`, and preserved v1 data |
| TR-2 | Unit tests verifying all six new event types commit through the single-writer transaction and broadcast via `events:batch` |
| TR-3 | Unit tests verifying atomic rollback when projection fails and separate `tool_call` / `tool_result` rows linked by `tool_call_id` |
| TR-4 | Unit tests verifying `applyCliAgentEvent` and `cliAgentsStore` fold all six event types identically to SQLite without breaking `events:batch` reconciliation |
| TR-5 | Unit tests verifying byte-offset seeking without full re-reads, partial trailing line buffering, file shrink reset, and immediate flush on session end |
| TR-6 | Unit test in degraded database mode verifying empty `messages` page, `null` `readMessage`, and non-throwing capture hooks |
| TR-7 | Passing desktop unit test suite |
| TR-8 | Passing Electron E2E test suite verifying full multi-step conversation recording and read-API persistence across app restart |
| TR-9 | Unit tests verifying replay-safe v7 → v8 `parser_version` migration, watermark reset on version mismatch, version persistence, and preservation of existing recordings on missing/corrupt transcripts |
| TR-10 | Passing desktop unit tests covering migration, reparse backfill, idempotency, version bumps, failure safety, and bot read/wait integration |
| TR-11 | Passing desktop unit tests and Electron E2E regression test covering cross-harness hook isolation with zero schema or IPC changes |
