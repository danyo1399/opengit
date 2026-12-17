---
status: implemented
tags: ["#file-explorer", "#symlinks", "#git", "#worktrees", "#ux"]
created: 2026-12-18
updated: 2026-12-18
related: [docs/specs/file-explorer-cross-repo-copy-paste.md]
---

# File Explorer symlink rendering and traversal

## Context

Repositories frequently contain symbolic links — for example, linking shared folders or agent skill directories (inside the same repository or elsewhere on disk), linking configuration files, or linking workspace packages inside `node_modules`. Previously, the working-tree File Explorer did not resolve symbolic link targets: directory symlinks (including chained and `node_modules` symlinks) were listed as plain files without a link indicator and could not be expanded, while broken symlinks were indistinguishable from regular files.

Users need to see at a glance when an entry in the File Explorer is a symbolic link (or a broken link), inspect where it points, open symlinked files, and expand symlinked directories to browse and open their contents without risking infinite recursion on symlink cycles or eagerly walking large external trees.

## Goals

- Visually distinguish symbolic links (to files, to directories, and broken links) from regular entries in the File Explorer and expose their raw link target in a tooltip.
- Follow valid symbolic links to directories so users can expand them on demand (including nested subdirectories and symlinks pointing to targets inside or outside the repository) and browse, open, and edit their files.
- Follow valid symbolic links to files (and chains of symbolic links) so opening and editing them reads and writes the target file.
- Handle broken or cyclic symbolic links safely without hanging, crashing, or opening a blank missing-file view.
- Make deletion confirmation accurately state that removing a symbolic link deletes only the link and not its target.

## Non-goals

- Creating new symbolic links from the File Explorer UI.
- Eagerly indexing or traversing the contents of unexpanded symlinked directories during initial load, `Expand all`, or filtering before the user expands them.
- Watching symlink target directories located outside the repository for external filesystem edits beyond manual refresh or saves initiated inside the application.
- Resolving and displaying `.gitignore` rules computed inside a target directory beyond a symbolic link.

## Functional requirements

- **FR-1** — When a symbolic link resolves to a file (directly or through a chain of symbolic links), the File Explorer must display it as a file entry with its file-type icon and a symbolic link visual indicator in both Tree and Path views.
- **FR-2** — When a symbolic link resolves to a directory (directly or through a chain of symbolic links), the File Explorer must display it as an expandable folder entry (sorted with folders before files) with a folder icon and a symbolic link visual indicator in Tree view.
- **FR-3** — Expanding a symlinked directory must load and display its direct children on demand, following the link target whether it lies inside or outside the repository working tree, and allowing further on-demand expansion of nested subdirectories.
- **FR-4** — Clicking a valid symlinked file (or a file inside an expanded symlinked directory) must open the target file in the file viewer; editing and saving it must write through the symbolic link to the target file without replacing the link.
- **FR-5** — Hovering over a symbolic link entry must show a tooltip indicating that it is a symbolic link and including its raw link target when available; for a broken symbolic link, the tooltip must indicate that the link is broken.
- **FR-6** — When a symbolic link target cannot be resolved (such as a missing target or a symlink loop), the File Explorer must display it as a broken symbolic link with a distinct broken-link indicator, allow selecting and managing the link itself (such as renaming, moving, copying, copying its path, revealing it, or deleting it), omit actions that require reading or editing the target (opening, editing, adding to chat, opening with Live Server, opening in editor or default app), and notify the user with an error message rather than opening a missing-file view when clicked or activated.
- **FR-7** — Git-ignored symbolic links (whether targeting a file, a directory, or a missing target) must be marked as ignored and hidden when the File Explorer's ignored-files toggle is off; expanding an ignored symlinked directory must mark its loaded children as ignored, whereas expanding a non-ignored symlinked directory must not mark its loaded children as ignored.
- **FR-8** — Expanding a non-ignored directory symlinked from inside an ignored directory (such as a workspace package symlink inside `node_modules`) must render it as an expandable symlinked folder and keep its loaded children marked as ignored.
- **FR-9** — When the user triggers deletion of a symbolic link (via context menu or keyboard shortcut), the context menu label and confirmation dialog must refer to deleting the symbolic link and explicitly state that only the link will be removed and its target will not be deleted; confirming must remove only the symbolic link and leave its target intact.
- **FR-10** — Refreshing the File Explorer must keep previously expanded symlinked directories open with updated children, reflect changes in link kind or broken status, and prune directories that are no longer expandable.
- **FR-11** — `Expand all` must not eagerly expand unexpanded symlinked directories.
- **FR-12** — Directory entries named `.git` inside a symlinked directory must remain excluded from directory listings and traversal.

## Technical requirements

- **TR-1** — The worktree entry data model must include optional fields recording whether an entry is a symbolic link, whether the link is broken, and the raw target path returned by reading the link, while leaving existing non-symlink entry shapes unchanged.
- **TR-2** — Initial working-tree listing must classify symbolic links by following the target chain to distinguish directories, files, and unresolvable/cyclic links, without eagerly recursing into symlinked directories; directory symlinks must be marked for lazy loading so cyclic directory symlinks and large external targets cannot cause unbounded recursion or hang listing.
- **TR-3** — Single-level lazy directory listing must resolve symbolic links using the same classification rules as initial listing, mark every returned directory entry (regular or symlinked, ignored or non-ignored) as lazy, exclude `.git`, and accept an optional flag controlling whether returned children are marked as ignored (defaulting to ignored for backwards compatibility with existing callers).
- **TR-4** — Ignored-path matching for symbolic links during initial listing must check both file and directory ignored-path sets reported by Git, because Git reports ignored symbolic links to directories without a trailing slash.
- **TR-5** — Single-level lazy directory listing must continue to enforce the existing lexical path validation (rejecting empty paths, null bytes, `.` / `..` traversal segments, and `.git` segments) and per-directory entry limit (5 000 entries).
- **TR-6** — Symlink classification (file, directory, chained, external, ignored, broken, and cyclic), lazy single-level traversal with ignored and non-ignored flags, `.git` exclusion inside symlinked directories, target-preserving deletion, and tree/filter metadata preservation must be covered by automated unit tests; rendering, expansion, opening/editing through symlinks, broken-link handling, and link-only deletion must be covered by Electron E2E tests against real Git repositories.

## Constraints

### Functional constraints

- **C-1** — All symlink resolution, listing, viewing, and deletion operations must execute locally and offline without network requests or external services.
- **C-2** — Deleting a symbolic link through the File Explorer must never delete files or directories at the link target.

### Technical constraints

- **C-3** — Must run on Node 22 and Electron across macOS, Linux, and Windows using built-in filesystem APIs without adding external dependencies.
- **C-4** — Existing callers of worktree listing APIs that omit the optional ignored flag or do not read the new optional symlink fields must remain backwards-compatible.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test and Electron E2E test (file symlink and chained file symlink appear as file entries with file-type icon and symlink indicator in Tree and Path views) |
| FR-2 | Unit test and Electron E2E test (directory symlink appears as a collapsed folder sorted before files with folder icon and symlink indicator) |
| FR-3 | Unit test and Electron E2E test (expanding an internal or external directory symlink loads its direct children and allows expanding nested subdirectories) |
| FR-4 | Electron E2E test (opening a symlinked file or a file inside an expanded directory symlink displays target content; saving edits updates the target file while preserving the symlink) |
| FR-5 | Electron E2E test (symlink tooltip includes the raw target path; broken symlink tooltip identifies it as broken) |
| FR-6 | Unit test and Electron E2E test (broken symlink and cyclic file symlink render with broken-link indicator, omit open/edit/chat actions, and clicking shows an error toast without opening the file viewer while rename/delete remain available) |
| FR-7 | Unit test and Electron E2E test (ignored file and directory symlinks are marked ignored and respect the ignored-files toggle; expanding a non-ignored directory symlink yields non-ignored children while expanding an ignored one yields ignored children) |
| FR-8 | Unit test (symlinked directory inside an ignored directory such as `node_modules` resolves as an expandable ignored symlinked folder whose children remain ignored) |
| FR-9 | Unit test and Electron E2E test (deleting a symlinked file or directory prompts that only the link is removed, removes the link from disk, and leaves the target file/directory intact) |
| FR-10 | Electron E2E test (refreshing the File Explorer keeps an expanded symlinked directory open with updated entries and removes/updates changed links) |
| FR-11 | Electron E2E test (`Expand all` expands regular folders without loading an unexpanded symlinked directory) |
| FR-12 | Unit test (a `.git` entry inside a symlinked directory is excluded from lazy listing and rejected by path validation) |
| TR-1 | Unit tests verifying optional symlink fields are emitted only on symlink entries and existing non-symlink entry shapes are unchanged |
| TR-2 | Unit test verifying directory symlinks (including a self-referential ancestor cycle) are returned lazily without recursing or hanging during initial listing |
| TR-3 | Unit tests verifying lazy directory listing classifies nested symlinks, marks returned subdirectories lazy regardless of the ignored flag, and defaults `ignored` to `true` |
| TR-4 | Unit test verifying an ignored directory symlink listed without a trailing slash in Git's ignored paths is marked `ignored` |
| TR-5 | Unit tests verifying traversal and `.git` rejection plus per-directory `maxEntries` enforcement |
| TR-6 | Passing desktop unit test suite and Electron E2E file explorer suite against real Git repositories |
