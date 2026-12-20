---
status: implemented
tags: ["#agents", "#worktrees", "#toolbar", "#popover", "#ux"]
created: 2026-12-18
updated: 2026-12-20
related: [docs/specs/agents-panel-merged-worktree-detection.md, docs/specs/system-notifications-default-off.md, docs/specs/cli-agent-notification-navigation.md]
---

# Global agents indicator

## Context

The global Bot indicator in the top-right title bar previously reported only actively running or waiting agent turns and framed its popover around whether it is safe to quit. Stopped or idle agent sessions never appeared there, even when they left uncommitted changes, unpushed commits, or unmerged branches behind, while waiting agents were folded into the same count as actively working ones.

As a result, an agent waiting for user approval or a stopped agent with unmerged work could be obscured behind a neutral count or a silent zero, forcing users to open individual repositories and inspect the Agents panel. This spec defines how the global indicator surfaces both active agent work and agents that need user attention, aligned with the Agents panel's attention criteria while keeping quit-safety and attention states distinct.

## Goals

- Surface agents requiring user action directly in the global top-right indicator, including when zero agents are actively running.
- Keep a single Bot indicator icon and communicate attention through amber styling and a split count rather than adding a second icon.
- Pin a "Needs attention" section at the top of the popover showing the specific reason each agent requires action, with actively running agents listed below.
- Decouple quit-safety ("safe to quit") from whether any agent needs attention so users can tell whether shutting down interrupts live work independently of pending unmerged changes.
- Keep persistent needs-attention state on the indicator without duplicating it into the one-shot notification bell.

## Non-goals

- Flagging dirty worktrees or unmerged branches that have no open agent session or active built-in agent chat.
- Adding a second global icon or emitting persistent or repeated entries to the notification bell.
- Querying remote forge APIs (such as GitHub or GitLab pull-request endpoints) from the global indicator.
- Sending new operating-system notifications when an agent waits past the escalation threshold.
- Adding attention badges to individual repository tabs in the tab bar.

## Functional requirements

- **FR-1** — When at least one agent needs attention, the global indicator must display an amber visual treatment, including when the actively running count is zero.
- **FR-2** — The amber indicator dot must remain steady by default when agents need attention, without pulsing.
- **FR-3** — When at least one agent has been waiting for approval continuously for at least 60 seconds, the indicator dot should escalate to a gentle pulse until no waiting agent meets that threshold.
- **FR-4** — The global indicator must retain a single Bot icon and must not add a second toolbar icon.
- **FR-5** — When both the actively running count and the needs-attention count are nonzero, the indicator must display both counts in a single inline split pill with an active segment for running agents and an amber segment for agents needing attention.
- **FR-6** — When only the needs-attention count is nonzero, the indicator's primary badge must display the needs-attention count in amber (never a silent zero).
- **FR-7** — When both counts are zero, the indicator must display zero in its neutral state.
- **FR-8** — The indicator's accessible label and tooltip must summarize both states when attention is needed (for example, `"2 agents need attention, 3 working"` when both are nonzero, or `"2 agents need attention — safe to quit"` when no live turn is in progress).
- **FR-9** — The indicator must classify an open agent session or active built-in agent chat as needing attention when:
  - it is waiting for user approval or input (reason: `"Waiting for approval"`),
  - it is ready at its prompt on a checkout with uncommitted tracked/non-ignored untracked changes or an unmerged branch (reason: `"Ready — unmerged changes"`),
  - it is ready or stopped on a clean checkout with unpushed commits (reason: `"Unpushed commits"`), or
  - it is stopped (`done` or `failed`, shell still open) on a checkout with uncommitted tracked/non-ignored untracked changes or an unmerged branch (reason: `"Stopped with unmerged work"`).
- **FR-10** — Ready or stopped agent sessions on clean, merged checkouts with zero unpushed commits, and exited or ended agent sessions, must not be reported as needing attention.
- **FR-11** — A stopped agent session on a checkout where another agent is actively working must not be reported as needing attention.
- **FR-12** — The popover must pin a "Needs attention" section at the top above actively running agents, with each attention row displaying an amber dot and its specific reason label, and clicking any row must navigate to that agent (for CLI agent rows, also switching the left panel to the expanded `Agents` tab as defined in `docs/specs/cli-agent-notification-navigation.md`).
- **FR-13** — The popover header must report quit-safety independently from attention state: `"Safe to quit"` must be shown whenever no agent is actively running or mid-turn waiting for approval, even when ready or stopped agents need attention, and must be withheld whenever any agent is actively working or waiting for approval.
- **FR-14** — Persistent needs-attention state must live only on the global indicator and must not create, duplicate, or alter entries in the notification bell.

## Technical requirements

- **TR-1** — Attention classification for ready and stopped agent sessions must reuse the repository's shared worktree attention logic rather than duplicating separate dirty/unpushed/unmerged rules.
- **TR-2** — Checkout summaries for attention evaluation must be requested only for distinct open repositories that have at least one open ready or stopped agent terminal session; repositories with only actively working, waiting, or no agent sessions must not trigger checkout-summary lookups from the indicator.
- **TR-3** — While at least one open repository has a ready or stopped agent terminal session, the indicator must refresh its checkout summaries on repository refresh events, when the popover opens, and periodically (every 5 seconds) to reflect changes in background worktrees; lookup failures must degrade silently without throwing.
- **TR-4** — The 60-second waiting escalation must be scheduled with a targeted timer matching the earliest waiting timestamp rather than continuous sub-second polling, and must cancel cleanly on unmount or state change.
- **TR-5** — All indicator state derivation, reason classification, counting, summary-label formatting, partitioning, and escalation-delay logic must reside in pure, platform-independent helpers covered by unit tests, and the end-to-end suite must verify the indicator and popover across running, waiting, and stopped-with-work states.

## Constraints

### Functional constraints

- **C-1** — Attention detection must operate entirely offline using local git state and live agent status.
- **C-2** — Waiting-for-approval agents must continue to prevent a "safe to quit" claim because shutting down interrupts an active turn.

### Technical constraints

- **C-3** — Shared indicator helpers must remain free of Node, Electron, and DOM APIs so they can run in both renderer and unit-test environments.
- **C-4** — Existing dark and light theme styling conventions must be preserved using the existing semantic warning token for amber treatments.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1, FR-2, FR-4, FR-5, FR-6, FR-7 | Unit tests of state/counts and E2E test checking indicator attributes, classes, and visible badge text across idle, running-only, split, and attention-only states |
| FR-3, TR-4 | Unit tests verifying escalation delay calculation before and after 60 seconds and steady default styling in CSS |
| FR-8 | Unit tests covering summary labels for all combinations of running, waiting, attention-only, and idle states |
| FR-9, FR-10, FR-11, TR-1 | Unit tests verifying attention reason mapping for waiting, ready, stopped, merged, clean, unpushed, dirty, exited, and co-running scenarios |
| FR-12 | Unit tests for attention-first partitioning and ordering; E2E test verifying the pinned "Needs attention" section, reason labels, navigation, and switching the left panel to `Agents` for CLI agent rows |
| FR-13, C-2 | Unit tests for `safeToQuit` and E2E test verifying `"Safe to quit"` appears alongside `"Needs attention"` for stopped-with-work agents and is hidden when working or waiting |
| FR-14 | Code review confirming notification store and notification bell are untouched |
| TR-2, TR-3 | Code review confirming checkout lookups are scoped to repos with open ready/stopped agent sessions and handle errors safely |
| TR-5, C-1, C-3, C-4 | Passing desktop unit suite, typecheck, build, and running-agents E2E test |
