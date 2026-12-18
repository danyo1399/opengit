---
status: implemented
tags: ["#tools", "#branches", "#cleanup", "#patch-id", "#git", "#worktrees"]
created: 2026-12-13
updated: 2026-12-19
related: [docs/specs/default-branch-override.md, docs/specs/linked-worktree-checkout-warning.md]
---

# Merged branch cleanup

## Context

Over time, repositories accumulate stale local and remote-tracking branches whose changes have already landed in a main or integration branch. Standard `git branch --merged` only checks commit ancestry, so it misses branches whose commits were rebased, cherry-picked, or squash-merged into the target branch because the resulting commit hashes differ.

The merged branch cleanup utility lets a user pick a target branch, scans all local and remote-tracking branches to identify those whose commits are completely included in the target (whether by direct ancestry, an identical-tree merge tip against the merge base, per-commit patch IDs, or squash-merge combined diff patch IDs), displays the candidates in a reviewable table, and deletes only the branches the user explicitly selects and confirms.

## Goals

- Provide a target-first workflow where the user chooses the target branch before scanning candidates.
- Identify merged branches across both local (`refs/heads/*`) and remote-tracking (`refs/remotes/*`) refs.
- Detect branches whose commits landed via direct merge/fast-forward, pull-merge or back-merge producing an identical tree to the merge base, rebase/cherry-pick (per-commit patch ID), or squash merge (combined diff patch ID).
- Present matched branches in a sortable, filterable table with clear match rationale and safe defaults.
- Delete only the branches explicitly selected and confirmed by the user, with clear warnings for irreversible remote deletions and linked-worktree removals, plus Undo support for local branch refs.

## Non-goals

- Automatic or scheduled background deletion of branches without explicit user selection and confirmation.
- Automatic network `fetch` when opening the cleanup view (fetching remains an explicit user action via **Fetch & prune**).
- Querying GitHub, GitLab, Azure DevOps, or Bitbucket APIs to infer pull-request merge state beyond what is present in local Git refs and objects.
- Automatically switching `HEAD` in the current checkout, removing the primary (main) worktree, or force-removing dirty or locked linked worktrees during batch deletion.
- Supporting local undo of remote branch deletions on the remote server.
- Restoring removed linked worktree directories or Git worktree registrations on Undo.

## Functional requirements

- **FR-1** — When opened without a pre-selected target branch, the utility must prompt the user to choose a target branch (local or remote) before scanning; when opened from a specific branch's context menu, it must pre-select that branch as the target and start scanning immediately.
- **FR-2** — The scan must exclude the chosen target branch itself from the returned list of deletable candidates.
- **FR-3** — The scan must inspect all local branches (`refs/heads/*`) and remote-tracking branches (`refs/remotes/*`, excluding `refs/remotes/*/HEAD` symbolic pointers).
- **FR-4** — The scan must classify any candidate branch whose tip commit is an ancestor of (or at the same commit as) the target branch as `ancestor`.
- **FR-5** — For a candidate branch with non-merge commits not directly reachable from the target, the scan must classify it as `patch-id` when every non-merge commit unique to the branch has a non-empty stable patch ID matching a non-empty stable patch ID of a non-merge commit unique to the target branch.
- **FR-6** — For a multi-commit candidate branch that does not match per-commit patch IDs, the scan must classify it as `squash` when the combined diff from its merge-base with the target to its tip has a non-empty stable patch ID matching a non-merge commit unique to the target branch.
- **FR-7** — The scan must exclude any branch not matched by direct ancestry, identical-tree merge tip, per-commit patch IDs, or squash combined diff — including partially cherry-picked branches, linear branches with unmatched empty commits, merge-tip branches whose tree differs from their merge base (unless matched by patch ID or squash), branches with differing binary changes, and orphan branches with no common ancestor with the target.
- **FR-8** — Matched branches must be displayed in a table showing branch name, location (local or remote name), match kind (`Merged`, `Patch ID`, or `Squashed`) with an explanatory tooltip, tip commit SHA/summary/author, and last updated timestamp, with column sorting and filtering by scope (`All`, `Local`, `Remote`) and multi-word text query.
- **FR-9** — No candidate rows must be selected by default after scanning, and the delete action must remain disabled until the user explicitly selects at least one branch.
- **FR-10** — Local branches currently checked out as `HEAD`, checked out in the primary (main) worktree, or checked out in a locked linked worktree must be badged, have their selection checkbox disabled, and must not be deletable from the utility. Local branches checked out in unlocked linked worktrees must be badged (`In worktree`) and remain non-deletable by default until the user explicitly enables worktree inclusion (FR-19).
- **FR-11** — Direct counterpart refs of the target branch (`Target upstream` / `Target local`) and repository default branches from `refs/remotes/*/HEAD` or any configured per-repository default branch override (`opengit.defaultBranch`, covering both local and remote-tracking refs of that name) (`Default`) must be badged and excluded from the bulk **Select all** toggle, while remaining individually selectable when not checked out.
- **FR-12** — Triggering deletion must open a confirmation dialog listing every selected branch (with tip SHA and local/remote indicator) and displaying a prominent danger warning when any remote branch is included before deleting anything.
- **FR-13** — Confirming deletion must delete only the user-selected branches — deleting selected local branches even when matched by patch ID or squash merge rather than direct ancestry, and deleting selected remote branches on their remote — while leaving all unselected branches untouched.
- **FR-14** — If deleting one branch fails during a batch operation, deletion must proceed for the remaining selected branches, refresh the repository refs and cleanup table, and surface per-branch failure details in a warning or error toast.
- **FR-15** — Deleting one or more local branches must push an Undo entry that restores the pre-deletion ref snapshot.
- **FR-16** — For a candidate branch whose tip is a merge commit not directly reachable from the target, the scan must classify it as `patch-id` (with zero unmerged commits) when its root tree is identical to the root tree of its merge base with the target, regardless of whether the target has commits after that merge base.
- **FR-17** — As each selected branch is deleted successfully, the cleanup table must remove it immediately from the displayed list, selection state, and summary counts without waiting for the remaining batch deletions or a full merged-branch rescan to complete, while keeping branches whose deletion fails visible and preventing any in-flight scan started before a deletion from reintroducing the deleted branch.
- **FR-18** — Scanning for merged branches must prune stale Git worktree registrations whose directories no longer exist before classifying which branches are checked out in other worktrees, so missing worktrees do not block cleanup.
- **FR-19** — The cleanup view must provide an explicit **Include branches in worktrees** toggle that is disabled by default. When enabled, merged local branches checked out in unlocked, non-main linked worktrees must become selectable and included in bulk **Select all** (unless protected by FR-11); disabling the toggle must deselect any currently selected worktree-backed branches.
- **FR-20** — Linked worktrees with uncommitted or untracked changes must be visibly flagged in the cleanup table, and before opening the confirmation dialog the utility must check cleanliness for every selected worktree-backed branch. Clean worktrees must proceed; dirty or unverifiable worktrees must be skipped with an explicit warning, and if no clean branches remain, deletion must not proceed.
- **FR-21** — When any worktree-backed branch is included in a deletion, the confirmation dialog must list each worktree to be removed, warn prominently that removing worktree directories is destructive, and document that Undo restores deleted local branch refs only and does not restore removed worktree directories or registrations.
- **FR-22** — On confirmation, for each selected local branch checked out in a clean linked worktree, the utility must remove the worktree without forcing and then delete the local branch; if removing the worktree fails for a branch, that branch must not be deleted and deletion must continue for the remaining selected branches (FR-14).
- **FR-23** — Undo for a batch deletion that removed linked worktrees must restore the pre-deletion local branch ref snapshot via the existing ref-snapshot restore without recreating removed worktree directories or registrations, and the Undo description must document that removed worktrees are not restored.

## Technical requirements

- **TR-1** — Merged-branch detection must live in `@opengit/core` with zero Electron or DOM dependencies, and must be exposed to the renderer over the desktop Git IPC contract.
- **TR-2** — Patch-ID and tree-equivalence detection must be independent of user Git diff configuration (colour output, rename detection, external diff drivers, `textconv` filters, and submodule diff-ignore settings), avoid relying on file-level diff output for identical-tree detection, and distinguish differing binary file contents.
- **TR-3** — Scanning must avoid redundant patch computation across shared commits and must bound target-history inspection per unmerged candidate (defaulting to at most 5 000 target commits, configurable by callers) so repositories with deep history remain responsive.
- **TR-4** — Superseded scan responses must never overwrite results for a newer repository, target branch, or manual rescan.
- **TR-5** — Remote branch deletions must execute through the application's standard remote authentication recovery flow so refused or expired stored credentials recover consistently with other remote operations.
- **TR-6** — Scanning against an unresolvable target ref must reject with a typed `GitError`, and UI scan failures must render an error state without mutating repository refs.
- **TR-7** — Core detection, worktree pruning, and cleanliness verification must be verified against real `git` in the core test suite, pure filtering/sorting/selection logic and batch deletion orchestration in desktop unit tests, and the end-to-end interactive workflow against throwaway repositories (with a bare remote and linked worktrees) in Electron E2E tests.
- **TR-8** — Worktree pruning and worktree cleanliness checks must live in `@opengit/core` with zero Electron or DOM dependencies, fail closed when a worktree cannot be inspected, remain independent of user untracked-file display configuration, and be exposed to the renderer over the desktop Git IPC contract.

## Constraints

### Functional constraints

- **C-1** — Target selection, merged-branch scanning, and local branch deletion must work completely offline with no network connection; network access is only required when the user explicitly clicks **Fetch & prune** or confirms deletion of remote branches.
- **C-2** — The utility must not require any hosting service account or send repository metadata outside the local machine (aside from standard Git remote deletion commands requested by the user).
- **C-3** — Remote branch deletion removes refs on the remote repository server and cannot be undone locally once completed.
- **C-6** — Removing a linked worktree deletes its working directory and Git worktree registration from disk; Undo can restore deleted local branch refs from the ref snapshot but cannot restore removed worktree directories or registrations.

### Technical constraints

- **C-4** — Must run on Node 22+ and Electron using the repository's configured `git` binary, introducing no new native dependencies.
- **C-5** — All `git` invocations must pass argument arrays without shell interpolation, and worktree root comparison must resolve canonical/symlinked paths across macOS, Linux, and Windows.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (opens cleanup without a target, prompts for target selection, selects `main`) and manual check of branch context menu pre-selecting the clicked branch |
| FR-2 | Core real-`git` tests and Electron E2E test (chosen local or remote target branch is excluded from results) |
| FR-3 | Core real-`git` tests (inspects both `refs/heads/*` and `refs/remotes/*`, excludes `refs/remotes/*/HEAD`) |
| FR-4 | Core real-`git` tests and Electron E2E test (fast-forward, merge-commit, equal-SHA, and remote ancestor branches classified as `ancestor`) |
| FR-5 | Core real-`git` tests and Electron E2E test (rebased single/multi-commit with shifted lines, cherry-picked, and binary commits classified as `patch-id`) |
| FR-6 | Core real-`git` tests and Electron E2E test (squash-merged multi-commit branches classified as `squash`) |
| FR-7 | Core real-`git` tests and Electron E2E test (unmerged, partially cherry-picked, unmatched linear empty, evil-merge or tree-differing merge tip, differing binary, and orphan branches excluded) |
| FR-8 | Desktop unit tests (scope/text filtering, column sorting, match labels and tooltips) and Electron E2E test (table columns, scope toggles, text filter) |
| FR-9 | Electron E2E test (no rows selected after scan; delete action remains disabled until at least one branch is selected) |
| FR-10 | Core real-`git` tests (flags `HEAD`, main-worktree, locked-worktree, and linked-worktree branches) and desktop unit tests (marks `HEAD`, main, locked, and default-disabled linked worktrees non-deletable) |
| FR-11 | Core real-`git` tests (flags remote `HEAD` default, overridden default, and target-counterpart branches) and desktop unit tests (excludes them from bulk select-all while keeping them deletable) |
| FR-12 | Electron E2E test (confirmation dialog lists selected branches and displays remote deletion warning before deleting) |
| FR-13 | Electron E2E test (deletes only selected local and remote branches in Git; unselected branches remain intact locally and on the remote) |
| FR-14 | Desktop unit tests and review check of batch deletion (continues remaining branches on error, refreshes refs, surfaces per-branch failure toast) |
| FR-15 | Desktop unit tests and review check of local branch deletion (records pre-deletion ref snapshot and Undo entry restoring deleted local refs) |
| FR-16 | Core real-`git` tests (pull-merge with identical-content histories at or behind target, and squash-merged branch with target back-merge, classified as `patch-id` with zero unmerged commits) |
| FR-17 | Desktop unit tests (optimistic candidate removal, summary count updates, and stale-scan epoch filtering) and Electron E2E test (successfully deleted branches disappear from the table while remaining deletions are in flight, while failed or unselected branches remain) |
| FR-18 | Core real-`git` test and Electron E2E test (manually deleted worktree directory is pruned during scan so its branch is immediately deletable without a worktree lock) |
| FR-19 | Desktop unit tests (toggle controls deletability and bulk selectability while keeping main/locked worktrees non-deletable) and Electron E2E test (enabling toggle makes linked-worktree rows selectable; disabling deselects them) |
| FR-20 | Core real-`git` tests (flags dirty linked worktrees), desktop unit tests (pre-confirm cleanliness check skips dirty worktrees with warning and aborts if none are clean), and Electron E2E test (dirty worktree is badged and skipped with warning while clean worktree proceeds) |
| FR-21 | Desktop unit tests and Electron E2E test (confirmation dialog lists worktrees to remove, warns removal is destructive, and notes Undo does not restore worktrees) |
| FR-22 | Desktop unit tests (removes worktree without forcing before deleting branch; skips branch delete if worktree removal fails) and Electron E2E test (clean linked worktree directory, registration, and branch are removed while dirty worktree remains intact) |
| FR-23 | Desktop unit tests (Undo restores local branch ref snapshot and its description documents that removed worktrees are not restored) |
| TR-1 | Workspace typecheck (`pnpm typecheck`) verifying core package purity and desktop IPC contract |
| TR-2 | Core real-`git` tests (shifted-line diffs, differing vs. rebased binary file commits, and gitlink-differing merge tip under submodule diff-ignore configuration) |
| TR-3 | Core real-`git` tests and review check of bounded target-history inspection and per-SHA patch-ID caching |
| TR-4 | Review check of stale scan response cancellation when target, repository, or rescan changes mid-flight |
| TR-5 | Review check that remote branch deletions use the shared remote credential recovery wrapper |
| TR-6 | Core real-`git` test (missing target rejects with `GitError`) and UI scan error state rendering without mutating refs |
| TR-7 | Passing core real-`git` suite, desktop unit suite, and Electron E2E suite |
| TR-8 | Core real-`git` tests (`isWorktreeClean` under modified/staged/untracked/config/missing-path cases and scan-time pruning) and workspace typecheck verifying core purity and IPC contract |
