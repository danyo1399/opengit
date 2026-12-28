---
status: implemented
tags: ["#app", "#notifications", "#preferences", "#settings"]
created: 2026-12-29
updated: 2026-12-29
related: [docs/specs/app/remote-web.md, docs/specs/system-notifications-default-off.md]
---

# Notifications preferences section

## Context

Notification configuration in OpenGit was previously split across two unrelated areas of Preferences: desktop operating system alerts (`System notifications`) lived in **Preferences › General**, while Web Push delivery readiness, the VAPID contact subject, and enlisted Remote Web notification devices lived under **Preferences › Remote Access**.

Grouping all notification settings into a single top-level **Preferences › Notifications** section gives users one predictable home for both desktop OS alerts and Web Push device delivery, while keeping **Preferences › General** free of redundant notification controls and **Preferences › Remote Access** focused strictly on server, authentication, tunnel, and PWA controls.

## Goals

- Provide a dedicated top-level **Preferences › Notifications** section consolidating desktop OS notification settings, Web Push readiness/guidance, VAPID contact subject configuration, and enlisted notification device management.
- Keep **Preferences › General** free of duplicate notification controls and **Preferences › Remote Access** focused on server/API key/session/tunnel/PWA controls with a concise cross-link to **Preferences › Notifications**.
- Preserve all existing persisted settings, VAPID keys, enrolled push devices, backend APIs/IPC contracts, live updates, and Notification Bell popover synchronization without requiring any schema or settings migration.

## Non-goals

- Changing Web Push delivery protocols, VAPID key storage/rotation, `notify_user` behavior, or Remote Web client enrollment/cleanup flows.
- Migrating on-disk settings files or SQLite database schemas.
- Changing deep links that intentionally open **Preferences › Remote Access** (such as Remote Web API key setup guidance).

## Functional requirements

- **FR-1** — Preferences must expose a top-level **Notifications** navigation section placed directly after **Bots** and before **Remote Access**, reachable both from the Preferences sidebar and programmatically via Preferences section navigation.
- **FR-2** — **Preferences › Notifications** must provide:
  - the **System notifications** switch preserving default-off behavior, existing description, per-profile persistence, and immediate two-way synchronization with the Notification Bell popover's **OS notifications** switch;
  - **Web Push delivery** readiness status and deployment/enrollment guidance, including degraded-database unavailability handling, HTTPS/loopback and iOS Home Screen PWA requirements, and Remote Web enrollment instructions;
  - **VAPID contact subject** configuration supporting RFC 8292 `mailto:` / `https:` validation, default/placeholder display, `OPENGIT_VAPID_SUBJECT` environment override guidance, Enter and Apply submission, inline validation error display, clearing back to default, and live runtime updates;
  - the **Enlisted devices** list showing device name, browser/OS/standalone metadata, added/last-seen/last-pushed timestamps, enabled status, and any sanitized delivery error, with inline rename, confirmed unsubscription/removal, live updates while open, and accessible loading, empty, and retryable error states.
- **FR-3** — **Preferences › Notifications** must never display raw push endpoints, cryptographic keys, secret values, or local filesystem paths.
- **FR-4** — **Preferences › General** must not render the `System notifications` control or an empty Notifications group, while retaining all other General settings.
- **FR-5** — **Preferences › Remote Access** must not render notification device, Web Push readiness, or VAPID contact subject controls. It must retain web server, API key & sessions, Cloudflare Tunnel, PWA installation guidance, and security warnings, and provide a concise cross-link that navigates directly to **Preferences › Notifications**.

## Technical requirements

- **TR-1** — **Contract and data preservation**: Moving notification controls to **Preferences › Notifications** must preserve all existing desktop IPC endpoints, live push-device event contracts, and persisted profile settings (`systemNotifications` and `remoteWeb.vapidSubject`) with zero database or settings file migrations.
- **TR-2** — **Event lifecycle**: Navigating into and out of **Preferences › Notifications** must subscribe cleanly to live push-device updates without duplicating or leaking event listeners, and must ignore stale in-flight device list responses after unmount or newer live events.
- **TR-3** — **Layout and security**: The section must follow existing Preferences styling without introducing inline style attributes or weakening Content Security Policy rules.
- **TR-4** — **Verification**: Unit tests must verify Preferences navigation placement, section rendering, removal of duplicate controls from General and Remote Access, and cross-link rendering. Electron E2E tests must verify Preferences › Notifications end-to-end (default-off system notifications, Notification Bell synchronization and restart persistence, VAPID subject validation/runtime update, live Remote Web device enrollment/rename/unsubscribe/error/410 cleanup, absence of notification controls in General and Remote Access, and Remote Access cross-link navigation).

## Constraints

### Functional constraints

- **C-1** — Existing profiles with stored `systemNotifications` values, VAPID keys, VAPID contact subject overrides, or enlisted notification devices must continue working seamlessly without re-configuration or device re-enrollment.
- **C-2** — The Notification Bell popover's **OS notifications** switch must remain in place and reflect the exact same persisted `systemNotifications` state as **Preferences › Notifications**.

### Technical constraints

- **C-3** — Must remain compatible with Electron on macOS, Linux, and Windows without schema changes to `opengit.sqlite` or migrations to `settings.json`.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit test verifying Preferences navigation order and section navigation, plus Electron E2E check of sidebar order and cross-link navigation |
| FR-2 | Electron E2E tests verifying System notifications toggle synchronization/persistence, Web Push readiness badge and guidance, VAPID contact subject validation/Enter/Apply/reset and runtime JWT `sub` delivery, and live enlisted device list/rename/confirmed removal/empty/error states |
| FR-3 | Electron E2E assertion verifying enrolled device endpoint URLs and push keys never appear in the Notifications preferences view or delivery error text |
| FR-4 | Unit test and Electron E2E checks confirming Preferences › General contains no System notifications toggle or Notifications group while preserving all other General sections |
| FR-5 | Unit test and Electron E2E checks confirming Preferences › Remote Access omits notification device and VAPID controls, preserves server/key/session/tunnel/PWA/warning controls, and navigates to Preferences › Notifications via its cross-link |
| TR-1, TR-2, TR-3, TR-4 | Passing desktop unit suite and Electron + Playwright E2E suites covering Preferences navigation, Notifications preferences, Remote Web push delivery, and Notification Bell synchronization without schema or settings migrations |
