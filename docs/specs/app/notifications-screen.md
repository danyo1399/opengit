---
status: implemented
tags: ["#app", "#notifications", "#navigation", "#remote-web", "#bots", "#ux"]
created: 2027-01-02
updated: 2027-01-02
related: [docs/specs/app/notifications-preferences.md, docs/specs/app/remote-web.md, docs/specs/bots/bots.md, docs/specs/bots/dedicated-bots-window.md, docs/specs/bots/team-cards.md, docs/specs/cli-agent-notification-navigation.md]
---

# Durable Notifications screen and target-notification deep links

## Context

Previously, in-app Notification Bell items existed only in primary-window renderer memory (capped at 100 items), Desktop OS notification clicks and Bell item clicks routed directly to source views rather than opening the notification itself, Remote Web had no Notifications screen or bell entry point, and Remote Web push clicks dropped `notificationId` and routed directly to `/b/:botId`. After a restart or on another Remote Web device, opening a specific notification by ID silently failed.

A durable per-profile notification store, a dedicated Notifications screen in both the Desktop primary window and Remote Web, and canonical target-notification deep links ensure that activating any OS notification, Web Push notification, or Bell entry opens the Notifications screen with that exact notification selected, displayed in full, and marked read — with an explicit fallback notice when the notification is no longer available, and an explicit **Open source** action inside notification detail to jump into the originating bot message, team board card, CLI agent terminal, Agent Chat session, or database view.

## Goals

- Persist profile-wide notifications across all six user-visible notification kinds (`bot-notification`, `bot-message`, `team-card-reminder`, `agent-complete`, `agent-chat-complete`, `database`) in `opengit.sqlite` with live cross-client read/unread, remove, and clear synchronization between Desktop and Remote Web.
- Provide a profile-level Notifications screen in the Desktop primary window and a matching Remote Web view at `/notifications` and `/notifications/:notificationId` showing history (All / Unread), unread state, full selected notification detail, and an explicit unavailable notice for missing, pruned, or deleted notification IDs.
- Route Desktop OS notification clicks, Desktop Notification Bell item clicks, and Remote Web Push clicks to the Notifications screen targeting the clicked `notificationId`, marking it read when present.
- Provide an explicit **Open source** action inside notification detail that navigates to the originating bot transcript message/card (including jump, highlight, and auto-expand, opening disabled bots cleanly in disabled state without waking/enabling them), team Boards/card detail, CLI agent terminal (with left-panel `Agents` expansion), Agent Chat session, or Database/Bots view, and surfaces clear unavailable or Desktop-only states when a source no longer exists or is Desktop-only.

## Non-goals

- Replacing the Notification Bell popover or in-chat bot transcript notification cards.
- Relocating notification preferences out of **Preferences › Notifications**.
- Changing existing notification creation policy or eligibility gates (category settings, `systemNotifications` toggle, quiet-window/visibility suppression).
- Adding custom notification rules, snoozing, bulk filters beyond All / Unread, or email/SMS delivery.
- Altering team card reminder scheduling, recurrence, or outbox semantics.

## Functional requirements

- **FR-1** — Every eligible user-visible notification across all six kinds (`bot-notification`, `bot-message`, `team-card-reminder`, `agent-complete`, `agent-chat-complete`, `database`) must be persisted once per profile with its canonical ID (`notify_user` `notificationId`, `card-rem:...` reminder ID, database `alert.id`, or a stable generated ID) before live broadcast and OS/Web Push dispatch, even when OS or Web Push delivery is suppressed by visibility, quiet window, or the `systemNotifications` toggle.
- **FR-2** — The Desktop primary window must provide a profile-level **Notifications** screen reachable from the Notification Bell popover's **View all** button, Bell item clicks, and OS/cross-window navigation deep links. It must display All / Unread filters, unread count, history list, full selected detail (title, body, context, timestamp, kind/category, source summary, read state), per-item Mark read / Remove controls, Mark all read, and Clear all.
- **FR-3** — Clicking an item in the Desktop Notification Bell popover must close the popover and open the Desktop Notifications screen with that notification selected, displayed in detail, and marked read (rather than jumping directly to source).
- **FR-4** — Clicking a Desktop OS notification of any supported kind must focus or create the primary window, navigate to the Notifications screen targeting that `notificationId`, hydrate durable history if needed, select and display the notification in detail, scroll it into view, and mark it read — working both warm and after app restart or cold primary-window launch.
- **FR-5** — Opening a deep link for a `notificationId` that is missing, pruned, or deleted (on Desktop or Remote Web) must open the Notifications screen with an explicit `"This notification is no longer available"` notice alongside the remaining list, never silently no-oping.
- **FR-6** — Remote Web must provide a Notification Bell entry point with live unread badge and a matching Notifications screen accessible at `/notifications` and `/notifications/:notificationId`, synchronized live with Desktop for new notifications, read/unread updates, removals, and clear-all.
- **FR-7** — Clicking a Remote Web Push notification (`bot_notification` or `team_card_reminder`, including colon-containing `card-rem:...` IDs) must route to `/notifications/<notificationId>`, select/open the exact notification, and mark it read for both focused/open clients and cold window launches, while preserving focused-chat duplicate push suppression for `bot_notification` based on `botId`, safe fallback for legacy `/b/<botId>` payloads, and strict rejection of external, traversal, or malformed URLs.
- **FR-8** — Inside notification detail, an explicit **Open source** action must route:
  - `bot` (`bot-notification`, `bot-message`): open the Bots window (Desktop) or Bot chat (Remote Web) on `botId` and jump to, highlight, and auto-expand `messageId` or `notificationId` when present (falling back cleanly to bot chat when absent); disabled bots must open cleanly in their read-only disabled state without enabling or waking them; deleted bots must display a clear unavailable message.
  - `team-card` (`team-card-reminder`): open the Bots window (Desktop) or team view (Remote Web) on `teamId` in the Boards sub-view, selecting `boardId` and opening `cardId` when present (falling back cleanly to Boards or an unavailable state when deleted).
  - `agent-terminal` (Desktop): navigate to the repository checkout, focus the terminal tab, and expand the left-panel `Agents` view per `docs/specs/cli-agent-notification-navigation.md`, or show a clear unavailable state if the terminal closed.
  - `agent-chat` (Desktop): navigate to the repository and Agent Chat session, or show a clear unavailable state if unavailable.
  - `database` (Desktop): open the Bots window for `bots` database alerts or the Activity view for other database alerts.
  - On Remote Web, Desktop-only sources (`agent-terminal`, `agent-chat`, `database`) must render sanitized details without local filesystem paths and omit active source navigation in favor of a clear Desktop-only label.

## Technical requirements

- **TR-1** — **Durable storage and retention**: A forward-only additive migration (`v14 → v15`) on `opengit.sqlite` must create `app_notifications` indexed on `(created_at DESC, id DESC)` and `(read, created_at DESC)`. Retention must deterministically keep the newest 200 notifications per profile (aligned with the UI cap of 200), persisting only sanitized bounded fields (title ≤ 120 chars, body ≤ 4,000 chars, context ≤ 240 chars, typed `NotificationSource` JSON with zero credentials or raw prompt payloads). If `opengit.sqlite` is degraded or unavailable, notification handling must degrade gracefully to in-memory storage without throwing or blocking alerts.
- **TR-2** — **Deduplication and cross-client sync**: Notification persistence must deduplicate idempotently by canonical `id` across main-process emitters, startup database alert replay, and renderer-originated IPC recordings so zero duplicate DB rows, bell items, list entries, or OS/Web Push alerts occur. Desktop IPC (`list`, `get`, `record`, `markRead`, `markAllRead`, `remove`, `clear`) and authenticated, CSRF-protected Remote Web REST endpoints (`GET /api/notifications`, `POST /api/notifications/:id/read`, `POST /api/notifications/read-all`, `DELETE /api/notifications/:id`, `DELETE /api/notifications`) must broadcast live change events to Desktop windows and Remote Web SSE.
- **TR-3** — **Cold-start deep-link buffering**: Primary-window and Bots-window programmatic navigation must wait for window readiness and buffer any navigation arriving before the renderer marks ready so cold-start OS notification clicks and source jumps are never dropped.
- **TR-4** — **Remote Web path sanitization and safe routing**: Remote Web notification REST responses and SSE events must strip all local filesystem paths (`repoPath`, `cwd`, `quarantinePath`, etc.) from source metadata and text fields per `docs/specs/app/remote-web.md` TR-7. Remote Web `/notifications/:notificationId` routing and service worker URL normalization must enforce strict same-origin validation using colon-safe ID validation (`/^[A-Za-z0-9_:-]{1,120}$/`), rejecting external origins, non-http(s) schemes, `..` traversal, slashes, control characters, and dot-extension asset paths. Document navigations to `/notifications` and `/notifications/:id` must cache strictly under `/index.html` without recording notification IDs as Cache Storage keys.
- **TR-5** — **Strict CSP**: Both Desktop and Remote Web Notifications views must use zero inline `style` attributes and produce zero CSP violations under strict `style-src 'self'`.
- **TR-6** — **Verification**: Automated unit, migration, Desktop Electron E2E, and Remote Web Playwright E2E tests must cover `opengit.sqlite` v15 migration, newest-200 retention pruning, degraded-DB fallback, canonical ID deduplication, cross-client live read/remove/clear sync, Remote Web DTO path stripping, cold and warm OS click routing, Bell item and View all routing, Web Push payloads and Service Worker click handling (focused, cold, `team_card_reminder`, focused-chat suppression via `botId`, legacy `/b/<botId>` fallback, malformed/external rejection), Open source transcript jump/highlight/auto-expand, team-card Boards/card navigation, disabled/deleted bot handling, missing-notification unavailable notice, and strict CSP compliance.

## Constraints

### Functional constraints

- **C-1** — Notification history, read state, and deep links stay strictly local to the active profile with no external account or cloud sync required.
- **C-2** — Existing notification category preferences, `systemNotifications` default-off policy, and quiet-window/visibility OS suppression rules remain binding for notification eligibility and OS/Web Push dispatch.

### Technical constraints

- **C-3** — Must run on Electron across macOS, Linux, and Windows and in Remote Web browsers/PWAs without weakening context isolation, CSRF protection, or strict `style-src 'self'` CSP.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, TR-1, TR-2 | Unit and migration tests verifying `opengit.sqlite` v15 schema/indexes, deterministic 200-row retention pruning, restart survival, degraded-DB in-memory fallback, canonical ID preservation, and zero-duplicate persistence across all six kinds |
| FR-2, FR-3, FR-5 | Desktop Electron E2E tests verifying Bell "View all" and Bell item clicks opening the Notifications screen with target selected and marked read, All/Unread filters, Mark all read, Clear all, and explicit unavailable notice for missing/pruned IDs |
| FR-4, TR-3 | Unit and Desktop Electron E2E tests verifying warm and cold/primary-closed OS notification clicks across notification kinds open/focus primary window on the Notifications screen with the clicked notification selected and marked read |
| FR-6, TR-2, TR-4 | Unit/server tests and Remote Web Playwright E2E tests verifying CSRF-protected `/api/notifications*` REST endpoints, live SSE sync between Desktop and Remote Web, local-path stripping, colon-safe `/notifications/:notificationId` routing, and Desktop-only source labeling |
| FR-7, TR-4 | Unit tests for Web Push payloads (`bot_notification` and `team_card_reminder`) and Service Worker push/click handling (focused `OPEN_NOTIFICATION`, cold `openWindow`, `botId`-based focused-chat suppression, legacy `/b/<botId>` fallback, external/malformed URL rejection) plus Remote Web E2E verification |
| FR-8 | Desktop Electron and Remote Web E2E tests verifying Open source navigation to bot chat with transcript jump/highlight/auto-expand, disabled bot read-only open, deleted bot unavailable notice, team-card Boards/card navigation, CLI agent terminal + Agents left-panel expansion, Agent Chat, and Database views |
| TR-5, TR-6, C-1, C-2, C-3 | Passing workspace typecheck, build, zero inline styles / zero CSP violations checks, unit test suite, and Desktop + Remote Web E2E suites |
