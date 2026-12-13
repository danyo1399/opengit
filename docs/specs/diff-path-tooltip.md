---
status: implemented
tags: ["#diff", "#tooltip", "#file-path", "#git"]
created: 2026-12-14
updated: 2026-12-14
---

# Diff header file path tooltip

## Context

When viewing a single-file diff, the diff header displays the file's repository-relative path alongside target context (such as a commit SHA or range label) and action controls. In narrow windows or deeply nested monorepos, the header truncates long paths with an ellipsis so the surrounding controls stay visible, hiding the filename or end of the path.

Users need a quick way to inspect the full path directly from the diff header without navigating back to a file list or opening another view.

## Goals

- Show the full repository-relative file path in a hover tooltip when the pointer rests on the file path in the diff header.
- Show both the previous and current paths for renamed or copied files consistently with file lists elsewhere in the application.
- Keep the tooltip text focused on the file path and positioned cleanly inside the window bounds.

## Non-goals

- Displaying a file path tooltip on multi-file diff headers that have no active file path in the title.
- Changing how diff header paths are truncated or laid out visually.
- Adding copy-to-clipboard actions or rich metadata inside the path tooltip.

## Functional requirements

- **FR-1** — When viewing a single-file diff (working tree, commit, commit range, stash, or file history), hovering over the file path in the diff header must display the full repository-relative file path in a tooltip.
- **FR-2** — When viewing a diff for a renamed or copied file, hovering over the file path in the diff header must display both previous and current paths formatted as `<oldPath> → <newPath>`.
- **FR-3** — When the diff header includes a target prefix (such as a commit SHA or range label) alongside the file path, the tooltip must show only the full file path (or `<oldPath> → <newPath>` for renames/copies) without duplicating the target prefix.
- **FR-4** — When viewing a multi-file diff whose header displays only a target heading and no file path, hovering over the header must not display a file path tooltip.
- **FR-5** — The diff header file path tooltip must wrap long paths and remain wholly within the visible application window bounds without clipping or extending outside the viewport.

## Technical requirements

- **TR-1** — Diff header tooltip text must be derived through the shared file-path tooltip formatter used across file lists so normal and renamed/copied paths remain consistent.
- **TR-2** — The diff header tooltip must use the application's shared tooltip presentation and viewport-clamping layout rather than browser-native `title` attributes, avoiding duplicate OS tooltips and preserving consistent hover delay, wrapping, and positioning.
- **TR-3** — Diff header path-tooltip resolution and interactive desktop hover behaviour (including a long truncated commit diff path, a renamed file path, a working-tree diff path, and a multi-file diff header without a file path) must be covered by automated unit and Electron E2E tests against real Git repositories.

## Constraints

### Functional constraints

- **C-1** — All diff path resolution and tooltip rendering must run locally and offline without network requests or external services.

### Technical constraints

- **C-2** — Must run on Electron across macOS, Linux, and Windows using the application's existing tooltip and layout primitives without introducing new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (hovering the diff header file path in commit and working-tree diffs shows the full repository-relative path) |
| FR-2 | Unit tests and Electron E2E test (renamed/copied file diff header shows `<oldPath> → <newPath>` on hover) |
| FR-3 | Electron E2E test (commit diff header with target prefix displays only the file path in its tooltip) |
| FR-4 | Unit tests and Electron E2E test (multi-file diff header without a file path exposes no file path tooltip) |
| FR-5 | Electron E2E test (long diff header tooltip stays within viewport bounds without clipping) |
| TR-1 | Code review and unit tests verifying reuse of the shared file-path tooltip formatter |
| TR-2 | Code review and Electron E2E test verifying shared custom tooltip rendering without native `title` tooltips |
| TR-3 | Passing unit test suite and Electron E2E tooltip suite against real Git repositories |
