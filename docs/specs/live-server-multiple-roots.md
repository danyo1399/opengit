---
status: implemented
tags: ["#live-server", "#file-explorer", "#menu", "#settings", "#worktrees"]
created: 2026-12-20
updated: 2026-12-20
related: [docs/specs/live-server-port-binding.md, docs/specs/repository-aliases.md]
---

# Live Server arbitrary folder roots and multiple instances

## Context

Static web projects commonly emit build output into a repository subfolder such as `dist/`, `build/`, or `public/`, and monorepos or documentation repositories often contain multiple independent static sites in separate folders. Previously, the built-in Live Server only served the repository working-tree root and allowed at most one instance per repository, so users could not make a subfolder the HTTP document root or serve multiple folders side by side.

This spec defines serving arbitrary repository-relative folders as independent Live Server instances, launching them from the File Explorer folder context menu, remembering previously launched roots per repository across worktrees for quick relaunch, managing all running instances from a single Status Bar indicator and menu, and handling missing or transiently deleted root folders cleanly.

## Goals

- Allow starting Live Server rooted at any valid repository-relative subfolder (as well as the repository root) and running multiple concurrent instances per repository, each on its own loopback port.
- Scope HTTP document serving and live-reload file watching strictly to each instance's root folder.
- Expose an "Open with Live Server" action in the File Explorer folder context menu that starts or reuses the server for that folder and opens its URL.
- Persist previously launched subfolder roots per repository (shared across worktrees of the same repository) for quick relaunch.
- Provide a single compact Status Bar summary indicator with a menu listing all running instances (root and port) with open, copy URL, and stop actions, plus quick relaunch of saved roots.
- Fail fast with an error notification when starting a server for a non-existent folder, while keeping already-running instances alive when their root folder is deleted and recreated during clean builds.

## Non-goals

- Automatic detection or heuristic discovery of build output folders (the user explicitly chooses folders via the File Explorer or saved roots).
- Serving folders located outside the repository working tree or inside `.git`.
- Persisting running Live Server instances across application restarts.
- Replacing the on-demand in-app HTML preview server's repository-root serving behaviour.

## Functional requirements

- **FR-1** — Starting Live Server for a repository must accept an optional repository-relative folder root (`""` representing the repository root) and run each `(repository, root)` pair as an independent instance with its own bound port.
- **FR-2** — Multiple Live Server instances for different folders within the same repository (for example, the repository root, `dist/`, and `docs/`) must be able to run concurrently, each bound via the configured port-binding policy (ephemeral by default, or sequential scan from the preferred port when enabled).
- **FR-3** — Starting Live Server for a `(repository, root)` pair that is already running must reuse the existing instance and return its running URL and port rather than spawning a duplicate server.
- **FR-4** — Each Live Server instance must serve files strictly from its configured root folder, rejecting traversal attempts, `.git` paths, and symbolic links escaping that instance root with HTTP `403`.
- **FR-5** — Each Live Server instance's file watcher must be scoped to its root folder so edits outside that folder do not trigger live-reload events for that instance.
- **FR-6** — Stopping Live Server for a specific `(repository, root)` instance must stop only that instance and leave other running instances in the same repository unaffected; stopping Live Server for a repository without specifying a root (such as when closing the repository tab) must stop all running instances for that repository.
- **FR-7** — Attempting to start a Live Server for a folder that does not exist (or is not a directory) must fail fast and surface an error toast to the user without leaving a running server entry.
- **FR-8** — If a running Live Server's root folder is deleted while the server is running (such as during a clean build), the instance must remain alive on its bound port and respond with HTTP `404` without crashing until the folder reappears, after which it must resume serving files and live-reload notifications from the recreated folder.
- **FR-9** — The File Explorer folder context menu must include an "Open with Live Server" action (including for git-ignored folders such as `dist/`) that starts or reuses the Live Server rooted at the selected folder and opens its URL in the external browser.
- **FR-10** — Launching a Live Server for a repository subfolder must record that normalized repository-relative root in the repository's known-roots list, shared across all linked worktrees of the same repository, for quick relaunch.
- **FR-11** — The Status Bar must display a single compact Live Server summary indicator for the active repository: inactive ("Go Live") when no instances are running, showing the active port (and folder root when serving a subfolder) when one instance is running, and showing a compact running count when multiple instances are running.
- **FR-12** — The Status Bar Live Server menu must list every running instance for the active repository with its folder root and port, provide open-in-browser, copy-URL, and stop actions per instance (plus a stop-all action when multiple instances are running), and offer quick launch for the repository root and any saved non-running roots.
- **FR-13** — In-app HTML preview and its Live Server toggle must remain bound to the repository-root instance (`""`) so starting or stopping subfolder servers does not interfere with in-app preview URLs or preview lifecycle.
- **FR-14** — The Command Palette must reflect multiple running Live Server instances for the active repository, allowing users to start the repository root or saved roots, open running instances in the browser, stop an individual instance, or stop all running instances.

## Technical requirements

- **TR-1** — Each Live Server instance descriptor must include the normalized repository-relative `root` field (`""` for the repository root) alongside `repoPath`, `host`, `port`, `url`, and `startedAt`.
- **TR-2** — The Live Server IPC contract must accept an optional `root` parameter on `start`, `stop`, and `status`, using composite `(repoPath, root)` keying so instances do not collide while keeping omitted `root` on `stop` and `status` scoped to all instances of `repoPath`.
- **TR-3** — Root path normalization must convert backslashes to forward slashes, strip leading `./` and leading/trailing slashes, represent the repository root as `""`, and reject null bytes, `.` or `..` traversal segments, empty interior segments, and `.git` segments.
- **TR-4** — The shared settings contract must expose `liveServerRoots: Record<string, string[]>` defaulting to `{}`, keyed by normalized repository `commonDir` so linked worktrees share the list. Lookup must follow the repository fallback chain (`commonDir`, cached `commonDirs` mapping for the repository path, `${repoPath}/.git`, then plain repository path).
- **TR-5** — Settings loading and patch merging must normalize `liveServerRoots` without requiring migration of existing profile settings files, deduplicating roots per repository, dropping invalid root entries, and omitting empty lists.
- **TR-6** — Request handling must re-validate the resolved real path of a running instance's root folder against the repository's real path on disk so a deleted root cannot be replaced by a symbolic link escaping the repository or pointing into `.git`.
- **TR-7** — Automated unit tests must cover multi-root concurrent serving, root-scoped containment and watcher isolation, missing-root start failure, deleted-and-recreated root recovery, selective vs repository-wide stop, settings normalization/fallback/update helpers, and renderer instance-keyed helpers. Electron E2E tests against a real Git repository must cover folder context menu launch (including git-ignored output folders), concurrent instances in the Status Bar summary and menu, saved-root quick relaunch, and missing-root error toast handling.

## Constraints

### Functional constraints

- **C-1** — All Live Server instances must bind strictly to the IPv4 loopback address (`127.0.0.1`) and operate fully offline with no external network dependencies.
- **C-2** — Serving a subfolder must never expose files outside that subfolder (including sibling files elsewhere in the repository or `.git` metadata).

### Technical constraints

- **C-3** — Must run on Node 22 and Electron across macOS, Linux, and Windows using built-in filesystem and HTTP APIs without adding external dependencies.
- **C-4** — Existing on-disk profile settings files without `liveServerRoots` must continue loading cleanly without migration.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 / FR-2 / FR-3 / TR-1 / TR-2 | Unit tests verifying concurrent Live Server instances on distinct roots of the same repository receive separate ports, include `root` metadata, reuse existing instances on repeated starts, and follow the port-binding policy. |
| FR-4 / TR-3 / TR-6 / C-2 | Unit tests verifying subfolder servers serve only their own files and reject traversal, `.git`, and symlink escapes outside the subfolder (including symlink replacement after root deletion). |
| FR-5 | Unit test verifying file edits outside a subfolder root do not trigger SSE reload events for that subfolder server, while edits inside it do. |
| FR-6 / TR-2 | Unit tests verifying stopping a single `(repoPath, root)` leaves sibling instances running, while stopping `repoPath` without a root stops all instances for that repository. |
| FR-7 | Unit test and Electron E2E test verifying starting a non-existent folder rejects immediately and surfaces an error toast without creating a running instance. |
| FR-8 | Unit test verifying deleting a running subfolder root returns HTTP `404` while keeping the instance listed and bound, and recreating the folder resumes serving `200` responses and SSE reloads. |
| FR-9 | Electron E2E test verifying right-clicking a folder (including a git-ignored `dist/` folder) in the File Explorer offers "Open with Live Server", starts/reuses the subfolder server, and opens its URL. |
| FR-10 / TR-4 / TR-5 / C-4 | Unit tests verifying `liveServerRoots` defaults, normalization, deduplication, invalid-root rejection, add/remove updates, and `commonDir` fallback lookup shared across worktrees; E2E test verifying saved roots reappear for quick relaunch. |
| FR-11 / FR-12 | Electron E2E test verifying the Status Bar displays a compact summary for 0, 1, and multiple running instances, and its menu lists all running instances (root and port) with open, copy, stop, stop-all, and quick-relaunch actions. |
| FR-13 | Unit and E2E tests verifying HTML preview continues targeting the repository-root instance without being disrupted by subfolder servers. |
| FR-14 | Electron E2E test and inspection verifying Command Palette Live Server commands handle single and multiple running instances cleanly. |
