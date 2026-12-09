---
name: simplify
description: Prevent architecture rot, over-engineering, and missed reuse from design through implementation. Apply before locking a plan and over git diff before delivery review.
---

# Simplify (Reuse · Quality · Efficiency)

Keep changes minimal, cohesive, and grounded in existing repository abstractions. Every added layer must earn its keep under the **Deletion Test** (see `codebase-design`).

## 1. Reuse Before Writing

- Before introducing any new helper, utility, type, or adapter, search the codebase (`grep` / `glob` / `lsp`) for an existing implementation or convention.
- Prefer extending or parameterizing an existing module at its seam rather than adding a parallel utility or second convention.
- Notice duplicated logic across hunks or callers; extract one shared helper only when multiple real callers share the same invariant.

## 2. Simplicity & Anti-Architecture-Rot

- **Deletion Test**: imagine deleting each new wrapper, intermediate interface, or helper. If complexity vanishes rather than spreading across callers, delete it and inline.
- **No speculative generality**: reject single-adapter ports, unused hooks/flags/fallbacks, or pass-through `Middle Man` wrappers created for hypothetical future callers.
- **Keep modules deep**: small caller interface, real behavior hidden inside. Do not expose internal seams solely for tests.
- **Preserve scope**: do not restyle, refactor, or wrap unrelated code outside the approved change surface.

## 3. Efficiency & Clean Diff

- Avoid redundant allocations, copies, repeated disk/network/git scans, or serialized independent I/O where batching works cleanly.
- Remove dead variables, stale imports, unused parameters, and leftover temporary scaffolding before committing.
- Re-run targeted verification on the simplified `HEAD` so simplicity never regresses correctness.
