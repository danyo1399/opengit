---
status: implemented
tags: ["#app", "#bots", "#security", "#preferences", "#events"]
created: 2026-12-25
updated: 2026-12-26
related: [docs/specs/bots/bots.md, docs/specs/bots/message-pinning-and-search.md, docs/specs/app/event-bus.md]
---

# Remote mobile web interface for AI Bots

## Context

Users often want to monitor and interact with their OpenGit AI Bots away from their desktop — for example from a phone or tablet while a long-running bot task executes or requests tool approval. OpenGit remains the local desktop backend (running AI providers, SQLite storage, MCP servers, and local bot tools), so remote access needs a lightweight, mobile-first web client served directly by the running desktop application over loopback (`127.0.0.1`) that users can expose externally through an authenticated HTTPS reverse proxy such as Cloudflare Tunnel.

### Threat model

Because Bots can invoke local tools and MCP servers on the user's machine, remote access carries high privilege:

- **Credential compromise & brute force**: An attacker reaching the public tunnel endpoint may attempt to guess or replay the API key. Mitigated by 256-bit random API keys stored only as salted scrypt hashes, constant-time verification, per-client-IP and global login rate limiting with exponential backoff, and recommending Cloudflare Access as an additional identity layer.
- **Session theft & cookie tossing**: Sessions over HTTPS tunnels must resist script access (`HttpOnly`), transport downgrade (`Secure`), cross-site request forgery (`SameSite=Lax`), and subdomain cookie injection (`__Host-` prefix, no `Domain`). Only SHA-256 hashes of session tokens are stored on disk.
- **Cross-site request forgery (CSRF) & cross-origin exfiltration**: No CORS headers are emitted; mutating requests enforce same-origin checks (`Origin` / `Referer` / `Sec-Fetch-Site`) and require JSON content type or a custom client header.
- **Stored XSS & local path disclosure**: Uploaded attachments (especially HTML and SVG) must never render inline as active content; local filesystem paths (`homeDir`, `storedPath`, `originalPath`, `piSessionFile`, quarantine paths) and error stack traces are stripped from remote API responses; strict Content Security Policy and security headers are applied to every response.
- **Scope containment**: Remote clients must be confined strictly to the active profile's Bots panel — never exposing other OpenGit panels, profile switching, Preferences, AI provider keys, managed secrets, MCP server configuration/credentials, or arbitrary local filesystem browsing/downloads.

## Goals

- Serve a built-in, mobile-responsive remote web interface for the active profile's Bots panel from a loopback-only HTTP + SSE server managed by the running OpenGit desktop app.
- Authenticate remote browsers by exchanging a single revocable per-profile 256-bit API key for persistent, opaque, hashed server-side sessions backed by hardened cookies (30-day sliding expiry).
- Provide full Bots panel feature parity on the web (bot list, CRUD, pinning, chat streaming, approvals, queued message steer/remove, quote replies, compact, model/reasoning/trace controls, attachments upload/preview/download/delete, knowledge rules/skills authoring and search, and message pinning and search) while omitting desktop-only local folder/editor actions.
- Deliver live updates over authenticated Server-Sent Events (SSE) with clean reconnection and immediate termination on logout, key rotation/revocation, or "Sign out all devices".
- Expose server controls, one-time API key generation/rotation/revocation, session revocation, Cloudflare Tunnel guidance, and security warnings in **Preferences › Remote Access**.

## Non-goals

- Exposing other OpenGit panels (repositories, diffs, terminal, CLI agents, issues, database, workflows, activity log, etc.).
- Profile switching, AI provider/API key configuration, managed secrets store access, MCP server configuration editing, or Preferences editing from the web client.
- Built-in public TLS certificate management, tunnel process management, Cloudflare API integration, or LAN / `0.0.0.0` binding in v1.
- Local filesystem browsing, opening bot home folders or local files in an external editor, or arbitrary file download by path.
- Multiple named API keys/devices or offline PWA/service-worker caching.

## Functional requirements

- **FR-1** — The remote web server must be disabled by default and bind strictly to `127.0.0.1` on a user-configurable TCP port (default `8787`), starting and stopping with the active profile's application lifecycle.
- **FR-2** — **Preferences › Remote Access** must provide: an enable/disable toggle, a configurable port input (`1–65535`), live server status (`Running`, `Stopped`, or clear bind error such as port in use), a copyable local URL when running, Cloudflare Tunnel setup guidance, and a prominent warning that remote clients can control bots with local tool access and should only be exposed over an authenticated HTTPS tunnel (such as Cloudflare Tunnel + Cloudflare Access), never direct port forwarding.
- **FR-3** — **Preferences › Remote Access** must support generating a single 256-bit API key per profile (displayed once with copy action and never retrievable again), regenerating it (with confirmation), revoking it (with confirmation), viewing the active session count, and signing out all remote devices.
- **FR-4** — Unauthenticated visitors to the web interface must be presented with a login screen accepting the API key, showing clear feedback for missing desktop key configuration, invalid credentials, rate-limit lockouts, and expired sessions.
- **FR-5** — Submitting a valid API key to the login endpoint must establish an authenticated browser session via an `HttpOnly` session cookie with 30-day sliding expiry that survives OpenGit desktop restarts; logging out must remove the current session, clear the cookie, close its live stream, and return to the login screen.
- **FR-6** — Regenerating or revoking the API key, or triggering "Sign out all devices", must immediately invalidate all stored sessions and terminate all open remote SSE streams, causing connected clients to clear local state and return to the login screen.
- **FR-7** — The authenticated web client must expose the active profile's Bot list with pinned-first ordering, unread badges, busy/compacting/waiting-approval status indicators, sub-bot badges, mark-read, pin/unpin, create/edit bot dialogs (name, profile, model, read-only MCP server assignment checklist), and confirmed bot deletion.
- **FR-8** — The authenticated web client must provide a responsive Bot chat view with sticky header, model and reasoning-effort selectors, streaming transcript with Markdown and code copy, thinking/tool-calls visibility toggle, inline tool approval actions (Allow once, Always allow, Deny), queued message strip with steer and remove actions, quote replies with jump-to-message and highlight, image lightbox preview, auto-scroll with jump-to-latest button, sent-message history recall, composer with text and file/camera uploads, Send/Queue, Stop, and Compact conversation dialog with optional focus instructions.
- **FR-9** — The authenticated web client must provide an Attachments subview displaying metadata (without local paths), authenticated image thumbnails and lightbox previews, authenticated file downloads, extracted-text / image-description inspection, jump-to-message, and confirmed permanent deletion; desktop-only local folder reveal and external editor open actions must be omitted.
- **FR-10** — The authenticated web client must provide a Knowledge subview supporting rules and skills listing, kind filter chips (All, Rules, Skills), debounced FTS search, Show more/less collapse, creating and editing skills with file uploads and attachment removal, confirmed deletion, and jump to source message.
- **FR-11** — The authenticated web client must provide full message pinning and in-chat search parity: inline pin/unpin actions, pin attribution indicators ("Pinned by You" / "Pinned by `<Bot>`"), pinned messages bar and popover/sheet with jump and unpin, overflow menu entry, keyboard shortcut (`Cmd/Ctrl+F`) and mobile search button, debounced keyword search with match highlighting, and result jump/highlight.
- **FR-12** — Authenticated clients must receive live updates over SSE for bot list changes, streaming transcript events, attachments, knowledge, pins, and MCP server assignment summaries; on SSE reconnect, the client must refetch the bot list and active bot detail snapshot.
- **FR-13** — The web client must support mobile-first ergonomics (single-column list ↔ chat navigation on narrow viewports below 768px; split pane on wide viewports at or above 768px with a pointer- and keyboard-resizable Bots sidebar defaulting to 320px, clamped between 220px and the lesser of 560px, 55% of the viewport width, and available width reserving at least 320px for the chat pane, double-click/keyboard reset to default, viewport-resize clamping that restores the preferred width when space returns, full bot name tooltips, and browser-local width persistence surviving reloads, route changes, and logout/login with safe fallback to 320px while remaining hidden and inert on narrow viewports and keeping strict CSP without inline style attributes; safe-area insets; touch-sized controls; at least 16px font size on visible text-entry and select form controls on mobile/touch viewports in both portrait and landscape to prevent iOS Safari focus auto-zoom while preserving compact desktop typography; bottom-sheet modals/menus; deep-linkable `/b/:botId` routes with refresh and browser Back/Forward support; and dark/light theme support matching system or user preference).
- **FR-14** — Authentication and lifecycle events (server start/stop/bind failure, login success/failure/rate-limit, logout, API key generation/regeneration/revocation, sign out all devices) must be recorded in the Application activity log without ever logging API keys, session tokens, cookies, or request bodies; all bot mutations must pass through the existing Bots service so existing `bot`-scoped activity auditing applies.

## Technical requirements

- **TR-1** — **Storage & key derivation**: The profile's remote access auth store must live in a main-process-only JSON file inside the active profile data directory with `0600` POSIX permissions written atomically, containing only the scrypt hash + per-key random salt + parameters for the API key and SHA-256 hashes (never plaintext) of active 256-bit opaque session tokens with `createdAt`, `lastUsedAt`, `expiresAt`, and optional truncated User-Agent. API key verification must use `timingSafeEqual` and execute a constant-time derivation path even when no key is configured or the input is malformed.
- **TR-2** — **Login rate limiting**: `POST /api/auth/login` must accept JSON bodies only (capped at 4 KiB) and enforce both per-client-IP rate limiting (resolving client IP from `CF-Connecting-IP` or `X-Forwarded-For` only when the peer socket is loopback) with exponential lockout backoff and a global failure cap, returning HTTP `429` with `Retry-After`.
- **TR-3** — **Session cookie contract**: Session cookies must set `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Max-Age` with no `Domain` attribute. When served over TLS or a trusted loopback reverse proxy forwarding HTTPS (`X-Forwarded-Proto: https` or `CF-Visitor` HTTPS), the server must set `Secure` and use the `__Host-` cookie prefix, and must refuse non-`__Host-` session cookies on HTTPS requests. Authenticated activity must renew session expiry on a sliding 30-day window.
- **TR-4** — **CSRF, CORS, and security headers**: No `Access-Control-Allow-*` headers may be emitted; `OPTIONS` requests must be rejected without CORS headers. All mutating `/api/*` requests (`POST`, `PUT`, `PATCH`, `DELETE`) must reject cross-origin `Sec-Fetch-Site`, `Origin`, or `Referer` headers and require either `application/json` content type or the custom same-origin client header. Every response must include strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and `X-Frame-Options: DENY`. All `/api/*` responses must include `Cache-Control: no-store`.
- **TR-5** — **Authentication boundary**: Every `/api/*` route except `GET /api/session` and `POST /api/auth/login` must require a valid, non-expired session and return HTTP `401` otherwise. Unknown `/api/*` paths must return JSON `404` and must never fall through to the SPA `index.html`.
- **TR-6** — **HTTP + SSE API surface**: The server must expose REST JSON routes mirroring the profile's Bots operations (`/api/session`, `/api/auth/login`, `/api/auth/logout`, `/api/bots`, `/api/bots/:id`, `/api/bots/:id/pin`, `/api/bots/:id/read`, `/api/bots/:id/prompt`, `/api/bots/:id/abort`, `/api/bots/:id/compact`, `/api/bots/:id/model`, `/api/bots/:id/reasoning`, `/api/bots/:id/settings`, `/api/bots/:id/answer`, `/api/bots/:id/queued/:queueId[/steer]`, `/api/bots/:id/attachments`, `/api/bots/:id/attachments/upload[/:uploadId]`, `/api/bots/:id/attachments/:attachmentId[/content]`, `/api/bots/:id/knowledge[/skills|/:knowledgeId]`, `/api/bots/:id/pins`, `/api/bots/:id/messages/search`) plus `GET /api/events` SSE with periodic heartbeats (15–30s) that revalidate session validity on every tick.
- **TR-7** — **DTO sanitization & error hygiene**: All REST responses and SSE events must strip local filesystem paths (`homeDir`, `storedPath`, `originalPath`, `piSessionFile`, `quarantinePath`, and local paths inside attachment chips). Error responses must omit stack traces and scrub absolute POSIX/Windows filesystem paths. MCP server lists exposed to the web must include only non-secret assignment metadata (`name`, `enabled`, `defaultForNewBots`, `description`).
- **TR-8** — **Attachment upload & download hardening**: Uploads must enforce existing per-message attachment limits and a 50 MiB file size cap, sanitize filenames, stage into an isolated temporary directory scoped to `(sessionId, botId)`, and clean up staged files on consumption, prompt/skill failure, upload error, session revocation, TTL expiry, and server shutdown. Downloads/previews must resolve strictly by `(botId, attachmentId)` verified via `realpath` containment inside the bot's attachments directory (never accepting arbitrary paths), serve safe raster images inline only unless download is requested, and force `Content-Disposition: attachment`, `Content-Security-Policy: sandbox`, and `application/octet-stream` for active formats (HTML, SVG, XML, JS).
- **TR-9** — **Dedicated web bundle & static serving**: The web client must be built as a standalone browser bundle with zero Electron/preload imports and packaged into the application's built output. Static serving must enforce root containment against path traversal, send long-lived immutable cache headers for hashed assets, and send `no-cache, no-store` for `index.html`.
- **TR-10** — **Graceful lifecycle**: Server start, stop, and port-change transitions must be serialized; bind failures must surface clear status without crashing the app; application shutdown must immediately close the HTTP server, active sockets, SSE streams, timers, event-bus subscriptions, and staged upload files.
- **TR-11** — **Secret redaction**: Generated API keys must carry a recognizable prefix covered by diagnostic and activity log redaction rules, and raw API keys or session tokens must never be written to logs or returned over desktop IPC after initial one-time creation.
- **TR-12** — **Verification**: Server/auth/CSRF/cookie/rate-limit/session/DTO/upload/download/SSE/lifecycle contracts must be verified by automated unit/integration tests; end-to-end Preferences setup plus desktop and mobile-viewport (`390×844`) Playwright browser flows (login, bot CRUD/pin, streaming chat/queue/steer/abort/approval/compact, attachments upload/preview/download/delete, knowledge CRUD/search, message pins/search, deep-link refresh, reconnect, and remote sign-out) must be verified by automated E2E tests.

## Constraints

### Functional constraints

- **C-1** — The OpenGit desktop application must remain running in the target profile to serve the remote web interface; no external cloud backend or OpenGit account is required.
- **C-2** — Remote web access is strictly scoped to the active profile's Bots panel; switching profiles or administering desktop settings/secrets from the browser is forbidden.
- **C-3** — TLS termination and public exposure (such as Cloudflare Tunnel + Cloudflare Access) remain external to OpenGit; OpenGit itself never binds a public interface or manages tunnel credentials.

### Technical constraints

- **C-4** — Must use Node.js built-in `http` and `crypto` modules on Node 22+ / Electron without adding native dependencies or third-party HTTP server frameworks.
- **C-5** — Shared remote-web types and DTO sanitizers must remain free of Node, Electron, and DOM APIs; the standalone web client bundle must compile without Electron preload type definitions.
- **C-6** — Existing desktop Bots IPC contracts, database schemas, and desktop Bots UI behavior must remain backward compatible.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | Unit tests and Electron E2E test confirming default-off state, `127.0.0.1` binding, configurable port, and clean stop on shutdown |
| FR-2 | Electron E2E test opening Preferences › Remote Access and verifying toggle, port configuration, running/stopped/port-in-use error status, copyable URL, Cloudflare Tunnel hint, and security warning |
| FR-3 | Unit tests and Electron E2E test confirming one-time API key display, regeneration/revocation confirmations, active session count, and sign-out-all control |
| FR-4 | Playwright E2E test verifying login screen states (unconfigured key notice, invalid key error, rate-limit feedback, expired session notice) |
| FR-5 | Unit tests and Playwright E2E test verifying login cookie issuance, 30-day sliding expiry, session survival across server restart, and logout session removal |
| FR-6 | Unit tests and Playwright E2E test confirming key rotation, key revocation, and sign-out-all immediately invalidate sessions, close SSE streams, and return the browser to login with cleared state |
| FR-7 | Playwright E2E test creating, editing, pinning/unpinning, marking read, and deleting bots from the web client |
| FR-8 | Playwright E2E test exercising streaming prompt/reply, model/reasoning selectors, thinking/tools toggle, tool approval, queued steer/remove, abort, quote reply jump, compact dialog, and composer uploads |
| FR-9 | Unit tests and Playwright E2E test covering attachments subview metadata, image preview, authenticated download, extraction inspection, jump to message, delete confirmation, and absence of local-path/folder actions |
| FR-10 | Playwright E2E test covering knowledge listing, kind filters, debounced search, creating/editing skills with uploaded attachments, jump to message, and confirmed deletion |
| FR-11 | Playwright E2E test covering message pin/unpin, attribution indicators, pinned bar/popover, `Cmd/Ctrl+F` and mobile search button, keyword search, and jump/highlight |
| FR-12 | Unit tests and Playwright E2E test verifying live SSE delivery of bot list, streaming transcript, attachment, knowledge, and pin events plus snapshot refetch on reconnect |
| FR-13 | Unit tests for sidebar width clamping, keyboard stepping, and storage validation plus Playwright E2E tests at mobile portrait (`390×844`), mobile landscape (`844×390` touch), and desktop viewports covering list ↔ chat navigation, desktop split-pane sidebar pointer/keyboard resizing, ARIA range updates, double-click reset, drag and viewport-resize clamping with preferred-width restoration, browser-local persistence across reloads/route changes/logout-login and invalid-storage fallback, mobile resizer hiding, zero CSP violations under `style-src 'self'`, sheets/popovers, `>=16px` mobile/touch form-control typography without horizontal overflow alongside retained compact desktop sizing, `/b/:botId` deep-link refresh and Back navigation, and theme switching |
| FR-14 | Unit tests verifying activity log recording for auth/lifecycle events without leaking secrets, plus bot mutation routing through `BotsApi` |
| TR-1 | Unit tests inspecting `remote-access.json` `0600` permissions, scrypt salt/hash, SHA-256 session hashes, absence of plaintext secrets, and constant-time key verification |
| TR-2 | Unit tests verifying per-IP rate limiting via trusted loopback proxy headers (`CF-Connecting-IP`/`X-Forwarded-For`), exponential lockout with `Retry-After`, global failure cap, and reset on success |
| TR-3 | Unit tests verifying cookie attributes (`HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`), `__Host-` + `Secure` over `X-Forwarded-Proto: https`, rejection of non-`__Host-` cookies on HTTPS, and sliding renewal |
| TR-4 | Unit tests verifying CSRF rejection (mismatched `Origin`, cross-site `Sec-Fetch-Site`, missing JSON/custom header), zero CORS headers, `OPTIONS` rejection, CSP and security headers, and `Cache-Control: no-store` on `/api/*` |
| TR-5 | Unit tests verifying HTTP `401` on all protected `/api/*` routes when unauthenticated and JSON `404` for unknown `/api/*` routes |
| TR-6 | Unit tests verifying every Bots REST route maps accurately to `BotsApi` and SSE heartbeats terminate expired/revoked sessions |
| TR-7 | Unit tests verifying local filesystem paths and stack traces are stripped from all REST DTOs, SSE payloads, and error responses |
| TR-8 | Unit tests verifying upload size limits, filename sanitization, staging cleanup on failure/shutdown, path traversal rejection, safe raster inline vs forced-attachment sandboxed HTML/SVG downloads |
| TR-9 | Typecheck (`tsconfig.remote-web.json` without preload types), build output check, and unit tests for static asset caching, SPA fallback, and traversal rejection |
| TR-10 | Unit tests verifying serialized start/stop/port-change transitions, port-in-use error handling, and graceful shutdown releasing sockets, SSE streams, and timers |
| TR-11 | Unit tests verifying diagnostic/activity log redaction strips `ogk_` API keys and IPC responses never re-expose stored keys |
| TR-12 | Passing desktop unit suite and Electron + Playwright E2E suite |
