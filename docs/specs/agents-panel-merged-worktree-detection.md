---
status: implemented
tags: ["#agents", "#worktrees", "#merge-detection", "#git"]
created: 2026-12-14
updated: 2026-12-14
---

# Agents panel merged-worktree detection

## Context

The Agents panel groups every linked worktree checkout into `Needs attention` or `Settled`. A checkout counts as settled when its branch has nothing missing from the repository's default branch, so a worktree whose branch has already landed in `main` disappears from the attention list and shows a `Merged into <default branch>` badge.

Checkout summaries previously decided this only by commit ancestry (the branch tip being reachable from the default branch's local and remote-tracking refs). Branches landed by squash merge or rebase/cherry-pick — the common outcome of pull-request workflows — never become ancestors of the default branch, so those worktrees stayed in `Needs attention` forever, even after their pull request showed as merged and the default branch had been updated. The repository already implements content-based merge detection (per-commit patch IDs and squash-merge combined-diff patch IDs) for the merged branch cleanup utility; that detection was not reused for checkout summaries.

## Goals

- Detect worktree branches as merged into the repository's default branch even when they landed via squash merge or rebase/cherry-pick, using the same content-based detection as the merged branch cleanup utility.
- Classify such worktrees as settled with the `Merged into <default branch>` badge once their tree is otherwise clean.
- Keep detection correct for branches whose commits genuinely did not land in the default branch, including partially cherry-picked branches.
- Keep the periodic checkout refresh (the Agents panel re-checks every few seconds) cheap.

## Non-goals

- Inferring merge state from forge APIs in the main process (a merged pull request for a non-default base branch must not mark a checkout merged).
- Deleting or cleaning up merged worktrees or branches automatically.
- Detecting squashed or rebased merges against branches other than the repository's default branch.

## Functional requirements

- **FR-1** — When a checkout's branch tip is not reachable from a default-branch target ref (local or remote-tracking), the checkout summary must still classify the branch as merged into the default when every non-merge commit unique to the branch is represented in the target's recent history by patch-ID equivalence (`patch-id` match) or, for multi-commit branches, by combined-diff patch-ID equivalence (`squash` match).
- **FR-2** — A checkout matched by content equivalence must be flagged as having its own merged commits (the same flag the ancestry path sets for side-branch merges), so the panel can show the `Merged into <default branch>` badge rather than the neutral `No changes` badge.
- **FR-3** — When a checkout is detected as merged into the default branch, its unpushed-commit count must be reported as zero: for squash/rebase-merged branches the original commits are never ancestors of the default branch, so the ancestry-based "not pushed" count is misleading.
- **FR-4** — Branches with commits that did not land in the default branch (including partially cherry-picked branches and branches merged into a non-default branch) must remain unmerged, keep any unpushed count, and stay in the `Needs attention` group.
- **FR-5** — Detection must run against every distinct default-branch target ref the summary already considers (the remote-tracking ref and the local branch), and any match on any target counts as merged.

## Technical requirements

- **TR-1** — The content-based detection must live in `@opengit/core` as a reusable function accepting a target commit and a list of candidate tips, sharing one implementation with the merged branch cleanup scan (including its bounded target-history inspection and shared patch-ID caching), with no Electron or DOM dependencies.
- **TR-2** — The desktop main process must memoize detection results keyed by repository root plus the immutable target and tip commit SHAs, so repeated checkout refreshes do not recompute patch IDs for unchanged branches or target commits.
- **TR-3** — Detection failures (for example an unresolvable target) must be treated as "not detected" without breaking the checkout summary.
- **TR-4** — Detection must be verified against real `git` in the core unit suite (squash-merged, cherry-picked, and unmerged tips) and in the desktop real-git checkout-summary suite (squash-merged and cherry-picked worktree branches settle as merged with zero unpushed commits).

## Constraints

- **C-1** — Detection must work fully offline using only local refs and objects.
- **C-2** — All `git` invocations must pass argument arrays without shell interpolation, reusing the existing repository runner.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-4 | Core real-`git` tests (squash-merged and cherry-picked tips matched; unmerged tips excluded) |
| FR-2 | Desktop real-git test (checkout summary flags merged commits for a squash-merged branch) |
| FR-3 | Desktop real-git test (squash-merged and cherry-picked worktrees report zero unpushed commits and settle) |
| FR-5 | Code review of the target-ref loop in the checkout summary |
| TR-1 | Shared implementation with the merged branch cleanup scan; full core suite green |
| TR-2 | Code review of the memoization keyed by repository, target SHA, and tip SHA |
| TR-3 | Code review of the error fallback in the detection helper |
| TR-4 | Passing core unit suite and desktop unit suite |