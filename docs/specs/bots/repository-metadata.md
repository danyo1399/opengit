---
status: implemented
tags: ["#bots", "#tools", "#git", "#branches", "#worktrees"]
created: 2026-12-26
updated: 2026-12-26
related: [docs/specs/bots/bots.md, docs/specs/bots/repository-search.md, docs/specs/default-branch-override.md, docs/specs/repository-aliases.md]
---

# Bot repository metadata and effective default branch

## Context

Bots inspecting local repositories previously saw only paths, display aliases, membership flags, and basic Git working-tree or branch lists. OpenGit's effective default branch (which honors the per-repository `opengit.defaultBranch` override ahead of Gitflow and remote `HEAD`), repository-level OpenGit settings, Gitflow configuration, remotes, and user-pinned branches and worktrees were either omitted from bot tool responses or stored only in renderer browser storage where headless bots and the main process could not read them.

Because bot tools send only their rendered text output to the AI model while structured details serve transcript and UI consumers, effective repository metadata must be resolved from a shared main-process source of truth and surfaced clearly in readable tool text alongside structured details.

## Goals

- Persist pinned branches/refs and pinned worktrees in profile-scoped main-process storage keyed by normalized repository common directory so open windows, headless bots, and restarts share a single source of truth.
- Resolve OpenGit's effective default branch consistently across repository and Git bot tools, honoring `opengit.defaultBranch` override precedence and surfacing source and stale-override state.
- Enrich `list_repositories`, `git_status`, and `git_list_branches` with model-visible effective default branch and pinned-branch metadata without breaking existing sorting, filtering, search, or bounded output behavior.
- Expose a read-only `get_repository_info` bot tool returning complete OpenGit and Git repository metadata with remote credentials stripped or redacted.

## Non-goals

- Bot mutation tools for editing aliases, pinned refs, pinned worktrees, favorites, workspaces, repository settings, or default branch overrides.
- Extending `list_repositories` query matching beyond existing name, alias, and path matching.
- Exposing raw remote credentials, tokens, passwords, or managed secret values.
- Changing OpenGit's canonical default-branch resolution precedence.

## Functional requirements

- **FR-1** — The system must resolve a repository's effective default branch using OpenGit's canonical precedence: configured `opengit.defaultBranch` override (when the referenced local or remote-tracking branch exists), then Gitflow `develop`, then remote `HEAD`, then Gitflow `main`, then `main` or `master` fallback, then the currently checked-out branch, and must never rely on raw `git symbolic-ref` or hard-coded branch names as the OpenGit default.
- **FR-2** — When a configured `opengit.defaultBranch` override refers to a branch that no longer exists, the system must fall back to automatic resolution without failing and must surface both the stale override value and `defaultBranchOverrideStale: true`.
- **FR-3** — Pinned branches/refs (ordered full Git ref names) and pinned worktrees (ordered normalized worktree paths) must be stored in profile-scoped main-process storage keyed by normalized repository common directory, synchronized across open windows on updates, and persisted across app restarts so headless bots read the same pins without an open repository tab.
- **FR-4** — Legacy pinned-ref and pinned-worktree entries previously stored in renderer `localStorage` (including legacy per-worktree keys) must be migrated once into the profile's main-process pin store—resolving legacy worktree paths to their repository common directory and preserving existing main-store pin order ahead of migrated entries—and removed from `localStorage` only after migration succeeds.
- **FR-5** — `list_repositories` must preserve existing search matching (`name`, `alias`, `path`), combinable filters, sorting, and bounded output truncation while adding model-visible `default: <branch>` (when resolvable) and ordered, safely bounded `pinned: <labels>` annotations to returned entry lines, and including full structured repository metadata in per-entry `details`.
- **FR-6** — `list_repositories` must resolve Git default-branch and repository Git metadata only for repositories actually returned after filtering and searching, and must skip missing, unreadable, or unborn repositories gracefully without failing the list response.
- **FR-7** — Bot sessions must expose a read-only `get_repository_info(repoPath)` tool returning a readable key/value text summary and structured `details` covering identity and layout (`path`, `canonicalRoot`, `name`, `alias`, `webUrl`, `commonDir`, `isBare`, `isLinkedWorktree`, `mainWorktreePath`, `isShallow`, `usesLfs`), effective default branch metadata (`defaultBranch`, `defaultBranchSource`, `defaultBranchOverride`, `defaultBranchOverrideStale`), ordered pinned refs/branches (full ref names and short labels) and pinned worktrees, membership status (`open`, `watched`, `active`, `favorite`, `recent`, `lastOpened`, `workspaces`), repository-level OpenGit settings (conflict-prevention overrides and Live Server roots), Gitflow configuration when initialized, and remotes.
- **FR-8** — When `get_repository_info` is called with a linked worktree path, it must resolve shared repository metadata by normalized common directory (including alias, pins, settings, and repository membership); when called with a known repository path that is missing on disk, it must return stored OpenGit metadata with `exists: false` and a missing indication; when called with an unknown path that is not a Git repository, it must return a readable error result (`isError: true`).
- **FR-9** — `git_status` must include the effective default branch—and its resolution source and stale-override details when applicable—in both model-visible text and structured `details`.
- **FR-10** — `git_list_branches` must mark the effective default branch (`[default]` in text, `isDefault: true` in `details`) and pinned branches/refs (`[pinned]` in text, `isPinned: true` in `details`) using full ref names so local and remote-only defaults and pins are distinguished consistently, while preserving existing current-branch markers, upstream ahead/behind markers, and branch ordering.
- **FR-11** — All remote fetch and push URLs returned in repository metadata text and structured `details` must strip or redact embedded credentials (userinfo, passwords, personal access tokens, and credential query parameters) while preserving clean repository addresses.

## Technical requirements

- **TR-1** — `get_repository_info`, `list_repositories`, `git_status`, and `git_list_branches` must remain registered under the `opengit-read` category with `approval: 'none'`, `readOnlySafe: true`, and `mutating: false`, and must never write mutating `bot` activity-log entries.
- **TR-2** — Repository metadata aggregation, effective default branch resolution, alias and settings lookup, pinned metadata lookup, and remote URL credential sanitization must be composed through a single shared main-process repository metadata resolver reusing OpenGit's canonical default-branch resolution contract so all tools remain consistent.
- **TR-3** — Main-process pinned metadata persistence must store normalized, deduplicated ordered lists per profile in atomic serialized writes with IPC read/write/migration endpoints and typed event-bus broadcasts to renderer windows, requiring no SQLite schema migration for `opengit.sqlite` or `bots.sqlite`.
- **TR-4** — Repository path deduplication and lookup must reconcile canonicalized symlink paths and worktree common directories across macOS, Linux, and Windows path conventions without triggering redundant repository inspections for filtered-out entries.
- **TR-5** — Output text for `list_repositories`, `get_repository_info`, `git_status`, and `git_list_branches` must remain bounded by the existing line and byte truncation limits, and inline pinned-branch summaries in `list_repositories` must cap displayed labels and length with an omitted-count suffix.
- **TR-6** — Default-branch override precedence and edge cases (override, Gitflow, remote `HEAD`, fallback, current branch, stale override, unborn, detached `HEAD`, missing path), remote URL credential redaction, main-process pin storage IPC and broadcasts, one-time `localStorage` migration and failure preservation, `list_repositories` enrichment and post-filter resolution, `get_repository_info` metadata and error/missing handling, `git_status` / `git_list_branches` markers including remote-only refs, and read-only permission/activity-log invariants must be covered by desktop unit tests against real `git`; UI branch/worktree pinning persisted across app restart and verified by a headless bot without an open repository tab alongside default-branch override, alias, membership, repo settings, and redacted remotes must be covered by an Electron E2E test.

## Constraints

### Functional constraints

- **C-1** — All repository metadata resolution, pin persistence, and bot inspection tools must operate completely locally and offline without requiring network access or external accounts.
- **C-2** — Credentials embedded in remote URLs and managed profile secrets must never be exposed in bot tool text, structured details, transcripts, or logs.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows with no new runtime dependencies and no `opengit.sqlite` or `bots.sqlite` schema migrations.
- **C-4** — Must preserve existing `list_repositories`, `git_status`, and `git_list_branches` argument schemas, default ordering, and search/filter contracts.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests against real `git` verifying override > Gitflow develop > remote `HEAD` > Gitflow main > fallback > current precedence without relying on raw `symbolic-ref` |
| FR-2 | Unit tests against real `git` verifying stale `opengit.defaultBranch` override falls back to automatic detection with `defaultBranchOverrideStale: true` |
| FR-3 | Unit tests for main-process pin store persistence/broadcasts and Electron E2E test verifying UI-pinned branches and worktrees persist across restart and are read by a headless bot with no open repository tab |
| FR-4 | Unit tests verifying one-time migration of `opengit.pinned-refs:*`, `opengit.pinned-worktrees:*`, and legacy per-worktree keys, order preservation, cleanup after success, and retention on failure |
| FR-5 | Unit tests verifying enriched `list_repositories` text (`alias`, `default:`, bounded `pinned:`) and full structured `details` while preserving search, filters, sorting, and truncation |
| FR-6 | Unit tests confirming Git branch resolution runs only for returned repositories after filtering/searching and unborn/missing repositories succeed gracefully |
| FR-7 | Unit tests and Electron E2E test verifying `get_repository_info` text and structured `details` across identity/layout, default branch, pins, membership, repo settings, Gitflow, and remotes |
| FR-8 | Unit tests verifying linked worktree common-dir resolution, known missing repo returning `exists: false`, and unknown path returning `isError: true` |
| FR-9 | Unit tests and Electron E2E test verifying `git_status` text and `details` report effective default branch, source, override, and stale state |
| FR-10 | Unit tests and Electron E2E test verifying `git_list_branches` `[default]`/`[pinned]` markers and `isDefault`/`isPinned` fields for local and remote-only refs |
| FR-11 | Unit tests and Electron E2E test confirming embedded HTTP(S)/SSH/SCP credentials and secret query parameters are stripped/redacted from remote URLs |
| TR-1 | Unit tests and Electron E2E test confirming `opengit-read`, `approval: 'none'`, `readOnlySafe: true`, `mutating: false`, and zero mutating `bot` activity-log entries |
| TR-2 | Code review and unit tests verifying shared resolver composition across all four bot tools |
| TR-3 | Unit tests verifying atomic profile-scoped persistence, order preservation, deduplication, and broadcast payloads without SQLite migrations |
| TR-4 | Unit tests and Electron E2E test verifying symlink/realpath deduplication and non-redundant inspection across filtered repository sets |
| TR-5 | Unit tests verifying bounded inline pinned-branch formatting and bounded tool output truncation |
| TR-6 | Passing desktop unit suite and Electron E2E suite |
