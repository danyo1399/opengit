---
status: implemented
tags: ["#agent-chat", "#file-explorer", "#worktrees", "#symlinks", "#ux"]
created: 2026-12-29
updated: 2026-12-29
related: [docs/specs/agent-chat-checkout-preservation.md, docs/specs/file-explorer-open-in-terminal.md, docs/specs/file-explorer-symlinks.md]
---

# Start built-in Agent Chat in a File Explorer folder

## Context

The working-tree File Explorer folder context menu provides **Add to chat**, which attaches a folder listing as prompt context without changing the built-in Agent Chat working directory. Previously, built-in Agent Chat sessions assumed their execution working directory (`cwd`) always matched the repository checkout root, making it cumbersome to work inside a monorepo package or subfolder without leaving the repository tab or launching a separate managed CLI agent session.

This spec defines the **Start a new agent chat here** File Explorer folder action, separating checkout ownership (`checkoutPath`) from execution directory (`cwd`), folder target validation, folder session presentation, repository-relative attachment and Markdown link resolution, and missing-folder read-only handling.

## Goals

- Allow starting a fresh, uncommitted built-in Agent Chat draft rooted at any valid folder from the File Explorer folder context menu without changing the active repository tab, checkout, branch, or worktree.
- Keep checkout ownership distinct from execution working directory so folder-scoped sessions remain listed, synchronized, refreshed, and routed under their owning repository checkout without leaking sessions from nested submodules or nested linked worktrees.
- Validate folder targets in both the renderer action and main-process session creation so ignored folders and in-checkout directory symlinks work while `.git`, missing/non-directory paths, outside-checkout paths, and escaping symlinks are rejected.
- Preserve readable transcripts with a **Fork** action when a folder-based session's directory is later missing or invalid, without spawning the backend against the invalid path.

## Non-goals

- Changing managed CLI agent session launch or lifecycle behavior.
- Changing **Add to chat** behavior for files, folders, or diffs.
- Automatically attaching folder context or auto-sending a prompt when starting a folder-scoped chat.
- Switching or reinitializing the repository tab or Git checkout when starting a folder-scoped chat.
- Requiring a SQLite migration for Agent Chat session storage.

## Functional requirements

- **FR-1** — The File Explorer folder context menu must include **Start a new agent chat here**. Selecting it must open the built-in Agent Chat panel and focus the composer.
- **FR-2** — Every invocation of **Start a new agent chat here** must start a new, empty, uncommitted draft rooted at the selected folder. It must not resume an existing folder session, must not auto-send a prompt, and must not automatically attach folder context. The empty draft must not be persisted as a committed session until the first message is sent, and existing committed sessions must remain intact.
- **FR-3** — The draft and resulting session must execute with `cwd` set to the absolute path of the selected folder while leaving the active repository tab, checkout, branch, and worktree unchanged.
- **FR-4** — Committed folder-based sessions must appear in the owning repository's Agent Chat session list with a relative-folder badge. The chat header must display the folder context (such as `branch · folder`, retaining the linked-worktree indicator when in a linked worktree) and expose the full absolute folder path on hover. Repository-root sessions must retain their existing presentation.
- **FR-5** — When a committed folder-based session's directory is missing or no longer valid, opening it must show its persisted transcript read-only with a **Fork** action (similar to detached worktree sessions), and must not spawn the agent backend against the missing path or accept prompts or model changes until forked into a valid checkout.
- **FR-6** — Folder targets must be validated in both the renderer action and the main-process session creation path. Git-ignored folders and valid symlinked directories whose resolved target remains inside the owning checkout must be allowed; `.git` paths (including symlinks resolving into `.git`), missing or non-directory paths, traversal/outside-checkout paths, and symlink escapes outside the owning checkout must be rejected.
- **FR-7** — **Add to chat** must keep its existing behavior and remain independent of **Start a new agent chat here**.

## Technical requirements

- **TR-1** — Checkout ownership must be separated from execution directory via an optional `checkoutPath` field on persisted session metadata and shared session/event DTOs, defaulting to `cwd` for legacy records. `checkoutPath` must identify the owning repository/worktree root while `cwd` identifies the actual directory passed to the agent backend. Existing JSON session indexes must remain backwards-compatible without any SQLite migration.
- **TR-2** — Session listing, session-list broadcasts, repository refreshes, running-agent indicators, completion notifications, and attachment resolution must use `checkoutPath`, while agent backend file/shell tools must use `cwd`. Active-session and broadcast bookkeeping must key on `checkoutPath` so folder sessions stay synchronized with their owning repository tab without leaking sessions from nested submodules or nested linked worktrees.
- **TR-3** — Uncommitted draft folder state must be tracked separately in the repository tab's renderer state. Chat create, open, prompt, model, archive, delete, and abort operations must route with the appropriate checkout path, session ID, and execution `cwd` without switching or reinitializing the repository tab.
- **TR-4** — Attachment preparation must receive `checkoutPath` while the agent backend receives `cwd`, so repository-relative file, folder, and diff attachments are never double-prefixed when `cwd` is a subfolder. Relative Markdown file links in chat messages must resolve against the session `cwd` first and fall back to the repository root when appropriate.
- **TR-5** — Existing no-silent-retargeting and worktree-removal semantics must be preserved. Worktree removal cleanup must account for both `checkoutPath` and `cwd`; relocating folder-scoped sessions to the main checkout must update both paths and record the original folder in detached origin metadata. Missing-folder validation must not prevent reading persisted transcripts or forking to a live checkout.
- **TR-6** — Path validation (ignored folders, valid in-repo symlinks, `.git`, missing/non-directory, outside-checkout, symlink escapes), legacy `checkoutPath` defaulting, draft lifecycle, session listing and nested submodule/worktree isolation, event/notification routing, attachment resolution, Markdown link resolution, worktree removal relocation, and missing-folder read-only/fork behavior must be covered by automated unit tests; the File Explorer menu action and end-to-end folder-cwd chat flow must be verified by Electron E2E tests against real Git repositories.

## Constraints

### Functional constraints

- **C-1** — Folder validation, draft lifecycle, session listing, attachment preparation, link resolution, and missing-folder read-only viewing must operate locally and offline without network requests.
- **C-2** — Repository-root Agent Chat sessions and managed CLI agent sessions must retain their existing behavior.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using built-in filesystem APIs without introducing native or external dependencies.
- **C-4** — Must remain backwards-compatible with existing persisted JSON session index records that omit `checkoutPath`.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test and Electron E2E test (right-clicking a folder in the File Explorer and choosing **Start a new agent chat here** opens the built-in Agent Chat panel and focuses the composer) |
| FR-2 | Unit tests and Electron E2E test (repeating the action starts a fresh empty draft without resuming an existing folder session, auto-sending, auto-attaching folder context, or persisting an empty session before the first message) |
| FR-3 | Unit tests and Electron E2E test (the first sent message runs backend tools in the selected folder's absolute path while keeping the active repository tab, checkout, branch, and worktree unchanged) |
| FR-4 | Unit tests and Electron E2E test (folder sessions appear under the owning repository's chat list with a relative-folder badge, the header shows folder context with full absolute path on hover, and root sessions keep their existing presentation) |
| FR-5 | Unit tests and Electron E2E test (a session whose folder is removed opens its persisted transcript read-only with a Fork action, does not spawn the backend or accept prompts/model changes, and can be forked into a live checkout) |
| FR-6 | Unit tests and Electron E2E test (ignored folders and valid in-repo directory symlinks succeed, while `.git`, missing/non-directory, outside-checkout, and escaping symlinks are rejected in both renderer and main paths) |
| FR-7 | Unit tests and Electron E2E test (**Add to chat** continues attaching folder context without changing draft folder cwd) |
| TR-1 | Workspace typecheck and unit tests verifying legacy JSON indexes default `checkoutPath` to `cwd` and folder sessions persist `checkoutPath` |
| TR-2 | Unit tests verifying session listing, broadcasts, refreshes, running-agent/notification routing use `checkoutPath`, backend tools use `cwd`, and nested submodule/worktree sessions do not leak |
| TR-3 | Unit tests verifying separate uncommitted draft folder state and proper routing of create/open/prompt/model/archive/delete/abort operations without switching tabs |
| TR-4 | Unit tests verifying repository-relative file/folder/diff attachments resolve against `checkoutPath` without double-prefixing and Markdown relative links resolve against session `cwd` first then repository root |
| TR-5 | Unit tests verifying worktree removal matches both `checkoutPath` and `cwd`, relocates both paths to the main checkout, records the original folder in detached origin metadata, and preserves missing-folder transcripts |
| TR-6 | Passing workspace typecheck, desktop unit test suite, and Electron E2E tests |
