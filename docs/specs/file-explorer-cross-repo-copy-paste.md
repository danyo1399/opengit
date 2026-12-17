---
status: implemented
tags: ["#file-explorer", "#clipboard", "#git", "#worktrees"]
created: 2026-12-17
updated: 2026-12-17
---

# File Explorer cross-repository copy and paste

## Context

The working-tree File Explorer supports copying, cutting, and pasting files and folders via context menus, keyboard shortcuts, and a clipboard banner. Previously, clipboard state was scoped to a single mounted File Explorer panel and the filesystem copy and move operations accepted only one repository root, so switching to another repository tab or linked worktree discarded the clipboard and prevented pasting entries across repositories.

Users working across multiple repositories or worktrees frequently copy reusable folders and files (such as agent skills, configuration templates, or shared helpers) from one repository into a folder or root of another directly inside the File Explorer.

## Goals

- Persist the File Explorer clipboard across repository tabs, linked worktrees, and panel close/reopen within the application window.
- Allow copying any file or folder (including nested contents and dotfiles) from one repository's File Explorer and pasting it into a folder, alongside a file, or at the root of another repository's File Explorer.
- Support cross-repository cut and paste (move) consistently with copy and paste, keeping both source and destination repository views in sync.
- Make cross-repository clipboard state clear to the user without leaking source-repository visual indicators onto identically named entries in other repositories.

## Non-goals

- Reading from or writing to the operating system's native file clipboard (e.g., copying in Finder/Explorer and pasting into the File Explorer, or vice versa).
- Sharing File Explorer clipboard state across separate application processes or separate profile windows.
- Multi-select copy/paste of several unrelated entries at once.
- Drag-and-drop of files or folders across repository tabs.

## Functional requirements

- **FR-1** — Copying or cutting a file or folder in a repository's File Explorer (via context menu or keyboard shortcut) must retain the clipboard entry when switching to another repository tab, switching worktrees, or closing and reopening the File Explorer panel.
- **FR-2** — When the clipboard holds an entry copied from another repository, the target repository's File Explorer must offer paste actions in folder context menus (`Paste "<name>" into folder`), file context menus (`Paste "<name>" here`), empty-area/root context menus (`Paste "<name>" at root`), the clipboard banner paste button, and via `Mod+V`.
- **FR-3** — Pasting a copied file or folder from one repository into a target folder or root of another repository must recursively copy the entry (including nested subdirectories and dotfiles) into the destination repository without modifying the source entry, and must keep the clipboard entry available for repeated pastes.
- **FR-4** — When pasting a copied entry into a destination where an entry with the same name already exists, the system must preserve the existing entry and create a non-colliding copy using the `<name> copy` / `<name> copy <n>` naming rule (preserving file extensions and treating leading dotfiles without an additional dot as extensionless).
- **FR-5** — Pasting a cut file or folder into another repository must move the entry into the destination repository, clear the clipboard on success, refresh both the destination and (if open) source repositories, and close or drop any open file views or drafts in the source repository that pointed to the moved path.
- **FR-6** — When pasting a cut entry into another repository where an entry with the same name already exists at the destination, the system must reject the move with an error notification, leave both source and destination untouched, and keep the clipboard entry intact.
- **FR-7** — While a clipboard entry from another repository is active, the clipboard banner in the destination repository's File Explorer must identify the source repository or worktree alongside the copied or cut entry name.
- **FR-8** — Dimmed cut-entry row styling must apply only to the cut entry inside its source repository and must not affect identically named files or folders in other repositories.
- **FR-9** — After a successful cross-repository paste, the destination File Explorer must refresh its tree, expand ancestor folders as needed to reveal the pasted entry, and select it.
- **FR-10** — Deleting a file or folder in its source repository via the File Explorer must clear the clipboard if the clipboard entry references that path or a descendant of it; renaming or moving it within its source repository must rebase the clipboard path to match.

## Technical requirements

- **TR-1** — The clipboard data model must record the source repository worktree root path, source display label, repository-relative entry path, entry kind (`file` or `dir`), and operation mode (`copy` or `cut`) in window-wide renderer state shared across repository views.
- **TR-2** — Main-process copy and move operations must accept an optional destination repository root distinct from the source repository root, validating both source and destination relative paths independently to block null bytes, path traversal outside their respective worktree roots, and `.git` paths.
- **TR-3** — Cross-repository directory copy and move operations must resolve canonical filesystem paths to prevent copying or moving a directory into itself (including across nested repositories or symlinked root paths), and recursive directory copies must exclude any nested `.git` entries.
- **TR-4** — Cross-repository move operations must handle cross-device filesystem errors (`EXDEV`) by falling back to recursive copy followed by source removal, cleaning up the destination if source removal fails.
- **TR-5** — Main-process cross-repository copy/move validation, collision suffixing, self-containment checks, and `.git` exclusion must be covered by automated unit tests, and end-to-end cross-repository file and folder copy/paste and cut/paste flows must be covered by Electron E2E tests against real Git repositories.

## Constraints

### Functional constraints

- **C-1** — All cross-repository copy, cut, and paste operations must execute locally and offline without network requests or external services.
- **C-2** — Operations must never read from or write outside the validated source and destination repository working trees, and must never modify `.git` directories.

### Technical constraints

- **C-3** — Must run on Node 22 and Electron across macOS, Linux, and Windows using built-in filesystem APIs without adding external dependencies.
- **C-4** — Existing single-repository copy, duplicate, rename, and move callers must remain backwards-compatible when no separate destination repository path is passed.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (copying an entry in repo A keeps the clipboard banner and paste actions available after switching to repo B and reopening the File Explorer) |
| FR-2 | Electron E2E test (pasting across repos via folder context menu, file context menu, root/empty-area context menu, clipboard banner button, and `Mod+V`) |
| FR-3 | Unit tests and Electron E2E test (copying files and nested folders including dotfiles from repo A to repo B preserves source files, copies all contents, and allows pasting more than once) |
| FR-4 | Unit tests and Electron E2E test (pasting a copied file or folder onto an existing name in repo B generates `copy` / `copy 2` suffixes without overwriting) |
| FR-5 | Unit tests and Electron E2E test (cutting an entry in repo A and pasting into repo B moves it on disk, refreshes both repos, closes open source file views, and clears the clipboard) |
| FR-6 | Unit tests and Electron E2E test (cutting and pasting onto an existing destination path fails cleanly without overwriting or clearing the clipboard) |
| FR-7 | Electron E2E test (clipboard banner in repo B displays the source repository name alongside the copied entry name) |
| FR-8 | Electron E2E test (cutting `README.md` in repo A does not apply cut styling to `README.md` in repo B) |
| FR-9 | Electron E2E test (pasting into a collapsed folder in repo B expands the folder, displays the pasted entry, and selects it) |
| FR-10 | Unit tests verifying clipboard rebasing on source rename/move and clearing on source delete |
| TR-1 | Code review and Electron E2E test verifying shared clipboard state across repository tabs |
| TR-2 | Unit tests verifying path traversal and `.git` rejection on both source and destination repositories |
| TR-3 | Unit tests verifying self-containment rejection across nested repositories and exclusion of nested `.git` directories during recursive copy |
| TR-4 | Unit tests verifying `EXDEV` cross-device fallback copy-and-remove behaviour |
| TR-5 | Passing desktop unit test suite and Electron E2E file explorer suite against real Git repositories |
