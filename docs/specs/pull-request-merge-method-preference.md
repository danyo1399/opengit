---
status: implemented
tags: ["#github", "#pull-requests", "#merge", "#profiles", "#preferences"]
created: 2026-12-14
updated: 2026-12-14
---

# Pull request merge method preference

## Context

When merging a GitHub pull request in OpenGit, the user chooses a merge method (`Create a merge commit`, `Squash and merge`, or `Rebase and merge`) from the methods allowed by the repository. Previously, both the pull request detail view and the Launchpad pull request merge dialog defaulted to the repository's first allowed merge method (`Create a merge commit` when available) every time a pull request was opened, requiring users who prefer squashing or rebasing to re-select their preferred method repeatedly.

Because OpenGit organizes settings, accounts, and open repositories per profile (for example, separating work and personal workflows), remembering the chosen pull request merge method per profile keeps the merge workflow consistent across repositories and restarts without leaking preferences between profiles.

## Goals

- Remember the user's selected GitHub pull request merge method in the active profile's preferences.
- Preselect the active profile's remembered merge method in both the pull request detail view and the Launchpad pull request merge dialog whenever the repository allows it.
- Fall back gracefully to a repository-allowed merge method when a repository disallows the remembered method, without overwriting the profile's stored preference.
- Isolate the remembered merge method per profile and preserve it across application restarts.

## Non-goals

- Per-repository merge method overrides.
- Adding merge method preferences for non-GitHub forges.
- Adding a dedicated control for the pull request merge method in the Preferences view.

## Functional requirements

- **FR-1** — Selecting a merge method in the pull request view must persist that selection as the active profile's preference immediately, even without merging.
- **FR-2** — Opening a pull request view or the Launchpad pull request merge dialog must preselect the active profile's remembered merge method whenever the repository allows it.
- **FR-3** — Selecting a different merge method in the Launchpad pull request merge dialog and confirming the merge must persist that selection as the active profile's preference.
- **FR-4** — When a repository does not allow the profile's remembered merge method, the merge control must fall back to the first merge method the repository allows without overwriting the profile's stored preference unless the user explicitly chooses another option.
- **FR-5** — The remembered merge method must persist across application restarts and remain isolated per profile.
- **FR-6** — A profile with no stored merge method (including existing profiles upgraded from earlier versions) must default to `Create a merge commit` (or the repository's first allowed method when merge commits are disallowed).

## Technical requirements

- **TR-1** — The preference must be persisted in the active profile's application settings as a normalized merge method (`merge`, `squash`, or `rebase`), falling back to `merge` when absent or invalid without requiring migration of existing on-disk settings.
- **TR-2** — Updating the preference must propagate across open views and windows of the same profile without restarting.
- **TR-3** — Normalization, fallback resolution, persistence across restarts, non-overwriting fallback on restricted repositories, Launchpad merge dialog preselection and updating, and per-profile isolation must be covered by unit tests and Electron E2E tests against a stand-in GitHub API.

## Constraints

### Functional constraints

- **C-1** — Merging a pull request must only offer and submit merge methods permitted by the target repository on GitHub.
- **C-2** — All profile preference data must stay local on the machine in the profile's storage directory.

### Technical constraints

- **C-3** — Must run in Electron across macOS, Linux, and Windows and remain compatible with existing on-disk profile settings files without migration.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Electron E2E test (selecting a merge method in the pull request view persists it to the active profile's settings immediately without merging) |
| FR-2 | Electron E2E test (reopening a pull request view and opening the Launchpad merge dialog preselect the profile's remembered merge method when allowed) |
| FR-3 | Electron E2E test (choosing another merge method in the Launchpad merge dialog and confirming the merge submits that method and updates the profile's stored preference) |
| FR-4 | Unit tests and Electron E2E test (when the remembered method is disallowed by a repository, the control falls back to the first allowed method without modifying the stored preference, and restores the remembered method when allowed again) |
| FR-5 | Electron E2E test (remembered merge method survives app relaunch and remains independent across separate profiles) |
| FR-6 | Unit tests and Electron E2E test (fresh or unconfigured profile defaults to `merge`, or the first allowed method if `merge` is disallowed) |
| TR-1 | Unit tests (settings normalization accepts valid merge methods, falls back to `merge` on missing or malformed values, and preserves existing settings) |
| TR-2 | Electron E2E test (updating the preference in one view reflects immediately in other views of the same profile without restart) |
| TR-3 | Passing unit test suite and Electron E2E test suite against the stand-in GitHub API |
