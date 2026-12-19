---
status: implemented
tags: ["#file-explorer", "#terminal", "#menu", "#worktrees", "#ux"]
created: 2026-12-19
updated: 2026-12-19
related: [docs/specs/file-explorer-symlinks.md, docs/specs/file-explorer-cross-repo-copy-paste.md]
---

# File Explorer open in built-in terminal

## Context

In the working-tree File Explorer, every folder entry exposes an `Open in terminal` context menu item (via right-click and the row's actions button). Previously, selecting `Open in terminal` launched an external terminal emulator application instead of opengit's built-in terminal panel.

Users browsing folders in the File Explorer expect `Open in terminal` to open a new shell right inside opengit's built-in terminal panel rooted at that folder, keeping their workflow inside the application alongside the commit graph, diffs, and editor.

## Goals

- Open a new shell tab in the active repository's built-in terminal panel with its initial working directory set to the selected folder when the user chooses `Open in terminal` from a File Explorer folder menu.
- Display, focus, manage, and close subdirectory terminal tabs cleanly within the owning repository worktree's terminal panel without leaking foreign-worktree sessions into the panel.
- Distinguish subdirectory terminal tabs by folder name and expose their working directory path on hover.

## Non-goals

- Changing `Open in terminal` behavior in other surfaces (such as the repository context menu, worktrees list, submodules list, or Agents panel).
- Adding an `Open in terminal` action to individual file entries or the File Explorer empty root area.
- Changing how the Toolbar Terminal button, View menu, or terminal shortcut behave when the "Use the built-in terminal" preference is disabled.
- Adding a separate "Open in external terminal" item to the File Explorer folder context menu.

## Functional requirements

- **FR-1** — Selecting `Open in terminal` from a folder's context menu (either via right-click or via the folder row's actions menu button) in the File Explorer must open a new built-in terminal tab inside the active repository's terminal panel whose initial working directory is that folder, and must not launch an external terminal application.
- **FR-2** — Selecting `Open in terminal` in the File Explorer must open the built-in terminal even when the "Use the built-in terminal" preference is turned off.
- **FR-3** — When the built-in terminal panel is closed or hidden, selecting `Open in terminal` on a folder must open and show the terminal panel with the newly created terminal tab active and focused; when the panel already has open tabs, it must append a new tab, activate it, and keep existing tabs running.
- **FR-4** — A plain built-in terminal tab opened in a subdirectory of the repository must include that folder's name in its tab label (differentiating multiple tabs opened in the same subdirectory) and show its working directory path in its tooltip.
- **FR-5** — Subdirectory terminal tabs must behave as local terminals of the repository tab they belong to: they must appear in the repository's terminal panel, be toggleable and closable like root-level terminals, close cleanly when their shell exits with status 0, and be terminated when the repository tab is closed rather than migrated to another open repository tab.
- **FR-6** — Opening a terminal on a valid symlinked directory or an ignored directory in the File Explorer must start the built-in terminal in that folder; if the target folder cannot be opened (for example, it was removed on disk before selection), the system must report an error notification and must not leave an empty terminal panel open.

## Technical requirements

- **TR-1** — Worktree terminal ownership classification must treat any terminal whose working directory equals or lies underneath the repository worktree's root path as local to that worktree, while continuing to exclude sibling worktrees (preventing prefix collisions such as `<repo>.worktrees/<branch>` vs `<repo>`) and foreign agent sessions hosted for nested linked worktrees.
- **TR-2** — Terminal adoption across repository stores and foreign-terminal evacuation on tab close must use the same worktree ownership classification so local subdirectory terminals are neither stolen by another store nor misclassified as foreign terminals when closing their owning repository tab.
- **TR-3** — Starting a built-in terminal in a subdirectory must reuse the existing built-in terminal spawn contract without adding new IPC channels or dependencies.
- **TR-4** — Worktree ownership scoping (exact root, nested subdirectories, sibling-prefix exclusion, nested linked-worktree agent exclusion, tab numbering/labeling, adoption, and close cleanup) must be verified by unit tests, and invoking `Open in terminal` from the File Explorer folder context menu (confirming the shell starts inside the chosen folder in the built-in terminal panel and does not invoke an external terminal) must be verified by an Electron E2E test against a real Git repository.

## Constraints

### Functional constraints

- **C-1** — Opening a built-in terminal from the File Explorer must operate locally and offline without network requests or external services.
- **C-2** — Existing built-in terminal tabs at the repository root and foreign-worktree background agent isolation must remain intact.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows with no new dependencies and no new IPC channels.
- **C-4** — Must normalize path separators and trailing slashes consistently across POSIX and Windows path formats when comparing working directories against repository roots.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (right-clicking a folder in the File Explorer and clicking `Open in terminal` opens the built-in terminal panel with `$PWD` in that folder and does not launch an external terminal) |
| FR-2 | Electron E2E test (with "Use the built-in terminal" turned off and a stand-in external terminal configured, clicking `Open in terminal` in the File Explorer still opens the built-in terminal panel and writes nothing to the external terminal log) |
| FR-3 | Unit test and Electron E2E test (opens hidden/closed panel on the new tab and appends/activates a new tab when another terminal tab is already open) |
| FR-4 | Unit test and Electron E2E test (tab label includes the subdirectory name, numbers duplicate subdirectory tabs, and exposes the directory path in its tooltip) |
| FR-5 | Unit test (subdirectory tabs belong to the owning worktree for display, toggling, closing, clean exit, and tab-close termination without foreign migration) and Electron E2E test |
| FR-6 | Electron E2E test (opening in an ignored or nested folder succeeds) and unit test (failed terminal open reports an error toast and keeps an empty panel closed) |
| TR-1 | Unit tests covering exact root, subdirectories, Windows/POSIX separators, sibling-prefix paths, and nested linked-worktree agent sessions |
| TR-2 | Unit tests covering terminal adoption and tab-close foreign-terminal filtering with local subdirectory tabs |
| TR-3 | Workspace typecheck confirming no IPC contract changes |
| TR-4 | Passing desktop unit test suite and Electron E2E test suite against real Git repositories |
