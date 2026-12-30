---
status: implemented
tags: ["#agent-chat", "#bots", "#chat", "#ux"]
created: 2026-12-24
updated: 2026-12-30
related: [docs/specs/bots/bots.md, docs/specs/app/remote-web.md]
---

# Transcript streaming render performance

## Context

Both persistent Bots and repository Agent Chat render long-lived conversation transcripts containing rich Markdown (tables, fenced code blocks, syntax highlighting, images, links, and Mermaid diagrams) inside the single Electron renderer process. While an assistant reply is streaming, token events arrive at high frequency. Previously, every streamed token triggered an immediate full-transcript re-render, re-created Markdown parser plugin pipelines for every historical message, and ran a synchronous layout-reading auto-scroll pass. On transcripts with hundreds of messages (hundreds of kilobytes of Markdown), per-token cost saturated the renderer main thread and froze the entire application window — composers, side panels, and background UI updates — until the turn settled.

This spec defines the rendering, Markdown parsing, streaming-event coalescing, and auto-scroll performance contracts shared by Bots and Agent Chat so the application window remains responsive throughout streaming regardless of historical transcript length.

## Goals

- Keep the application window and Remote Web client responsive (composers, panels, buttons, and background refreshes) while a bot or agent-chat session streams a reply on large transcripts.
- Keep rendered transcript DOM node counts strictly bounded regardless of how many messages are loaded or paged into memory across Desktop Bots, Remote Web, and Agent Chat.
- Bound per-frame rendering, projection, and Markdown parsing work during streaming to O(1) active streaming work rather than scaling linearly with loaded transcript length.
- Eliminate forced synchronous layout thrash from transcript auto-scrolling during streaming and preserve scroll anchoring across older-page prepends, variable-height measurements, and jump navigation.
- Apply consistent streaming and virtualization protections across Desktop Bots, Remote Web, and Agent Chat.

## Non-goals

- Changing how transcripts are persisted in SQLite or session files, or changing final persisted message text.
- Changing settled user-visible Markdown syntax support, syntax highlighting, Mermaid rendering, quote replies, or minimal/trace visibility rules.

## Functional requirements

- **FR-1** — While a bot or agent-chat session is streaming a reply, the rest of the application window (including other panels, composers, and GitHub or repository refresh actions) must remain interactive without stalling until the turn ends.
- **FR-2** — Unchanged historical transcript messages must keep their rendered output, links, images, code blocks, quote actions, and collapsed/expanded state intact as new tokens stream into the active reply.
- **FR-3** — When the transcript viewport is pinned to the bottom, new messages, streaming updates, completed/collapsed message height transitions, tool/activity rows, virtualizer range/spacer updates, and viewport height changes (such as mobile on-screen keyboard open/close or composer growth) must keep the latest content scrolled into view automatically without false unpinning from content shrink clamping, programmatic scroll lag, or iOS Safari rubber-band bounce-back.
- **FR-4** — Only genuine user upward scroll navigation may unpin the transcript; when the user scrolls up to read earlier messages while a reply is streaming, the viewport must stay at the user's scroll position until the user scrolls back to the bottom or clicks the scroll-to-latest control (which must reliably land at the true bottom even while content is updating), and toggling trace/minimal visibility or switching conversations must re-evaluate bottom pinning accurately.
- **FR-5** — High-frequency text and thinking token deltas must render smoothly in strict arrival order, and lifecycle transitions (such as message completion, tool execution, approval prompts, or turn settlement) must never display missing or out-of-order text.
- **FR-6** — Switching conversations, reloading a conversation snapshot, deleting a bot, or closing a chat view must discard any queued uncommitted streaming deltas from the previous conversation so stale text never leaks into another transcript.
- **FR-7** — Long transcripts across Desktop Bots, Remote Web (mobile and desktop), and Agent Chat must virtualize rendered rows to the visible viewport plus bounded overscan so DOM node count remains roughly constant regardless of loaded transcript length, supporting variable-height bubbles, Markdown, tool cards, attachments, notices, and collapsible thinking/tool sections while preserving bottom pinning, non-yanking upward and bidirectional scroll through tall multi-screen unmeasured messages without viewport jumps or snapping, older-page prepend scroll anchoring, sub-view scroll restoration, search/pin/quote jump centering and highlighting, and queued dock/composer layouts.
- **FR-8** — Actively streaming assistant replies must render cheaply without full Markdown/syntax-highlighting re-parsing on every token while preserving text readability, selection, and copy semantics, and must settle to exact full Markdown output once the assistant message finishes.

## Technical requirements

- **TR-1** — Individual transcript items in both Bots and Agent Chat must be memoized and keyed by stable per-conversation item identity (preferring intrinsic message, tool-call, or approval identifiers over raw filtered array positions), and all callback and metadata props passed to unchanged historical items must remain referentially stable across streaming updates and unrelated state changes (such as bot list status updates, composer drafts, or highlighting another message).
- **TR-2** — Unchanged historical transcript entries must preserve object reference identity across streaming transcript updates, and visible-item projections must be memoized on transcript items and visibility settings so typing or unrelated re-renders do not recompute projections.
- **TR-3** — Markdown rendering must reuse stable hoisted plugin and element-renderer configurations and memoize parsed Markdown output on the Markdown content so unchanged historical messages perform zero Markdown parsing or processor creation on streaming tokens (bounding parse work to O(1) active streaming message per update).
- **TR-4** — Consecutive text and thinking delta events for a conversation must be coalesced and committed at most once per animation frame (at most ~60 commits/s in the renderer), while any non-delta event must synchronously flush pending deltas for that stream in strict arrival order before or together with the non-delta event.
- **TR-5** — Transcript auto-scrolling must be scheduled asynchronously on an animation frame (at most one scroll adjustment per frame, with bounded follow-up settle handling for asynchronous browser scroll reconciliation), must read layout dimensions before writing scroll position with zero post-write layout read-back, must perform zero layout reads while the user is unpinned during streaming unless an explicit visibility or conversation change occurred, must clamp observed scroll geometry to valid bounds and track user scroll intent (touch direction, wheel, pointer, and keyboard) alongside recent pinned layout/programmatic ceilings so content shrinks, virtualizer clamping, CSS zoom rounding, and elastic bottom rubber-band bounce-back never falsely unpin while genuine upward user scroll still unpins immediately, and must re-anchor pinned transcripts on scroller viewport height changes regardless of whether the virtualized range changes.
- **TR-6** — Stable item keying, reference-preserving batch transcript reduction, frame-batched event coalescing and ordered flushing, store-level bot event batching, frame-throttled auto-scroll without post-write read-back, and memoized Markdown rendering with hoisted plugins and renderers must be covered by automated unit tests runnable in Node without Electron or DOM dependencies.
- **TR-7** — Transcript projections (visible entries, hidden counts, message-by-ID lookups, visible-index lookups, and active approval/tool status) must update incrementally on tail streaming deltas and older-page prepends rather than rescanning all loaded items, preserving object identity of unchanged prefix entries and retaining lookup map identity when no message IDs change; unrelated list, queued, or attachment updates must not force transcript re-projection or re-render unchanged rows.
- **TR-8** — High-frequency main-process assistant `text` and `thinking` deltas must be coalesced over a short bounded interval before IPC and Remote Web SSE broadcast while synchronously flushing buffered deltas in strict arrival order before any non-delta lifecycle event (tool calls, approvals, notices, `message_end`, `settled`, snapshot reads, abort, or shutdown), ensuring exact final text and zero full-transcript resends on streaming deltas.
- **TR-9** — Dynamic-height transcript virtualization must keep rendered rows in normal flex flow with CSP-safe CSSOM spacer sizing (`style-src 'self'`) scoped locally to the virtualized list root rather than the document root (avoiding whole-document style invalidation on scroll transitions), apply updated spacer heights atomically on commit before layout reads rather than pre-growing top spacers during scroll events (ensuring child row components such as tool/approval overflow observers do not force synchronous layout in `useLayoutEffect` ahead of parent spacer updates), measure newly mounted variable-height rows synchronously before paint and normalize row-resize observations to the same scroller coordinate space under non-100% CSS display zoom so spacer heights never oscillate, preserve a visible scroll anchor across virtual window transitions without double-subtracting browser `scrollTop` clamping when shorter-than-estimated rows shrink `scrollHeight` near the bottom, disable native browser scroll anchoring on transcript scroll containers and contain vertical overscroll chaining where supported, isolate chat control bars above paint-clipped transcript containers across Desktop and Remote Web, shift windows synchronously on older-page prepends so anchored DOM nodes do not remount, support jumping to unmounted loaded indices, defer syntax highlighting for off-screen code blocks with bounded token caching, and be verified by automated unit tests plus large-transcript (1,000+ message) Electron and Remote Web (mobile and desktop, including real WebKit) E2E tests confirming bounded DOM counts, scoped spacer updates, paint-clipped stacking boundaries, stable tall-message and tool-call upward/bidirectional scrolling, scroll anchoring, bottom pinning across streaming collapse, rubber-band bounce, viewport resizes, and CSS display zoom, streaming settlement to exact Markdown, search/pin jumps, queued dock integrity, and zero CSP violations.

## Constraints

### Functional constraints

- **C-1** — All streaming optimizations must preserve existing user-visible Markdown features (GFM tables, inline and fenced code highlighting, code copy buttons, Mermaid diagrams, repository file links, external links, local and remote images, and frontmatter), quote navigation, and scroll-pinning behavior.

### Technical constraints

- **C-2** — Pure event-batching, transcript-reduction, key-derivation, and auto-scroll scheduling logic must run cleanly in both Electron's Chromium renderer and Node 22 unit-test environments without native or browser-only runtime dependencies (falling back cleanly when animation-frame APIs are absent).
- **C-3** — The optimization must not require any SQLite schema migration, session file format change, or breaking IPC payload change.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, TR-1, TR-2 | Unit tests verifying transcript item components are memoized, item keys remain stable across streaming and visibility toggles, batch reduction preserves reference equality of all historical items across 400+ message transcripts, and desktop typecheck/build pass |
| FR-2, TR-3, C-1 | Unit tests verifying Markdown renderer memoization, hoisted plugin and component references, and full Markdown rendering parity (headings, GFM tables, fenced code blocks with copy button, links, and frontmatter) |
| FR-3, FR-4, TR-5 | Unit tests verifying animation-frame scroll coalescing, zero post-write `scrollTop` read-back, zero layout reads while unpinned during streaming, re-pin checks on visibility/conversation changes, user-intent-aware upward scroll/touch/pointer/wheel/keyboard unpinning, streaming-collapse shrink-then-regrow clamp suppression, iOS rubber-band overscroll clamping and bounce suppression, viewport height resize re-anchoring, follow-up settle without yanking user scroll, and explicit scroll-to-bottom cancellation, plus real WebKit Playwright E2E tests covering mobile Safari bottom pinning across collapse, rubber-band bounce, viewport resizes, and CSS display zoom |
| FR-5, FR-6, TR-4 | Unit tests verifying per-frame coalescing of text and thinking deltas, strict arrival order across interleaved deltas, synchronous ordered flush on non-delta events, multi-stream isolation, and discard on snapshot adoption, deletion, or reset in both the batcher and the bot store |
| TR-6, C-2, C-3 | Passing desktop unit test suite, workspace typecheck, and desktop build with no schema or IPC migrations |
| FR-7, TR-9 | Unit tests for dynamic-height virtualizer range/spacer math, batch height measurement, visible-anchor selection and scroll-delta computation, variable heights, prepend shift detection, and jump centering, plus 1,200-message Electron and Remote Web (mobile + desktop) E2E tests verifying bounded rendered DOM counts, top/bottom scrolling, stable upward and bidirectional scrolling through tall multi-screen unmeasured messages without anchor jumps, prepend anchor preservation, search/pin jumps (loaded-unmounted and unloaded), tool expansion, queued dock/composer layout, and zero CSP violations |
| FR-8, TR-7, TR-8 | Unit tests for incremental O(1) projections, bounded-interval delta coalescing with strict ordering and flush on settle/abort/clear, and streaming plain-text vs settled Markdown rendering, plus Electron and Remote Web E2E tests verifying non-remounting, non-yanking streaming settling to exact Markdown without full-transcript SSE resends |
