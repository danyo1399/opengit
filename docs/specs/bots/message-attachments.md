---
status: implemented
tags: ["#attachments", "#bots", "#chat", "#sqlite", "#tools", "#ux"]
created: 2026-12-26
updated: 2026-12-29
related: [docs/specs/bots/bots.md, docs/specs/app/sqlite-migrations.md, docs/specs/app/event-bus.md, docs/specs/app/queue-core.md]
---

# Bot-authored message attachments, media thumbnails/playback, and deduplication

## Context

Users can attach images, videos, audio, and documents to bot messages, and bots can copy files into their durable attachment store via `bot_attachment_add`, but bots cannot attach files to messages they author. Assistant bubbles do not carry or render attachments, `message_bot` is text-only, video and audio attachments render only as generic chips without thumbnails or inline playback, and images lack persisted thumbnails and have historically been inlined as base64 data URLs in message payloads.

This spec defines bot-authored message attachments for final assistant replies (`bot_attach_files`) and bot-to-bot messages (`message_bot`), separation of durable attachment records from per-message references, content-hash deduplication with lazy backfill, image/video thumbnails and local range-streaming media playback, and full transcript/search/UI persistence (see [issue #113](https://github.com/danyo1399/opengit/issues/113)).

## Goals

- Allow bots to attach 1–20 files to their final assistant reply via `bot_attach_files` (including attachment-only replies) and to bot-to-bot `message_bot` messages.
- Separate durable attachment records from message references so existing stored attachments can be referenced across multiple messages without duplication, and path attachments can opt in or out of the durable Attachments store via `store`.
- Deduplicate durable imports per bot by SHA-256 content hash (excluding skill-owned attachments) with non-blocking lazy hash backfill for pre-existing records.
- Persist image and video thumbnails and basic media metadata, and provide inline audio/video playback and full-size image lightboxes over a local range-capable media stream without inlining audio, video, or full image bytes in message payloads.

## Non-goals

- Audio transcription, video frame/transcript extraction, or sending raw audio/video bytes to language models.
- Bundling `ffmpeg` or `ffprobe`.
- Editing attachments on already-sent messages or retroactively mutating historical message links.
- Automatic hash deduplication of skill-owned attachments (`knowledge_id IS NOT NULL`).
- Changing non-bot Agent Chat attachment behaviour.
- Attaching files to system notifications or automatic retries.

## Functional requirements

- **FR-1** — Bots must be able to attach 1–20 files to the final assistant reply of the active run using `bot_attach_files`; multiple calls during one run must accumulate up to the 20-attachment cap per message, and attachment-only assistant replies (empty text plus attachments) must be supported with a concise attachment summary fallback for last-message previews and notifications.
- **FR-2** — Each attachment item passed to `bot_attach_files` or `message_bot` must specify exactly one of `attachmentId` (existing stored attachment reference, non-copying) or `path` (absolute or relative to the calling bot's home folder), with optional `name` display override and `store` boolean (default `true` for path imports; `attachmentId` references never copy or create a new row for the same bot). All items in a call must be validated atomically so any invalid, missing, directory, oversized-image (> 50 MB), or over-cap item fails the entire call with `isError: true` and leaves no partial files, rows, or staged state.
- **FR-3** — When a bot run aborts or fails before its final assistant message is persisted, staged attachment references must be discarded and any newly imported attachment records and files (including thumbnails) created for that run must be removed, while pre-existing attachments, deduped reused records, and path-only references remain untouched.
- **FR-4** — `message_bot` must accept an optional `attachments` array (1–20 items) resolved per recipient on the target bot's side: `store: true` imports into the recipient's durable attachment store (deduped against the recipient's own store) and links the recipient's records to the target inbound message, while `store: false` delivers path-only references without adding recipient Attachments list rows. Target inbound prompts must include attachments through the shared manifest, small-text inline `<file>`, and vision-image pipeline; when a recipient model lacks vision, image attachments must degrade to metadata/description/path fallback rather than failing delivery.
- **FR-5** — `message_bot` attachments and user prompt attachments must queue durably in `bot.inbox` when the target bot is busy by persisting only structured attachment ID/path references (never base64 images or duplicated inline file contents) and rebuilding manifests, small-text `<file>` blocks, and vision images at dispatch time without duplicating stored copies across restarts; clean up newly imported unlinked recipient records/files if queued delivery is removed, aborted, fails enqueue, or the bot is deleted (without deleting pre-existing deduped records); include attachment manifest and inline text in communication-guard token accounting before committing delivery; and record a bot-scoped activity-log audit entry naming the sender, target bot, attachment count, and attachment names.
- **FR-6** — Durable imports with `store: true` (user prompts, `bot_attach_files`, `bot_attachment_add`, and `message_bot` recipient copies) must compute a SHA-256 content hash and reuse an existing non-skill-owned attachment (`knowledge_id IS NULL`) belonging to the same bot with the same hash instead of creating a duplicate row or stored file, preserving existing extraction status/text, image description, media metadata, and thumbnail. When a caller provides a different display name for a reused record, the per-message reference may display that name while the canonical record keeps its stored original name. Explicit `attachmentId` references to skill-owned attachments remain permitted for message delivery; conversely, linking an existing stored attachment to a skill via `add_skill(attachmentIds)` or `saveSkill(attachmentIds)` must accept only bot-owned unattached records (no message links, such as `bot_attachment_add` entries) or records already linked to the target skill, rejecting message-owned or other-skill attachments atomically (`bot_attachment_add` accepts optional `dedupe: false`, defaulting to `true`, so bots can create a distinct unattached copy of a message-owned file before linking it to a skill; once linked with `knowledge_id IS NOT NULL`, the record is excluded from content-hash deduplication and cascade-deleted when the skill or attachment is removed).
- **FR-7** — Pre-existing non-skill attachments without a recorded content hash must receive hashes lazily and asynchronously without blocking startup or message dispatch so they participate in deduplication once hashed.
- **FR-8** — An attachment record may be referenced by multiple messages; hard-deleting an attachment must remove its database row, search index entry, message associations, stored file, and thumbnail file, leaving all referencing message chips (user and assistant) in deleted state. On a confirmed **New conversation** clear (`docs/specs/bots/bots.md` FR-68), message-owned attachments (`knowledge_id IS NULL` and linked to cleared messages via `message_id` or `bot_message_attachments`) and newly created attachments belonging to purged queued inbox prompts must likewise be hard-deleted (database rows, FTS entries, stored files, and thumbnails), while skill-owned attachments (`knowledge_id IS NOT NULL`, with message associations cleared) and unattached bot-owned attachments (`knowledge_id IS NULL AND message_id IS NULL` with no message links) must be preserved with content-hash deduplication integrity intact.
- **FR-9** — Path-only attachments (`store: false`) must not be written to `bot_attachments`, must not run extraction/indexing, and must not be fetchable via `bot_read_attachment`; they must still render transcript chips (with preview/playback while accessible on disk, and an unavailable state if removed) and derive prompt manifest/inline/image content at delivery time.
- **FR-10** — Image attachments must generate and persist a small thumbnail (~320 px max edge) at import time (with lazy generation for existing images and graceful fallback on failure), display lazy-loaded thumbnails (`loading="lazy"`) in transcript chips and the Attachments view without eagerly loading the full Attachments list on chat open, and open the full-resolution image in the lightbox on click without embedding full image bytes or inline base64 `data:` blobs in persisted or transport message payloads.
- **FR-11** — Video attachments must be classified as `video`, lazily capture and persist a poster-frame thumbnail and basic media metadata (duration, width, height) in the renderer with graceful film-icon fallback for unsupported codecs, play inline in transcripts and the Attachments view over a range-capable local media stream, and remain metadata-only in model prompts. Audio attachments must be classified as `audio`, render with a music icon and inline range-streamed audio player, optionally persist duration metadata, and remain metadata-only in model prompts.
- **FR-12** — Assistant bubbles in bot chats must render attachments using the shared attachment rendering component (image/video thumbnails, inline video/audio controls, document/path chips, deleted-state chips, preview lightbox, and inspect/open actions), persist attachments in `bot_messages.payload` with backward-compatible hydration, emit live transcript updates, and expose attachment names and IDs in `extractMessageSearchText`, `bot_search_history`, and `bot_read_message`. The Bot Attachments view must display image and video thumbnails, media metadata (such as duration), inline media playback, and jump-to-message navigation for all referencing messages.

## Technical requirements

- **TR-1** — Forward-only SQLite migration v16 on `bots.sqlite` must add nullable `content_hash`, `thumbnail_path`, `media_duration_ms`, `media_width`, and `media_height` columns to `bot_attachments` with a partial index on `(bot_id, content_hash) WHERE content_hash IS NOT NULL`, create `bot_message_attachments (bot_id, message_id, attachment_id, created_at, PRIMARY KEY (message_id, attachment_id))` with `ON DELETE CASCADE` foreign keys to `bots(id)`, `bot_messages(id)`, and `bot_attachments(id)` plus lookup indexes, and backfill existing `bot_attachments.message_id` references while preserving all rows, FTS5 integrity, and knowledge links. `BotAttachmentRecord.messageId` compatibility must be preserved alongside `messageIds`.
- **TR-2** — `bot_attach_files` must be registered in the bot tool registry under category `opengit-action`, scope `bot`, `approval: 'none'`, `mutating: true`, `readOnlySafe: false`, and audited in the bot-scoped activity log.
- **TR-3** — Attachment thumbnails must be stored under `<botHome>/attachments/thumbnails/` and deleted alongside stored files on hard delete, knowledge cascade cleanup, **New conversation** message-owned attachment clear, bot deletion, and rollback.
- **TR-4** — The main process must expose a renderer-scoped local media protocol (`opengit-media://`) supporting HTTP `Range` requests (`200`, `206`, `416`, `Accept-Ranges: bytes`) for stored attachments, lazy-backfilling image thumbnails, and opaque token-scoped path-only media references (blocking arbitrary filesystem path reads), paired with typed IPC methods for saving captured thumbnails/media metadata and resolving scoped media URLs.
- **TR-5** — Remote web sanitization must strip local thumbnail paths and inline base64 `data:` blobs from attachment records and transcript attachment chips, rewrite stored image chips to authenticated `?thumbnail=1` thumbnail URLs (fetching full-size `/content` only on lightbox open or download), sanitize assistant message attachments and `message_end` events without leaking local filesystem paths, and provide minimal page-referenced attachment metadata on slim detail hydration so deleted attachment chips resolve before the Attachments sub-view opens. Lazy image thumbnail generation must not trigger eager full-attachment-list broadcasts over IPC or SSE.
- **TR-6** — Tool validation/atomicity/rollback, assistant staging/persistence/hydration/search, `message_bot` attachment delivery/prompting/queueing/guard accounting/auditing, SHA-256 deduplication and lazy backfill, v16 migration/backfill/cascades/FTS integrity, thumbnail generation/cleanup, HTTP range streaming, renderer attachment rendering, and Electron E2E workflows against a stand-in AI endpoint must be covered by automated tests.

## Constraints

### Functional constraints

- **C-1** — All attachment storage, thumbnails, deduplication, and local media streaming must remain strictly local to the active profile on the user's machine; raw audio/video bytes must never be sent to language models or base64-inlined into persisted message payloads.
- **C-2** — Local media streaming URLs must be scoped strictly to known bot attachments or explicitly attached path tokens and must not allow arbitrary path traversal or filesystem reads.

### Technical constraints

- **C-3** — Must operate on Node 22+ and Electron 45 without adding `ffmpeg`, `ffprobe`, or native addon dependencies, using Electron's built-in image/protocol capabilities and browser `<video>`/`<audio>`/`<canvas>` decoding with graceful fallback.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests and Electron E2E test verifying `bot_attach_files` accumulation up to 20, final assistant reply persistence/rendering, and attachment-only replies with preview fallback |
| FR-2 | Unit tests verifying `attachmentId` XOR `path`, `store` flag, `name` override, cap enforcement, and atomic rollback on invalid/missing/folder/too-large items |
| FR-3 | Unit tests verifying staged references discard and newly created files/rows/thumbnails delete on run abort/failure while existing and path-only attachments stay untouched |
| FR-4 | Unit tests and Electron E2E test verifying `message_bot` per-recipient `store: true` import/dedupe, `store: false` path-only delivery, target prompt manifest/inline/vision images, and non-vision model graceful fallback |
| FR-5 | Unit tests verifying `message_bot` busy queueing, unlinked cleanup on queue removal/abort, communication-guard token accounting including attachment content, and bot-scoped activity-log auditing |
| FR-6 | Unit tests and Electron E2E test verifying SHA-256 hashing on import, per-bot dedupe reuse (preserving extraction/description/thumbnail/metadata and supporting per-message display name overrides), and skill-owned exclusion |
| FR-7 | Unit tests verifying asynchronous lazy hash backfill for pre-existing records without blocking startup/sends |
| FR-8 | Unit tests and Electron E2E test verifying multi-message references via `bot_message_attachments` and hard-delete-everywhere leaving all referencing chips in deleted state and removing files/thumbnails |
| FR-9 | Unit tests and Electron E2E test verifying `store: false` skips `bot_attachments`/extraction/`bot_read_attachment` while rendering chips and delivering prompt content |
| FR-10 | Unit tests and Electron E2E test verifying ~320 px image thumbnail generation/fallback, lazy backfill, thumbnail rendering in chips/Attachments view, and full-size lightbox preview |
| FR-11 | Unit tests and Electron E2E test verifying video/audio classification, metadata-only prompts, renderer video poster capture & persistence with codec fallback, and inline range-streamed video/audio playback |
| FR-12 | Unit rendering tests and Electron E2E test verifying assistant bubble attachment rendering, payload persistence/hydration, search/history exposure of attachment names/IDs, and Attachments view video thumbnails and multi-message jump |
| TR-1 | Unit migration tests verifying v15→v16 schema upgrade, backfill into `bot_message_attachments`, cascade deletes, FTS5 integrity, and `messageId`/`messageIds` compatibility |
| TR-2 | Unit tests verifying `bot_attach_files` registry category, policy flags, and bot-scoped activity-log audit entries |
| TR-3 | Unit tests verifying thumbnail storage under `attachments/thumbnails/` and cleanup across hard delete, knowledge cascade, bot delete, and rollback |
| TR-4 | Unit tests verifying `opengit-media://` HTTP range handling (`200`/`206`/`416`/`404`), lazy image thumbnail backfill, scoped path tokens, and traversal rejection |
| TR-5 | Unit tests verifying remote web attachment and assistant transcript/event sanitization strips local thumbnail paths |
| TR-6 | Passing desktop unit suite and Electron E2E test suite |
