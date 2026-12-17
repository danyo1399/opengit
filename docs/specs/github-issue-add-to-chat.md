---
status: implemented
tags: ["#github", "#issues", "#agent-chat", "#menu"]
created: 2026-12-17
updated: 2026-12-17
related: [docs/specs/issues-panel-deduplication.md, docs/specs/issues-panel-tooltip.md]
---

# GitHub issue Add to chat context menu option

## Context

In the left sidebar's Issues section, GitHub issue items currently expose agent-session actions (`Triage with agent…`, `Assign to agent…`) and issue actions (`Create a branch for this issue`, `Open in browser`, `Copy link`), whereas commits, branches, tags, worktrees, files, folders, diffs, and terminal selections also expose an `Add to chat` context menu action to attach context to the repository's built-in agent chat.

Users discussing or investigating a GitHub issue in the built-in agent chat currently have to copy and paste issue details manually. Adding an `Add to chat` context menu action on GitHub issue items lets users attach an issue directly to the active chat composer with one click and send its details to the agent.

## Goals

- Provide an `Add to chat` context menu option for GitHub issue items in the Issues panel (both in the default issue list and inside saved filter groups).
- Attach the selected GitHub issue as a deduplicated context chip in the repository's built-in agent chat, opening and focusing chat automatically.
- Deliver the attached GitHub issue's metadata, description, and comments to the agent when the message is sent, degrading gracefully to list-level metadata when full details cannot be fetched.
- Preserve existing issue context menu ordering constraints (including keeping `Assign to agent…` directly under `Triage with agent…`) and leave non-GitHub issue providers unaffected.

## Non-goals

- Adding `Add to chat` to non-GitHub issue providers (GitLab, Azure DevOps, Jira, Trello) or to Launchpad issue lists.
- Adding an issue browser or picker inside the agent chat's attachment dropup menu.
- Auto-sending a prompt or launching a separate coding-agent terminal session when `Add to chat` is chosen.

## Functional requirements

- **FR-1** — Right-clicking any GitHub issue item in the Issues panel (in either the default issue list or a saved filter group) must display an `Add to chat` menu item directly below `Assign to agent…`, preserving `Assign to agent…` directly below `Triage with agent…`.
- **FR-2** — Non-GitHub issue items in the Issues panel must not display the GitHub `Add to chat` menu item.
- **FR-3** — Selecting `Add to chat` on a GitHub issue item must open the repository's built-in agent chat panel (if closed), focus the chat composer, and attach an issue context chip displaying the issue number and title (e.g., `#44 <title>`) with a tooltip containing the issue reference, title, state, author, labels, assignees, and URL when available.
- **FR-4** — Attaching the same GitHub issue more than once to the same chat draft must deduplicate it so only one chip appears for that issue, while allowing multiple distinct issues to be attached together and allowing individual chips to be removed or cleared.
- **FR-5** — Sending a chat message with an attached GitHub issue must deliver a structured issue context block containing the issue's metadata, full description, and comments when GitHub details can be loaded, render the issue chip on the sent user message in the transcript, and mark the attachment as delivered so it is not re-sent on subsequent turns.
- **FR-6** — When full GitHub issue details cannot be loaded at send time (for example, offline or network/API failure), sending the chat message must still succeed by falling back to the list-level issue metadata captured when the issue was attached and noting that full description and comments could not be loaded.

## Technical requirements

- **TR-1** — Issue attachments must be represented as a first-class discriminated member of the shared chat context union (`kind: 'issue'`), with deterministic key normalization (case-insensitive repository slug plus issue number), concise label formatting, and tooltip detail formatting shared between renderer and main process.
- **TR-2** — Main-process attachment preparation must resolve full GitHub issue details through an injected repository-scoped issue reader, apply the standard inline context size cap (`24,000` characters per attachment) with a truncation hint, and never fail message delivery solely because the GitHub detail lookup fails.
- **TR-3** — Issue context key/label/detail formatting, action dispatch, deduplication, and main-process attachment preparation (both full-detail and fallback paths, plus truncation) must be covered by automated unit tests.
- **TR-4** — End-to-end desktop flows for right-clicking GitHub issue items (in both the default list and saved filter groups), opening chat with a deduplicated issue chip, and delivering full issue details (including body and comments) in a sent chat message must be covered by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Clicking `Add to chat` must attach the chip and open the chat panel immediately without blocking on a network request; full issue details are fetched only when the user sends the message.

### Technical constraints

- **C-2** — Must integrate with existing Electron IPC, Zustand repository state, and agent attachment pipelines across macOS, Linux, and Windows without adding new external dependencies or breaking existing persisted chat transcripts.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests and Electron E2E test verifying `Add to chat` appears below `Assign to agent…` for GitHub issues in both the default list and saved filter groups while `Assign to agent…` remains directly under `Triage with agent…` |
| FR-2 | Unit test verifying non-GitHub issue menus omit `Add to chat` |
| FR-3 | Unit tests and Electron E2E test verifying selecting `Add to chat` opens chat, focuses the composer, and displays the issue chip with its number, title, and metadata tooltip |
| FR-4 | Unit tests and Electron E2E test verifying repeated `Add to chat` on the same issue deduplicates the chip, distinct issues attach together, and removing a chip works |
| FR-5 | Unit tests and Electron E2E test verifying sent messages include the structured issue block with body and comments, render the issue chip on the sent transcript message, and clear unsent chips after delivery |
| FR-6 | Unit test verifying attachment preparation falls back to list-level metadata with a non-fatal note when GitHub issue detail lookup rejects or is unavailable |
| TR-1 | Typecheck and unit tests verifying key normalization, label, and detail formatting for the shared issue context model |
| TR-2 | Unit tests verifying injected issue lookup, `24,000`-character truncation with hint, and non-fatal error handling |
| TR-3 | Passing desktop unit test suite |
| TR-4 | Passing Electron E2E test suite covering GitHub issue `Add to chat` and existing issue-assign / agent-chat tests |
