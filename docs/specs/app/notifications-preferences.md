---
status: implemented
tags: ["#app", "#notifications", "#preferences", "#settings"]
created: 2026-12-29
updated: 2027-01-02
related: [docs/specs/app/notifications-screen.md, docs/specs/app/remote-web.md, docs/specs/system-notifications-default-off.md, docs/specs/completion-notification-suppression.md, docs/specs/bots/bots.md, docs/specs/bots/routines.md]
---

# Notifications preferences section

## Context

Notification configuration in OpenGit was previously split across two unrelated areas of Preferences: desktop operating system alerts (`System notifications`) lived in **Preferences › General**, while Web Push delivery readiness, the VAPID contact subject, and enlisted Remote Web notification devices lived under **Preferences › Remote Access**. Additionally, every automated completion — scheduled routines, bot-to-bot direct or team replies, system wakes, and bot-launched CLI agents — created bell entries and OS alerts with no category filtering.

Grouping all notification settings into a single top-level **Preferences › Notifications** section gives users one predictable home for desktop OS alerts, provenance-based notification category filtering, and Web Push device delivery, while keeping **Preferences › General** free of redundant notification controls, **Preferences › Remote Access** focused strictly on server, authentication, tunnel, and PWA controls, and the Notification Bell popover focused on read/unread and OS delivery.

## Goals

- Provide a dedicated top-level **Preferences › Notifications** section consolidating desktop OS notification settings, provenance-based notification category controls, Web Push readiness/guidance, VAPID contact subject configuration, and enlisted notification device management.
- Enforce a clean default signal-to-noise policy centrally at notification creation: notify by default for user-initiated replies/completions (including manual routine runs), explicit bot notifications (`notify_user`), and always-on system warnings/errors, while suppressing successful scheduled routine completions and automated/bot-origin completions by default until opted in.
- Keep **Preferences › General** free of duplicate notification controls and **Preferences › Remote Access** focused on server/API key/session/tunnel/PWA controls with a concise cross-link to **Preferences › Notifications**.
- Preserve all existing persisted settings, VAPID keys, enrolled push devices, backend APIs/IPC contracts, live updates, and Notification Bell popover synchronization without requiring any schema or settings migration.

## Non-goals

- Changing Web Push delivery protocols, VAPID key storage/rotation, adding Web Push for non-`notify_user` categories, or changing Remote Web client enrollment/cleanup flows.
- Placing category filter toggles inside the Notification Bell popover or changing read/unread / **Show all** semantics.
- Filtering by individual bot, routine, repository, or project.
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
- **FR-6** — **Preferences › Notifications** must provide a **Notification categories** group with clear user-facing copy (free of internal event identifiers) exposing five toggleable per-profile categories and one always-on safety policy row:
  - **User-initiated replies & completions** (enabled by default): non-failing Agent Chat completions, non-failing user-launched or legacy/hook-discovered CLI agent terminal completions, non-failing user-origin bot replies, and non-failing manual ("Run now") routine runs;
  - **Explicit bot notifications** (enabled by default): explicit bot-requested user notifications (`notify_user`) across all active turn origins, governing Desktop bell entries, OS alerts, and Remote Web Push delivery while keeping durable in-transcript notification cards and bot unread/preview state intact;
  - **Card due reminders** (enabled by default for new and legacy profiles): scheduled due-date reminders on team cards (`NotificationKind: 'team-card-reminder'`, `NotificationCategory: 'team-card-reminder'`), governing Notification Center entries, desktop OS notifications, and Remote Web Push delivery, and synced live with Remote Web's push settings sheet;
  - **Successful routine completions** (disabled by default): non-failing scheduled, retry, catch-up, or legacy routine completions;
  - **Successful bot-to-bot & automated completions** (disabled by default): non-failing direct bot-to-bot completions, team-origin bot completions, non-routine system-origin bot wakes (such as team settle, background job, CLI agent watch, or team card watch/mention/reminder wakes), and non-failing bot-launched CLI agent completions;
  - **System warnings & errors** (always on, non-disableable): all failed Agent Chat runs, failed CLI agent runs or non-zero exits (user- or bot-launched), failed non-routine bot turns, failed manual routine runs, authoritative final scheduled routine failures, and all database recovery/degraded-mode alerts (both warning and error severity).
- **FR-7** — Category classification must derive strictly from explicit event provenance metadata (never title or body text) and must gate eligibility centrally at notification creation before any Notification Bell entry, unread badge increment, OS notification, or `notify_user` Web Push dispatch occurs. Suppressing an ineligible category must never alter bot transcripts, durable `notify_user` transcript cards, bot unread badges/previews, routine run history, CLI agent session history, activity logs, or task state, and must preserve `notify_user` turn-settle deduplication so disabling explicit bot notifications does not trigger a fallback settle notification.
- **FR-8** — Category eligibility must compose ahead of existing delivery controls without replacing them: active-engagement and 60-second quiet-window OS suppression, the `systemNotifications` master switch, active-visibility bot reply skipping, Remote Web push enrollment/per-call `push: false` opt-out, Notification Bell **Show all** read/unread filtering, and Notifications screen / deep-link routing (`docs/specs/app/notifications-screen.md`) must remain intact for eligible notifications.

## Technical requirements

- **TR-1** — **Contract and data preservation**: Notification preferences must preserve all existing desktop IPC endpoints, live push-device event contracts, and persisted profile settings (`systemNotifications` and `remoteWeb.vapidSubject`) while storing per-profile category preferences under a nested `notificationCategories` object (`userInitiated`, `botNotifications`, `cardReminders`, `routineSuccess`, `automatedCompletions`) normalized field-by-field to defaults (`cardReminders: true`) on missing or invalid values with zero database or settings file migrations.
- **TR-2** — **Event lifecycle and live propagation**: Navigating into and out of **Preferences › Notifications** must subscribe cleanly to live push-device updates without duplicating or leaking event listeners, and must ignore stale in-flight device list responses after unmount or newer live events. Updating `notificationCategories` must take effect immediately across both renderer notification creation and main-process bot notifications and `notify_user` Web Push gating (recording a sanitized `category_disabled` skip reason when Web Push is suppressed by policy), and persist across restarts per profile.
- **TR-3** — **Layout and security**: The section must follow existing Preferences styling without introducing inline style attributes or weakening Content Security Policy rules, and classification metadata/logs must not include sensitive prompt text, tool inputs, credentials, push endpoints/keys, or raw filesystem paths.
- **TR-4** — **Verification**: Unit tests must verify pure provenance classification across all event origins and failure states, settings normalization and backward compatibility with legacy settings files lacking `notificationCategories`, Preferences navigation placement and category section rendering, removal of duplicate controls from General and Remote Access, cross-link rendering, centralized zero-side-effect suppression in both renderer and main-process notification pipelines, and live `notify_user` Web Push gating (`category_disabled`). Electron E2E tests must verify Preferences › Notifications end-to-end (default-off system notifications, Notification Bell synchronization, default category toggle states and always-on Warnings & errors row, live category filtering, restart persistence, legacy profile default hydration, VAPID subject validation/runtime update, live Remote Web device enrollment/rename/unsubscribe/error/410 cleanup, absence of notification controls in General and Remote Access, and Remote Access cross-link navigation).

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
| FR-6, FR-7, FR-8 | Unit tests for provenance classification, default suppression, failure/warning preservation, live category toggling, `notify_user` Web Push `category_disabled` gating, and preserved engagement/navigation behavior, plus Electron E2E tests verifying default toggle states, always-on Warnings & errors row, live bell/OS filtering, restart persistence, and legacy profile loading |
| TR-1, TR-2, TR-3, TR-4 | Passing desktop unit suite and Electron + Playwright E2E suites covering Preferences navigation, Notifications preferences and categories, Remote Web push delivery, and Notification Bell synchronization without schema or settings migrations |
