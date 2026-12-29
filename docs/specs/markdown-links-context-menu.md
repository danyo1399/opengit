---
status: implemented
tags: ["#app", "#clipboard", "#menu", "#security", "#ux"]
created: 2026-12-28
updated: 2026-12-29
related: [docs/specs/transcript-streaming-render-performance.md]
---

# Markdown links, external browser handoff, and link context menu

## Context

Markdown content is rendered across the desktop application—including Bot chat, Bot channels, Bot knowledge, Agent chat, CLI sessions, File preview, Repository README preview, Issues, and Pull Requests. Previously, local `file://` links (frequently emitted by agents and bots to reference generated HTML pages, reports, or local files) were silently stripped by the default Markdown URL sanitizer while still appearing styled as clickable links, and failed link opens were silently swallowed. Additionally, right-clicking links in rendered Markdown offered no link actions because native browser menus are suppressed globally and chat transcript context menus only exposed message-level actions.

External `http(s)` links also flow through the desktop main-process browser handoff from both rendered Markdown (including Agent Chat and Bot chat) and non-Markdown buttons/menus. That handoff must enforce a single strict URL allowlist, avoid duplicate tab launches, propagate launch failures to visible error toasts across all callers, and never leak sensitive query strings, fragments, or userinfo (such as OAuth or MCP authorization URLs) into diagnostic or activity logs.

This spec defines safe `http(s)` external browser handoff, local `file://` link support, consistent link error reporting, interactive link styling, and link context menus across all desktop Markdown surfaces (see [issue #175](https://github.com/danyo1399/opengit/issues/175) and [issue #202](https://github.com/danyo1399/opengit/issues/202)).

## Goals

- Allow users to left-click local `file://` links in rendered Markdown to open the decoded local file or folder with the operating system's default handler.
- Provide a right-click context menu on every rendered Markdown link (external URL, `file://` URL, and repository-relative file link) across all Markdown views, integrating cleanly above existing message actions in chat transcripts.
- Surface errors via error toasts whenever opening or revealing a link target fails.
- Preserve strict URL protocol allowlisting and ensure stripped or inert anchor elements do not look clickable.

## Non-goals

- Allowing `file://` URLs as Markdown image sources.
- Allowing remote SMB/UNC hosts in `file://` URLs (non-local hostnames other than `localhost`).
- Navigating to specific line numbers when opening a `file://...#L...` link via the OS default handler (fragments are stripped so the target file itself opens cleanly).
- Changing Remote Web Markdown rendering.

## Functional requirements

- **FR-1** — Rendered Markdown must preserve valid local `file://` link destinations alongside allowed external web schemes (`http`, `https`) and relative paths, while stripping unsafe or unsupported schemes (`javascript:`, `data:`, `vbscript:`, `blob:`, `about:`, `mailto:`, `irc:`, `ircs:`, `xmpp:`), control-character-bearing URLs, and malformed or non-local `file://` URLs so links stay aligned with the main-process browser opener allowlist.
- **FR-2** — Left-clicking an `http://` or `https://` link in rendered Markdown (including Agent Chat, Bot chat, File preview, Issues, Pull Requests, and frontmatter) must hand the canonicalized URL to the centralized main-process external-link opener to launch the user's default system browser (requesting foreground activation on macOS) without navigating the application window, and must execute at most one browser launch attempt per click.
- **FR-3** — Left-clicking a local `file://` link in rendered Markdown must decode percent-encoded path segments, strip any query string or fragment (such as `#L42` or `#L10-L20`), convert Windows drive-letter URLs to OS paths, and open the resulting path using the operating system's default handler.
- **FR-4** — Left-clicking a repository-relative link in rendered Markdown must continue opening the target path through the host view's file-open handler.
- **FR-5** — Whenever opening an external URL (from Markdown left-click, link context menu, or any non-Markdown desktop external-link action), opening a local file path, or revealing a file fails, the application must propagate the failure and surface a visible error toast describing the failure without producing unhandled promise rejections.
- **FR-6** — Right-clicking an external `http(s)` link in rendered Markdown must open a context menu containing **Open link in browser** (using the same centralized external-link opener) and **Copy link URL**.
- **FR-7** — Right-clicking a local `file://` link in rendered Markdown must open a context menu containing **Open file**, **Reveal in file manager**, **Copy link URL**, and **Copy path** (copying the decoded local filesystem path).
- **FR-8** — Right-clicking a repository-relative link in rendered Markdown must open a context menu containing **Open file** and **Copy path**.
- **FR-9** — Right-clicking a link inside Bot chat or Agent chat transcripts must present the link actions above a separator alongside the existing message-level actions (such as Copy, Copy message, Quote message, and Pin/Unpin message); right-clicking non-link text in transcripts must keep the existing message-level menu unchanged.
- **FR-10** — Link context menus must work across all desktop Markdown surfaces (including Bot chat, Bot channels, Bot knowledge, Agent chat, CLI sessions, File preview, Repository README preview, Issues, Pull Requests, and rendered frontmatter URLs) without falling back to Chromium's native menu.
- **FR-11** — Only rendered anchor elements with a valid `href` attribute must receive clickable link styling (accent color, pointer cursor, hover underline); stripped or inert anchor elements without an `href` must not appear clickable and must not respond to link clicks or open a link context menu.
- **FR-12** — Both IPC-initiated external-link opens and renderer window-open requests (`target="_blank"` / `window.open`) must route through the same centralized, validated main-process external-link opener while denying creation of secondary application windows.

## Technical requirements

- **TR-1** — URL sanitization must restrict `file:` acceptance to link `href` attributes only; image sources must continue permitting only `http:`, `https:`, and repository-relative paths.
- **TR-2** — `file://` path decoding must reject non-local hostnames (anything other than empty host or `localhost`), leading double-slash paths (including backslash forms that normalize to leading double slashes and would target remote UNC/SMB shares on Windows), relative `file:` forms without `//`, empty paths, malformed percent-encoding, encoded path separators (`%2F`, `%5C`), and NUL bytes (`%00`), returning `null` without throwing.
- **TR-3** — The external-URL main-process boundary must parse URLs with standard URL parsing, reject ASCII control characters (`\r`, `\n`, `\0`, `\t`, etc.) before parsing, allow strictly `http:` and `https:` protocols, and pass only the canonicalized URL string to the OS handoff or automated test hook; local `file://` links must be opened exclusively via the OS path-opening IPC after local path decoding.
- **TR-4** — Markdown URL sanitization and component renderers must retain stable identity across renders so memoized transcript Markdown rendering is not invalidated.
- **TR-5** — Automated unit, component, and desktop E2E tests must cover `file://` URL parsing (POSIX, `localhost`, Windows drive letters, percent-encoded characters, `#L...` fragments, and rejected malformed/remote inputs), safe and unsafe/unsupported scheme filtering (for both links and images), main-process URL canonicalization/control-character rejection/platform handoff and fallback strategies/single-invocation invariant/log redaction, left-click and context-menu opening and error-toast reporting, transcript menu composition, link styling scoped to anchors with `href`, and end-to-end clicking of `http(s)` links in Agent Chat and Markdown preview without navigating the application window.
- **TR-6** — **Single-launch platform handoff and fallback policy**:
  - The primary handoff on every platform must use the desktop runtime's external-URL opener (explicitly requesting foreground activation on macOS).
  - Native OS fallbacks must run **only** when the primary opener explicitly rejects, never after it resolves, so a single click never duplicates browser tabs.
  - On macOS, a rejected primary open must fall back to invoking the system URL launcher directly by absolute executable path with a bounded timeout (no shell interpolation). Note that on macOS, when the default browser is already running with windows behind a full-screen/maximized app or on another Space/display, LaunchServices delivers the URL and requests foreground activation, yet macOS window/Space policies may still open the tab in an existing browser window without switching Spaces or raising an off-Space window.
  - On Linux, a rejected primary open must fall back to spawning the desktop URL opener detached with ignored stdio and a bounded startup window so inherited file descriptors never hang the main process while immediate launch errors still propagate.
  - On Windows, external opens must rely strictly on the OS shell API through the desktop runtime and must never fall back to a command shell (`cmd.exe`) where query-string metacharacters (`&`, `|`, `^`, `%VAR%`) could be interpreted.
- **TR-7** — **Sanitized external-link diagnostics**: Main-process external-link logs, IPC debug/failure logs, and Activity Log error entries for external-link opens must record only sanitized URL metadata (origin, truncated pathname, query/fragment presence indicators, platform, launch strategy — test-hook vs primary vs native fallback — duration, and scrubbed errors) and must never record query strings, fragments, userinfo, or OAuth/MCP tokens.
- **TR-8** — **Automated test-hook observability**: When the automated test hook redirects external opens to a file instead of launching a real browser, URL validation and canonicalization must still execute before recording, and diagnostics must explicitly identify the test-hook strategy so an inherited test environment variable cannot silently mask real launch behavior.

## Constraints

### Functional constraints

- **C-1** — Must operate fully offline for local `file://` and repository-relative links without making network requests.
- **C-2** — Must never execute script-bearing or inline-data URLs (`javascript:`, `data:`, `vbscript:`) from untrusted Markdown content.

### Technical constraints

- **C-3** — Must use the existing desktop IPC methods for opening external URLs, opening local paths, revealing items in the file manager, and writing to the clipboard, without adding external dependencies.
- **C-4** — Local `file://` URL decoding must run in the browser/renderer runtime without relying on Node-only `url` modules.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, TR-1, C-2 | Unit and component rendering tests verify allowed `http(s)` protocols and local `file://` links are preserved while `javascript:`, `data:`, `vbscript:`, `mailto:`, `irc:`, `xmpp:`, control-character-bearing URLs, remote `file://` hosts, and `file://` image sources are stripped. |
| FR-2, FR-4, FR-12, TR-3 | Unit, component, and Desktop E2E tests verify `http(s)://` links in Agent Chat and Markdown preview invoke the centralized main-process external-browser opener without navigating the app window, window-open requests share the same validated opener, and repository-relative links invoke the host file-open callback. |
| FR-3, TR-2, C-1, C-4 | Unit, component, and Desktop E2E tests verify POSIX, `localhost`, percent-encoded, `#L...` fragment, and Windows drive-letter `file://` URLs decode to local OS paths and open via the OS path opener, while invalid, remote, UNC/leading-double-slash, encoded-separator (`%2F`/`%5C`), and NUL inputs are rejected. |
| FR-5 | Unit and component interaction tests verify rejected external open (left-click, right-click context menu, and shared renderer opener helper), local path open, and reveal calls trigger error toasts without unhandled rejections. |
| FR-6, FR-7, FR-8, FR-10, C-3 | Unit, component, and Desktop E2E tests verify context menus for external, `file://`, and repository-relative links expose the specified actions and invoke the corresponding open, reveal, and clipboard operations. |
| FR-9 | Unit and Desktop E2E tests verify link context menu items compose above a separator ahead of existing chat transcript message actions without dropping message actions or altering non-link clicks. |
| FR-11 | Component rendering and stylesheet contract tests verify stripped/inert links render without `href` or interactive handlers and link styles apply only to anchors with `href`. |
| TR-6, TR-7, TR-8 | Main-process unit tests verify single-invocation invariant (no fallback on resolve), macOS activation flag and rejection fallback, Windows shell-only behavior with no command-shell interpolation, Linux detached fallback startup/error handling, test-hook validation and strategy logging, and sanitized logs/RPC args/activity errors with query strings, fragments, and userinfo scrubbed; unlocked packaged macOS verification (recorded below) confirms real browser handoff and foreground activation behavior. |
| TR-4, TR-5 | Passing external-link, Markdown link, frontmatter/Mermaid, transcript streaming/memoization, and Desktop E2E test suites plus workspace typecheck confirm all requirements with no regressions. |

### Packaged macOS verification matrix

Verified on **macOS 26.6.2 (Darwin 25.6.0, arm64)** with **Electron 45.5.0**, Developer ID–signed Hardened Runtime packaged `.app`, and **Google Chrome** as default `http(s)` handler in an unlocked desktop session (no test-hook env var set):

| Surface | Browser state | Strategy | Observed outcome |
| --- | --- | --- | --- |
| Agent Chat `http://` link click | Running behind | Primary (`activate: true`) | 1 tab loaded (`CoreServicesUIAgent` → `launchservicesd SETFRONT` → `GURL`), Chrome brought to foreground; sanitized log recorded primary strategy (`29 ms`). |
| Agent Chat `https://` link click | Running behind | Primary (`activate: true`) | URL delivered (`CoreServicesUIAgent` → `SETFRONT` → `GURL`), Chrome brought to foreground; sanitized log recorded primary strategy (`38 ms`). |
| Packaged main process comparison | Running behind | System URL launcher (`/usr/bin/open`) | Identical `CoreServicesUIAgent` → `SETFRONT` → `GURL` handoff; 1 tab loaded, Chrome brought to foreground. |
| Packaged `openExternal` | Hidden (`NSRunningApplication.hide`) | Primary (`activate: true`) | Chrome unhidden, 1 tab loaded, brought to foreground (`27 ms`). |
| Packaged main process comparison | Hidden (`NSRunningApplication.hide`) | System URL launcher (`/usr/bin/open`) | Identical: Chrome unhidden, 1 tab loaded, brought to foreground. |
| Non-Markdown Status Bar GitHub button | Running behind | Primary (`activate: true`) | URL delivered, Chrome brought to foreground; sanitized log recorded primary strategy (`21 ms`). |
| Packaged `openExternal` vs `/usr/bin/open` | Cross-Space / fullscreen app | Primary (`activate: true`) vs `/usr/bin/open` | Both loaded 1 tab and triggered identical macOS Space transition to Chrome. |
| Closed / minimized browser states | Not destructively automated on host live browser | N/A (manual check when desired) | Quitting or minimizing the host's live Chrome session was intentionally avoided to preserve active user tabs; both strategies share the identical `CoreServicesUIAgent` / LaunchServices dispatch path verified above. |

**Verified macOS focus caveat:** Both the primary runtime opener (`activate: true`) and `/usr/bin/open` dispatch through the same `CoreServicesUIAgent` → `launchservicesd SETFRONT` → `GURL` pathway, so keeping the primary opener on macOS with `/usr/bin/open` strictly as rejection-only fallback preserves the single-launch invariant (no duplicate tabs). When macOS marks the running browser `running-NotVisible` (for example, all browser windows minimized, hidden on another display/Space, or behind a maximized window while Space auto-switching is disabled), LaunchServices still delivers the `GURL` event and marks the browser frontmost even if no visible browser window rises on the current Space.
