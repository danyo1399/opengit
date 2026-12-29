---
status: implemented
tags: ["#agent-chat", "#worktrees", "#branches", "#ux"]
created: 2026-12-19
updated: 2026-12-29
related: [docs/specs/agent-chat-folder-cwd.md, docs/specs/default-branch-override.md, docs/specs/linked-worktree-checkout-warning.md, docs/specs/agent-chat-reasoning-effort.md]
---

# Agent chat checkout visibility and session preservation on worktree removal

## Context

Built-in Agent Chat sessions are owned by a repository checkout (`checkoutPath`), while each session executes in an explicit working directory (`cwd` — either the owning checkout root or a validated subfolder within it; see `docs/specs/agent-chat-folder-cwd.md`). Session records, transcripts, broadcasts, and running indicators are associated with the owning checkout, and the chat panel operates on whichever checkout is currently open. When working with linked worktrees, two problems compound:

1. The chat header previously showed only a static "Agent chat" label, making it easy to overlook whether a chat was running in a linked worktree or the main checkout—especially when starting an analysis or design conversation intended for the repository's default branch.
2. Linked worktrees are frequently ephemeral (created for a feature branch and removed once merged). Removing a worktree previously deleted all saved Agent Chat sessions scoped to that worktree, permanently destroying discussions that still hold value.

This spec defines checkout scoping visibility in the chat header, an explicit action to start or fork a session in the default-branch checkout, and preservation of worktree chat sessions as archived, detached transcripts under the main checkout when a worktree is removed.

## Goals

- Make the active checkout's branch and checkout kind (`main checkout` vs `worktree`), along with its full path on hover, immediately visible in the Agent Chat header.
- Provide an explicit, user-triggered action to start a new chat or fork the current chat into the checkout holding the repository's default branch, honoring `opengit.defaultBranch` and existing default-branch resolution.
- Preserve saved chat sessions when a linked worktree is removed by relocating them under the main checkout's session storage as archived, detached, read-only transcripts that record their original branch and can be forked into any live checkout.
- Keep the existing warning when removing a worktree that has running chat sessions, and fall back to deletion when no valid main checkout can be resolved.

## Non-goals

- Implicitly retargeting a chat session to the main checkout or default branch while the user is viewing a linked worktree.
- Automatically checking out or switching branches in any worktree when the default branch is not currently checked out anywhere.
- Resuming or sending new messages directly inside a detached session whose original worktree was removed.
- Preserving uncommitted empty draft chats that have no user messages when a worktree is removed.

## Functional requirements

- **FR-1** — Every live Agent Chat session must continue to run in its owning checkout (and chosen folder working directory when folder-scoped); the system must never silently change a session's working checkout without an explicit user action.
- **FR-2** — The Agent Chat header must display a checkout context chip showing the active checkout's branch (or detached HEAD short SHA) together with a `main checkout` vs `worktree` indicator (and the relative folder path when the session or draft is folder-scoped), and must expose the full path in its tooltip.
- **FR-3** — The Agent Chat header must provide an explicit action to start a new session (when no committed session is open) or fork the open session (when a committed session is open and not busy) into the checkout where the repository's default branch is checked out, resolving the default branch via existing default-branch resolution including `opengit.defaultBranch` overrides.
- **FR-4** — When the resolved default branch is already checked out in the active checkout, the explicit default-branch action must not be shown redundantly for live sessions; when the resolved default branch is not checked out in any live worktree while viewing a linked worktree, the action must remain disabled with an explanatory tooltip rather than switching any checkout's branch.
- **FR-5** — When a linked worktree is removed (through worktree removal, remove-and-delete-branch, merged branch cleanup, or the Agents panel), any committed chat sessions owned by or executing under that worktree must be stopped and relocated to the main checkout's session list marked as archived and detached instead of deleted, updating both checkout ownership and execution directory to the main checkout while recording the removed worktree's original execution path, original owning checkout and relative folder (when folder-scoped), worktree name, and checked-out branch in detached origin metadata.
- **FR-6** — When no valid main checkout directory distinct from the removed path can be resolved during removal cleanup, the system must fall back to deleting the sessions and their persisted files rather than orphaning them.
- **FR-7** — Relocated archived/detached sessions must appear under the main checkout's archived sessions with a detached indicator and their original branch metadata (and original folder when folder-scoped), must remain searchable by title, model, original branch, original folder, or original worktree name, and must keep their full transcript readable.
- **FR-8** — A detached session must not be resumable or accept new prompts, model changes, or unarchiving; opening a detached session must present a clear read-only notice showing its original branch and path together with an action to fork it into a live checkout (and a one-click fork to the default-branch checkout when available). Because reasoning effort is a profile-level setting, the reasoning effort selector must remain disabled while viewing a detached session.
- **FR-9** — Forking a detached session into a live checkout must create a new live, non-archived, non-detached session rooted in the chosen live checkout with the full conversation history intact, leaving the original detached session untouched.
- **FR-10** — Removing a worktree that has running chat sessions must continue to surface the existing running-agents warning before removal proceeds.

## Technical requirements

- **TR-1** — Session ownership (`checkoutPath`, optional and defaulting to `cwd` for legacy records) must remain distinct from execution directory (`cwd`), and detached origin metadata (`cwd`, optional `checkoutPath`, optional `folder`, optional `branch`, optional `worktreeName`, and `detachedAt`) must be part of the shared session summary, session detail, and persisted session index schema; existing persisted session indexes without `checkoutPath` or detached metadata must continue to load without migration.
- **TR-2** — Opening a detached session must serve its persisted transcript and metadata directly without spawning a live backend session against the vanished path, and backend write/resume operations (`prompt`, `setModel`, and unarchiving) must reject detached sessions explicitly. Per-session `setReasoningEffort` has been retired in favor of profile-level Agent chat reasoning effort (see `docs/specs/agent-chat-reasoning-effort.md`).
- **TR-3** — Worktree removal cleanup must account for both `checkoutPath` and `cwd`, accept optional main-checkout and original-branch metadata from callers (because the worktree directory may already be deleted from disk when cleanup runs), and fall back to main-process repository/worktree resolution when callers omit it; relocation must update both `checkoutPath` and `cwd` to the main checkout, preserve original folder metadata in detached origin, and preserve transcript and backend history files on disk so subsequent forks retain full LLM conversation history.
- **TR-4** — Default-branch checkout resolution must reuse the shared default-branch resolution logic (honoring `opengit.defaultBranch`, Gitflow, remote `HEAD`, and `main`/`master` fallbacks) and match only live non-bare, non-prunable worktrees holding the resolved local branch.
- **TR-5** — Shared checkout formatting, default-branch checkout resolution, and detached session filtering must be covered by unit tests; main-process relocation, fallback deletion, detached session read-only guards, persistence across reload, and forking from a detached session must be covered by unit tests; and header display, explicit default-branch start/fork (including `opengit.defaultBranch`), worktree removal preservation, running-session warning, and forking a preserved detached session must be verified by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Checkout visibility, default-branch checkout resolution, and worktree session preservation must work completely offline without network access.
- **C-2** — All session metadata, transcripts, and history files must remain local to the user's machine under the active profile's storage directory.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using existing repository/Git and Agent Chat IPC contracts without introducing native dependencies.
- **C-4** — Must remain backwards-compatible with existing persisted `index.json` records and existing callers of `deleteForCwd(cwd)` that pass no options.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests and Electron E2E test (creating/sending messages in a worktree always runs in that worktree unless the user clicks the explicit action) |
| FR-2 | Unit tests (checkout context formatting) and Electron E2E test (chat header chip displays branch, `main checkout` vs `worktree`, and full path tooltip) |
| FR-3 | Unit tests (default-branch checkout resolution with and without `opengit.defaultBranch`) and Electron E2E test (explicit action starts or forks into the default-branch checkout, honoring `opengit.defaultBranch`) |
| FR-4 | Unit tests (already-on-default and unchecked-out default branch states) |
| FR-5 | Unit tests (relocation under main checkout with original branch/path metadata and `chat:sessions` broadcast) and Electron E2E test (removing a worktree preserves sessions as archived/detached under main checkout) |
| FR-6 | Unit tests (`deleteForCwd` deletes records and files when main checkout cannot be resolved or points inside the removed directory) |
| FR-7 | Unit tests (detached filtering and metadata serialization) and Electron E2E test (archived/detached session visible under main checkout with original branch and readable transcript) |
| FR-8 | Unit tests (detached session rejects prompt/model/unarchive and opens read-only without starting a backend session) and Electron E2E test (detached view hides composer, keeps the reasoning selector disabled, and offers fork action) |
| FR-9 | Unit tests (forking a detached session produces a live session in a target directory with full history) and Electron E2E test (forking preserved detached session to a live checkout) |
| FR-10 | Existing worktree removal warning unit tests and Electron E2E test (removing a worktree with a running chat session displays the warning) |
| TR-1 | Workspace typecheck and persistence reload unit test verifying backwards compatibility with existing index records |
| TR-2 | Unit test verifying `open` on a detached session does not invoke `createChatSession` and write APIs reject it |
| TR-3 | Unit tests verifying caller-supplied options, main-process resolver fallback, and preserved transcript/history files on disk |
| TR-4 | Unit tests covering `opengit.defaultBranch`, stale overrides, remote-only overrides, and multi-worktree resolution |
| TR-5 | Passing workspace typecheck, desktop unit suite, and Electron E2E suite |
