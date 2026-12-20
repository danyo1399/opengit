---
status: implemented
tags: ["#agents", "#menu", "#preferences", "#profiles", "#worktrees", "#ux"]
created: 2026-12-20
updated: 2026-12-21
related: [docs/specs/repository-aliases.md, docs/specs/repository-context-menu.md]
---

# Prompt library

## Context

Users repeatedly enter the same instructions into the agent chat composer, CLI-agent terminals, and other text fields. Without a reusable prompt library, those instructions must be retyped or copied from outside the application every time.

A profile- and repository-scoped prompt library lets users save prompts once, keep them out of repository working trees, manage them in Preferences, and insert them from the shared right-click context menu without accidentally submitting them.

## Goals

- Store reusable prompts (`label`, `body`) scoped to either the active profile or a specific repository (keyed by canonical Git common directory so all worktrees share them).
- Persist prompts in `prompts.json` inside the active profile's data directory without ever writing into any repository working tree or `.git` directory.
- Expose a `Prompts ▸` submenu in editable text-field and terminal context menus, listing repository prompts first, then a separator, then profile prompts, then `Manage prompts…`, reusing the existing menu engine for typing-to-filter and match highlighting.
- Offer `Save selection as prompt…` in context menus whenever non-whitespace text is selected, with a scope choice between profile and current repository.
- Insert prompt text at the caret or replace the active selection in editable fields and paste into the PTY for terminals without ever auto-submitting.
- Provide a Preferences › Prompts section for creating, editing, and deleting both repository- and profile-scoped prompts.

## Non-goals

- Team-shared prompts committed to a repository (out of scope for v1).
- Syncing prompts across user profiles or across machines.
- Auto-submitting prompts after insertion or paste.
- Template variables, dynamic placeholders, or prompt expansion syntax.
- Showing prompt menus or forwarding selection text on password inputs.

## Functional requirements

- **FR-1** — Each prompt must store a non-empty `body` and a `label`; when `label` is omitted or whitespace-only, it must default to the first trimmed non-empty line of `body`.
- **FR-2** — Users must be able to create, edit (including changing scope between profile and current repository), and delete both profile-scoped and repository-scoped prompts.
- **FR-3** — Profile-scoped prompts must be available across all repositories while that profile is active, and must remain isolated from other profiles.
- **FR-4** — Repository-scoped prompts must be keyed by the repository's canonical Git common directory so all linked worktrees share the same prompts while other repositories do not see them.
- **FR-5** — The right-click context menu for editable text fields (including the agent chat composer) and active terminals must include a `Prompts` submenu item that displays a visible submenu indicator (such as a right chevron) alongside its label and opens a submenu ordered as: repository prompts, separator (when both groups are non-empty), profile prompts, separator, and `Manage prompts…`.
- **FR-6** — When neither scope has any saved prompts, the `Prompts` submenu must show a disabled `No saved prompts` placeholder followed by a separator and `Manage prompts…`.
- **FR-7** — Typing while the `Prompts` submenu is open must filter its items with match highlighting using the existing menu engine without leaking keystrokes into the underlying field or terminal.
- **FR-8** — Selecting a prompt in an editable field must insert its body at the caret, replacing any active selection, without submitting the enclosing form.
- **FR-9** — Selecting a prompt in a terminal must paste its body into the PTY with trailing newlines stripped so it never auto-submits; the user reviews and presses Enter manually.
- **FR-10** — When non-whitespace text is selected in a non-password text field or terminal, the context menu must include `Save selection as prompt…`, opening a dialog pre-filled with the selected text, an optional label field, and (when a repository is active) a scope choice between profile and current repository.
- **FR-11** — Selecting `Manage prompts…` from the `Prompts` submenu must open Preferences directly to the Prompts section.
- **FR-12** — Password inputs must not display the `Prompts` submenu or `Save selection as prompt…`, and must not forward selected text through the editable context-menu payload.
- **FR-13** — Read-only (non-editable) text controls must omit the `Prompts` submenu while still allowing `Save selection as prompt…` when non-whitespace text is selected.
- **FR-14** — Saving or deleting a prompt must persist across application restarts and broadcast updates to open windows in the same profile.

## Technical requirements

- **TR-1** — Prompt storage must live in `prompts.json` inside the active profile's data directory, written atomically through a serialized write queue, and must never write files into a repository working tree or `.git` directory.
- **TR-2** — On disk, `prompts.json` must store `{ profile: StoredPrompt[], repositories: Record<string, StoredPrompt[]> }` where each entry contains `{ id, label, body }`, repository keys are normalized (forward slashes, trailing slashes stripped), and empty repository buckets are omitted.
- **TR-3** — Reading a missing or malformed `prompts.json` must fail gracefully and fall back to an empty library without crashing startup or losing the ability to save new prompts.
- **TR-4** — The desktop IPC contract must expose `prompts.list(repoCommonDir?)`, `prompts.save(input)`, and `prompts.delete(id)` plus a `prompts:changed` broadcast event carrying the updated prompt library.
- **TR-5** — Prompt normalization, validation, label defaulting, store CRUD (including scope moves and empty-bucket cleanup), submenu ordering, menu filtering, editable insertion fallback, and context-menu builders must be covered by unit tests; full Preferences CRUD, Agent Chat filter/insert/replace without auto-submit, quick capture, terminal paste without auto-submit, `Manage prompts…` navigation, linked-worktree sharing, repository isolation, clean git status, restart persistence, and profile isolation must be covered by an Electron E2E test.

## Constraints

### Functional constraints

- **C-1** — Creating, editing, deleting, filtering, and inserting prompts must work completely offline without network access or hosting-service authentication.
- **C-2** — Prompt data must remain stored solely on the user's machine within the active profile's data directory and must never modify repository contents.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows with no new dependencies.
- **C-4** — Must reuse the existing shared context menu engine and dialog host without introducing a separate menu renderer.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test (default label from first non-empty line, trimming, validation) and Electron E2E test (blank label defaults to first line) |
| FR-2 | Unit test (create, edit in-place, move scope, delete) and Electron E2E test (CRUD in Preferences › Prompts) |
| FR-3 | Electron E2E test (profile prompt appears across repositories in default profile and is absent in another profile) |
| FR-4 | Unit test (normalized common-dir lookup) and Electron E2E test (linked worktree sees repo prompts; second repository does not) |
| FR-5 | Unit test (submenu ordering and separators) and Electron E2E test (visible submenu indicator and submenu ordering in Agent Chat and terminal context menus) |
| FR-6 | Unit test (`No saved prompts` placeholder and `Manage prompts…` footer) |
| FR-7 | Unit test (filter matching and highlight indices) and Electron E2E test (typing inside submenu highlights match and inserts on Enter) |
| FR-8 | Unit test (caret insertion and selection replacement with `input` event) and Electron E2E test (composer insert/replace with zero model requests) |
| FR-9 | Unit test (trailing newline stripping) and Electron E2E test (pasted command appears in terminal without executing until Enter) |
| FR-10 | Unit test (conditional menu item) and Electron E2E test (quick capture dialog pre-fills text and saves to selected repository scope) |
| FR-11 | Electron E2E test (`Manage prompts…` opens Preferences › Prompts) |
| FR-12 | Unit test (password input omits `selectionText`) |
| FR-13 | Unit test (read-only text control omits `Prompts` submenu while keeping `Save selection as prompt…`) |
| FR-14 | Electron E2E test (restart in default profile retains all created/edited prompts) |
| TR-1 | Unit test (temp dir atomic JSON persistence) and Electron E2E test (`prompts.json` exists in profile dir and `git status --porcelain` is empty in repo and worktree) |
| TR-2 | Unit test (key canonicalization, metadata stripping, empty bucket cleanup) |
| TR-3 | Unit test (missing file and corrupt JSON fall back cleanly) |
| TR-4 | Workspace typecheck and Electron E2E test exercising IPC list, save, delete, and live updates |
| TR-5 | Passing workspace typecheck, unit test suite, Electron build, and E2E test run |
