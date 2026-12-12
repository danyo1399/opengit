---
status: draft
tags: ["#<area>", "#<behaviour>"]
owners: ["@handle"]
created: YYYY-MM-DD
updated: YYYY-MM-DD
related: []
---

# <Behaviour this spec defines>

## Context

<The problem, who it affects, and what happens today. A paragraph or two.>

## Goals

- <Outcome this spec is responsible for>

## Non-goals

- <What is deliberately not covered, so scope does not grow>

## Functional requirements

- **FR-1** — The system must <observable behaviour>.
- **FR-2** — When <condition>, the system must <observable behaviour>.

## Technical requirements

- **TR-1** — <Architecture, data model, or interface contract the implementation must follow>.
- **TR-2** — <Measurable limit, e.g. "must return the first page within 100 ms for a repository with 50 000 commits">.
- **TR-3** — <Verification condition, e.g. "the staging round-trip must be covered against real git on macOS and Linux; the unit test may use a fixture">.

## Constraints

Constraints are fixed facts the design must live with. Number them `C-1`,
`C-2`, … across both groups. Omit a group only when the spec genuinely has no
constraint of that kind.

### Functional constraints

What the system may or must do from the outside — observable by a user or an
external system.

- **C-1** — <e.g. "must work with no network connection">.
- **C-2** — <e.g. "must not require an account or send data off the machine">.

### Technical constraints

What bounds how it may be built — visible only to the implementation.

- **C-3** — <e.g. "must run on Node 22 and Electron, no native dependencies">.
- **C-4** — <e.g. "must keep reading existing on-disk state without migration">.

## Acceptance criteria

| Requirement | How it is shown |
| --- | --- |
| FR-1 | <Verification layer and observable check> |
| TR-1 | <Verification layer and observable check> |

## Open questions

| Question | Decided by | Blocks |
| --- | --- | --- |
| <Unresolved point> | <Person or role> | <Requirement IDs> |

## Retired requirements

IDs removed after review. Git holds the diff and the date; this table holds
the reason, which a squashed commit may not. Do not reuse an ID.

| ID | Why it was removed | Replaced by |
| --- | --- | --- |
| FR-3 | <Reason or link to the decision> | FR-7 / — |
