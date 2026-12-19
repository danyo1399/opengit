---
status: implemented
tags: ["#file-explorer", "#editor", "#formatting", "#menu", "#ux"]
created: 2026-12-19
updated: 2026-12-19
related: [docs/specs/file-explorer-symlinks.md]
---

# File editor Format Document action

## Context

Users can open and edit working-tree files in opengit's built-in file editor (including files opened from the File Explorer or from a working-tree diff), but previously had no built-in way to format the file they were editing. Formatting code required switching to an external editor or running a CLI formatter manually, which writes directly to disk outside the in-memory edit buffer.

Adding a Format Document action lets users format the active file buffer on demand with the repository's own formatting rules while preserving opengit's in-memory editing, dirty indicator, undo, and discard semantics.

## Goals

- Provide an explicit Format Document action in the file editor via both the editor context menu and the `⌥⇧F` (`Alt+Shift+F`) keyboard shortcut.
- Support Prettier-formatted file types in v1, preferring the repository's own installed Prettier and configuration over a bundled fallback.
- Structure formatter lookup as an extension-to-formatter table so additional per-language formatters can be added later without changing the editor contract.
- Keep formatting strictly in-memory so nothing is written to disk or changes Git repository state until the user explicitly saves or stages.

## Non-goals

- Format-on-save (deferred to a future opt-in setting).
- Formatting read-only views (such as commit snapshots, view-only code display, or binary/oversized files).
- Formatting only a selected range of text (`Format Selection`).
- External per-language CLI formatters beyond Prettier (such as `black`, `gofmt`, or `rustfmt`) in v1.
- Automatic installation or downloading of formatters or Prettier plugins from the network.

## Functional requirements

- **FR-1** — When editing a working-tree file in the built-in file editor, the editor context menu must include a "Format Document" item displaying the platform shortcut (`⌥⇧F` on macOS, `Alt+Shift+F` on Windows and Linux).
- **FR-2** — While editing a working-tree file with focus inside the file view and no modal dialog or menu open, pressing `⌥⇧F` (`Alt+Shift+F`) must invoke Format Document without inserting a character into the editor buffer.
- **FR-3** — Read-only file views (including non-editing view mode and commit-revision views) must not expose or execute Format Document.
- **FR-4** — Format Document must support the following Prettier file extensions (matched case-insensitively): `.js`, `.jsx`, `.ts`, `.tsx`, `.json`, `.css`, `.scss`, `.less`, `.html`, `.md`, `.mdx`, `.yaml`, `.yml`, and `.graphql`.
- **FR-5** — For a Prettier-supported file, formatter resolution must follow this priority order:
  1. The repository's own Prettier installation, located by walking upward from the file's directory up to and including the repository root for `node_modules/prettier`.
  2. The Prettier package bundled with the desktop application as a fallback when no usable repository-local Prettier is found.
  3. Neither available — report that no formatter was found.
- **FR-6** — Formatting must respect the repository's Prettier configuration (such as `.prettierrc`, `.prettierrc.*`, `prettier.config.*`, `package.json` `prettier` fields, and `.editorconfig`) resolved for the file's path within the repository, without relying on stale cached configuration after config files change.
- **FR-7** — When the formatted output differs from the current editor buffer, the editor must apply the formatted text as a normal unsaved in-memory edit: marking the file as dirty/unsaved, allowing single-step Undo to restore the pre-format buffer, and preserving existing discard-on-close and save/stage confirmation semantics.
- **FR-8** — When the formatted output matches the current editor buffer, the editor must leave the buffer unchanged without introducing an unnecessary edit or undo entry.
- **FR-9** — Formatting must never write to disk or alter Git working-tree or index state unless the user explicitly saves or stages the file.
- **FR-10** — When no formatter is available for the file (unsupported extension or no usable formatter resolved), the application must display a non-error informational toast indicating that no formatter was found, leaving the buffer unchanged.
- **FR-11** — When formatting fails (for example, due to a syntax error in the buffer or an invalid formatter configuration), the application must surface an error toast describing the failure and leave the editor buffer unchanged.
- **FR-12** — If the user edits the buffer, switches files, or leaves edit mode while an asynchronous formatting request is in flight, the stale formatting result must be ignored rather than overwriting newer content.

## Technical requirements

- **TR-1** — Formatter resolution and execution must run in the Electron main process behind a typed IPC method that accepts the repository root path, repository-relative file path, and in-memory buffer text, and returns a structured discriminated result distinguishing formatted output (with formatter identifier and resolution source), no formatter found, and formatting failure.
- **TR-2** — Formatter selection must be structured around a declarative extension-to-formatter mapping table so future per-language formatters (such as `.py` → `black`, `.go` → `gofmt`, `.rs` → `rustfmt`) can be registered as additional entries without altering the IPC contract or editor integration.
- **TR-3** — Upward search for `node_modules/prettier` must stop at the repository root boundary so packages outside the repository cannot hijack repository-local resolution, and paths escaping the repository root must be rejected.
- **TR-4** — Repository-local Prettier loading must support both CommonJS and ESM Prettier packages as well as synchronous (Prettier v2) and asynchronous (Prettier v3) `format` functions.
- **TR-5** — The bundled Prettier package must be shipped as an external runtime dependency in built and packaged Electron artifacts so its dynamic parser plugins load reliably at runtime.
- **TR-6** — Formatted text returned to the editor must be normalized to LF line endings without a leading byte-order mark before comparison and buffer insertion, preserving the editor's line-ending and encoding-on-save invariants.
- **TR-7** — Keyboard shortcut detection for `⌥⇧F` (`Alt+Shift+F`) must match the physical `F` key when Option/Alt remaps the typed character on macOS layouts (for example `Ï` on US macOS), while matching logical `F` on platforms/layouts where `Alt+Shift+F` produces `F`.
- **TR-8** — Extension mapping, upward repo-local resolution and boundary stopping, repo-local precedence over bundled fallback, no-formatter fallback when neither is available, `.prettierrc` config application, syntax error handling, and shortcut matching must be covered by automated unit tests; context menu invocation, `⌥⇧F` invocation, repo-local precedence, config application, in-memory dirty/undo/no-disk-write behavior, and unsupported-file toast behavior must be covered by Electron E2E tests against real Git repositories.

## Constraints

### Functional constraints

- **C-1** — Formatting must work completely offline without network requests or external cloud services.
- **C-2** — Formatting must not modify any file on disk or change `git status` until the user explicitly saves.

### Technical constraints

- **C-3** — Must run on Node 22 and Electron across macOS, Linux, and Windows without adding native binaries.
- **C-4** — Must not mutate the main process working directory (`process.chdir`) when resolving or running formatters, so concurrent operations across repositories remain isolated.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test verifying right-click in the file editor opens a menu containing "Format Document" with the platform shortcut (`⌥⇧F` / `Alt+Shift+F`) and clicking it formats the buffer |
| FR-2 | Unit test for shortcut matching and Electron E2E test verifying pressing `⌥⇧F` (`Alt+Shift+F`) formats the active file without inserting a character |
| FR-3 | Electron E2E test verifying "Format Document" is absent in read-only view mode and `⌥⇧F` does not trigger formatting outside edit mode |
| FR-4 | Unit tests verifying all 14 Prettier extensions (case-insensitive) map to Prettier and format valid input |
| FR-5 | Unit tests covering all three resolution tiers (repo-local preferred over bundled, bundled fallback when no repo-local exists, and no-formatter when neither exists) plus Electron E2E test verifying repo-local Prettier takes precedence over bundled |
| FR-6 | Unit test and Electron E2E test verifying formatting reflects the repository's `.prettierrc` configuration and picks up config changes without cache staleness |
| FR-7 | Electron E2E test verifying formatting marks the file unsaved, enables Save, supports single-step Undo back to the original text, and supports discarding changes |
| FR-8 | Unit/E2E test verifying formatting an already-formatted buffer makes no unnecessary modification |
| FR-9 | Electron E2E test verifying the file on disk and `git status` remain completely unchanged after formatting until Save is triggered |
| FR-10 | Unit test and Electron E2E test verifying unsupported files (e.g. `.txt`) surface an informational "No formatter found" toast rather than an error toast |
| FR-11 | Unit test and Electron E2E test verifying invalid syntax surfaces an error toast and leaves the buffer intact |
| FR-12 | Code review / unit verification that stale async format responses are discarded if path, mode, or buffer text changed while formatting ran |
| TR-1 | Typecheck and unit tests verifying the main-process formatter returns the typed discriminated result over the IPC contract |
| TR-2 | Unit tests verifying the declarative extension-to-formatter table lookup |
| TR-3 | Unit tests verifying upward search resolves nested `node_modules/prettier`, stops at the repository root, and rejects paths escaping the repository |
| TR-4 | Unit tests verifying loading both CJS (sync) and ESM (async) repo-local Prettier packages |
| TR-5 | Desktop production build (`electron-vite build`) verifying `prettier` and its plugins are copied into runtime `out/node_modules/prettier` |
| TR-6 | Unit/E2E test verifying CRLF output from Prettier is normalized cleanly in the editor buffer while preserving original file line endings on save |
| TR-7 | Unit tests verifying macOS `⌥⇧F` (`key: 'Ï', code: 'KeyF'`) and standard `Alt+Shift+F` (`key: 'F'`) shortcut matching |
| TR-8 | Passing desktop typecheck, unit test suite, and Electron E2E suite against real Git repositories |
