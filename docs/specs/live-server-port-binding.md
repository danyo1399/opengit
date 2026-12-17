---
status: implemented
tags: ["#live-server", "#html-preview", "#preferences", "#settings"]
created: 2026-12-18
updated: 2026-12-18
---

# Live Server port binding

## Context

The built-in Live Server and on-demand HTML preview server serve repository worktree files strictly over loopback (`127.0.0.1`). Previously, Live Server bound to the first free port scanning upward from port `5500` (falling back to an OS-assigned ephemeral port). Because browser origin-keyed state — service workers, Cache Storage, cookies, `localStorage`, and IndexedDB — is scoped to `scheme://host:port`, reusing a small fixed port range lets stale state from one project interfere with an unrelated project served later on the same port (for example, an activated precache service worker intercepting navigations and breaking live reload).

To isolate each server instance in its own browser origin by default, Live Server and preview servers bind an OS-assigned ephemeral port (`listen(0)`). The sequential scan starting at port `5500` remains available as an opt-in preference for users who need a predictable URL and accept responsibility for managing stale origin-scoped browser state.

## Goals

- Isolate newly started Live Server and HTML preview server instances on OS-assigned ephemeral ports by default.
- Retain sequential preferred-port scanning starting at port `5500` (with ephemeral fallback) behind an opt-in profile preference that clearly documents the stale origin-state risk.
- Ensure all URL consumers (status bar display, HTML preview bar, copy URL, open in browser, and Command Palette hints) rely exclusively on the bound port returned by the server.

## Non-goals

- Supporting an arbitrary user-entered custom port number.
- Clearing or unregistering browser-managed origin state (such as service workers or cookies) when a server starts or stops.
- Restarting an already-running Live Server or rebinding an upgraded preview server when the preference is toggled.
- Per-repository port preferences.

## Functional requirements

- **FR-1** — When the preferred-port preference is off (the default), starting Live Server must request an OS-assigned ephemeral port on `127.0.0.1` without scanning port `5500` or any other fixed port range.
- **FR-2** — On-demand HTML preview servers must always request an OS-assigned ephemeral port on `127.0.0.1`, regardless of the preferred-port preference.
- **FR-3** — When the preferred-port preference is on, starting a new Live Server must attempt to bind sequentially starting at port `5500` for up to 20 consecutive ports, skipping ports unavailable due to address-in-use or permission errors and without exceeding port `65535`, and must fall back to an OS-assigned ephemeral port if every candidate fails.
- **FR-4** — The Preferences view must provide an opt-in toggle for scanning from port `5500`, persisted per profile, with explanatory text stating that browser state scoped to that origin (such as service workers, caches, cookies, `localStorage`, and IndexedDB) may carry over between projects.
- **FR-5** — Toggling the preferred-port preference must apply to subsequently started Live Server instances without restarting servers that are already running. Upgrading an already-running preview server to Live Server preserves its existing port until stopped and started again.
- **FR-6** — Every UI surface and action that displays, copies, or opens a Live Server or preview URL must use the host, port, and URL returned by the running server instance rather than assuming port `5500`.

## Technical requirements

- **TR-1** — The shared settings contract must expose a boolean `liveServerUsePreferredPort` field defaulting to `false`. Missing or non-boolean stored values must normalize to `false` on load without requiring a migration of existing profile settings files, and explicit `true` or `false` values must be preserved.
- **TR-2** — Merging a settings patch must accept boolean values for `liveServerUsePreferredPort` and keep the current value when the field is omitted or not a boolean.
- **TR-3** — The Live Server controller must default to ephemeral binding (`port = 0`) when no preferred port is configured, and must support updating the preferred port at runtime when profile settings change. Non-integer or out-of-range (`< 1` or `> 65535`) preferred-port values must be treated as ephemeral (`0`).
- **TR-4** — The preferred-port starting value (`5500`) must be defined once and shared between settings, server wiring, and UI copy so they cannot drift.
- **TR-5** — Unit tests must verify both default ephemeral binding (confirming port `0` is requested and port `5500` is not probed), preview-server ephemeral binding, opt-in sequential scanning with fallback to ephemeral, runtime toggling of the preferred port without disrupting running servers, and settings default/merge normalization.

## Constraints

### Functional constraints

- **C-1** — Servers must remain bound strictly to the IPv4 loopback address (`127.0.0.1`) and never expose repository files on non-loopback interfaces.
- **C-2** — The application cannot directly clear origin-scoped state stored in external browsers; origin isolation relies on the OS assigning a fresh ephemeral port.

### Technical constraints

- **C-3** — Must run in Electron across macOS, Linux, and Windows and remain backwards-compatible with existing on-disk profile settings files without migration.
- **C-4** — The renderer Content-Security-Policy must permit framing any loopback port (`http://127.0.0.1:*`) so in-app HTML previews work on arbitrary ephemeral ports.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 / TR-3 / TR-5 | Unit test verifying that starting Live Server with default configuration invokes `listen` on port `0` and never attempts port `5500`, and returns the OS-assigned port. |
| FR-2 / TR-5 | Unit test verifying that acquiring an HTML preview server invokes `listen` on port `0` even when a preferred port is configured. |
| FR-3 / TR-3 / TR-5 | Unit tests verifying that when a preferred port is configured, occupied ports advance sequentially, exhausted ranges fall back to port `0`, and out-of-range/invalid preferred ports bind port `0`. |
| FR-4 / TR-4 | Preferences view exposes the off-by-default toggle using the shared `5500` constant and documenting stale origin-state risk; typecheck and build pass. |
| FR-5 / TR-3 / TR-5 | Unit test verifying that updating the preferred port at runtime affects subsequent fresh Live Server starts while leaving an already-running server on its existing port. |
| FR-6 / C-4 | Inspection and unit/E2E coverage confirming status bar, HTML preview view, copy URL, open-in-browser, Command Palette, and CSP use dynamic ports rather than `5500`. |
| TR-1 / TR-2 / C-3 | Unit tests verifying `liveServerUsePreferredPort` defaults to `false`, merges boolean updates, and ignores omitted or non-boolean values; settings loader normalizes missing or invalid stored values to `false`. |
