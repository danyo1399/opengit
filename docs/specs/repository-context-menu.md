---
status: implemented
tags: ["#menu", "#branches", "#worktrees", "#remote", "#navigation", "#ux"]
created: 2026-12-19
updated: 2026-12-20
related: [docs/specs/repository-aliases.md, docs/specs/default-branch-override.md]
---

# Repository context menu

## Context

Users interact with repositories across several surfaces in opengit—the toolbar repository header, open repository tabs, Repository Management rows, the Welcome screen, and Launchpad repository tiles. Previously, each surface assembled its own ad-hoc menu: the toolbar header had no right-click menu, Launchpad and Welcome offered only minimal actions, and switching back to a repository's default branch or opening its hosting page in a browser required navigating into branch or remote lists first.

Providing one consistent repository context menu across every repository surface gives users predictable access to common repository actions, adds a repo-scoped "Switch to `<default branch>`" action targeting the primary worktree, and adds "Open in browser" derived from the repository's default remote alongside the existing per-repository alias actions.

## Goals

- Present one consistent repository context menu across the toolbar repository header (both left-click picker and right-click), repository tabs, Repository Management rows, Welcome lists (favorites and recent repositories), and Launchpad repository tiles.
- Provide a repo-scoped `Switch to <default branch>` action that checks out the resolved default branch in the repository's main worktree—even when invoked from a linked worktree tab or an unopened repository—reusing existing default-branch resolution and checkout safeguards.
- Provide an `Open in browser` action that opens the hosting web page derived from the repository's default remote, hidden when no remote or forge-derivable web URL exists.
- Reuse the existing `Rename…` and conditional `Reset alias` actions defined in `docs/specs/repository-aliases.md` without duplicating or altering their behavior.

## Non-goals

- Re-specifying or changing per-repository display alias behavior, persistence, or modal prompts (governed by `docs/specs/repository-aliases.md`).
- Re-specifying or changing default-branch override precedence or Git config storage (governed by `docs/specs/default-branch-override.md`).
- Adding new hosting-provider authentication flows or network requests to resolve remote web URLs or default branches.
- Checking out the default branch into a linked worktree in place; `Switch to <default branch>` always targets the main worktree.
- Introducing new IPC endpoints or third-party dependencies.

## Functional requirements

- **FR-1** — Every repository surface—the toolbar repository header, open repository tabs, Repository Management rows, Welcome favorites and recent repository lists, and Launchpad repository tiles—must attach a right-click context menu built from a single shared repository menu definition.
- **FR-2** — Right-clicking the toolbar repository header must open the same menu that left-clicking the toolbar repository picker opens, containing the shared repository actions followed by the toolbar's recent-repository and open/clone/create entries.
- **FR-3** — The shared repository context menu must present its actions in the following order, with separators between groups and without leading, trailing, or consecutive duplicate separators:
  1. `Open repository` (shown on list surfaces—Repository Management, Welcome, and Launchpad; omitted on the active toolbar repository header and already-open repository tabs)
  2. `Open in terminal`
  3. `Open in editor`
  4. `Reveal in file manager`
  5. `Copy path`
  6. `Open in browser` (conditional; see FR-10)
  7. Separator (when the default-branch item is present)
  8. `Switch to <default branch>` (conditional; see FR-4 through FR-9)
  9. Separator
  10. `Rename…` and conditional `Reset alias` (per `docs/specs/repository-aliases.md`)
  11. Optional surface-specific trailing actions after a separator (such as `Close` on tabs, favorites/list removal on Welcome, Launchpad, and Repository Management, or recent-repository switcher items on the toolbar header).
- **FR-4** — The default-branch action label must display the resolved default branch's short name in the form `Switch to <branch>` (for example, `Switch to main`), resolving via the existing precedence (`opengit.defaultBranch` override → Gitflow → remote `HEAD` → `main`/`master` fallback) without treating an arbitrary currently checked-out branch as a default branch.
- **FR-5** — When no default branch resolves from override, Gitflow, remote `HEAD`, or `main`/`master` fallback, or when the repository is bare with no main working tree, the `Switch to <default branch>` item must be hidden.
- **FR-6** — The `Switch to <default branch>` item must be disabled when:
  - the menu is already scoped to the main worktree and the main worktree is already checked out on the resolved local default branch;
  - the resolved local default branch is checked out in a secondary (linked) worktree, because checking it out in the main worktree is not possible without mutating another worktree; or
  - the main worktree is not yet on the resolved default branch and an in-progress Git operation (such as a stopped merge, rebase, cherry-pick, or revert) is active in the main worktree.
  When invoked from a linked worktree while the main worktree is already checked out on the resolved default branch, the item must remain enabled so selecting it navigates to the main worktree.
- **FR-7** — Selecting `Switch to <default branch>` must always target the repository's main worktree, even when invoked from a linked worktree tab or an unopened repository list entry; if the main worktree tab is not already active, the system must open and focus the main worktree tab (without creating a new or duplicate worktree) and check out the default branch there if it is not already checked out.
- **FR-8** — When the resolved default branch exists only as a remote-tracking branch (no local branch of that name yet) and the resolution source is explicit (`override`, `gitflow`, or `remote-head`), selecting `Switch to <default branch>` must automatically create the local tracking branch and check it out without extra confirmation; when the resolution source is weak (`fallback`) and no local branch exists yet, the system must prompt the user for confirmation before creating and checking out the local branch.
- **FR-9** — Checking out the default branch when the main worktree is not already on it must reuse the application's standard checkout workflow so dirty working trees (autostash/discard) and undo/redo history behave consistently with normal branch checkouts; if the default branch is checked out in a secondary worktree when execution runs, the action must abort with a warning rather than mutating or switching to the secondary worktree.
- **FR-10** — The `Open in browser` item must derive the hosting web page URL from the repository's default remote (falling back to push URL when fetch URL is absent or non-web) and must be hidden when the repository has no remotes or when the default remote has no web-derivable hosting URL (such as a local filesystem path or `file://` URL).
- **FR-11** — Selecting `Open in browser` must open the derived repository web page URL in the system default browser and display an error notification if launching the external browser fails.

## Technical requirements

- **TR-1** — Repository inspection results exposed over the existing repository inspection IPC contract must include the default remote's derived web URL (or `null` when unavailable) without introducing any new IPC channels.
- **TR-2** — For open repositories, `Open in browser` and `Switch to <default branch>` must read live repository state from the open repository store; for unopened repositories, the menu must reuse the existing repository inspection IPC with renderer-side caching and existing read-only Git IPC queries to resolve the remote web URL and default-branch state without opening a tab until an action requires it.
- **TR-3** — Default-branch switch resolution (label, source classification, remote-only local creation detection, enabling navigation from a linked worktree when the main worktree is already on the default branch, disabling when already on the main worktree with the default branch checked out, disabling when the default branch is checked out in a secondary worktree, and stopped-operation disabling) and shared menu composition (item order, conditional omission, and separator tidying) must be covered by unit tests.
- **TR-4** — End-to-end interactive behavior—right-clicking the toolbar repository header and repository tabs, switching to the default branch in the main worktree while a linked worktree tab is active (both when the main worktree is on another branch and when it is already on the default branch), disabling the item when the default branch is checked out in a secondary worktree, renaming/resetting aliases from the shared menu, and hiding/showing `Open in browser` based on remote presence—must be verified by an Electron E2E test.

## Constraints

### Functional constraints

- **C-1** — Building the repository context menu, resolving the default branch, switching to the default branch, and deriving remote web URLs must work offline using local Git state without network requests or hosting-provider authentication (only opening the URL in the external browser requires connectivity to load the remote page).
- **C-2** — Switching to the default branch from a linked worktree must leave the linked worktree's checkout and branch unmodified.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows with no new dependencies and no new IPC endpoints beyond extending the existing repository inspection payload.
- **C-4** — Must preserve existing surface-specific behaviors and accessibility contracts across tabs, the toolbar header, Repository Management, Welcome, and Launchpad.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test (shared menu builder) and Electron E2E test (context menu opens across repository surfaces) |
| FR-2 | Electron E2E test (left-click and right-click on toolbar repository header present the same menu items) |
| FR-3 | Unit test (exact item ordering, `includeOpen` toggling, conditional items, and separator tidying) |
| FR-4 | Unit test (label formats as `Switch to <branch>` across override, Gitflow, remote `HEAD`, and fallback sources) and Electron E2E test |
| FR-5 | Unit test (hidden when source is `current`/`none` or repository is bare) |
| FR-6 | Unit test (disabled when on main worktree already on default, when default branch is checked out in a secondary worktree, or when main worktree needs checkout with a stopped operation; enabled from a linked worktree when main worktree is already on default) and Electron E2E test |
| FR-7 | Unit test and Electron E2E test (invoking `Switch to <default>` while a linked worktree tab is active opens/focuses the main worktree tab without creating a duplicate worktree, checks out the default branch when needed, and navigates directly when main is already on default while leaving the linked worktree untouched) |
| FR-8 | Unit test (automatic local branch creation for strong sources; confirmation required only when creating a local branch from a weak `fallback` source) |
| FR-9 | Unit test (delegates to standard checkout with local-branch creation enabled; aborts with warning if default branch is checked out in a secondary worktree) and Electron E2E test |
| FR-10 | Unit test (default remote web URL derivation, omission for missing/local remotes) and Electron E2E test (`Open in browser` hidden without remote, shown and opens URL with GitHub remote) |
| FR-11 | Unit test (external browser launch and error reporting) and Electron E2E test (records opened URL) |
| TR-1 | Workspace typecheck and unit test verifying repository inspection returns derived `webUrl` without new IPC channels |
| TR-2 | Unit test (open store vs unopened inspect-and-cache path) and Electron E2E test |
| TR-3 | Passing desktop unit test suite |
| TR-4 | Passing Electron E2E test suite |
