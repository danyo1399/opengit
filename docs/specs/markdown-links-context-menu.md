---
status: implemented
tags: ["#app", "#clipboard", "#menu", "#security", "#ux"]
created: 2026-12-28
updated: 2026-12-28
related: [docs/specs/transcript-streaming-render-performance.md]
---

# Markdown `file://` links and link context menu

## Context

Markdown content is rendered across the desktop application—including Bot chat, Bot channels, Bot knowledge, Agent chat, CLI sessions, File preview, Repository README preview, Issues, and Pull Requests. Previously, local `file://` links (frequently emitted by agents and bots to reference generated HTML pages, reports, or local files) were silently stripped by the default Markdown URL sanitizer while still appearing styled as clickable links, and failed link opens were silently swallowed. Additionally, right-clicking links in rendered Markdown offered no link actions because native browser menus are suppressed globally and chat transcript context menus only exposed message-level actions.

This spec defines safe `file://` link support, consistent link error reporting, interactive link styling, and link context menus across all desktop Markdown surfaces (see [issue #175](https://github.com/danyo1399/opengit/issues/175)).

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

- **FR-1** — Rendered Markdown must preserve valid local `file://` link destinations alongside safe web and messaging schemes (`http`, `https`, `mailto`, `irc`, `ircs`, `xmpp`) and relative paths, while stripping unsafe schemes (`javascript:`, `data:`, `vbscript:`, `blob:`, `about:`) and malformed or non-local `file://` URLs.
- **FR-2** — Left-clicking an `http://` or `https://` link in rendered Markdown must open the URL in the user's default browser.
- **FR-3** — Left-clicking a local `file://` link in rendered Markdown must decode percent-encoded path segments, strip any query string or fragment (such as `#L42` or `#L10-L20`), convert Windows drive-letter URLs to OS paths, and open the resulting path using the operating system's default handler.
- **FR-4** — Left-clicking a repository-relative link in rendered Markdown must continue opening the target path through the host view's file-open handler.
- **FR-5** — Whenever opening an external URL, opening a local file path, or revealing a file fails, the application must surface an error toast describing the failure rather than failing silently.
- **FR-6** — Right-clicking an external URL link in rendered Markdown must open a context menu containing **Open link in browser** (or **Open link** for non-HTTP safe schemes) and **Copy link URL**.
- **FR-7** — Right-clicking a local `file://` link in rendered Markdown must open a context menu containing **Open file**, **Reveal in file manager**, **Copy link URL**, and **Copy path** (copying the decoded local filesystem path).
- **FR-8** — Right-clicking a repository-relative link in rendered Markdown must open a context menu containing **Open file** and **Copy path**.
- **FR-9** — Right-clicking a link inside Bot chat or Agent chat transcripts must present the link actions above a separator alongside the existing message-level actions (such as Copy, Copy message, Quote message, and Pin/Unpin message); right-clicking non-link text in transcripts must keep the existing message-level menu unchanged.
- **FR-10** — Link context menus must work across all desktop Markdown surfaces (including Bot chat, Bot channels, Bot knowledge, Agent chat, CLI sessions, File preview, Repository README preview, Issues, Pull Requests, and rendered frontmatter URLs) without falling back to Chromium's native menu.
- **FR-11** — Only rendered anchor elements with a valid `href` attribute must receive clickable link styling (accent color, pointer cursor, hover underline); stripped or inert anchor elements without an `href` must not appear clickable and must not respond to link clicks or open a link context menu.

## Technical requirements

- **TR-1** — URL sanitization must restrict `file:` acceptance to link `href` attributes only; image sources must continue permitting only `http:`, `https:`, and repository-relative paths.
- **TR-2** — `file://` path decoding must reject non-local hostnames (anything other than empty host or `localhost`), leading double-slash paths (including backslash forms that normalize to leading double slashes and would target remote UNC/SMB shares on Windows), relative `file:` forms without `//`, empty paths, malformed percent-encoding, encoded path separators (`%2F`, `%5C`), and NUL bytes (`%00`), returning `null` without throwing.
- **TR-3** — The external-URL IPC boundary must continue rejecting non-`http(s):` protocols; local `file://` links must be opened exclusively via the OS path-opening IPC after local path decoding.
- **TR-4** — Markdown URL sanitization and component renderers must retain stable identity across renders so memoized transcript Markdown rendering is not invalidated.
- **TR-5** — Automated unit and component tests must cover `file://` URL parsing (POSIX, `localhost`, Windows drive letters, percent-encoded characters, `#L...` fragments, and rejected malformed/remote inputs), safe and unsafe scheme filtering (for both links and images), left-click opening and error-toast reporting, link context menu actions and transcript menu composition, and link styling scoped to anchors with `href`.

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
| FR-1, TR-1, C-2 | Unit and component rendering tests verify safe protocols and local `file://` links are preserved while `javascript:`, `data:`, `vbscript:`, remote `file://` hosts, and `file://` image sources are stripped. |
| FR-2, FR-4, TR-3 | Unit and component interaction tests verify `http(s)://` links invoke the external-browser opener and repository-relative links invoke the host file-open callback. |
| FR-3, TR-2, C-1, C-4 | Unit and component interaction tests verify POSIX, `localhost`, percent-encoded, `#L...` fragment, and Windows drive-letter `file://` URLs decode to local OS paths and open via the OS path opener, while invalid, remote, UNC/leading-double-slash, encoded-separator (`%2F`/`%5C`), and NUL inputs are rejected. |
| FR-5 | Unit and component interaction tests verify rejected external open, local path open, and reveal calls trigger error toasts. |
| FR-6, FR-7, FR-8, FR-10, C-3 | Unit and component interaction tests verify context menus for external, `file://`, and repository-relative links expose the specified actions and invoke the corresponding open, reveal, and clipboard operations. |
| FR-9 | Unit tests verify link context menu items compose above a separator ahead of existing chat transcript message actions without dropping message actions or altering non-link clicks. |
| FR-11 | Component rendering and stylesheet contract tests verify stripped/inert links render without `href` or interactive handlers and link styles apply only to anchors with `href`. |
| TR-4, TR-5 | Passing Markdown link, frontmatter/Mermaid, transcript streaming/memoization, and editable context-menu unit test suites plus workspace typecheck confirm all requirements with no regressions. |
