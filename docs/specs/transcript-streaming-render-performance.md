---
status: implemented
tags: ["#agent-chat", "#bots", "#chat", "#ux"]
created: 2026-12-24
updated: 2026-12-24
related: [docs/specs/bots/bots.md]
---

# Transcript streaming render performance

## Context

Both persistent Bots and repository Agent Chat render long-lived conversation transcripts containing rich Markdown (tables, fenced code blocks, syntax highlighting, images, links, and Mermaid diagrams) inside the single Electron renderer process. While an assistant reply is streaming, token events arrive at high frequency. Previously, every streamed token triggered an immediate full-transcript re-render, re-created Markdown parser plugin pipelines for every historical message, and ran a synchronous layout-reading auto-scroll pass. On transcripts with hundreds of messages (hundreds of kilobytes of Markdown), per-token cost saturated the renderer main thread and froze the entire application window — composers, side panels, and background UI updates — until the turn settled.

This spec defines the rendering, Markdown parsing, streaming-event coalescing, and auto-scroll performance contracts shared by Bots and Agent Chat so the application window remains responsive throughout streaming regardless of historical transcript length.

## Goals

- Keep the application window responsive (composers, panels, buttons, and background refreshes) while a bot or agent-chat session streams a reply on large transcripts.
- Bound per-frame rendering and Markdown parsing work during streaming to the actively streaming message rather than scaling linearly with historical transcript length.
- Eliminate forced synchronous layout thrash from transcript auto-scrolling during streaming.
- Apply identical streaming render protections to both Bots and Agent Chat.

## Non-goals

- Virtualizing or windowing DOM nodes for extremely long transcripts (may be considered as a separate follow-up).
- Changing how transcripts are persisted in SQLite or session files, or altering how the main process emits streaming events.
- Changing visible Markdown syntax support, syntax highlighting, Mermaid rendering, quote replies, or minimal/trace visibility rules.

## Functional requirements

- **FR-1** — While a bot or agent-chat session is streaming a reply, the rest of the application window (including other panels, composers, and GitHub or repository refresh actions) must remain interactive without stalling until the turn ends.
- **FR-2** — Unchanged historical transcript messages must keep their rendered output, links, images, code blocks, quote actions, and collapsed/expanded state intact as new tokens stream into the active reply.
- **FR-3** — When the transcript viewport is pinned to the bottom, streaming updates must keep the latest content scrolled into view automatically.
- **FR-4** — When the user scrolls up to read earlier messages while a reply is streaming, the viewport must stay at the user's scroll position until the user scrolls back to the bottom or clicks the scroll-to-latest control, and toggling trace/minimal visibility or switching conversations must re-evaluate bottom pinning accurately.
- **FR-5** — High-frequency text and thinking token deltas must render smoothly in strict arrival order, and lifecycle transitions (such as message completion, tool execution, approval prompts, or turn settlement) must never display missing or out-of-order text.
- **FR-6** — Switching conversations, reloading a conversation snapshot, deleting a bot, or closing a chat view must discard any queued uncommitted streaming deltas from the previous conversation so stale text never leaks into another transcript.

## Technical requirements

- **TR-1** — Individual transcript items in both Bots and Agent Chat must be memoized and keyed by stable per-conversation item identity (preferring intrinsic message, tool-call, or approval identifiers over raw filtered array positions), and all callback and metadata props passed to unchanged historical items must remain referentially stable across streaming updates and unrelated state changes (such as bot list status updates, composer drafts, or highlighting another message).
- **TR-2** — Unchanged historical transcript entries must preserve object reference identity across streaming transcript updates, and visible-item projections must be memoized on transcript items and visibility settings so typing or unrelated re-renders do not recompute projections.
- **TR-3** — Markdown rendering must reuse stable hoisted plugin and element-renderer configurations and memoize parsed Markdown output on the Markdown content so unchanged historical messages perform zero Markdown parsing or processor creation on streaming tokens (bounding parse work to O(1) active streaming message per update).
- **TR-4** — Consecutive text and thinking delta events for a conversation must be coalesced and committed at most once per animation frame (at most ~60 commits/s in the renderer), while any non-delta event must synchronously flush pending deltas for that stream in strict arrival order before or together with the non-delta event.
- **TR-5** — Transcript auto-scrolling must be scheduled asynchronously on an animation frame (at most one scroll adjustment per frame), must read layout dimensions before writing scroll position with zero post-write layout read-back, and must perform zero layout reads while the user is unpinned during streaming unless an explicit visibility or conversation change occurred.
- **TR-6** — Stable item keying, reference-preserving batch transcript reduction, frame-batched event coalescing and ordered flushing, store-level bot event batching, frame-throttled auto-scroll without post-write read-back, and memoized Markdown rendering with hoisted plugins and renderers must be covered by automated unit tests runnable in Node without Electron or DOM dependencies.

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
| FR-3, FR-4, TR-5 | Unit tests verifying animation-frame scroll coalescing, zero post-write `scrollTop` read-back, zero layout reads while unpinned during streaming, re-pin checks on visibility/conversation changes, upward scroll/wheel unpinning, and explicit scroll-to-bottom cancellation |
| FR-5, FR-6, TR-4 | Unit tests verifying per-frame coalescing of text and thinking deltas, strict arrival order across interleaved deltas, synchronous ordered flush on non-delta events, multi-stream isolation, and discard on snapshot adoption, deletion, or reset in both the batcher and the bot store |
| TR-6, C-2, C-3 | Passing desktop unit test suite, workspace typecheck, and desktop build with no schema or IPC migrations |
