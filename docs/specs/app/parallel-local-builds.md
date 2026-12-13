---
status: implemented
tags: ["#app", "#local-builds", "#macos", "#packaging"]
created: 2026-12-14
updated: 2026-12-14
related: [docs/specs/app/application-updates.md]
---

# Parallel local builds

## Context

Developers working on opengit often run a released GitHub Release build of the desktop application for daily work while building and testing local changes from source. Installing a locally packaged build under the same application name, bundle identifier, URL scheme, and user-data directory as the release build causes the two copies to overwrite each other, collide on single-instance locking, share credentials and settings across different code-signing identities, and trigger update prompts against GitHub Releases.

Parallel local builds solve this by packaging and installing a distinct local copy of the macOS desktop application alongside the release installation with an independent name, bundle identifier, icon, application data folder, and disabled self-updater.

## Goals

- Allow building and installing a local macOS `.app` bundle side-by-side with the GitHub Release build (`opengit.app`), defaulting to `opengit Dev`.
- Support overriding the local application name (and optionally bundle identifier) so multiple local or branch builds can coexist.
- Visually distinguish local builds with a generated local application icon.
- Keep the local build's user-data directory, session storage, single-instance lock, window titles, and menus isolated from the release build.
- Prevent local builds from checking for or installing updates or hijacking `opengit://` deep links from the release installation.
- Keep the repository working tree clean during local builds without modifying tracked manifest files.

## Non-goals

- Supporting local installation flows for Windows or Linux (macOS only for now).
- Apple Developer ID signing or notarization of local builds.
- Sharing user settings, profiles, keychain secrets, or single-instance locks with the release installation.
- Enabling in-app self-updates or GitHub Release polling in local builds.

## Functional requirements

- **FR-1** — Local builds must default to the application name `opengit Dev` and allow overriding the name via a command-line option so multiple local builds can be installed simultaneously.
- **FR-2** — Local builds must reject names or bundle identifiers that collide with the release application (`opengit` and `ai.opengit.desktop`, case-insensitive) or contain invalid path or control characters.
- **FR-3** — Local builds must use a distinct generated application icon derived from the main application icon so local builds are visually distinguishable from the release app in Finder, the Dock, and app switchers.
- **FR-4** — Local builds must isolate runtime identity from the release app — including application name, bundle identifier, user-data and session directories, single-instance lock, window title, application menu, and About labels — so both apps can run side-by-side concurrently.
- **FR-5** — Packaged local builds must disable automatic and manual update checks and omit update configuration metadata so they never prompt to update or contact GitHub Releases for updates.
- **FR-6** — Local builds must not register the `opengit://` custom URL protocol handler so deep links continue routing to the release installation.
- **FR-7** — Local installation on macOS must default to `/Applications/<productName>.app`, support installing to an alternate or user-scoped directory (`~/Applications`) as well as a build-only mode that skips installation, and verify the bundle signature before completing.
- **FR-8** — Building and installing a local build must not modify tracked repository manifests or leave untracked build artifacts inside the git working tree.

## Technical requirements

- **TR-1** — Build-time application identity (application name, bundle identifier, and local-build mode) must default to the standard release values when unset, preserving normal development, CI, and release build behaviour.
- **TR-2** — Derived bundle identifiers for local names must produce valid reverse-DNS identifiers under the `ai.opengit.desktop.` namespace unless an explicit valid override is supplied.
- **TR-3** — The generated local icon must be a valid 1024×1024 RGBA PNG retaining the alpha mask and branch mark of the source icon with a distinct high-contrast background color.
- **TR-4** — Local packaging must output into an ignored local-build directory using an out-of-tree generated builder configuration and replace any prior copy of the target local `.app` without ever touching `opengit.app`.
- **TR-5** — Identity derivation, CLI argument parsing, builder configuration generation, icon generation, and runtime identity/updater/install-kind behaviour must be covered by unit tests, and an end-to-end local macOS packaging run into a temporary destination must verify bundle metadata, icon generation, absence of update metadata and protocol handlers, and valid code signing.

## Constraints

### Functional constraints

- **C-1** — Local builds must run offline without requiring GitHub credentials or network access during build, installation, or startup.
- **C-2** — Installing a local build must never overwrite, delete, or alter an existing `opengit.app` installation or its user-data directory.

### Technical constraints

- **C-3** — Local build tooling and icon generation must run on Node 22+ and standard macOS system tools (`ditto`, `codesign`, `open`) without introducing new npm dependencies.
- **C-4** — Local builds must remain compatible with ad-hoc macOS signing on Apple silicon so macOS notifications and native `node-pty` helpers work without an Apple Developer ID certificate.
- **C-5** — Standard release builds must continue passing release build-identity verification without embedding local-build overrides.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests (default `opengit Dev` identity and `--name` override) and macOS packaging check (`Info.plist` `CFBundleDisplayName`) |
| FR-2 | Unit tests (rejection of `opengit`, `ai.opengit.desktop`, empty, and invalid path/control-character inputs) |
| FR-3 | Unit tests (generated 1024×1024 RGBA PNG recoloring preserving transparency and white mark) and packaged macOS `.icns` check |
| FR-4 | Unit tests (runtime `appName`, `appId`, window titles, and menu `About` label) and `Info.plist` (`CFBundleIdentifier` / `CFBundleName`) inspection |
| FR-5 | Unit tests (packaged local builds report `dev` disabled update reason) and packaged bundle check (no `app-update.yml`) |
| FR-6 | Unit tests (builder configuration clears protocol schemes) and `Info.plist` inspection (no `CFBundleURLTypes`) |
| FR-7 | Unit tests (default `/Applications`, `--user`, `--dest`, `--no-install`) and macOS install check into a temporary directory with `codesign --verify --deep --strict` |
| FR-8 | `git status --porcelain` check after running a local build showing clean working tree with no tracked manifest edits or untracked build artifacts |
| TR-1 | Unit tests (default identity and local-build helpers when env vars are unset) and standard `pnpm build` / `pnpm typecheck` / `pnpm test` verification |
| TR-2 | Unit tests (reverse-DNS slug derivation and explicit `--app-id` validation) |
| TR-3 | Unit tests (pixel and dimension checks on generated local icon PNG matching source alpha and mark) |
| TR-4 | Unit tests (builder configuration output directory and isolation) and safety guard preventing targeting `opengit.app` |
| TR-5 | Unit test suite passing and full macOS local packaging verification into a temporary destination directory |
