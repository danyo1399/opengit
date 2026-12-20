---
status: implemented
tags: ["#commit", "#git", "#preferences", "#settings", "#ux"]
created: 2026-12-20
updated: 2026-12-20
related: [docs/specs/merge-commit-completion.md, docs/specs/commit-message-checks.md]
---

# Smart amend hint

## Context

When iterating locally on a freshly made commit — fixing a typo, adding a forgotten file, or tightening tests before pushing — users frequently want to amend `HEAD` rather than create a noisy follow-up commit. Today, OpenGit always starts the commit panel with **Amend previous commit** unchecked, requiring users to manually toggle it each time.

This spec (originating in [issue #57](https://github.com/danyo1399/opengit/issues/57)) defines a smart default that automatically enters amend mode when `HEAD` is unambiguously the current user's own most recent unpushed commit, while showing an explicit, one-click undoable hint and offering a preference to disable the behaviour.

## Goals

- Automatically default the commit panel to amend mode when `HEAD` is a single-parent commit authored by the current Git user and not contained in any remote-tracking branch.
- Reuse the existing amend message prefill behaviour so the user immediately sees the commit message being amended.
- Make the automatic amend state unmistakable with a visible **Amending HEAD** hint and one-click undo without a confirmation dialog.
- Let users turn the behaviour off in Preferences.
- Never overwrite a message the user has already started writing or disrupt in-progress Git operations (merge, rebase, cherry-pick, revert) or sequential commits made in the same session.

## Non-goals

- Amending commits that already appear on any remote-tracking branch (which would require a force push).
- Automatically amending root commits (zero parents) or merge commits (two or more parents).
- Automatically amending commits authored by someone other than the repository's configured Git identity.
- Displaying a confirmation dialog when undoing the smart amend hint or when committing an automatically pre-checked amend.
- Running network requests (such as `git fetch`) to check remote branch state beyond locally known remote-tracking refs.

## Functional requirements

- **FR-1** — When the commit panel evaluates `HEAD` and the **Smart amend hint** setting is enabled, `HEAD` must be considered eligible if and only if all three conditions hold:
  1. `HEAD` exists and has exactly one parent commit (neither an unborn branch, nor a root commit with zero parents, nor a merge commit with multiple parents).
  2. `HEAD`'s author matches the repository's effective Git identity (`user.name` and `user.email`, with case-insensitive email comparison).
  3. `HEAD` is not contained in any local remote-tracking branch ref.
- **FR-2** — When `HEAD` is eligible, no Git operation (merge, rebase, cherry-pick, or revert) is in progress, the commit message is currently empty, amend mode is not already active, and smart amend has not been dismissed or suppressed for that `HEAD` SHA, the commit panel must pre-check the **Amend previous commit** toggle, prefill the commit message from `HEAD`, and display a visible **Amending HEAD** hint.
- **FR-3** — The **Amending HEAD** hint must provide a one-click **Undo** action that immediately disables amend mode without a confirmation dialog, clears the auto-prefilled message if the user has not edited it (preserving any user edits), hides the hint, and prevents smart amend from re-activating for the same `HEAD` SHA.
- **FR-4** — Manually unchecking **Amend previous commit** while smart amend is active must hide the **Amending HEAD** hint and prevent smart amend from re-activating for the same `HEAD` SHA.
- **FR-5** — Manually checking **Amend previous commit** by the user must follow the existing manual amend behaviour and must not display the automatic **Amending HEAD** smart-hint banner.
- **FR-6** — When the user has already entered a non-whitespace commit message, or amend mode is already active (such as after squashing commits), smart amend must not overwrite the message or hijack the amend state.
- **FR-7** — After committing or amending from the commit panel, smart amend must not immediately re-activate for the newly created `HEAD` SHA, leaving the commit form empty with amend unchecked for any subsequent commit.
- **FR-8** — If `HEAD` moves to a different commit or ceases to be eligible while smart amend is active (for example, after pushing `HEAD` to a remote branch, switching branches, entering a merge/rebase, or disabling the setting), the commit panel must clear the automatic amend state (clearing the prefilled message if unmodified) so a pushed or ineligible commit is not accidentally amended.
- **FR-9** — The application must provide a **Smart amend hint** preference toggle in Preferences under Git settings, enabled by default. When disabled, smart amend must never auto-enable amend mode or display the **Amending HEAD** hint.

## Technical requirements

- **TR-1** — Smart-amend eligibility detection must live in `@opengit/core` with zero Electron or DOM dependencies, and must be exposed to the renderer over the desktop Git IPC contract.
- **TR-2** — Eligibility detection must fail closed (reporting ineligible) when `HEAD` is unborn, Git identity is unconfigured, or any underlying Git inspection fails.
- **TR-3** — Asynchronous eligibility checks in the commit panel must ignore stale responses that arrive after the repository, `HEAD`, or user amend state has changed.
- **TR-4** — The **Smart amend hint** setting must be persisted as a profile setting and default to enabled when absent from an existing settings file without requiring a migration.
- **TR-5** — Eligibility detection must be verified against real `git` in the core test suite; state-transition and settings logic must be covered by desktop unit tests; and the end-to-end commit panel flow (auto-amend, one-click undo, and setting toggle) must be covered by Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Must operate completely offline using only local repository commits, configuration, and local remote-tracking refs without network calls.
- **C-2** — Must not require any external account or transmit repository data off the machine.

### Technical constraints

- **C-3** — Must run on Node 22+ and Electron across macOS, Linux, and Windows using the configured `git` binary with no new dependencies and without shell interpolation.
- **C-4** — Must remain compatible with existing on-disk settings files that omit the new preference key.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, TR-1, TR-2, C-1, C-2, C-3 | Core real-`git` tests covering single-parent unpushed commit by current user (eligible), unborn repo, root commit (0 parents), merge commit (2 parents), commit by another author, unconfigured Git identity, and commit contained in a remote-tracking branch (all ineligible), plus workspace typecheck. |
| FR-2, FR-3, FR-4, FR-5, FR-6, FR-7, FR-8, TR-3 | Desktop unit tests covering smart-amend activation, one-click undo preserving user edits vs clearing untouched prefill, manual uncheck suppression, existing-message / squash preservation, post-commit suppression, push/branch-change/operation auto-clear, and stale-response cancellation. |
| FR-2, FR-3, FR-9, TR-5 | Electron E2E test verifying an eligible unpushed commit pre-checks Amend, prefills HEAD's message, shows the "Amending HEAD" hint, undoes in one click without a dialog, and respects turning the preference off in Preferences > Git. |
| FR-9, TR-4, C-4 | Desktop unit tests verifying default-on setting normalization and merging when the key is missing or explicitly toggled. |
