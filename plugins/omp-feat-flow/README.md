# omp-feat-flow (v0.3.2)

An oh-my-pi requirement-delivery extension: one owned run per requirement worktree, with two-tier onboarding, private bundled methods (`MethodPack`), adaptive small/medium/large workflows, offline `tech-design.html` alignment reviews, calibrated cold reads, optional independent Security/Performance audits, context-budget handoff, and resumable PR + Linear delivery.

Full visual guide (User Story, internal architecture, role isolation, and troubleshooting): [`docs/feat-flow-design.html`](./docs/feat-flow-design.html).

## Install

```bash
omp plugin marketplace add darian-deng/agent-plugins   # once
omp plugin install omp-feat-flow                       # user scope
```

Restart the host after installing or updating. (`/reload-plugins` does not replace already-loaded extension code.)

## First-Time Setup (Interactive, Zero Manual JSON)

1. **User-level onboarding (`~/.omp/agent/omp-feat-flow.json`)**: On your first `/feat-flow-start`, `omp-feat-flow` opens an interactive `ui.formDialog` (with sequential fallback) to configure models & thinking effort for isolated roles (`scout`, `coldReader`, `reviewer`, plus optional `author` default), Linear API key (`LINEAR_API_KEY` or macOS Keychain `omp-linear-api-key`), explicit opt-in for global skill overrides, and `gh` / `cmux` preferences. Interrupted onboarding resumes cleanly at the next unfinished step, and missing/unauthenticated role models are caught via drift detection.
2. **Project-level onboarding (`<git-common-dir>/omp-feat-flow/project.json`, v2)**: On the first `/feat-flow-start` in a Git repository, `omp-feat-flow` opens a single `ui.formDialog` pre-populated with inferred `remote`, `owner/repo`, local `prBase` candidates, `worktreeRoot` (relative to main checkout root), `knowledge.entryPaths`, and Linear team/reviewState (`mode: "required" | "optional" | "disabled"`). No manual SHA-256 `digest` is stored on disk; legacy v1 configs auto-migrate in memory.

Reconfigure anytime with `/feat-flow-start config [user|project|all]` (or choose `⚙ 修改个人 / 当前仓库配置...` inside `/feat-flow-start`).

## Private Bundled Methods (`resources/skills/`)

Curated methods (`grilling`, `tdd`, `code-review`, `domain-modeling`, `research`, `prototype`, `codebase-design`, `diagnosing-bugs`, `retro`) are bundled privately under `resources/skills/` (never top-level `skills/`), so `omp-feat-flow` **never** pollutes your `/` menu with duplicate `/skill:<name>` commands. On run creation, active methods (plus `~/.omp/agent/skills/<name>` or `~/.claude/skills/<name>` only when explicitly opted in via `methods.allowUserOverrides`) are snapshotted into `<commonDir>/omp-feat-flow/packs/<methodDigest>/`, and existing runs always verify and load their pinned `methodDigest`.

## Commands

| Command | What it does |
|---|---|
| `/feat-flow-start [需求描述 \| Linear ID/URL \| config]` | Accepts any natural-language requirement description or Linear ID/URL (no manual slug needed), searches repo-wide runs & branches first (switches cmux workspace via `cmux workspace select` if already open, or recreates), otherwise provisions a worktree and run (`owner: null`, persisted `initialTask`), or opens user/repo reconfiguration when passed `config`. |
| `/feat-flow-status` | Reports real phase, readiness, wait reason, owner, baseline/HEAD, proof freshness, and build identity. |
| `/feat-flow-approve` | Plan Gate / Knowledge Gate (and legacy mid-checkpoint/amendment recovery): runs calibrated cold-read on Medium/Large docs or knowledge diffs, enforces Linear issue creation/binding when `linear.mode === "required"`, and unlocks implementation. |
| `/feat-flow-sync [abort]` | Rebases the owned worktree onto the latest `prBase` (atomically handing conflicts to AI via `syncConflict` without locking repo writes, or use `abort` for a flow-started rebase). |
| `/feat-flow-finish [reopen \| close]` | Delivery Gate: runs Git preflight -> syncs to `prBase` (handing conflicts to AI if needed) -> runs independent Code Review (+ Security/Performance audit when triggered) with full approved contracts and post-review HEAD/clean-tree verification -> pushes with pinned expected remote tip, opens 1 PR, and updates Linear (`reopen` unlocks a pending delivery gate back to implementation before PR creation; `close` closes an owned cmux workspace). |
| `/feat-flow-update` | Verifies bundled private method integrity, upstream ref (`resources/skills-manifest.json`), and loaded vs installed build identity. |

## Workflow, Gates, & Context Continuity

- **Two Human Gates + Autonomous Execution**:
  - **Align (non-gate)**: Read-only exploration (`scout` allowed in both flat and batch `tasks[]` forms) + `ask` rounds + `knowledge` diff proposals for `GLOSSARY.md` / ADRs. Small-tier fixes may submit `plan` (or `boundaries` + `plan`) concisely in one call; Medium/Large converge 5 boundaries then submit inline `plan` + `signals` + `alignmentDoc` (no temp JSON files needed).
  - **Plan Gate (Gate 1)**: Host builds offline `tech-design.html` (showing this run's exact tier `small|medium|large`, scrollable Workflow Map & Placement SVGs, Security/Performance review flags + triggers, change surface, and decision ledger) and **auto-opens it in the browser once generated** in interactive sessions. Fixed approval packets are validated deterministically by the host; calibrated JSON cold-read runs once on variable model-authored content (`AlignmentReadModel` for Medium/Large, knowledge diff for Knowledge Gate).
  - **Implement `k/N` (autonomous execution + pre-PR architecture maintenance)**: Serial TDD slices with `realpath` worktree containment (`scout`, `adversarial-review-*`, `reviewer`, `security-reviewer`, `vision-describer`, and `local://<name>.md` remain available), fail-closed MCP admission (read-only MCPs + bound-issue `mcp__linear_save_comment` in implementation, including strictly verified read-only MCP-via-`bash` pipelines in alignment/pending gates/delivered), and workflow-guard protection for remote git/gh mutations (`GIT_EDITOR=true git rebase --continue` allowed for conflict continuation; `async`/`notify` background `bash` jobs and `name`/`ready` supervised services like `pnpm dev` are allowed in implementation, with `AsyncJobSnapshot`-tracked `async`/`auto-background` jobs reconciled at `/feat-flow-sync` / `/feat-flow-finish` entry, while supervised services run in OMP's separate service registry and remain subject to dirty-tree and current-`HEAD` CR checks on `finish`). Marking a slice `done` verifies a clean worktree and optional commit ancestry (supporting consolidated multi-slice commits without regex test-command guessing). During pending Delivery Gate, repo `edit`/`write` stay locked while `bash` (dev servers, diagnostics, logs) remains open (`finish` enforces a clean tree and fresh CR on current `HEAD`).
  - **Context Budget & Zero-Friction Continuity**: Latches `FINALIZING_SLICE` / `WRAP_UP` at `55%` (with an independent hard cutoff at `75%` that atomically creates/marks `contextWrapUp` on `checkpoint`), preserves authority across same-process `/clear`, `compact`, and clean local sessions (`cleanRelease: true`), re-mints durable `pendingGate` tokens across restarts, injects a full **Recovery Brief** via `before_agent_start`, and automatically triggers the continuation turn after `/clear`.
  - **Delivery Gate (Gate 2), Rebase Conflict Handoff & Clean Closeout**: Rebase conflicts settle locally into `syncConflict` (keeping `readiness: "ready"`, clearing any pending `delivery` gate, and auto-waking AI with untrusted conflict context) rather than deadlocking under `operation-result-unknown`. Independent CR runs emit live turn/tool/elapsed progress heartbeats (`setProgress` + 60s notifications) and enforce inactivity/max runtime watchdogs. Once a developer initiates `/feat-flow-finish`, recoverable interruptions (`sync-conflict`, `review-rejected`, `auto-deliver-reopened`) arm `finishContinuation` (`remainingAutoRetries: 3`), so `agent_end` automatically resumes delivery after AI fixes and re-submits `readyForDelivery` (cleared on `/feat-flow-finish reopen`, boundary amendments, or delivery completion). Only truly external side effects (`github-pr`, `linear-issue`) use the `unknown` reconciliation ledger (`push` -> `pr` -> `linearState` -> `linearComment` with durably pinned `expectedRemoteTip`); `/feat-flow-finish close` cleanly persists state and closes an owned cmux workspace. Note: `syncConflict` / `lastRecoveryNotice` / `finishContinuation` state fields in `v0.3.x` are one-way forward-compatible from `v0.2.x`.

## Development

```bash
npm run typecheck
npm test                 # local tests across 23 files
npm run build:runtime    # writes runtime/index.mjs and runtime/release.json
```
