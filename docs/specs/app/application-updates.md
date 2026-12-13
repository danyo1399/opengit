---
status: implemented
tags: ["#app", "#updates", "#releases", "#preview-features", "#rollback"]
created: 2026-12-13
updated: 2026-12-14
---

# Application updates

## Context

Desktop users need a low-noise way to learn when a newer version of opengit is published and reach the release page to download it, without unsolicited downloads or intrusive popups interrupting their work. At the same time, users who want automatic background downloads and in-app restart updates should be able to opt into that flow safely on self-updating install formats.

To serve both expectations, opengit always checks GitHub Releases for new versions, keeps in-app one-click downloading and installing behind an experimental **Preview features** toggle defaulted to off, shows a subtle direct link to the latest release when the toggle is off, and provides full background downloads, confirmation dialogs, and rollback protection when the toggle is on.

## Goals

- Check GitHub Releases automatically in packaged builds and on explicit user request across menus, Command Palette, and Preferences.
- Keep one-click in-app updates behind an experimental **Preview features** toggle defaulted to off.
- When one-click updates are off, notify the user subtly with a direct link to the latest GitHub release instead of an interactive update button or modal interruption.
- When one-click updates are enabled on supported install formats, support background or manual download, explicit restart confirmation with active-workload warnings, and automatic rollback on install or startup failure.
- Support optional release-candidate (`-rc.*`) builds without ever downgrading when opting out.

## Non-goals

- Silent automatic installation or forced restart without explicit user confirmation.
- In-app self-updating on package-managed or portable install formats (such as Flatpak, `.deb`, Windows portable zip, or builds without update metadata).
- Installing arbitrary non-RC prereleases (such as `-alpha.*` or `-beta.*`) or downgrading to an older version.
- Update checks in un-packaged development runs, packaged local development builds, or environments explicitly disabling updates.

## Functional requirements

- **FR-1** — Packaged builds must check for updates automatically after a startup delay and at a recurring interval, and users must be able to trigger an update check on demand from the application menu, Command Palette, and **Preferences**.
- **FR-2** — In-app one-click updates must be controlled by an experimental **Preview features** toggle (**One-click updates**) that defaults to off.
- **FR-3** — When **One-click updates** is off, both background and user-initiated update checks must continue querying GitHub Releases, and the application must not download or install updates in-app.
- **FR-4** — When **One-click updates** is off and a background check detects a newer eligible release, the top bar must display a subtle link to that GitHub release without showing an update pill button or interrupting with a dialog; clicking the link must open the release page directly in the user's browser.
- **FR-5** — When **One-click updates** is off, **Preferences** must disable the automatic-download toggle (explaining that **One-click updates** in **Preview features** enables in-app downloads when supported by the install format) and display a direct link to the latest release instead of an in-app update button when an update is available.
- **FR-6** — When **One-click updates** is off and a user-initiated check finds a newer release, the application must present the available release details with an action to open the GitHub Releases page; when no newer eligible release exists, it must notify the user that they are up to date.
- **FR-7** — When **One-click updates** is enabled on a self-updating install format, the application must show an interactive update action in the top bar and **Preferences**, download updates in the background when automatic download is enabled (or after user confirmation when disabled), and require explicit confirmation before restarting to install.
- **FR-8** — The restart confirmation dialog must display formatted release notes when available and warn the user if active agent chats or open terminals will be stopped by restarting.
- **FR-9** — Turning **One-click updates** off while an update is downloading or ready to install must immediately revert the update state to an available release link, reset application menu and Command Palette labels away from restart-to-update, and prevent in-flight downloads from promoting to ready-to-install or invoking installation.
- **FR-10** — Turning **One-click updates** on while an available update has already been detected must re-check using the in-app updater so downloading and installing work without requiring an application restart.
- **FR-11** — On detect-only install formats (such as Flatpak, `.deb`, Windows portable zip, or builds without update metadata), the application must remain detect-only and open the GitHub Releases page even when **One-click updates** is enabled.
- **FR-12** — Users must be able to opt in to release candidates (`-rc.*`) across all profiles; only stable releases and `-rc.*` prereleases (when opted in) are eligible, non-RC prereleases and drafts must be ignored, and opting out must clear any pending RC update without downgrading an already-installed RC build.
- **FR-13** — Update preferences (automatic download and release-candidate opt-in) must persist app-wide across profiles, whereas **One-click updates** follows the active profile's preview feature settings.
- **FR-14** — In un-packaged development builds, packaged local development builds, or environments that disable updates, update checks and toggles must report the disabled state and reason without contacting the network.

## Technical requirements

- **TR-1** — Version comparison must follow SemVer 2.0.0 precedence and reject non-SemVer tags; updates must never downgrade to an equal or lower version.
- **TR-2** — Release URLs opened externally must be strictly validated to point over HTTPS to the official opengit GitHub repository, falling back to the repository's latest releases URL otherwise.
- **TR-3** — GitHub Releases API checks must use conditional requests (`ETag` / `If-None-Match`), enforce a 15-second network timeout, treat HTTP 404 on `/releases/latest` as up to date, and surface rate-limit errors (HTTP 403/429) on user-initiated checks while keeping background check failures silent.
- **TR-4** — In-app update downloads must verify cryptographic checksums (`sha256` or `sha512`) and load the self-update engine lazily so detect-only and default non-one-click runs never invoke it.
- **TR-5** — Concurrent update checks or downloads must coalesce into a single in-flight operation while preserving user-initiated escalation if a manual action joins a background operation.
- **TR-6** — In-app installations must prepare a backup before applying an update, automatically roll back if installation or post-update startup fails, suppress automatic background re-download of the failed version while allowing newer versions, and surface the rollback outcome on startup.
- **TR-7** — App-wide updater preferences must be written atomically and tolerate missing or corrupt files by falling back to safe defaults (automatic download on, release candidates off), and preview feature settings must normalize missing or non-boolean values to `false`.
- **TR-8** — SemVer and release-candidate gating, release URL validation, detect-only/full/toggle state transitions, and rollback orchestration must be covered by unit tests, and the Preferences, top-bar release-link, and toggle flows must be verified in Electron E2E tests.

## Constraints

### Functional constraints

- **C-1** — Update checks require no GitHub account or authentication token and send no user or repository data beyond a standard application user-agent string.
- **C-2** — The application must never restart or replace itself without explicit user confirmation.

### Technical constraints

- **C-3** — Must support macOS, Windows, and Linux (AppImage, `.deb`, Flatpak) on Node 22+ and Electron without introducing new native dependencies.
- **C-4** — Must preserve backward compatibility with existing on-disk profile settings and app-wide updater configuration files without manual migration.
- **C-5** — Must remain disabled in un-packaged development runs and automated test environments to prevent external network traffic or self-modification during tests.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests (scheduled check lifecycle and manual check invocation) and Electron E2E test (application menu, Command Palette, and **Preferences** update triggers) |
| FR-2 | Unit tests (**Preview features** defaults and normalization) and Electron E2E test (**One-click updates** toggle defaults to off in **Preferences > Preview features**) |
| FR-3 | Unit tests (with one-click updates off, update checks resolve via GitHub Releases without invoking the self-update engine or downloading) |
| FR-4 | Electron E2E test (when one-click updates is off and an update is available, the top bar renders the subtle release link with no update button or dialog, and clicking it records the release URL) |
| FR-5 | Electron E2E test (**Preferences > General > Updates** disables automatic download with the **Preview features** hint and renders the latest-release link instead of an update button) |
| FR-6 | Unit tests (manual check returns an available-release state with its release URL or an up-to-date state) and manual/review check of the release-page confirmation dialog on user-initiated checks |
| FR-7 | Unit tests (full mode with one-click updates enabled downloads in background or on confirmation and installs only when triggered) and Electron E2E test (enabling **One-click updates** switches to the interactive update button and **Restart now** action) |
| FR-8 | Manual and code review check of the restart confirmation dialog (displays flattened release notes and warns on active agent chats or open terminals) |
| FR-9 | Unit tests (toggling one-click updates off while downloading or downloaded reverts to an available-release state with its release URL, resets downloaded-state notifications, and prevents install or late download promotion) and Electron E2E test (toggling off restores the top-bar release link) |
| FR-10 | Unit tests (toggling one-click updates on while an update is available triggers an in-app update check and download) |
| FR-11 | Unit tests (detect-only install formats report detect-only mode and open the validated release URL externally even when one-click updates is enabled) |
| FR-12 | Unit tests (SemVer RC gating, draft/alpha/beta filtering, opt-out clearing pending RC updates without downgrading, and RC-to-stable promotion) |
| FR-13 | Electron E2E test (app-wide updater preferences persist across profiles) and unit tests (per-profile preview feature settings merge and normalize the one-click updates toggle) |
| FR-14 | Unit tests (disabled-reason propagation for dev and environment guards) and Electron E2E test (dev and packaged test runs report disabled without network calls) |
| TR-1 | Unit tests (SemVer 2.0.0 parsing, prerelease precedence, invalid tag rejection, and no-downgrade assertions) |
| TR-2 | Unit tests (HTTPS and official repository validation with fallback to the latest releases URL on untrusted or malformed URLs) |
| TR-3 | Unit tests (`ETag` / `If-None-Match` 304 caching, 404 handling, 403/429 rate-limit error reporting, and silent background check failure handling) |
| TR-4 | Unit tests (checksum enforcement in update file resolution and lazy loading check verifying the self-update engine is not loaded when one-click updates is off) |
| TR-5 | Unit tests (concurrent check coalescing preserving user-initiated escalation) |
| TR-6 | Unit tests (backup preparation, install/startup failure rollback, failed-version suppression, and newer-version recovery) |
| TR-7 | Unit tests (atomic preference persistence with fallback on missing/corrupt files, and preview feature boolean normalization) |
| TR-8 | Passing desktop unit suite and Electron updater E2E suite |
