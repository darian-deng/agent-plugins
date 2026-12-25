---
paths: "plugins/omp-feat-flow/**"
when: "When modifying omp-feat-flow runtime code, bundled skills, tests, or release artifacts"
---

# omp-feat-flow Invariants

## Source of Truth & Local Verification

- Read and edit `src/` and `resources/`; never reason from `runtime/index.mjs` or installed plugin caches, which can lag behind source.
- Run local verification inside `plugins/omp-feat-flow/` using the package scripts (not raw `bun test`, which skips the `unit-environment.ts` preload and inherited Git-hook env scrubbing):

```bash
npm run typecheck
bun scripts/sync-skills.ts --check
npm test
npm run build:runtime
```

- Rebuild `runtime/index.mjs` and `runtime/release.json` locally via `npm run build:runtime` before committing — CI only verifies parity and never commits build artifacts.

## Control-Plane vs Method-Layer Boundary

- Add code to `src/` ONLY for guarantees that prompt-only skills cannot enforce: deterministic tool containment, cryptographic candidate/approval/prototype binding, per-run GitHub credential isolation, freshness-bound proofs, context-continuity handoff, or crash-safe external side-effect reconciliation.
- Keep engineering judgment, prose heuristics, and soft review advice in `resources/skills/` or `src/steering.ts` — do not add new natural-language regex scanners, CLI-wrapper flag whitelists, telemetry counters, or `project.json` schema fields for non-blocking rules.
- Default to subtraction before adding new guards or state branches (`RunKernel.apply` and `src/index.ts` are already large).

## Host-Contract Coupling (OMP & Orca)

- `omp-feat-flow` depends on OMP tool contracts (`edit` `@@:open` scripts, `ast_edit`, `lsp`, `bash` `mcp__*` and namespaced `mcp-<server>` commands, `read` selectors) and Orca CLI receipt semantics. Compare `package.json`'s `@oh-my-pi/pi-coding-agent` pin against the active `omp --version` whenever admission or checkpoint behavior drifts.
- Encode every OMP/Orca contract fix as a deterministic regression in `tests/local/host-contract-drift.test.ts` rather than relying on prose reminders.
- Do not maintain brittle subcommand name tables for namespaced `mcp-<server>` CLI wrappers; treat unrecognized subcommands fail-closed as mutating.

## Bundled MethodPack Ownership

- Keep private methods under `resources/skills/` (never top-level `skills/`, which registers duplicate slash commands).
- Keep `scripts/sync-skills.ts` upstream labels honest: use `bundled/<name>` for local or host-adapted methods and `skills/...` only for genuine `mattpocock/skills` upstream pins; regenerate `resources/skills-manifest.json` with `bun scripts/sync-skills.ts` after any skill edit.
- Keep every bundled skill compatible with host locks (for example, alignment blocks repo writes, so scratch reports must target `local://<name>.md`).

## Persisted State Compatibility

- Preserve read-time Zod schema tolerance for legacy persisted runs (`checkpoint-review`, `amendment-approval`, `migrateV1ToV2`, `cancelAmendment`); do not delete legacy enum values or silently normalize unresolved legacy gates to `null` on load.
