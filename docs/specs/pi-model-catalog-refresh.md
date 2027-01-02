---
status: implemented
tags: ["#ai", "#providers", "#preferences", "#settings", "#profiles"]
created: 2026-12-30
updated: 2027-01-02
related: [docs/specs/ai-endpoint-model-fetch.md, docs/specs/custom-model-reasoning-levels.md]
---

# Refresh Pi SDK built-in model catalogs with cached fallback

## Context

OpenGit embeds `@earendil-works/pi-coding-agent` for its built-in AI providers, but previously disabled remote catalog refresh and persisted no model catalog cache. Built-in provider models therefore remained frozen at the version bundled inside the installed SDK until OpenGit shipped an SDK upgrade and rebuild.

This spec defines how OpenGit restores cached built-in provider catalogs on startup (including offline), refreshes built-in catalogs through Pi's `ModelRuntime` with bounded network requests, exposes manual refresh and non-blocking status in Preferences › AI, and preserves all user overrides, user-added models, and custom-provider settings.

## Goals

- Restore the last successfully cached built-in provider catalog at startup, including when offline.
- Refresh configured built-in provider catalogs through Pi's `ModelRuntime` when network access is available.
- Bound network requests with explicit timeouts and retain the last successful catalog whenever a refresh fails or times out.
- Provide a manual refresh action and non-blocking refresh status in Preferences › AI.
- Preserve user provider overrides (`baseUrl`, custom HTTP headers, display name, enabled state), user-added models under built-in providers, and custom-provider configurations across refreshes and restarts.
- Store all OpenGit-owned catalog cache state inside the active profile's `agent-runtime` directory rather than Pi's global `~/.pi/agent` directory.

## Non-goals

- Changing custom-provider endpoint discovery (`Fetch models` against `GET …/models`), which remains governed by [ai-endpoint-model-fetch.md](ai-endpoint-model-fetch.md).
- Upgrading `@earendil-works/pi-coding-agent` as part of this feature.
- Adding OAuth login flows for OAuth-only built-in providers.
- Reading or mutating `~/.pi/agent` or ambient environment API keys for unconfigured providers.

## Functional requirements

- **FR-1** — On startup, OpenGit must restore the last successfully cached built-in provider catalog from the active profile's `agent-runtime` directory before any network request completes, so cached built-in models are immediately available even when offline.
- **FR-2** — When network access is available and at least one built-in provider is configured (enabled with an API key), OpenGit must refresh built-in provider catalogs in the background through Pi's `ModelRuntime` without blocking application startup or UI interaction.
- **FR-3** — When a refresh retrieves a newer built-in catalog, metadata updates for existing enabled built-in models must take effect immediately in Preferences › AI, Agent chat, and Bots without requiring an application restart, whereas newly discovered built-in catalog models (absent from the profile's known built-in baseline and not user-added models) must be added to the profile's known baseline and globally disabled by default so they appear immediately as disabled/off in Preferences › AI and remain excluded from all selectable Pi model pickers and automatic model resolution until explicitly enabled by the user.
- **FR-4** — When a refresh fails (network error, non-2xx response) or exceeds its timeout, OpenGit must keep the previous cached or bundled built-in catalog usable and report a non-blocking status error.
- **FR-5** — Preferences › AI must provide a manual **Refresh catalog** action for built-in providers and display non-blocking refresh status (refreshing, up to date / updated with last-updated time when available, or non-blocking warning/error).
- **FR-6** — Triggering manual refresh must force a new catalog check through Pi's `ModelRuntime` (bypassing Pi's freshness interval) rather than silently skipping because a recent check occurred.
- **FR-7** — Refreshing built-in catalogs must not overwrite or remove custom providers, custom-provider settings, built-in provider overrides (`baseUrl`, custom HTTP headers, display name), or user-added custom models (including their reasoning levels and metadata) on built-in providers.
- **FR-8** — Successfully refreshed built-in catalog state must survive application restarts, including subsequent offline restarts.
- **FR-9** — On feature rollout for an existing profile with no recorded known built-in baseline, OpenGit must seed all currently available built-in catalog models for configured built-in providers as enabled without auto-disabling any of them; when a built-in provider is first configured or enabled with no models yet in the profile's known baseline, its initial built-in catalog models must likewise be seeded as enabled, and only built-in models discovered subsequently (via remote catalog refresh or bundled/cached Pi SDK upgrades, including offline) must be auto-disabled.
- **FR-10** — Custom-provider models, user-added extra models under built-in providers, and CLI-backed agent/bot harness models must never be auto-disabled.
- **FR-11** — Preferences › AI must display all configured models (including globally disabled ones) with a clear off/unchecked state and live global enable/disable controls; enabling a disabled model must make it selectable live across pickers and persist across restarts and future refreshes (even if a model temporarily disappears and later reappears), while keeping Agent-chat-specific model exclusions independent and degrading gracefully without corrupting settings when an already-selected model is disabled.

## Technical requirements

- **TR-1** — OpenGit must supply an OpenGit-owned persistent `ModelsStore` backed by a JSON file inside `<profileDataDir>/agent-runtime/` (isolated per profile) and must keep `modelsPath: null` so Pi never reads or writes `~/.pi/agent/models.json` or `~/.pi/agent/models-store.json`.
- **TR-2** — Catalog store writes must serialize concurrent provider updates and write atomically (temp file plus rename) so concurrent refreshes or crashes cannot corrupt cached state. Missing or malformed cache files must degrade gracefully to an empty cache without breaking startup.
- **TR-3** — Catalog refresh network operations must be bounded by an explicit timeout (default 10 seconds, configurable for tests) via `AbortSignal`, and active refreshes must be aborted cleanly on backend shutdown.
- **TR-4** — Catalog refresh must only target configured, enabled built-in providers (never custom endpoints and never unconfigured providers via ambient environment variables) and must respect `PI_OFFLINE` by skipping automatic network refresh when set.
- **TR-5** — After a catalog refresh, OpenGit must capture unmodified built-in provider models before re-applying user overrides (`baseUrl`, custom headers, and user-added models) atomically under the settings synchronization queue, so user-added models and overrides are preserved while newly refreshed built-in models also become available on overridden built-in providers.
- **TR-6** — Main-process catalog status and change notifications must be published through the application event bus and bridged to the renderer so open Preferences › AI, Agent chat, and Bots views reflect status transitions and updated model lists live.
- **TR-7** — Automated unit and Electron E2E tests must use a local stand-in catalog HTTP server (never reaching `pi.dev` or the public internet) and cover offline startup with cached models, successful refresh, forced manual refresh bypassing freshness checks, failed and timed-out refresh fallback with non-blocking error reporting, restart persistence, profile `agent-runtime` storage isolation, and preservation of custom providers, provider overrides, and user-added models.
- **TR-8** — The per-profile known built-in model baseline and global disabled model set must be stored in profile settings using canonical `provider/modelId` keys, preserving an initialized empty baseline distinctly from an uninitialized pre-feature profile across load and merge, and persisting updates atomically through the serialized settings write queue without ever touching `~/.pi/agent`.
- **TR-9** — Selectable model listing, automatic model resolution, and live-session model enforcement must exclude globally disabled models (with Agent chat exclusions layered on top), while an explicit management listing contract exposes disabled models to Preferences › AI; baseline and disabled-state updates must be serialized with catalog capture/refresh and user settings mutations so newly discovered models are never transiently exposed as enabled and concurrent user toggles are never clobbered.

## Constraints

### Functional constraints

- **C-1** — OpenGit must start and remain fully usable offline with bundled or previously cached built-in models.
- **C-2** — Custom-provider endpoint discovery (`Fetch models`) must remain completely unchanged.

### Technical constraints

- **C-3** — Must work on `@earendil-works/pi-coding-agent` 1.12.0 without requiring an SDK upgrade or new native dependencies across macOS, Linux, and Windows.
- **C-4** — Must never read or write Pi's global `~/.pi/agent` directory or leak ambient environment provider keys into OpenGit's configured model list.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test and Electron E2E test launching offline (`PI_OFFLINE` / unreachable server) with cached catalog state and verifying previously cached built-in models are immediately available |
| FR-2 | Unit test and Electron E2E test verifying startup triggers a non-blocking refresh against a stand-in catalog server when a built-in provider is configured |
| FR-3 | Unit test and Electron E2E test verifying metadata updates for existing enabled models apply live while newly discovered built-in catalog models are immediately visible as disabled/off in Preferences › AI and excluded from selectable pickers (default model, Agent chat, Bots, Bot templates) until explicitly enabled |
| FR-4 | Unit tests and Electron E2E test returning HTTP 500, connection error, and timeout from the stand-in catalog server, verifying previous cached/bundled models stay usable and a non-blocking error is shown |
| FR-5 | Electron E2E test verifying Preferences › AI displays the manual Refresh catalog control and live non-blocking status transitions |
| FR-6 | Unit test and Electron E2E test verifying manual refresh sends a fresh HTTP check even immediately after a recent successful check within Pi's freshness window |
| FR-7 | Unit tests and Electron E2E test verifying custom providers, built-in `baseUrl`/headers overrides, and user-added models under built-in providers survive refresh unchanged while new built-in models are merged in |
| FR-8 | Unit test and Electron E2E test restarting with a new backend/app instance offline against the same profile directory and verifying refreshed built-in models persist |
| TR-1, TR-2 | Unit tests verifying cache persistence inside `<profileDataDir>/agent-runtime/`, zero writes to `~/.pi/agent`, concurrent write safety, and corrupt-file recovery |
| TR-3, TR-4 | Unit tests verifying timeout cancellation, shutdown cancellation, custom-provider exclusion, ambient env-key isolation, and `PI_OFFLINE` handling |
| TR-5, TR-6 | Unit tests and Electron E2E test verifying live catalog updates propagate to overridden built-in providers, Preferences › AI, and Agent chat |
| TR-7 | Passing workspace typecheck, desktop unit tests, and Electron E2E tests against local stand-in servers |
| FR-9, FR-10 | Unit tests and Electron E2E test verifying rollout seeding preserves existing enabled models, empty initialized baselines are preserved without re-seeding, first-time built-in provider setup seeds initial models enabled, offline bundled/cached SDK upgrades auto-disable newly appearing built-in models, and custom/user-added/CLI harness models are never auto-disabled |
| FR-11, TR-8, TR-9 | Unit tests and Electron E2E test verifying unfiltered management-list visibility vs selectable-picker exclusion, live enable/disable toggle and restart persistence, reappearance stability, independent Agent-chat exclusions, zero transient enabled exposure, concurrent refresh/toggle serialization, and graceful fallback when disabling a selected model |
