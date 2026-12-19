---
status: implemented
tags: ["#file-explorer", "#file-path", "#tooltip", "#popover", "#ux"]
created: 2026-12-19
updated: 2026-12-19
related: [docs/specs/file-explorer-symlinks.md, docs/specs/diff-path-tooltip.md, docs/specs/popover-scroll-dismissal.md]
---

# File Explorer hover file path tooltip

## Context

In the right-side File Explorer panel, deeply nested or long file and folder names are truncated to fit alongside indentation, icons, status indicators, and hover action controls. Previously, hovering over regular files and folders in the File Explorer displayed no path tooltip, making it difficult to distinguish similarly named truncated files or directories without clicking them or opening their context menu. Meanwhile, symbolic link entries displayed only their link status and target without their own repository-relative path and without left-side placement.

Other right-side file lists in the application (such as the Changes and Commit file lists) display each entry's full repository-relative path in a hover popover positioned to the left of the row so neighboring rows remain unobstructed. The File Explorer should follow the same behaviour for both files and folders.

## Goals

- Show the full repository-relative path in a hover tooltip positioned to the left of the row when hovering over any file or folder in the File Explorer.
- Preserve symbolic link status and target details alongside the full repository-relative path when hovering over symbolic link entries.
- Keep neighboring rows above and below unobstructed and keep long path tooltips wrapped and wholly within the application window bounds.
- Keep existing tooltips on inline row controls and status badges intact when those controls are hovered directly.

## Non-goals

- Changing how file or folder names are truncated, indented, or laid out inside the File Explorer panel.
- Adding copy-to-clipboard actions, file previews, or extra metadata to the path tooltip beyond symbolic link status and target for symbolic links.
- Changing hover tooltip behaviour for panels outside the File Explorer.

## Functional requirements

- **FR-1** — Hovering over a file row in the File Explorer (in either Tree view or Path view) must display a hover tooltip containing the file's full repository-relative path.
- **FR-2** — Hovering over a folder row in the File Explorer (in Tree view, including nested, empty, ignored, and lazy folders) must display a hover tooltip containing the folder's full repository-relative path.
- **FR-3** — When hovering over a file or folder row in the File Explorer, the tooltip must open to the left of the hovered row, vertically centered on the row, so neighboring rows above and below are not covered.
- **FR-4** — When hovering over a symbolic link entry (file, directory, or broken symbolic link) in the File Explorer, the tooltip must open to the left of the row and display both the entry's full repository-relative path and its symbolic link status and raw link target when available (consistent with the symbolic link tooltip requirements).
- **FR-5** — When a file or folder path is wider than the available space to the left of the File Explorer, the tooltip must wrap cleanly within the available width (or fall back to the opposite side or above/below when horizontal space is insufficient) and remain wholly within the visible application window bounds.
- **FR-6** — Hovering directly over an inline action button or badge inside a File Explorer row (such as Edit, Add to chat, More actions, Unsaved changes, Broken symbolic link, or Ignored by Git) must continue to show that control's own tooltip without displaying duplicate overlapping tooltips.
- **FR-7** — Hover delay, pointer-exit dismissal, pointer-press dismissal, keyboard dismissal, scroll dismissal, window-blur dismissal, and suppression while menus or dialogs are open must behave consistently with the application's shared tooltip system.

## Technical requirements

- **TR-1** — File Explorer entry tooltip formatting must be implemented as a pure, shared helper that formats regular file and folder entries as their full repository-relative path and appends the symbolic link summary on a second line for symbolic link entries.
- **TR-2** — File Explorer file and folder rows must use the application's shared hover tooltip mechanism with left-side placement preference rather than browser-native `title` tooltips, preserving single-tooltip precedence for nested controls with their own tooltips.
- **TR-3** — Tooltip text formatting (regular files, folders, valid symlinks with and without targets, and broken symlinks with and without targets) must be covered by automated unit tests.
- **TR-4** — Interactive desktop hover behaviour in the File Explorer (left-side placement without overlapping adjacent rows for both files and folders, Tree and Path views, long truncated paths within viewport bounds, symbolic link path plus target tooltips, and nested control tooltip precedence) must be covered by Electron E2E tests against real Git repositories.

## Constraints

### Functional constraints

- **C-1** — Tooltip text derivation and rendering must run locally and offline with zero filesystem or network requests on hover.

### Technical constraints

- **C-2** — Must operate on Electron across macOS, Linux, and Windows using the application's existing tooltip presentation and viewport-clamping primitives without introducing new dependencies.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests and Electron E2E test (hovering file rows in Tree and Path views displays the full repository-relative path) |
| FR-2 | Unit tests and Electron E2E test (hovering folder rows in Tree view displays the full repository-relative folder path) |
| FR-3 | Electron E2E test (tooltip renders to the left of the hovered file/folder row, vertically centered, with no bounding-box overlap on adjacent rows) |
| FR-4 | Unit tests and Electron E2E test (hovering valid and broken file/directory symlinks displays the full path and symlink status/target to the left) |
| FR-5 | Electron E2E test (long truncated file and folder paths wrap and remain within viewport bounds without clipping) |
| FR-6 | Electron E2E test (hovering inline row badges/buttons such as `Ignored by Git` or `Edit file` shows the control's tooltip without duplicate tooltips) |
| FR-7 | Code review and Electron E2E test verifying use of the shared tooltip host lifecycle and dismissal rules |
| TR-1 | Unit tests verifying pure tooltip formatter output for regular, symlink, and broken symlink entries |
| TR-2 | Code review and Electron E2E test verifying shared custom left-side tooltip rendering without native `title` tooltips on rows |
| TR-3 | Passing desktop unit test suite |
| TR-4 | Passing Electron E2E tooltip and file explorer suites against real Git repositories |
