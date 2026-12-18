---
status: implemented
tags: ["#settings", "#profiles", "#worktrees", "#navigation", "#tooltip", "#ux"]
created: 2026-12-18
updated: 2026-12-18
related: [docs/specs/default-branch-override.md]
---

# Per-repository display aliases

## Context

By default, opengit identifies each repository by its folder name on disk (or the stored snapshot name in recents and favorites). When a user works with multiple checkouts or clones that share a folder name, or when a local folder name differs from how they refer to the project, the tab bar, toolbar header, repository lists, and fuzzy finder become ambiguous or unhelpful.

Allowing a per-profile display alias for each repository lets users replace the shown repository name across the interface without renaming directories on disk or altering Git configuration, remote URLs, or stored path-based state.

## Goals

- Persist custom per-repository display aliases in per-profile application settings (`repoAliases`), keyed by each repository's canonical Git common directory so linked worktrees share one alias.
- Resolve aliases dynamically at render time with fallback to the stored snapshot name (`RecentRepo.name`) and then the folder name, without rewriting stored recent, favorite, or workspace entries.
- Display the alias cleanly in place of the local repository name across the tab bar, toolbar repository header and switcher, Repository Management, fuzzy finder, Welcome view, and Launchpad repository tiles, with linked worktree tabs formatted as `alias · worktree`.
- Show the real filesystem path in tooltips on every alias surface.
- Provide `Rename…` and conditional `Reset alias` entry points from the tab context menu, toolbar repository menu, and Repository Management row menu using the existing modal text-prompt pattern.

## Non-goals

- Renaming folders on disk or modifying Git configuration (such as `.git/config` or remote definitions).
- Changing hosting-provider-derived labels such as `owner/repo` in the Launchpad issues table or remote repository titles in the Repository Management details drawer.
- Displaying inline decorations, badges, or parenthetical original folder names alongside an active alias.
- Syncing aliases across user profiles or across machines.
- Replacing path-based identifiers (tab IDs, copy path, reveal in file manager, open in terminal/editor, or stored recent/favorite/workspace records).

## Functional requirements

- **FR-1** — When a repository has an alias configured in the active profile, the system must display the alias in place of the local repository name with no inline decoration showing the original name.
- **FR-2** — When a repository has no alias configured, the system must fall back to its stored snapshot name (`RecentRepo.name`) when available, and otherwise to its folder name.
- **FR-3** — All linked worktrees sharing a repository's Git common directory must share the same alias; renaming or resetting from any worktree must update every view of that repository and its sibling worktrees immediately.
- **FR-4** — In the tab bar, a linked worktree tab for an aliased repository must render as `alias · worktree`, while a main or bare repository tab renders as `alias`.
- **FR-5** — The toolbar repository header must display the active repository's resolved display name, and its recent-repository menu items must display each repository's resolved display name.
- **FR-6** — Repository Management must display resolved display names across open repositories, favorites, workspaces (including workspace creation and editing dialogs), recent repositories, and all repositories, and must filter and sort using those resolved names without persisting aliases into stored favorite or recent entries.
- **FR-7** — The fuzzy finder must display resolved display names for repository entries (favorites and recents) and open repository tabs (formatted as `alias · worktree` for linked worktrees), and allow matching by alias as well as by original name or path.
- **FR-8** — The Welcome view (favorites and recent repositories) and Launchpad local repository tiles must display resolved display names, while GitHub- and forge-derived labels (such as `owner/repo` in the Launchpad issues table and remote `fullName` in the Repository Management details drawer) must remain unchanged.
- **FR-9** — Every alias display surface—tabs, toolbar repository header, toolbar recent-repository menu items, Repository Management rows, fuzzy finder repository and tab items, Welcome view repository rows, and Launchpad repository tiles—must expose the repository's real filesystem path in its tooltip.
- **FR-10** — The repository tab context menu, toolbar repository menu, and Repository Management row menu must each provide a `Rename…` action that opens a modal text prompt pre-filled with the repository's current display name (so both open and unopened repositories can be renamed).
- **FR-11** — Submitting a non-empty name different from the repository's default name in the rename modal must save the trimmed value as the repository's alias; clearing the field (empty or whitespace-only) or submitting the repository's default name must remove the alias and restore the fallback name; cancelling the modal must leave the alias unchanged.
- **FR-12** — The repository tab context menu, toolbar repository menu, and Repository Management row menu must include a `Reset alias` action only when an alias is currently set for that repository; selecting it must immediately remove the alias and restore the fallback name.
- **FR-13** — Aliases must be purely cosmetic: tab IDs, copy-path actions, reveal-in-file-manager, open-in-terminal/editor, and persisted recent-repo, favorite, and workspace entries must remain path-based and unmodified when an alias is set, changed, or cleared.
- **FR-14** — Aliases must be scoped to the active profile and persisted across application restarts; adding, changing, or removing an alias in one profile must not affect another profile.

## Technical requirements

- **TR-1** — Per-repository aliases must be stored as `repoAliases: Record<string, string>` on the profile's `AppSettings`, defaulting to `{}` and following the existing per-repository settings normalization pattern (normalizing path separators and stripping trailing slashes on keys, trimming values, dropping empty/whitespace-only or non-string values, and ignoring malformed containers on load and merge).
- **TR-2** — Alias storage keys must be canonical repository Git common directories (`commonDir`), never working-tree paths of individual linked worktrees. Unopened repository paths must be resolved to their canonical common directory over the desktop IPC contract when needed (reusing open repository handles where available), with a direct `.git` / bare-path lookup fallback for immediate rendering and for repositories that are temporarily unavailable on disk.
- **TR-3** — When renaming an unopened repository whose path is not a valid Git repository and has no existing alias, the system must report an error without mutating stored settings.
- **TR-4** — Settings files written by earlier versions without `repoAliases` must load cleanly as `{}` without destructive migration or data loss.
- **TR-5** — Alias normalization, merging, key lookup, fallback resolution, and linked-worktree formatting must be covered by unit tests; end-to-end rename, linked-worktree sharing, persistence across restart, unopened-repository renaming from Repository Management, tooltips, clearing via modal, `Reset alias` visibility and behavior, and path-based preservation must be covered by an Electron E2E test.

## Constraints

### Functional constraints

- **C-1** — Setting, viewing, resolving, and clearing repository aliases must work completely offline without network access or hosting-service authentication.
- **C-2** — Alias mappings must remain stored solely on the user's machine within the active profile's settings file.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows with no new dependencies.
- **C-4** — Must preserve existing persisted schemas for recent repositories, favorites, and workspaces without rewriting their entries on alias changes.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (alias replaces folder name with no inline original-name decoration across surfaces) |
| FR-2 | Unit test (resolution falls back to stored snapshot name, then folder name) and Electron E2E test |
| FR-3 | Electron E2E test (renaming main repo reflects immediately in linked worktree tab and vice versa) |
| FR-4 | Unit test (tab label formatter) and Electron E2E test (linked worktree tab displays `alias · worktree`) |
| FR-5 | Electron E2E test (toolbar repository header and recent-repo menu show resolved alias) |
| FR-6 | Unit test and Electron E2E test (Repository Management sections show alias, unopened repo can be renamed, favoriting does not persist alias) |
| FR-7 | Electron E2E test (fuzzy finder shows alias for repos and open tabs, matches alias and original name) |
| FR-8 | Electron E2E test (Welcome view and Launchpad repo tile display alias; forge `owner/repo` labels untouched) |
| FR-9 | Electron E2E test (tooltip attributes report real filesystem path on each surface) |
| FR-10 | Electron E2E test (`Rename…` opens pre-filled modal from tab, toolbar, and Repository Management menus) |
| FR-11 | Unit test and Electron E2E test (trimming, saving, clearing to remove, cancelling) |
| FR-12 | Electron E2E test (`Reset alias` hidden when unaliased, visible when aliased, removes alias on click) |
| FR-13 | Electron E2E test (tab ID, copy path, and persisted recent-repo JSON stay unchanged) |
| FR-14 | Electron E2E test (alias persists across app restart in the same profile and is absent in another profile) |
| TR-1 | Unit test (normalization, trimming, invalid input dropping, separator/trailing-slash canonicalization, merge) |
| TR-2 | Unit test (common-dir lookup and unopened-path fallback) and Electron E2E test (unopened repo and linked worktree share alias via `commonDir`) |
| TR-3 | Unit test / Electron E2E test (unavailable non-git path produces error without mutating settings) |
| TR-4 | Unit test (loading/merging settings without `repoAliases` yields `{}`) |
| TR-5 | Passing workspace typecheck, unit test suite, and Electron E2E test |
