# omp-feat-flow (v0.4.1)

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

Curated methods (`grilling`, `tdd`, `code-review`, `domain-modeling`, `research`, `prototype`, `codebase-design`, `diagnosing-bugs`, `retro`, `simplify`) are bundled privately under `resources/skills/` (never top-level `skills/`), so `omp-feat-flow` **never** pollutes your `/` menu with duplicate `/skill:<name>` commands. On run creation, active methods (plus `~/.omp/agent/skills/<name>` or `~/.claude/skills/<name>` only when explicitly opted in via `methods.allowUserOverrides`) are snapshotted into `<commonDir>/omp-feat-flow/packs/<methodDigest>/`, and existing runs always verify and load their pinned `methodDigest`.

## Commands

| Command | What it does |
|---|---|
| `/feat-flow-start [需求描述 \| Linear ID/URL \| config]` | Accepts any natural-language requirement description or Linear ID/URL (no manual slug needed), searches repo-wide runs & branches first (switches cmux workspace via `cmux workspace select` if already open, or recreates), otherwise provisions a worktree and run (`owner: null`, persisted `initialTask`), or opens user/repo reconfiguration when passed `config`. |
| `/feat-flow-status` | Reports real phase, readiness, wait reason, owner, baseline/HEAD, proof freshness, and build identity. |
| `/feat-flow-approve` | Plan Gate / Knowledge Gate (and legacy mid-checkpoint/amendment recovery): runs calibrated cold-read on Medium/Large docs or knowledge diffs, enforces Linear issue creation/binding when `linear.mode === "required"`, and unlocks implementation. |
| `/feat-flow-sync [abort]` | Rebases the owned worktree onto the latest `prBase` (atomically handing conflicts to AI via `syncConflict` without locking repo writes, or use `abort` for a flow-started rebase). |
| `/feat-flow-finish [reopen \| close]` | Delivery Gate: syncs latest `prBase` (carries forward pre-delivery CR proof on clean identical-diff rebases) -> runs Scheme A architecture-maintenance check -> pushes & opens 1 PR (or when already `delivered`, pushes updates to an `OPEN` PR or cherry-picks follow-up commits onto a fresh branch for a new PR if the prior PR is `MERGED`, always with explicit confirmation). |
| `/feat-flow-update` | Verifies bundled private method integrity, upstream ref (`resources/skills-manifest.json`), and loaded vs installed build identity. |

## Workflow, Gates, & Context Continuity

- **Two Human Gates + Autonomous Execution**:
  - **Align (non-gate)**: Read-only exploration (`scout` allowed in both flat and batch `tasks[]` forms) + `ask` rounds + `knowledge` diff proposals for `GLOSSARY.md` / ADRs, paired with `codebase-design` & `simplify` guidance (reuse existing repo utilities and apply the deletion test before locking new abstractions). Small-tier fixes may submit `plan` (or `boundaries` + `plan`) concisely in one call; Medium/Large converge 5 boundaries then submit inline `plan` + `signals` + `alignmentDoc` (no temp JSON files needed).
  - **Plan Gate (Gate 1)**: Host builds offline `tech-design.html` (showing this run's exact tier `small|medium|large`, scrollable Workflow Map SVG displaying ONLY steps active for this requirement — enabled Security/Performance audits and conditional Architecture Maintenance check when repo/directory candidate docs exist — plus Placement SVG, review badges with trigger reasons, change surface, and decision ledger) and **auto-opens it in the browser once generated** in interactive sessions. Fixed approval packets are validated deterministically by the host; calibrated JSON cold-read runs once on variable model-authored content (`AlignmentReadModel` for Medium/Large, knowledge diff for Knowledge Gate).
  - **Implement `k/N` + Simplify Pass + Pre-Delivery Quality Chain**: Serial TDD slices with `realpath` worktree containment (`scout`, `adversarial-review-*`, `reviewer`, `security-reviewer`, `vision-describer`, and `local://<name>.md` remain available), fail-closed MCP admission, and workflow-guard protection for remote git/gh mutations (`GIT_EDITOR=true git rebase --continue` allowed for conflict continuation; `async`/`notify` background `bash` jobs and `name`/`ready` supervised services like `pnpm dev` are allowed). After each slice goes green and across the full `git diff` before `readyForDelivery`, AI runs a `simplify` pass (Reuse, Quality/Deletion Test, Efficiency); `readyForDelivery` then runs independent Code Review (explicitly auditing Spec, Standards, and Simplify/Anti-Rot + Security/Performance when triggered) with live progress heartbeats and inactivity/max watchdogs **before** opening the Delivery Gate, then advises prompting via `ask` to confirm/skip developer self-testing (`selfTest: "passed" | "skipped"`). During pending Delivery Gate, repo `edit`/`write` stay locked while `bash` remains open.
  - **Context Budget & Zero-Friction Continuity**: Latches `FINALIZING_SLICE` / `WRAP_UP` at `55%` (with an independent hard cutoff at `75%` that atomically creates/marks `contextWrapUp` on `checkpoint`), preserves authority across same-process `/clear`, `compact`, and clean local sessions (`cleanRelease: true`), re-mints durable `pendingGate` tokens across restarts, injects a full **Recovery Brief** via `before_agent_start`, and automatically triggers the continuation turn after `/clear`.
  - **Delivery Gate (Gate 2) & Post-Delivery Freedom**: `/feat-flow-finish` runs Git preflight -> syncs to `prBase` (handing conflicts to AI via `syncConflict` + `finishContinuation` auto-resume, and carrying forward pre-delivery CR proof on clean identical-diff rebases) -> runs Scheme A post-sync architecture maintenance check (zero interruption if no doc updates are warranted; wakes AI with `finishContinuation` if stale docs need updating) -> pushes with pinned expected remote tip, opens 1 PR, and maintains `bug-controller` routing metadata (`Dev Branch:`, `Feature PR:`, and `Integration PRs:` only for real follow-up/integration PRs) on the Linear parent issue right at `finish` (via host GraphQL API, or `feat-flow-post-delivery` Linear MCP guidance followed by `feat_flow_request({ linearAck: { prNumbers } })` once verified, with durable retry queues across follow-up PRs and `v0.4.0` OPEN-PR backfill). Once `phase === "delivered"`, workflow locks retire completely for both the main session and spawned subagents (`bash` such as `gh workflow run`, `edit`/`write`, and all `mcp__*` tools are unrestricted, with no `/feat-flow-finish close` nagging), while remote `git push` / `git remote` / `git config` alias writes / mutating `gh pr` / PR-or-refs-or-GraphQL `gh api` / `gh repo create|delete` / `gh alias` commands prompt explicit confirmation, fail closed if PR state is `UNKNOWN`, and warn to create a crash-safe follow-up branch & new PR if the delivered PR is already `MERGED`. Note: `syncConflict` / `lastRecoveryNotice` / `finishContinuation` / `selfTestConfirmation` / `archMaintenance` / `pendingFollowUp` / `pendingLinearFollowUps` / `metadataVerified` fields in `v0.4.x` are forward-compatible from `v0.2.x`/`v0.3.x`.

## Development

```bash
npm run typecheck
npm test                 # local tests across 23 files
npm run build:runtime    # writes runtime/index.mjs and runtime/release.json
```
