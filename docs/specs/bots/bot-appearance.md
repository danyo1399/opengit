---
status: implemented
tags: ["#bots", "#sqlite", "#migrations", "#remote", "#security", "#ux"]
created: 2026-12-26
updated: 2026-12-29
related: [docs/specs/bots/bots.md, docs/specs/app/sqlite-migrations.md, docs/specs/bots/message-attachments.md]
---

# Customizable bot avatars

## Context

Profile-scoped AI bots previously derived avatars only at render time by hashing the bot ID into six branch tones and showing name initials. Nothing was persisted, colors frequently collided, and users could not distinguish bots with an emoji or custom image icon.

This spec defines persisted, customizable per-bot appearance — a shared accessible color palette, curated and custom single-grapheme emoji icons, and normalized custom uploaded images — with distinct auto-assignment on creation, deterministic migration backfill for existing bots, safe on-disk storage and authenticated serving, fallback rules, and full parity across desktop and Remote Web (see [issue #129](https://github.com/danyo1399/opengit/issues/129)).

## Goals

- Persist per-bot avatar appearance (`avatarKind`, `avatarColor`, `avatarEmoji`, and versioned image reference) in the active profile's Bots database without storing image bytes in SQLite or chat transcripts.
- Auto-assign distinct, least-used colors and emojis when bots are created without explicit appearance (including sub-bots created via `create_bot`).
- Backfill existing bots during schema migration so they preserve recognizable approximate colors while receiving distinct persisted emojis and no custom image.
- Let users customize color, choose a curated or custom single-grapheme emoji, or upload, replace, and remove a static PNG, JPEG, or WebP image (up to 5 MB) in both desktop and Remote Web New/Edit bot dialogs.
- Retain the selected color and emoji when an image is active so color remains visible behind transparent images and removing or losing an image reverts cleanly to the retained emoji and color.
- Enforce strict server-side image validation, bounded normalization, metadata stripping, path containment, authenticated serving, and Remote Web CSP compliance.

## Non-goals

- Arbitrary cross-bot appearance edits via tools (`update_bot` allows only self or top-level channel owner → direct sub-bot appearance edits through the same server-side validation and image pipeline; `create_bot` auto-assigns appearance only).
- Animated GIF, APNG, animated WebP, SVG, or HEIC avatar images.
- Interactive crop or zoom editors (images display with circular center-cover).
- Arbitrary custom hex color pickers, per-theme custom avatars, or syncing avatars to external forge accounts.
- Storing avatar images in the message attachment store, running attachment FTS extraction on avatars, or storing base64 image payloads in SQLite or chat history.

## Functional requirements

- **FR-1** — Every bot must have a persisted appearance consisting of an avatar kind (`emoji` or `image`, defaulting to `emoji`), a preset palette color ID from a shared accessible 10-color palette (readable in both light and dark themes), a retained single-grapheme emoji, and an optional versioned image reference when an image is active.
- **FR-2** — Creating a bot without explicit color or emoji (from desktop UI, Remote Web UI, or the `create_bot` sub-bot tool) must auto-assign the least-used palette color and least-used curated emoji across all bots in the active profile (including sub-bots), preferring unused values with deterministic tie-breaking; duplicates may occur only when options are exhausted or when the user explicitly selects a duplicate. Explicit invalid color or emoji values must be rejected.
- **FR-3** — Upgrading an existing Bots database must backfill every existing bot with a persisted palette color approximating its prior deterministic tone, a distinct curated emoji assigned in deterministic creation order avoiding duplicates, `emoji` kind, and no image, while preserving all existing bots, messages, attachments, knowledge, pins, sections, and settings.
- **FR-4** — The emoji picker must provide a shared curated grid (~32–48 choices) plus a custom single-emoji input validated via Unicode grapheme segmentation; it must accept exactly one visible grapheme cluster (including compound ZWJ, skin-tone, flag, and keycap emojis) and reject multi-character text, whitespace-only input, invisible characters, and control characters.
- **FR-5** — Avatar image uploads must accept static PNG, JPEG, and WebP files up to 5 MB and reject SVG, GIF, APNG, animated WebP, oversized, empty, corrupt, or MIME-spoofed files with a clear error message.
- **FR-6** — A bot's selected color must always be retained and editable even when an image is active, acting as the circular avatar backdrop (visible behind transparent images) and accent/fallback color; its retained emoji must also remain persisted so removing the image reverts cleanly to emoji + color.
- **FR-7** — Avatar images must render as circular center-cover (`object-fit: cover`) without an interactive crop/zoom editor. Missing or unreadable image files must fall back cleanly to the bot's retained emoji and color; unknown or deleted origin bots in chat transcripts must fall back deterministically from their bot ID.
- **FR-8** — Desktop and Remote Web must render persisted bot avatars consistently across bot list rows, chat headers, empty-chat intro cards, assistant transcript bubbles, bot-origin transcript bubbles, and New/Edit bot dialogs while preserving avatar sizes and busy/waiting-approval status badges.
- **FR-9** — Desktop and Remote Web New/Edit bot dialogs must provide live avatar preview, accessible keyboard/touch color swatches, Emoji/Image mode controls, curated emoji grid and custom emoji input with validation, and Image upload/replace/remove controls with pre-upload client validation. New bot creation must prefill the auto-suggested color and emoji; if uploading a selected image fails during creation, the bot must remain created with its emoji fallback and surface a clear error. Editing must apply color, emoji, and image upload/replace/remove changes only on save; canceling must leave the existing avatar untouched.
- **FR-10** — Appearance updates and avatar image uploads/removals must synchronize live across open desktop windows and connected Remote Web clients and persist across restarts and browser reloads. When the Bots database is in degraded mode, all appearance and avatar image writes must be rejected.
- **FR-11** — The `update_bot` tool (see `docs/specs/bots/bots.md` FR-70) must allow a bot to update its own appearance or a top-level owner to update a direct sub-bot's appearance using `avatarEmoji`, `avatarColor`, `avatarKind` (`emoji` | `image`), `avatarImagePath` (local readable static image file), and `removeAvatarImage`: setting `avatarEmoji`/`avatarColor` updates retained values (with color remaining editable and retained during image mode); setting `avatarImagePath` (optionally with `avatarKind: 'image'`) validates, normalizes, and strips metadata via the shared avatar image pipeline, stores a versioned file under the target bot's `avatar/` directory, sets `avatarKind = 'image'` and the new version, and deletes superseded avatar files; setting `removeAvatarImage: true` or `avatarKind: 'emoji'` deletes the active image file and version and reverts cleanly to the retained emoji and color; mutually exclusive or invalid inputs (such as `avatarImagePath` + `removeAvatarImage`, `avatarKind: 'image'` without an active or provided image, or missing/oversized/unsupported/animated/corrupt images) must fail cleanly without mutating target state; degraded-database writes must be rejected; and raw image bytes, base64 data URLs, or local `avatarImagePath` values must never be stored in SQLite or leaked into transcripts, tool summaries/inputs, activity audits, or Remote Web payloads.

## Technical requirements

- **TR-1** — Avatar persistence must be added as a forward-only, replay-safe, idempotent `bots.sqlite` schema migration (v17 → v18) adding `avatar_kind` (`TEXT NOT NULL DEFAULT 'emoji'`), `avatar_color` (`TEXT`), `avatar_emoji` (`TEXT`), and `avatar_image_version` (`TEXT`) columns on `bots`, backfilling existing rows per FR-3, and normalizing any legacy null or invalid values at read time so bot records and summaries always expose valid appearance metadata.
- **TR-2** — Shared palette definitions, curated emoji lists, grapheme validation, client file validation, fallback derivation, and least-used auto-assignment logic must live in a single shared module consumed by main, desktop, and Remote Web so defaults and rendering cannot drift.
- **TR-3** — Main-process avatar image ingestion must validate file size (max 5 MB) and decoded binary content (not solely filename or MIME header), reject SVG/GIF/APNG/animated WebP/corrupt/oversized-dimension payloads, normalize output dimensions to at most 256×256 pixels on the longest edge, strip EXIF/XMP/ICC/text/comment metadata, write normalized files atomically with a unique versioned filename under `<botHome>/avatar/` (separate from message attachments), delete superseded files on replace/remove, and remove avatar files when a bot is deleted. Image bytes or base64 data URLs must never be stored in SQLite, chat history, or list/SSE summary DTOs, and local filesystem paths must never leak into Remote Web responses.
- **TR-4** — Desktop must serve custom avatar images via a scoped `opengit-media://avatar/<botId>?v=<version>` protocol route that validates bot ID format, current persisted version, and realpath containment within the bot's avatar directory, returning accurate image `Content-Type`, `X-Content-Type-Options: nosniff`, and private cache-busted headers.
- **TR-5** — Remote Web must expose authenticated, CSRF-protected `GET`/`HEAD` `/api/bots/:botId/avatar?v=<version>`, `POST /api/bots/:botId/avatar`, and `DELETE /api/bots/:botId/avatar` endpoints gated by the existing session authentication, same-origin CSRF checks, 5 MB upload cap, version/containment validation, accurate image `Content-Type`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and private cache-busted caching, while keeping Remote Web's strict page CSP unchanged (`style-src 'self'`, `img-src 'self' data: blob:`) with zero inline `style` attributes in rendered DOM and mobile form-control font sizing (≥16px on mobile viewports).
- **TR-6** — DB migration and CRUD/auto-assignment invariants, main-process image validation/normalization/cleanup/fallback, desktop protocol and Remote Web HTTP/SSE/auth/CSP contracts, desktop renderer dialog and avatar rendering, and Remote Web Playwright E2E (desktop and mobile viewports, emoji and image flows, reload persistence, desktop ↔ Remote Web live sync, zero inline styles) must be covered by automated tests.
- **TR-7** — Tool-driven appearance updates via `update_bot` must reuse the shared appearance validators (palette color IDs, single-grapheme emoji) and main-process avatar image validation, normalization, metadata-stripping, versioned `<botHome>/avatar/` storage, rollback-on-error, and superseded-file cleanup pipeline without duplicating image handling, must redact `avatarImagePath` and omit image bytes/base64 from tool summaries, tool input previews, results, activity logs, and Remote Web responses, and must be verified with automated unit tests and Desktop/Remote Web E2E tests.

## Constraints

### Functional constraints

- **C-1** — All bot avatar metadata and custom avatar image files must remain strictly local to the active profile on the user's machine and must never be transmitted to external services.
- **C-2** — Avatar customization must not require any external account, network connection, or changes to generated bot `AGENTS.md` instruction files.

### Technical constraints

- **C-3** — Must use the existing per-profile `bots.sqlite` database, forward-only migration runner, `opengit-media://` custom protocol, Electron IPC bridge, and Remote Web HTTP/SSE server without adding external image-processing runtime dependencies.
- **C-4** — Must preserve Remote Web's strict Content Security Policy (`style-src 'self'`, `script-src 'self'`) without inline `style` attributes or inline scripts, and keep avatar images isolated from `bot_attachments` and FTS indexing.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit DB, shared helper, and service tests verifying persisted `avatarKind`, `avatarColor`, `avatarEmoji`, and `avatarImageVersion` across the 10-color palette and emoji/image modes |
| FR-2 | Unit DB and service tests verifying least-used color/emoji auto-assignment across top-level bots and `create_bot` sub-bots, deterministic tie-breaking, exhaustion behavior, explicit duplicate allowance, and rejection of explicit invalid values |
| FR-3 | Unit migration test upgrading a real v17 database to v18 preserving all existing bot data, assigning recognizable deterministic colors and distinct emojis in creation order, and verifying replay idempotency |
| FR-4 | Unit shared helper and desktop/Remote Web UI tests verifying curated emoji selection, compound single-grapheme acceptance, and rejection of multi-char text, whitespace-only, invisible, and control-character inputs |
| FR-5 | Unit main image-processor, service, and Remote Web HTTP tests verifying acceptance of static PNG/JPEG/WebP up to 5 MB and rejection of SVG, GIF, APNG, animated WebP, oversized, empty, corrupt, and MIME-spoofed payloads |
| FR-6 | Unit service, desktop renderer, and E2E tests verifying color retention and editing behind active images and clean revert to retained emoji + color on image removal |
| FR-7 | Unit service and renderer tests verifying missing/deleted avatar files fall back to retained emoji + color and unknown/deleted origin bots fall back deterministically from ID |
| FR-8 | Desktop renderer and Remote Web E2E tests verifying avatar rendering (kind, color, emoji, image, and busy/waiting badges) across bot list rows, chat headers, intro cards, assistant bubbles, and origin-bot bubbles |
| FR-9 | Desktop renderer and Remote Web E2E tests verifying New/Edit dialog live preview, prefilled defaults, color swatches, emoji grid/custom validation, image upload/replace/remove, create-with-image failure fallback, save persistence, and cancel non-mutation |
| FR-10 | Unit broadcast, Remote Web SSE, and desktop ↔ Remote Web E2E tests verifying live synchronization, reload persistence, and degraded-database write blocking |
| TR-1 | Unit migration and DB tests verifying schema v18 columns, replay safety, per-profile isolation, and read-time normalization of legacy null/invalid fields |
| TR-2 | Unit tests verifying shared palette, curated emojis, validation, fallback, and auto-assignment helpers are consistent across desktop and Remote Web |
| TR-3 | Unit main image and service tests verifying <=256px normalization, EXIF/tEXt/XMP metadata stripping, versioned storage under `<botHome>/avatar/`, old-file cleanup on replace/remove/delete, and zero base64/path leakage in summaries |
| TR-4 | Unit protocol tests verifying `opengit-media://avatar/<botId>?v=<version>` bot ID validation, version matching, realpath containment, headers, and caching |
| TR-5 | Unit Remote Web server tests and Playwright E2E tests verifying auth, CSRF, GET/POST/DELETE avatar routes, headers, caching, strict CSP with zero inline styles, and mobile ≥16px inputs |
| TR-6 | Passing typecheck, unit test suite, and desktop + Remote Web Playwright E2E suites |
| FR-11, TR-7 | Unit tests and Desktop + Remote Web E2E tests verifying `update_bot` self and owner→direct-sub-bot emoji/color/image/remove-image updates, validation and mutually exclusive conflict rejection without mutation, image normalization/metadata stripping/versioned cleanup, zero path/base64 leakage in SQLite/transcripts/summaries/Remote Web, degraded-DB blocking, and live UI updates |
