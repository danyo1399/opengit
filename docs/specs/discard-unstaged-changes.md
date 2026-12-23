---
status: implemented
tags: ["#git", "#commit", "#diff", "#ux"]
created: 2026-12-23
updated: 2026-12-23
related: [docs/specs/diff-auto-advance.md]
---

# Discard unstaged changes only

## Context

In the Changes panel, users often stage the parts of their work they want to keep and then want to throw away all remaining unstaged changes (for example, debug edits, temporary files, or experiments) without losing what is already staged. Previously, the only bulk discard button in the panel header was labelled "Discard all changes", yet underneath it kept staged changes intact — leaving users with neither a clear, dedicated control for discarding unstaged changes only nor an honest action for discarding both staged and unstaged changes.

This spec defines separate, accurately labelled bulk discard actions for unstaged-only discard and full (staged and unstaged) discard, filter scoping, confirmation copy, and undo/redo behaviour for each.

## Goals

- Provide a dedicated bulk action in the Unstaged Files section to discard all unstaged changes while leaving staged and conflicted files intact.
- Make the top-level "Discard all changes" action discard both staged and unstaged changes (while keeping ignored files and unmerged conflicts safe).
- Keep filter scoping, confirmation dialogs, and undo/redo accurate for both unstaged-only and full discards, including partially staged files and staged renames.

## Non-goals

- Adding a bulk "discard staged changes only" button to the Staged Files section (users can unstage or discard all changes instead).
- Backing up or restoring untracked files on undo.
- Deleting ignored files during either unstaged-only or full discard.
- Automatically resolving unmerged merge conflicts during a discard operation.
- Adding a separate preference toggle beyond the existing discard confirmation setting.

## Functional requirements

- **FR-1** — The Unstaged Files section header and its overflow/context menu must offer a bulk action to discard all unstaged changes without modifying staged changes in the index.
- **FR-2** — Discarding all unstaged changes must revert tracked working-tree edits back to their staged (index) content (including partially staged files), delete untracked files, leave ignored files untouched, and leave conflicted files untouched.
- **FR-3** — When a file filter is active in the Changes panel, the Unstaged Files discard action must narrow to the matching unstaged files only, leaving non-matching unstaged files and all staged changes intact.
- **FR-4** — The Unstaged Files header discard action must only be shown when at least one unstaged file is visible, and the overflow menu item must be disabled when none are visible.
- **FR-5** — The Changes panel's top-level "Discard all changes" action must discard both staged and unstaged changes (resetting non-conflicted staged index entries back to `HEAD` or dropping them on an unborn branch, restoring tracked files, and removing untracked files), while leaving ignored files untouched and preserving unmerged conflict entries. When a file filter is active, it must discard staged and unstaged changes only for the matching files (including both old and new paths of staged renames).
- **FR-6** — When discard confirmations are enabled, confirmation dialogs must accurately report the scope and file counts: unstaged-only bulk discard must state that unstaged changes will be lost, note untracked deletions when applicable, and state that staged changes will be kept when staged changes exist; full discard must state when staged changes are also included.
- **FR-7** — Undoing a tracked unstaged-only discard (all unstaged, filtered unstaged, single file, or folder) must restore the discarded tracked working-tree changes even when staged changes or other unstaged edits are present, without altering staged changes; redoing must discard them again. Untracked files remain non-restorable.
- **FR-8** — Undoing a full discard (all changes or filtered matching changes including staged) must restore both the discarded staged changes (as staged) and the discarded unstaged changes (as unstaged) without disturbing untouched changes outside a filter.
- **FR-9** — When viewing a staged file diff, discarding unstaged changes must keep that staged diff open; when viewing an unstaged file diff whose changes are cleared, the diff must close in accordance with `docs/specs/diff-auto-advance.md`.

## Technical requirements

- **TR-1** — Core staging operations must default to preserving staged index state and support opting in to resetting staged changes alongside working-tree discard.
- **TR-2** — Backup restoration must support restoring working-tree-only diffs as well as index-and-working-tree diffs, optionally scoped to specific paths, preserving exact file bytes (including binary files, CRLF line endings, and file modes).
- **TR-3** — Core git engine tests must verify unstaged-only discard, staged+unstaged discard (normal branch, unborn branch, partial staging, renames, deletions, conflicts, ignored files), and backup restore in both full and working-tree-only/path-scoped modes against real Git repositories.
- **TR-4** — Desktop unit tests and Electron E2E tests against real Git repositories must verify the Unstaged Files header/menu actions, filter scoping, confirmation dialogs, preservation of staged changes, full discard of staged+unstaged changes, and undo/redo round-trips.

## Constraints

### Functional constraints

- **C-1** — All discard and undo/redo operations must run locally and offline against the repository on disk.

### Technical constraints

- **C-2** — Must run on Node 22 and Electron across macOS, Linux, and Windows without introducing new dependencies.
- **C-3** — Must reuse the existing discard confirmation user preference without requiring a settings migration.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Desktop unit test (unstaged section header menu offers unstaged discard) and Electron E2E test (triggering both header icon button and overflow menu item discards unstaged changes while leaving staged files untouched) |
| FR-2 | Real-git core engine test and Electron E2E test (tracked working-tree edits revert to staged content, partially staged files keep their staged half, untracked files are deleted, ignored files and conflicted files are untouched) |
| FR-3 | Desktop unit test and Electron E2E test (with an active file filter, only matching unstaged files are discarded while non-matching unstaged files and staged files stay intact) |
| FR-4 | Desktop unit test (menu item disabled when file list is empty) and Electron E2E test / component check (header button hidden when no unstaged files are visible) |
| FR-5 | Real-git core engine test (normal branch, unborn branch, partial staging, staged renames, deletions, conflicts, ignored files) and Electron E2E test (top-level "Discard all changes" discards staged and unstaged changes) |
| FR-6 | Desktop unit test and Electron E2E test (confirmation titles, descriptions, file counts, "Staged changes will be kept." copy, and staged+unstaged wording match the action scope) |
| FR-7 | Real-git core backup-restore test, desktop unit test, and Electron E2E test (undoing an unstaged-only discard restores discarded tracked edits alongside existing staged/unstaged changes without altering staged changes; redo discards them again) |
| FR-8 | Real-git core backup-restore test, desktop unit test, and Electron E2E test (undoing a full or filtered discard restores both staged changes as staged and unstaged changes as unstaged without disturbing untouched files) |
| FR-9 | Electron E2E test and existing diff auto-advance behaviour (staged diff stays open when unstaged changes are discarded; cleared unstaged diff closes/advances per `docs/specs/diff-auto-advance.md`) |
| TR-1 | Core engine API contract and unit tests (default discard preserves index; opt-in resets non-conflicted staged entries) |
| TR-2 | Real-git backup-restore tests covering full and working-tree-only modes, path scoping, binary content, CRLF line endings, and file modes |
| TR-3 | Passing core unit test suite against real Git repositories |
| TR-4 | Passing desktop unit test suite and Electron E2E test suite against real Git repositories |
