---
status: implemented
tags: ["#branches", "#git", "#preferences", "#worktrees", "#cleanup"]
created: 2026-12-15
updated: 2026-12-15
related: [docs/specs/tools/merged-branch-cleanup.md, docs/specs/agents-panel-merged-worktree-detection.md]
---

# Per-repository default branch override

## Context

By default, opengit infers a repository's default branch from local Git state—Gitflow configuration, remote `HEAD` symbolic references (`refs/remotes/<remote>/HEAD`), conventional names (`main`, `master`), and finally the checked-out branch. In repositories where the hosting server's default branch cannot be changed (for example, company policy or mirrored repositories), or where the team's integration branch is `develop` while the remote `HEAD` still points to `main`, every workflow that infers the default branch falls back to the wrong target unless the user manually runs `git remote set-head` and remembers not to reset it.

Allowing users to configure an explicit per-repository default branch override stored in local Git configuration (`opengit.defaultBranch`) ensures all default-branch consumers honor the user's integration branch without mutating Git's remote `HEAD` symbolic references, while clearing the override immediately restores automatic detection.

## Goals

- Allow setting and clearing an explicit default branch override per repository from **Preferences → Git** and from local or remote branch context menus.
- Honor a valid, resolvable override across every default-branch consumer—comparison pickers, pull/merge request base defaults, AI agent sessions and chat context, commit-graph Auto branch-base fallback, target conflict prevention, worktree merged/unpushed status, and merged-branch cleanup protection and quick picks.
- Store the override in local Git configuration (`opengit.defaultBranch`) so linked worktrees share it automatically and user `includeIf` rules remain readable without modifying `refs/remotes/<remote>/HEAD`.
- Degrade gracefully when an override is unset, empty, invalid, or refers to a branch that no longer exists, and synchronize live across linked worktrees and external `.git/config` edits.

## Non-goals

- Modifying or rewriting `refs/remotes/<remote>/HEAD` symbolic refs when setting or clearing the override.
- Automatically updating `opengit.defaultBranch` when a local branch is renamed or deleted (a missing branch triggers clean fallback and a stale-override warning in Preferences).
- Adding override badges to commit-graph ref pills, which keep displaying literal Git refs (`refs/remotes/<remote>/HEAD` when enabled).
- Persisting the override in Electron application settings or syncing it across machines outside Git config.

## Functional requirements

- **FR-1** — The system must allow users to set and clear a per-repository default branch override from **Preferences → Git** (via a filterable branch selector with an `Auto (<detected>)` option and an explicit clear control) and from local and remote branch context menus ("Set as default branch" / "Clear default branch override").
- **FR-2** — Setting or clearing the override must write or unset the local Git configuration key `opengit.defaultBranch` and must never create, modify, or delete any `refs/remotes/<remote>/HEAD` symbolic ref.
- **FR-3** — When `opengit.defaultBranch` resolves to an existing local or remote-tracking branch, all default-branch consumers must prioritize it ahead of Gitflow branches, remote `HEAD`, and `main`/`master` fallbacks:
  - General default-branch selection (Compare base picker, Agent session base branch, AI chat branch/tag explanation base) must prefer a local branch of that name over a remote-tracking branch of the same name (returning `<remote>/<name>` when only a remote-tracking ref exists, unless local-only branches are required), skip it when it equals an excluded branch, and honor remote priority (default remote, then `origin`, then alphabetical).
  - Pull/merge request creation must select the override branch name (even when only a remote-tracking branch exists) ahead of Gitflow targets and remote `HEAD`, except when an explicit target branch is supplied by the caller (such as drag-and-drop) or when the override equals the head branch.
  - Worktree checkout status summaries (merged-into-default detection, merged commit detection, and unpushed commit counts without upstream) must evaluate against the override's remote-tracking and/or local refs and treat a worktree checked out on the override branch itself as the default branch.
  - Agent chat branch/tag `<git-context>` base selection and merged-PR fetch gating must include and prioritize the override branch.
  - Branch-base fallback resolution (when reflog creation history is unavailable) and target-conflict branch selection (when allowed by configured base-branch patterns) must prioritize the override branch ahead of remote `HEAD` and `main`/`master`.
  - Merged-branch cleanup must mark both `refs/heads/<override>` and `refs/remotes/*/<override>` as protected default branches (`Default`) and prioritize the override first in quick-pick target suggestions.
- **FR-4** — When `opengit.defaultBranch` is unset, empty, whitespace-only, or invalid, every consumer must behave identically to automatic detection (`gitflow.develop` → remote `HEAD` → `gitflow.main` → `main` → `master` → checked-out local branch).
- **FR-5** — When `opengit.defaultBranch` names a branch that no longer exists locally or on any remote (including after a local branch rename), every consumer must silently fall back to automatic detection without throwing errors, and **Preferences → Git** must display the stale configured value alongside a visible warning and clear control.
- **FR-6** — The system must indicate the active override in **Preferences → Git** (showing the effective branch and source), on the matching branch row(s) in the Left Panel with an explanatory tooltip, and on protected default rows in Merged Branch Cleanup, without adding extra indicators to commit-graph ref pills.
- **FR-7** — Changes to `opengit.defaultBranch` (whether performed in the UI, in a sibling linked worktree tab, or externally via the `git config` CLI) must synchronize open repository tabs automatically and immediately invalidate cached branch-base and target-conflict state.

## Technical requirements

- **TR-1** — Reading, normalizing, validating, and writing `opengit.defaultBranch`, along with branch-base fallback, target-conflict fallback ranking, and merged-branch default protection, must live in `@opengit/core` with no Electron or DOM dependencies and be exposed over the desktop Git IPC contract.
- **TR-2** — Reading the override must query effective repository Git configuration so `includeIf` rules and linked worktrees resolve consistently, while UI writes must target local repository config (`--local`), trim whitespace, strip any accidental `refs/heads/` prefix, reject malformed ref names on write, and return `null` without throwing on malformed or empty stored values.
- **TR-3** — Repository file-watching classification must treat changes to Git config files (`config` and `config.worktree`, without matching arbitrary working-tree files) as ref-level changes so open repository tabs reload refs, config, and cached branch bases automatically.
- **TR-4** — Core override reading/writing, branch-base fallback, target-conflict selection, and merged-branch protection must be verified against real `git` in the core suite; shared precedence, worktree checkout status, attachment base resolution, cleanup quick picks, watcher config classification, and store cache invalidation must be covered by desktop unit tests; and the interactive override workflow (menu, Preferences, stale warning, and clearing without mutating remote `HEAD`) must be verified by an Electron E2E test.

## Constraints

### Functional constraints

- **C-1** — Setting, reading, resolving, and clearing the per-repository default branch override must work completely offline without network access or hosting-service authentication.
- **C-2** — All override configuration must remain local to the repository's Git config on the user's machine.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using the repository's configured `git` binary with argument arrays (no shell interpolation) and no new native dependencies.
- **C-4** — Must preserve the existing `getDefaultBranch(repo, remote)` contract that returns `null` when `refs/remotes/<remote>/HEAD` is absent or non-symbolic.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (sets and clears override via branch context menu and Preferences → Git filterable select / Clear button) |
| FR-2 | Core real-`git` tests and Electron E2E test (`opengit.defaultBranch` written locally and `refs/remotes/origin/HEAD` remains unchanged) |
| FR-3 | Core real-`git` tests (branch base, target conflicts, merged-branch protection), desktop unit tests (shared precedence, PR base selection, worktree status, agent attachments, cleanup quick picks), and Electron E2E test |
| FR-4 | Core real-`git` tests and desktop unit tests (unset, empty, and whitespace-only config preserve automatic precedence) |
| FR-5 | Core real-`git` tests, desktop unit tests (stale override falls back without errors), and Electron E2E test (Preferences displays stale warning and clear button) |
| FR-6 | Electron E2E test (Left Panel row indicator and Preferences helper text reflect override; commit-graph ref pills unchanged) |
| FR-7 | Desktop unit tests (config file change classification and store `branchBase` cache invalidation) and Electron E2E test (external `git config` edit updates UI) |
| TR-1 | Workspace typecheck (`pnpm typecheck`) verifying core package purity and desktop IPC types |
| TR-2 | Core real-`git` tests (normalization, `refs/heads/` stripping, invalid ref rejection on write, silent `null` on invalid config, linked-worktree sharing) |
| TR-3 | Desktop unit tests (watcher classification maps Git `config` and `config.worktree` to ref-level refreshes while keeping working-tree files as `worktree`) |
| TR-4 | Passing core real-`git` suite, desktop unit suite, and Electron E2E suite |
