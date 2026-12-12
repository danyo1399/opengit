---
status: implemented
tags: ["#git", "#worktrees", "#branches", "#checkout"]
created: 2026-12-13
updated: 2026-12-13
---

# Linked worktree branch checkout warning

## Context

In workflows using linked Git worktrees (for example, parallel feature worktrees alongside a primary checkout), each linked worktree is ordinarily created for and named after its dedicated branch. When the primary checkout has a branch such as `develop` checked out instead of `main`, attempting to open `main` from inside a linked worktree—such as by double-clicking `main` in the commit graph or branch list—cannot switch to the primary worktree because `main` is not checked out anywhere. Instead, Git checks `main` out in place inside the current linked worktree.

If this goes unnoticed, it can disrupt AI agents or edits running in that worktree on the wrong branch, and later deleting the linked worktree and its checked-out branch can remove or damage an unintended branch. Requiring explicit confirmation before checking out a mismatched branch inside a linked worktree prevents accidental in-place branch switches while preserving fast direct switching to matching branches and other worktrees.

## Goals

- Warn and require explicit user confirmation before checking out a branch in place inside a linked (non-primary) worktree when the target branch name does not match the linked worktree's name.
- Preserve direct, unprompted navigation when switching to a branch already checked out in another worktree or checking out a branch whose name matches the linked worktree.
- Surface running AI agent sessions or chats in the linked worktree inside the confirmation dialog so users see active work at risk.

## Non-goals

- Warning when checking out any branch in the primary (main) worktree.
- Changing how Git or the application resolves remote-only branches, detached-HEAD commit checkouts, or tag checkouts.
- Preventing a user from checking out a mismatched branch once they explicitly confirm the warning dialog.
- Automatically creating a new worktree or redirecting an un-checked-out branch to the primary worktree.

## Functional requirements

- **FR-1** — When checking out a local branch (or a remote-tracking branch with local branch creation enabled) inside a linked (non-primary) worktree, the system must display a destructive confirmation dialog before executing the checkout if the target local branch name does not match the linked worktree's name.
- **FR-2** — When the user cancels or dismisses the confirmation dialog, the system must abort the checkout without running a Git checkout command or modifying the linked worktree's `HEAD` or working tree.
- **FR-3** — When the user explicitly confirms the warning dialog, the system must proceed with checking out the target branch in the current linked worktree.
- **FR-4** — When evaluating whether a target branch name matches a linked worktree's name, the system must treat both exact equality and slash-to-dash folder normalization (replacing `/` and `\` runs with `-`) as matching and must not display the mismatch warning dialog.
- **FR-5** — The system must not display the mismatch warning dialog when checking out any branch in the primary (main) worktree.
- **FR-6** — When the target branch is already checked out in another worktree, the system must follow its existing other-worktree handling (switching directly to that worktree on graph/branch switch or offering to open that worktree) without showing the mismatch warning dialog.
- **FR-7** — The system must not display the mismatch warning dialog when checking out the branch that is already checked out in the current worktree, or when checking out a commit SHA or tag on a detached `HEAD`.
- **FR-8** — The mismatch confirmation dialog must clearly name the target branch and linked worktree, use danger styling with cancel focused by default, and warn that switching branches changes the worktree's checkout in place and could disrupt active work or affect the wrong branch if the worktree is deleted later.
- **FR-9** — When one or more AI agent terminal sessions or built-in agent chats are actively running inside the linked worktree, the mismatch confirmation dialog must include a danger notice indicating how many running agent sessions and/or chats could be disrupted.
- **FR-10** — Redoing an already-confirmed branch checkout through the undo/redo history must not prompt with the mismatch warning dialog a second time.

## Technical requirements

- **TR-1** — Branch-to-worktree name matching and checkout-time running-agent warning formatting must be implemented as pure functions with zero Node or DOM dependencies so they remain shared and unit-testable in isolation.
- **TR-2** — Linked-worktree detection during checkout must match the current checkout path canonically (separator- and trailing-slash-normalized) against known non-bare worktrees, falling back to the repository's linked-worktree metadata flag if the worktree list does not include the active checkout.
- **TR-3** — Counting running AI agent sessions and built-in agent chats for the warning dialog must tolerate partial or unavailable chat-service state without blocking or failing the checkout confirmation flow.
- **TR-4** — Pure name-matching and warning-formatting logic, checkout action branching (confirm, cancel, match, primary worktree, other worktree, detached `HEAD`, remote `createLocal`, and running-agent notice), and the interactive desktop workflow against a real Git repository with a linked worktree must be covered by automated unit and Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — All worktree inspection, confirmation checks, and branch checkouts must operate locally and offline with no network requests or external service dependencies.
- **C-2** — Checking out a mismatched branch in a linked worktree must never alter or remove another worktree's checked-out branch or working directory.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using existing repository dependencies without introducing new native dependencies.
- **C-4** — Worktree path comparisons must handle differing path separators and trailing slashes consistently across platforms.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests and Electron E2E test (checking out a non-matching branch in a linked worktree opens the confirmation dialog before running checkout) |
| FR-2 | Unit tests and Electron E2E test (cancelling the confirmation dialog leaves the linked worktree on its original branch without invoking checkout) |
| FR-3 | Unit tests and Electron E2E test (confirming the dialog checks out the target branch in the linked worktree) |
| FR-4 | Unit tests (exact and slash-to-dash normalized branch names match the worktree name) and Electron E2E test (checking out a slash-normalized matching branch proceeds with no dialog) |
| FR-5 | Unit tests (checking out a non-matching branch in the primary worktree proceeds without confirmation) |
| FR-6 | Unit tests and Electron E2E test (target branch checked out in another worktree opens or offers that worktree without the mismatch warning) |
| FR-7 | Unit tests (current branch is a no-op; detached-HEAD commit checkout shows no mismatch warning) |
| FR-8 | Unit tests (dialog options include danger flag, target branch and worktree names, and `Check out anyway` label) and Electron E2E test (dialog renders warning title and action buttons) |
| FR-9 | Unit tests (active agent terminal sessions and agent chats populate the danger warning notice in the confirmation dialog) |
| FR-10 | Code review check (redo entry passes the skip-warning option when re-applying a confirmed checkout) |
| TR-1 | Typecheck (`pnpm typecheck`) and unit tests verifying pure shared helpers free of Node/DOM APIs |
| TR-2 | Unit tests (canonical path matching against worktrees and fallback to linked-worktree metadata flag) |
| TR-3 | Unit tests (running-agent lookup tolerates missing or mocked chat-listing state) |
| TR-4 | Passing desktop unit suite and Electron worktree checkout E2E suite |
