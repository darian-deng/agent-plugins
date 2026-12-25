---
name: input-maturity
description: Use when aligning a feature with existing PRD or UI materials, missing product evidence, missing interaction or visual decisions, or an engineering-only change.
---

# Input maturity

Grilling remains the single conversation host. Assess what is known before asking
questions; use specialist methods to close consequential gaps, not to add a second
interview or a fixed team of agents.

## Read and route

Start from the rawest primary materials available (actual code, files, logs,
tickets, designs, or recordings) rather than pre-digested summaries. Read the
supplied conversation, requirements, designs, relevant repository code,
components, themes, and adjacent pages. File presence is not evidence of maturity.

Classify each consequential claim as **source**, **user decision**, or
**assumption**, with a reference or a concrete way to verify it. A screenshot
supports appearance, not permissions, state transitions, or task completion.

Choose work by the missing information:

| Input | Work |
| --- | --- |
| Complete PRD and approved UI | Preserve decisions; review contradictions and uncovered tasks or states. |
| PRD without UI | Preserve product decisions; explore interaction structure and visual constraints. |
| UI or screenshots without product decisions | Infer only observable appearance; establish the task, actor, outcome, and state behavior. |
| Idea without materials | Establish problem evidence and alternatives, including reuse of existing tools without new UI. |
| Engineering-only change | Use the supplied engineering contract and focused verification; skip personas, UI, and prototype activities. |

Every route, including an engineering-only fix, submits its boundaries and plan
to Gate 1 and waits for `/feat-flow-approve` before production implementation.
Skipping product discovery or UI exploration does not skip workflow approval.

Fold unresolved decisions into grilling's existing goals, non-goals, business
boundary, error paths, and acceptance. Preserve decided answers. Ask only when
neither source material nor repository evidence answers a consequential question.
Treat supplied failing output as the baseline. Alignment inspection stays read-only;
queue reproduction, acceptance, and regression commands for approved execution.

## Product discovery when needed

Walk a normal task and a meaningful interruption using real, redacted examples
when available: trigger → actor's decision → action → recipient → observable end.
Identify partial success, result unknown, return visits, and recovery where they
apply. Distinguish what the operator must do from waiting for someone else.

Compare feasible approaches on the same tasks. Include an existing-tool or no-new-
page approach when plausible. Record why the chosen approach solves the problem,
what remains unknown, and what would disprove the recommendation. Synthetic users
and AI reviews are not user research; report missing evidence as assumptions.

## Real UI exploration before Gate 1

Inspect the project's actual component library, tokens, navigation, and neighboring
pages first. Reuse them whether the project uses shadcn, MUI, native controls, or
another system. Propose a new library or redesign as an explicit human decision.

For a new or materially uncertain UI, read `prototype/SKILL.md` and `prototype/UI.md`
from the same private MethodPack. Define the question and structurally different
alternatives (layout, hierarchy, or primary interaction), using the same sample
content and task. Existing approved UI is a constraint, not an invitation to redraw.

Alignment's ordinary write, edit, bash, and eval tools remain locked. Use the
host-controlled `feat_flow_request({ prototype: ... })` activity:

The request value is an action object, for example:
`feat_flow_request({ prototype: { action: "start", question: "How should review items be organized?", variants: [{ id: "list", name: "Task list", rationale: "Scan many items" }, { id: "focus", name: "Focus mode", rationale: "Complete one review at a time" }] } })`.

1. `start`: state the question and alternatives; the host asks permission and
   creates a separate detached worktree from the requirement's current HEAD.
2. `write`: send prototype file contents through the contained file API. Prefer
   a prototype variant on an existing page, retaining its real shell and density.
3. `run`: submit the exact argv for dependency setup, checks, or a preview server.
   Execution authorization is granted once per prototype activity for the current
   owner/context/process (at `start` or the first `run` of an existing activity),
   covering subsequent `run` commands without per-command prompts; authorization
   expires on `complete`/`discard`, context clear/switch, owner change, or process
   exit (call `status` for current state). Use fixture data and stub writes;
   disconnect production APIs and credentials. This is local code execution with
   normal machine permissions, **not a security sandbox**. Dependency setup is
   explicit; do not share writable dependency directories with the main checkout.
4. Show the actual browser URL and variant controls. Run the same normal and
   interrupted task in each variant. Ask the human to inspect and revise it.
5. `complete`: provide notes, component references, relevant states, and assumptions.
   The host asks the human to select an alternative and confirm the snapshot file
   list. It stops the preview and returns a content-addressed reference. Include
   that exact reference in `alignmentDoc.productDesign.prototype`.
6. To revise, start another activity. To abandon, `discard`. Retained prototype
   trees are not merged or automatically deleted. `status` and recovery identify
   the retained worktree; `stop` stops its preview without choosing a design.

Do not replace this experience with static wireframes or move it after Gate 1
without the human choosing that tradeoff. A server URL alone is not verification:
report whether the actual page ran and which tasks/states were inspected.

## Handoff, review, and completion

An exploration prototype answers a design question; its code is not production
implementation. After selection, record the final user tasks, relevant normal,
loading, empty, permission, failure, unknown-result, and partial states; mark
non-applicable states with a reason. Include action feedback, return behavior,
keyboard/focus/accessibility, responsive behavior, component/theme reuse, and
remaining validation. Iterate the real prototype when these change its behavior.

Record the concise result in optional `alignmentDoc.productDesign`: route,
evidence, existingComponents, userTasks, states, handoff, and the host prototype
reference when an activity was completed. Separate observed page evidence, AI
review, and human feedback. A specialist review returns concrete findings,
impact, and retest steps; it does not overrule the human's product choices or
claim user testing occurred. Use a separate read-only reviewer when independent
context materially helps; otherwise apply the method inline.

Gate 1 approves the versioned product/design decisions and implementation plan.
An active or unfinished prototype is not ready for approval. Preserve the selected
artifact through plan amendments; changed design requires a new human selection.
