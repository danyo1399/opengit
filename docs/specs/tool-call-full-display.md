---
status: implemented
tags: ["#agent-chat", "#bots", "#chat", "#tools", "#ux"]
created: 2026-12-22
updated: 2026-12-29
related: [docs/specs/bots/bots.md, docs/specs/agent-shell-tool.md, docs/specs/global-agents-indicator.md]
---

# Full tool call display

## Context

In built-in Agent Chat and Bots Chat, tool-call headers show a single-line summary truncated with an ellipsis when a command or argument list is too long to fit. Expanding a finished tool call previously showed only its output, leaving no way to read, select, or copy the complete command or arguments once the call ran (or even before it ran if a silent call produced no output). Standalone approval cards were also non-collapsible, and several tool summaries truncated or omitted arguments.

The same truncation issue appears in secondary surfaces that display tool calls: the Activity Log truncates long detail text to one line with no way to expand it, and the Global Running Agents popover caps live tool-call summaries at 60 characters without a hover tooltip.

## Goals

- Allow users to read, select, and copy the complete tool call text in Agent Chat and Bots Chat whenever they expand a tool call chip or standalone approval card, even when the call produced no output.
- Automatically show the full tool call text above approval buttons whenever a pending tool call's header summary overflows, contains line breaks, or omits fuller arguments.
- Surface truncated tool call previews in hover tooltips while suppressing redundant tooltips when the full text is already displayed inline.
- Preserve full formatted call text (within a bounded limit) for tools whose concise single-line summaries truncate or omit arguments.
- Make long detail text readable on hover and expandable on click in the Activity Log across all scopes (Application, Repository, and Bots), and retain fuller tool call details with hover tooltips in the Global Running Agents popover.

## Non-goals

- Removing single-line ellipsis truncation from collapsed tool-call rows, Activity Log rows, or Global Running Agents rows.
- Increasing the 4,000-character retention limit for tool output or introducing unbounded storage for arbitrarily large tool inputs.
- Modifying CLI-agent terminal output rendering or introducing new storage layers or database migrations.
- Adding copy-to-clipboard buttons inside tool call headers (users can select and copy directly from the expanded selectable block).

## Functional requirements

- **FR-1** — Expanding any tool call chip in Agent Chat or Bots Chat must display the full tool call text in a selectable, scrollable block even when the tool produced no output. When both the tool call text and output are present, each must appear in its own clearly labelled, visually separated section (`Command` for shell and git commands, `Input` for all other tools, and `Output` for results).
- **FR-2** — While a tool call is waiting for user approval (whether attached to an active tool item or shown as a standalone approval card), the full tool call text must automatically be displayed above the approval controls whenever the header summary overflows its available width, contains line breaks, or omits or truncates fuller tool arguments.
- **FR-3** — Standalone approval cards must be collapsible and expandable (both while pending and after being answered) so users can inspect and select the full tool call text at any time.
- **FR-4** — Hovering over a collapsed tool call summary whose full call text is truncated, multi-line, or otherwise hidden must show a bounded tooltip preview (up to 600 characters, with an ellipsis when trimmed). The tooltip must be suppressed when the full call text is already displayed inline.
- **FR-5** — Tools whose concise single-line summary truncates or omits arguments (specifically `add_rule`, `update_rule`, `message_bot`, `comment_on_issue`, `create_issue`, `git_commit`, `create_bot`, and unknown or custom JSON tools exceeding 200 characters) must preserve their full formatted call text (bounded to 4,000 characters with a trailing truncation marker showing the omitted character count) for expanded and approval display while leaving existing concise single-line summaries unchanged.
- **FR-6** — In the Activity Log (across Application, Repository, and Bots scopes), any row with detail text must show a bounded hover tooltip on the detail column and must expand on click to reveal the full selectable, wrapped detail text alongside any error detail.
- **FR-7** — In the Global Running Agents popover, active tool call and pending-approval details must retain up to 400 characters from the first non-empty line and expose the full detail in a hover tooltip while preserving the compact two-line row layout.

## Technical requirements

- **TR-1** — Persisted transcript items must remain backward compatible without a schema migration: full tool call input is an optional field alongside the existing summary, omitted when the summary already contains the complete call text, and falling back to the summary when absent on older persisted transcripts.
- **TR-2** — Agent Chat and Bots Chat must share the same transcript rendering primitives for tool call chips, standalone approval cards, overflow detection, and tooltip suppression rather than duplicating display logic.
- **TR-3** — Tool call input retention must be capped at 4,000 characters (matching tool output), and tooltip previews must be capped at 600 characters using a consistent ellipsis marker; layout styles must clip long call and output blocks cleanly inside their containers without widening surrounding columns.
- **TR-4** — Unit tests must cover full tool input formatting, truncation caps, custom-summary preservation, transcript event reduction, and running-agent detail retention; Electron E2E tests must verify pending-approval auto-expansion, collapsed hover tooltips, expanded call and output display (including silent calls with empty output) in Agent Chat, and expanded bot tool calls plus expandable Activity Log details in Bots Chat and Activity Log.

## Constraints

### Functional constraints

- **C-1** — Tool call inspection, expansion, tooltip previews, and Activity Log detail views must work entirely offline and locally on the user's machine.
- **C-2** — Existing concise single-line summaries in transcripts, approvals, and activity log entries must remain unchanged so existing workflows and audit trails stay readable.

### Technical constraints

- **C-3** — Must run within the existing Electron and React renderer architecture across macOS, Linux, and Windows with no new dependencies or database migrations.
- **C-4** — Existing approval controls and tool header interactions must preserve accessible button semantics so automated and keyboard navigation continues to work unchanged.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E tests in Agent Chat and Bots Chat verifying expanding a tool call shows the full selectable call text both alongside output and when output is empty, with labelled sections |
| FR-2 | Electron E2E test in Agent Chat verifying a long pending-approval command automatically renders its complete text above the approval controls before expanding |
| FR-3 | Unit review and renderer check verifying standalone approval cards toggle open and closed while pending and after answering to reveal the full call text |
| FR-4 | Electron E2E test in Agent Chat verifying hovering a collapsed truncated summary displays a tooltip preview containing the call text, while suppressing it when expanded or shown inline |
| FR-5 | Unit tests verifying `add_rule`, `update_rule`, `message_bot`, `comment_on_issue`, `create_issue`, `git_commit`, `create_bot`, and long unknown JSON inputs retain full text up to 4,000 characters while preserving concise summaries and avoiding raw JSON for custom-summarized tools |
| FR-6 | Electron E2E test verifying clicking a bot shell entry in Activity Log › Bots expands a selectable, wrapped full detail block, and existing Activity Log error expansion remains working |
| FR-7 | Unit test verifying running-agent detail extraction retains up to 400 characters for tool start and approval events, plus tooltip exposure in the popover |
| TR-1 | Unit tests verifying optional input omission when redundant, preservation on tool start and approval events, and fallback to summary when absent |
| TR-2 | Code structure check confirming Agent Chat and Bots Chat both render tool and approval items via the shared transcript primitives |
| TR-3 | Unit tests for the 4,000-character input cap and 600-character tooltip cap, plus Electron E2E layout verification |
| TR-4 | Passing workspace typecheck, desktop unit test suite, and Electron E2E tests covering Agent Chat, Bots Chat, and Activity Log |
