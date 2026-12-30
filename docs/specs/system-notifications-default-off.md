---
status: implemented
tags: ["#preferences", "#notifications", "#agents", "#settings"]
created: 2026-12-20
updated: 2026-12-30
related: [docs/specs/app/notifications-preferences.md]
---

# System notifications default off

## Context

OpenGit can post operating system notifications when an AI agent or agent chat completes, so users are informed without keeping the app in focus. This behavior is controlled by the `systemNotifications` preference, exposed in **Preferences › Notifications** (`System notifications`) and in the notification bell popover (`OS notifications`).

Previously this preference defaulted to on, so a fresh profile started posting OS notifications for completed agent runs even though the user had not asked for them. Since desktop notifications are intrusive and can fail outright on platforms such as macOS when the app bundle is unsigned (see the parallel-local-builds spec, C-4), the default is now off and users opt in explicitly.

## Goals

- Fresh or unconfigured profiles must not receive operating system notifications unless the user enables them.
- Preserve the ability to opt in via **Preferences › Notifications** or the notification bell popover, with the choice persisted per profile.

## Non-goals

- Changing behavior for profiles that have already explicitly enabled or disabled system notifications.
- Per-repository notification preferences (event-category eligibility preferences are specified in `docs/specs/app/notifications-preferences.md`).

## Functional requirements

- **FR-1** — A profile that has never set the `systemNotifications` preference must default to off: category-eligible completed agent, agent chat, and bot runs are recorded in the in-app notification list but no operating system notification is posted.
- **FR-2** — Enabling system notifications (**Preferences › Notifications** or notification bell popover) must immediately post operating system notifications for subsequent completed runs, and the choice must persist across restarts per profile.
- **FR-3** — Disabling system notifications must immediately stop posting operating system notifications while in-app notifications continue to work.

## Technical requirements

- **TR-1** — The default value of `systemNotifications` in the shared settings defaults (`DEFAULT_SETTINGS`) must be `false`; settings normalization must keep falling back to the default when the stored value is missing or not a boolean, without requiring migration of existing on-disk settings files.
- **TR-2** — Existing profile settings files that already contain `systemNotifications: true` must continue to receive operating system notifications after upgrading.

## Constraints

### Functional constraints

- **C-1** — In-app notifications (notification bell list) are unaffected by the `systemNotifications` master switch and continue recording every event eligible under the profile's notification category policy (`docs/specs/app/notifications-preferences.md`).

### Technical constraints

- **C-2** — Must run in Electron across macOS, Linux, and Windows and remain compatible with existing on-disk profile settings files without migration.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 / TR-1 | Unit tests (fresh settings default has `systemNotifications` off; normalization falls back to the default on missing or invalid values) |
| FR-2 / FR-3 | Unit/E2E coverage of the notification store gating OS notifications on the `systemNotifications` setting |
| TR-2 | Settings normalization preserves an explicitly stored `true` value |