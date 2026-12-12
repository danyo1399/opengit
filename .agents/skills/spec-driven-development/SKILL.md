---
name: spec-driven-development
description: Create and maintain spec-driven development documents under docs/specs/. Use when writing a spec, planning a feature or subsystem before implementation, recording functional and technical requirements and constraints, reviewing or updating an existing spec, or checking a change against its spec. Also use when asked where a spec belongs or what status a spec has.
---

# Spec-driven development

A spec states what a system must do and the technical terms it must do it in,
before and while the code is written. It is the reference a change is judged
against. It is not a task list, a changelog, a design diary, or user help: it
records obligations and intent in product terms, not the steps a person
follows in the running app.

## Where a spec lives

Specs live in `docs/specs/`, grouped by area:

```text
docs/specs/
├── <area>/                    # one directory per area
│   └── <spec-name>.md
└── <spec-name>.md             # no suitable area yet
```

An **area** is a directory and a navigation grouping. A **spec** is one file,
and the unit of status, ownership and decision. An area can hold one spec or
several; no spec has to cover its whole area.

1. List the existing areas: `ls docs/specs`.
2. Put the spec in the area that owns the behaviour. The area is the part of
   the product or system the requirement belongs to, not the team, the
   release, or the activity it ships in. There is no `testing`, `misc` or
   `docs` area: verification requirements live in the spec they govern, and
   a testing policy that spans areas belongs in project documentation.
3. If **no suitable area exists**, write the spec directly in `docs/specs/`
   and tell the user in your response which area could be defined for it.
   Do not create a new area directory, and do not stretch an existing area to
   fit. The user decides when a new area is defined; once they name one, move
   the spec into `docs/specs/<area>/` and update any links to it.
4. Split an area's behaviour across several specs when its parts change for
   different reasons, answer to different owners, or need different statuses —
   one part `implemented` while another is still `draft`. Keep one spec when
   the requirements are decided and reviewed together. Do not split by
   requirement type, by screen, or merely because the file is long.

A new spec inside an existing area needs no permission; a new area does (3).
An area is not a document: an optional index may list its specs, but
requirements live only in the specs, never in an area index.

File names are lowercase kebab-case and describe the behaviour, not the
ticket: `branch-comparison.md`, not `issue-412.md` or `spec-v2.md`.

Do not duplicate content that already has a home. User-facing documentation
stays in the README and docs; this project's evidence of what is tested stays
in `docs/features.md`. A spec may summarise or link to them but must not copy
them.

## Frontmatter

Every spec starts with YAML frontmatter. `status` is required; the rest is
written only when it carries information.

```yaml
---
status: draft            # required, see table below
tags: ["#compare", "#branching"]   # quoted, see Tags below
owners: ["@handle"]      # whoever answers for the spec staying true
created: 2025-12-12
updated: 2025-12-12      # bump on every substantive edit
related: [docs/specs/diff/hunk-staging.md]
supersedes: docs/specs/old/thing.md       # when this spec replaces another
superseded-by: docs/specs/new/thing.md    # when this spec is replaced
---
```

### Tags

Tags make specs findable across areas. They are lowercase kebab-case with a
leading `#`, and every spec carries three to six of them: the area or
subsystem it belongs to, the behaviour it defines, and any concepts a reader
would search for. The directory already gives the area, so there is no `area`
field to drift when a spec moves; the area tag is how search finds it.

- Quote every tag in YAML. An unquoted `#` starts a comment, so
  `tags: [#compare]` is invalid and `tags: [compare]` loses the `#` the
  search syntax relies on.
- Reuse tags that already appear under `docs/specs/` before inventing one:
  `rg -o '"#[a-z0-9-]+"' docs/specs` lists the vocabulary. A near-duplicate
  (`#worktree` and `#worktrees`) splits the results.
- A tag is not a status, an owner, a version, or a file path; those have
  their own fields. Do not tag with the spec name.
- When a spec's scope changes, adjust its tags in the same edit as the
  requirements, and keep the `updated` date current.

### Links

There is no `links` field, and one should not be added; `related` is the
spec-to-spec link list. Use it for specs a reader should read alongside this
one — a neighbouring behaviour, a spec this one depends on, a decision that
constrains it. `supersedes` and `superseded-by` are for lifecycle only, not
for ordinary references. Keep paths relative to the repository root. A
backlink in the other spec is not required: `related` is a reading aid, not a
graph that must stay symmetric.

Everything that is not another spec — issues and pull requests, upstream
documentation, design notes — belongs in the body, next to the requirement
or decision it explains. A bare list of links at the end tells a reader nothing
about which requirement each one supports; a link in place does. Do not repeat a
link that the body already contains.

Status is the spec's lifecycle, not the project's:

| Status | Meaning |
| --- | --- |
| `draft` | Being written. Requirements may still change; nothing should be built against it without saying so. |
| `proposed` | Complete enough to review. Waiting on a decision. |
| `accepted` | Agreed. Implementation may start or continue; the requirements are binding. |
| `implementing` | Partly built. The gap between the spec and the code is known and written down. |
| `implemented` | Every requirement is met and verified. The spec now describes current behaviour. |

Status is also a contract for anything that reads a spec on a user's behalf,
including in-app help and an assistant. Only `implemented` describes behaviour
a user can rely on today; `accepted` and `implementing` may be partly
available and must be presented as planned or partial; `draft` and `proposed`
must never be described as available. Specs are not the help text themselves —
see the boundary above. When a spec and the running app disagree about what a
user can do, the app is right and the spec is out of date.
| `deprecated` | Should no longer be followed, but nothing replaces it yet. Say why in the spec. |
| `superseded` | Replaced by another spec named in `superseded-by`. Keep it for history; do not edit its requirements. |

Only move a spec to `implemented` when its acceptance criteria are verified,
not when the code merely compiles. Move it back to `implementing` if a
requirement stops being met.

## What a spec contains

Write from the requirements outward. Context is a short orientation, not an
essay. Use the template in `references/spec-template.md`.

1. **Title** — what the behaviour is.
2. **Context** — the problem and why the spec exists, in a paragraph or two.
3. **Goals and non-goals** — non-goals are explicit and are what keeps the
   scope from growing. If something is out of scope, say so here rather than
   leaving it unsaid.
4. **Functional requirements** — what the system must do, as numbered,
   independently testable statements (`FR-1`, `FR-2`, …). One requirement per
   statement; no "and also" bundles that cannot fail separately.
5. **Technical requirements** — durable technical contracts (`TR-1`, `TR-2`, …):
   architecture and package boundaries, public interfaces and data models,
   persistence formats, invariants, performance and resource limits, security
   and privacy, compatibility and platform support, error and failure
   behaviour, and verification conditions. State measurable limits with units.
   A requirement about how something is tested — the platform matrix,
   determinism, required test layer, fixtures — is a technical requirement, not
   a separate section.

   Keep technical requirements free of internal implementation details that
   would drift on a behaviour-preserving refactor. Do not name internal file
   paths, internal helpers, exact CLI flags or queries, internal batch sizes or
   tuning knobs, component state mechanics, or DOM/CSS/test-selector details:
   if an engineer could rewrite the internals differently while satisfying the
   user and external callers, that detail does not belong in the spec.
6. **Constraints** — fixed facts the design must live with, in two labelled
   groups, numbered `C-1`, `C-2`, … across both:
   - **Functional constraints** bound what the system may or must do from the
     outside: offline operation, no account required, data that must stay on
     the machine, behaviour an external system depends on.
   - **Technical constraints** bound how it may be built: platforms and
     runtimes, existing architecture, permitted dependencies and licences,
     file formats, compatibility promises, deadlines.

   A constraint is not a preference; if it could be traded away, it is a
   requirement or an open question. Classify by what it bounds: a functional
   constraint is observable by a user or an external system, a technical one
   only by the implementation. If a constraint fits neither, it is probably a
   requirement.
7. **Acceptance criteria** — how each requirement is shown to be met,
   including the verification conditions stated in `TR-*`: refer to
   requirement IDs and state the verification layer and observable check
   (such as a real-`git` engine test, unit test, E2E test, or manual check),
   without relying on code or test file paths, internal symbols, test
   counts, or UI selectors.
8. **Retired requirements** — only the IDs removed after review, why, and
   what replaced them, so an ID is never reused and the reason survives a
   squashed commit. Omit the section while the list is empty.
9. **Open questions** — unresolved decisions, each with who decides. A spec
   with open questions is not `accepted`.

Requirements are normative. Use "must" for required, "must not" for
forbidden, and "should" only for a real preference with a stated reason.
Avoid "may" unless the option itself is a requirement; it hides undecided
behaviour. Every requirement needs an observable outcome — if no test or
manual check could tell whether it holds, rewrite it.

Keep IDs stable for the life of the spec. Never renumber after review and
never reuse a retired ID; record a retired requirement under **Retired
requirements** with the reason. New requirements get the next free number,
even if the document is reordered.

## Creating a spec

1. Read the existing specs in the target area and the parts of the code and
   docs the spec touches. A new spec that contradicts an accepted one is a
   reason to stop and ask, not to proceed.
2. Confirm the area as described above.
3. Copy `references/spec-template.md` to the chosen path and fill it in.
   Keep `status: draft` until the requirements are complete.
4. Remove template guidance that does not apply; do not leave placeholders,
   `TBD`, or empty sections in a spec you hand over. An unresolved point
   belongs under Open questions with the decision it waits on.
5. Add the spec to the area's index if one exists, or to
   `docs/specs/README.md` if that file lists specs. An index lists paths and
   one-line descriptions only; it never holds requirements.
6. Tell the user the path, the status, and any open questions or areas you
   recommend defining.

## Maintaining a spec

Maintain means keeping the spec and the code telling the same story. Git is
the change log: every edit already has a commit, an author, a date and a
diff. Do not duplicate that history in the spec.

- **Before changing behaviour**, change the spec: update the requirements,
  set `status` and `updated`, and explain why in the commit message when the
  change is not obvious.
- **Commit spec changes so `git log -- <spec path>` reads as the history.**
  Name the spec and the requirement IDs the commit touches in the message.
  A spec change that accompanies code goes in the same commit as the code,
  or in the one immediately before it, never after.
- **When implementation diverges**, do not let it drift silently. Either
  bring the code back to the spec, or amend the spec and say that you did.
- **When a requirement is dropped**, remove it from the normative sections
  and record it under Retired requirements with its ID and the reason. Do not
  reuse the ID. The diff shows what went; only you can record why.
- **When a spec is replaced**, set the old one to `superseded` with
  `superseded-by`, and the new one to `accepted` with `supersedes`. Do not
  edit a superseded spec's requirements.
- **When reviewing a change**, check it against the requirements and
  constraints it claims to satisfy, and report any requirement that is
  unmet, untestable, or contradicted. Cite requirement IDs.
- **When a spec no longer describes the product**, do not delete it: set
  `deprecated` and say what replaced it or why it stopped applying. Deleting
  loses the reasoning that later decisions depend on.

Do not renumber, reorder IDs into a new scheme, or rewrite a spec's history
to match the code. The frontmatter says where the spec stands now, and Retired
requirements keeps the few decisions a diff cannot explain; everything else
is in git.

## Reviewing a spec

A spec is ready to leave `draft` when:

- every requirement is testable and has an observable outcome;
- technical requirements stay at the boundary and contract level, without
  internal implementation details that would drift on a behaviour-preserving
  refactor;
- functional and technical requirements do not contradict each other or an
  accepted spec in the same area;
- constraints are facts, not preferences, and both functional and technical
  constraints are stated and labelled;
- non-goals are stated;
- acceptance criteria cover every requirement ID;
- no open question remains that would change a requirement;
- tags are quoted, lowercase, and reuse the existing vocabulary.

Report gaps by requirement ID so the author can act on them.
