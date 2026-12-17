---
status: implemented
tags: ["#diff", "#git", "#navigation", "#ux"]
created: 2026-12-18
updated: 2026-12-18
---

# Working-tree diff auto-advance and close

## Context

When a user reviews an unstaged or staged file diff and stages, unstages, or discards that file (either from the diff header, the changes panel, a keyboard shortcut, or an external Git command), the viewed side no longer has changes for that file. Previously, the open diff remained pointed at the now-empty target and displayed an empty "No changes" state that the user had to dismiss manually.

Automatically advancing to the next file in the same change list—or closing the diff back to the commit graph when no matching file remains—removes the dead-end empty state and lets users step through and stage or unstage changes sequentially without repeatedly re-selecting files.

## Goals

- Automatically open the next remaining file in the same change list when the currently viewed single-file unstaged or staged diff leaves that list without moving `HEAD`.
- Step back to the previous remaining file when the removed file was the last entry in its list.
- Close the diff view back to the commit graph when no remaining file exists in the same list, after bulk operations that clear the list, or when `HEAD` changes.
- Respect the user's current visible ordering in the changes panel (sort direction, path vs. tree layout, collapsed folders, and active filter).

## Non-goals

- Following a file across the unstaged/staged boundary when staging or unstaging it.
- Advancing to another file when `HEAD` changes (such as committing, amending, resetting, or checking out); those transitions continue to close stale working-tree diffs.
- Changing how non-working-tree diffs (commits, ranges, stashes, or comparisons) behave on refresh.
- Adding a user preference to disable auto-advance or switch between closing and following modes.

## Functional requirements

- **FR-1** — When viewing a single-file unstaged diff and that file leaves the unstaged list (via staging, discarding, staging or discarding its last remaining hunk/line, or an external change) while `HEAD` has not changed, the diff view must automatically switch to the next remaining file in the unstaged list.
- **FR-2** — When viewing a single-file staged diff and that file leaves the staged list (via unstaging, unstaging its last remaining hunk/line, or an external change) while `HEAD` has not changed, the diff view must automatically switch to the next remaining file in the staged list.
- **FR-3** — When the removed file was the last entry in its list (or no later entry remains in the list), the diff view must switch to the closest preceding remaining file in that list.
- **FR-4** — When no remaining file exists in the same list (including after staging all, unstaging all, or discarding all changes in that list), the diff view must close and return to the commit graph.
- **FR-5** — When the changes panel is visible and the currently viewed file is present in its visible list, "next" and "previous" must follow the visible list order, respecting sort direction, path or tree layout, collapsed folders, and active text/regex filtering. If an active filter leaves no other visible files in that list after removal, the diff view must close rather than jumping to a filtered-out file.
- **FR-6** — When the changes panel is hidden, collapsed, or does not contain the currently viewed file in its visible list, "next" and "previous" must fall back to ascending path order over the full list for that side.
- **FR-7** — When advancing to a renamed or copied file in the staged list, the opened diff must preserve the file's previous path so rename context is displayed accurately.
- **FR-8** — When a file is only partially staged, unstaged, or discarded and still has changes on the currently viewed side, the diff view must remain on that file.
- **FR-9** — When a different file is staged, unstaged, or discarded while the currently viewed file still has changes on the viewed side, the diff view must remain on the currently viewed file.
- **FR-10** — Keyboard shortcuts for staging and unstaging the currently viewed file must follow the same advance-or-close behaviour as clicking the corresponding UI buttons, rather than flipping the diff across the staged/unstaged boundary.
- **FR-11** — When `HEAD` changes (for example, on commit, amend, reset, or checkout) and an open working-tree diff becomes stale, the diff view must close back to the commit graph rather than advancing to another file.
- **FR-12** — On an initial repository status refresh (before any prior status snapshot exists), or when the open view is not a stale working-tree diff (such as a commit diff, file view, or non-stale working-tree diff), the open view must remain unchanged.

## Technical requirements

- **TR-1** — Next-view resolution and status updates on refresh must be applied atomically in a single state update so the UI does not flash an empty "No changes" state between the status change and opening the next file or closing the view.
- **TR-2** — Updating the recorded visible file-list order from the changes panel must not trigger unnecessary repository-wide re-renders.
- **TR-3** — Default fallback ordering must reuse the shared path-comparison ordering used by the changes panel's ascending path view.
- **TR-4** — Multi-file working-tree diffs (with no single file path selected) and whole-worktree diffs must close back to the commit graph when they become stale without advancing to a different file.
- **TR-5** — Automated unit tests must cover forward advance, backward fallback, closing when empty, partial changes, unrelated-file changes, rename metadata preservation, custom visible order (descending, tree, filtered), fallback ordering, `HEAD`-change closing, initial refresh preservation, and non-working-tree views.
- **TR-6** — Automated Electron E2E tests against real Git repositories must cover advancing across multiple files on stage and unstage, stepping back from the last file, closing when the final file is removed, staying open on partial hunk staging, and closing on bulk stage-all.

## Constraints

### Functional constraints

- **C-1** — All diff advancement and closing decisions must run locally and offline using repository status data already loaded by the application.

### Technical constraints

- **C-2** — Must run on Electron across macOS, Linux, and Windows using the existing repository state store and changes-panel list primitives without introducing new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test and Electron E2E test against a real Git repository (staging/discarding a non-last unstaged file advances to the next unstaged file) |
| FR-2 | Unit test and Electron E2E test against a real Git repository (unstaging a non-last staged file advances to the next staged file) |
| FR-3 | Unit test and Electron E2E test against a real Git repository (removing the last file in the list steps back to the preceding remaining file) |
| FR-4 | Unit test and Electron E2E test against a real Git repository (removing the sole remaining file or staging/unstaging/discarding all closes the diff to the graph) |
| FR-5 | Unit tests (descending order, tree order, and active filter hiding other files; clearing all filtered entries closes the diff) |
| FR-6 | Unit tests (null visible order and viewed file absent from filtered visible order fall back to ascending path order) |
| FR-7 | Unit test (advancing to a renamed staged file preserves its previous path) |
| FR-8 | Unit test and Electron E2E test against a real Git repository (staging one hunk of a multi-hunk file keeps that file open; staging the last hunk advances/closes) |
| FR-9 | Unit test (staging/unstaging a different file leaves the viewed diff unchanged) |
| FR-10 | Code review and unit/E2E verification (stage/unstage shortcuts delegate to the shared advance-or-close flow without switching sides) |
| FR-11 | Unit test and Electron E2E test (stale working-tree diff closes on `HEAD` change even when other files remain) |
| FR-12 | Unit tests (initial refresh with no prior status and non-working-tree views remain unchanged) |
| TR-1 | Code review and store-level unit test (status and next view update together in a single refresh transition) |
| TR-2 | Code review (recording visible list order does not emit store state updates to unrelated subscribers) |
| TR-3 | Code review and unit test (fallback ordering matches shared ascending path comparison) |
| TR-4 | Unit tests (stale multi-file and whole-worktree diffs return no view) |
| TR-5 | Passing desktop unit test suite |
| TR-6 | Passing desktop Electron E2E diff test suite against real Git repositories |
