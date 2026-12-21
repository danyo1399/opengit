---
status: implemented
tags: ["#app", "#git", "#preferences", "#ux", "#macos"]
created: 2026-12-21
updated: 2026-12-21
---

# Runtime prerequisites (Git)

## Context

opengit depends on a working Git executable (`git`) at runtime to inspect, open, clone, create, and operate on repositories. On systems where Git is not installed, is missing from `PATH` (for example on a fresh Windows installation), is configured with an invalid custom executable path, or is older than the minimum supported version (`2.31.0`), the app previously started silently and later failed with cryptic or misleading errors such as `spawn git ENOENT` or `"Not a Git repository"`.

This spec defines how opengit detects Git availability and version at startup and on demand, surfaces clear status and recovery guidance without blocking non-Git views, prevents misleading spawn failures, and updates live without requiring an application restart.

## Goals

- Detect Git availability and version at startup, on manual re-check, and whenever the configured Git executable path changes.
- Discover Git in standard OS installation locations on Windows even when it is absent from the inherited `PATH`.
- Avoid falsely treating the macOS `/usr/bin/git` Xcode Command Line Tools stub as an installed Git binary or triggering unsolicited OS install dialogs.
- Surface a persistent, non-dismissible top banner with platform-appropriate installation guidance and recovery actions whenever Git is missing, invalid, unsupported, or fails to run.
- Keep non-Git views (Preferences, About, Activity log, Bots) accessible while guarding Git-dependent actions against raw spawn errors and misleading repository errors.
- Propagate Git status changes live to the banner, Preferences, About, and repository actions without requiring an application restart.

## Non-goals

- Launching or bundling an in-app Git installer.
- Performing startup prerequisite checks for optional tools (such as `gh`, `glab`, `az`, `acli`, `git-lfs`, `gpg`, `ssh-keygen`, external terminals, editors, formatters, or coding agents); those remain contextual where used.
- Warning on Git versions between `2.31.0` and `2.37.x` (features requiring newer Git degrade gracefully).
- Silently falling back to system Git when a user explicitly configures an invalid custom Git executable path.

## Functional requirements

- **FR-1** — At startup, opengit must check Git availability and version, discovering Git from the configured custom executable path (when set), the refreshed shell `PATH`, or standard Windows Git installation directories when `PATH` does not contain Git.
- **FR-2** — When a user configures an explicit custom Git executable path that does not exist, is not executable, fails to run `--version`, or does not report a valid Git version, opengit must report an invalid custom path status instead of silently falling back to another Git binary.
- **FR-3** — On macOS, opengit must detect when Xcode Command Line Tools are absent before executing `/usr/bin/git`, must not report the `/usr/bin/git` stub as installed Git, and must avoid triggering the operating system's Command Line Tools installation prompt during detection.
- **FR-4** — When Git is older than `2.31.0`, opengit must report an unsupported-version status stating both the detected version and the minimum required version (`2.31.0`); Git versions `2.31.0` and newer must be accepted without warning.
- **FR-5** — Whenever Git status is not ready (`missing`, `invalid-custom-path`, `unsupported-version`, or `error`), the application must display a persistent, non-dismissible banner below the tab bar explaining the issue and offering **Choose Git executable…** and **Re-check** actions, plus platform-specific install guidance (download link to `https://git-scm.com/downloads` and a copyable install command) when Git is missing or unsupported, and a **Use system Git** action when a custom path is invalid.
- **FR-6** — While Git is unavailable or unsupported, attempting to open, clone, create a repository, or open a workspace must show clear guidance instead of raw `spawn git ENOENT` or false `"Not a Git repository"` errors, and startup tab restoration must not emit a flood of error notifications or discard saved tabs.
- **FR-7** — While Git is unavailable or unsupported, non-Git views (**Preferences**, **About**, **Activity log**, and **Bots**) must remain accessible and usable.
- **FR-8** — **Preferences › Git** must provide a native file picker, a **Re-check** action, a **Clear** action (when a custom path is set), and live Git status text reflecting the current version and path or error/warning reason.
- **FR-9** — **About** (and its copied bug-report text) must display `"Not found"` (or `"Not found (<custom path>)"` for an invalid custom path) when Git is unavailable, and an unsupported-version suffix when Git is older than `2.31.0`, instead of malformed version/path strings.

## Technical requirements

- **TR-1** — Git version parsing must extract semantic `major.minor.patch` numbers from vendor-suffixed `git --version` strings (such as `2.47.1.windows.1` and `2.39.5 (Apple Git-154)`) and reject output that does not contain a valid `git version X.Y[.Z]` identifier.
- **TR-2** — Manual re-check and custom `gitPath` updates must refresh the cached search path and broadcast the structured Git status from main to all renderer windows so UI state updates live without restarting.
- **TR-3** — When the Git executable fails to spawn with `ENOENT` or `EACCES` against an existing working directory, the Git engine must reject with a typed, IPC-serializable `GitNotFoundError` rather than a generic spawn error, even when callers allow non-zero Git exit codes.
- **TR-4** — Repository inspection/opening must distinguish Git executable spawn failures (`GitNotFoundError`) from non-repository directories (such as exit code `128`), returning `null` for non-repository or missing directories and throwing `GitNotFoundError` when Git cannot be spawned.
- **TR-5** — On encountering a `GitNotFoundError` during a user action in the renderer, error reporting must present actionable guidance and trigger a background Git status re-check so the persistent banner appears live if Git was removed mid-session.
- **TR-6** — When an absolute Git executable is detected, its parent directory must be included in the `PATH` passed to Git child processes so hooks and subcommands resolve Git even when the OS registry `PATH` changed after launch.
- **TR-7** — Version parsing, cross-platform prerequisite detection (`darwin`, `win32`, `linux`), About formatting, `GitNotFoundError` / `openRepo` separation, and Electron E2E missing/invalid/unsupported Git recovery flows must be covered by automated tests.

## Constraints

### Functional constraints

- **C-1** — Prerequisite detection and error handling must work completely offline without requiring any account or network request.
- **C-2** — Installation guidance must only link to the official Git downloads page and show a copyable CLI command; opengit must not execute OS package managers or installers automatically.

### Technical constraints

- **C-3** — Must support macOS, Windows, and Linux on Node 22+ and Electron without introducing new native dependencies.
- **C-4** — Must remain compatible with existing persisted `settings.json` and `open-tabs.json` files without manual migration.
- **C-5** — Automated E2E tests must be able to simulate missing, invalid, and unsupported Git deterministically without modifying the host machine's system Git installation.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Desktop unit tests covering `PATH` lookup and standard Windows installation directories; Electron smoke test verifying startup detection |
| FR-2 | Desktop unit tests verifying invalid, non-executable, failing, and non-Git custom paths return `invalid-custom-path` without fallback; Electron E2E test with invalid custom `gitPath` |
| FR-3 | Desktop unit tests simulating macOS `/usr/bin/git` with and without Xcode Command Line Tools, asserting the stub is not executed when CLT is absent |
| FR-4 | Desktop unit tests verifying `< 2.31.0` returns `unsupported-version` and `2.31.0` / `2.37.x` return `ok`; Electron E2E test with a `2.25.1` stub executable |
| FR-5 | Electron E2E tests confirming the non-dismissible banner appears for missing, invalid, and unsupported Git with download link, copyable command, **Choose Git executable…**, **Use system Git** (for invalid custom path), and **Re-check** |
| FR-6 | Electron E2E tests verifying Create/Open actions show clear guidance instead of `spawn git ENOENT` or `"Not a Git repository"`, and startup tab restore emits no error flood while preserving saved tabs |
| FR-7 | Electron E2E test opening **About**, **Activity log**, **Preferences**, and **Bots** while Git is missing |
| FR-8 | Electron E2E tests exercising the file picker, **Re-check**, **Clear**, and live status text in **Preferences › Git** |
| FR-9 | Desktop unit tests for About formatting across missing, invalid custom path, unsupported version, and error statuses, plus Electron E2E check of **About** while missing and after recovery |
| TR-1 | Desktop unit tests covering vendor-suffixed and invalid `--version` outputs |
| TR-2 | Desktop unit test verifying search path refresh forwarding and Electron E2E tests confirming live banner dismissal without restart after **Re-check**, Browse, or Clear |
| TR-3 | Core unit tests verifying `GitNotFoundError` is thrown and JSON-serializable on `ENOENT` and `EACCES` |
| TR-4 | Core unit tests verifying `openRepo` throws `GitNotFoundError` when Git cannot spawn while returning `null` for non-repository and missing directories |
| TR-5 | Code review and renderer error handling flow triggering `recheckGit()` on `GitNotFoundError` |
| TR-6 | Code review of main-process `configureGit` environment propagation |
| TR-7 | Passing core unit suite, desktop unit suite, typecheck, build, and Electron E2E tests for Git prerequisites |
