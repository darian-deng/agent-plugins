# omp-feat-flow (v0.15.0)

An oh-my-pi requirement-delivery extension: one owned run per requirement worktree,
with optional Linear integration, conditional product/design alignment, isolated
real-component prototypes before implementation approval, private bundled methods,
offline technical reviews, and resumable GitHub PR delivery.

Full visual guide (User Story, internal architecture, role isolation, and troubleshooting): [`docs/feat-flow-design.html`](./docs/feat-flow-design.html).

## Install

```bash
omp plugin marketplace add darian-deng/agent-plugins   # once
omp plugin install omp-feat-flow                       # user scope
```

Restart the host after installing or updating. (`/reload-plugins` does not replace already-loaded extension code.)

## Where to start a session

Run `/feat-flow-start` from a Git checkout's root or any of its subdirectories.
For example, both `my-app/` and `my-app/apps/web/` work. The run retains the
relative working directory. Orca starts at the worktree root; the continuation
prompt names the verified subdirectory instead of claiming the process changed cwd.
Configuration and run discovery use the shared Git common directory.

- From the main checkout or another ordinary linked worktree, a new requirement
  gets its own branch and worktree. The current branch is not the implementation
  branch, and its uncommitted files are not copied into the new worktree.
- From an existing feat-flow worktree or its subdirectories, start resumes that
  run rather than nesting another requirement inside it. Another live owner
  prevents a second session from acquiring write authority.
  If this session already owns the run, another start is refused as redundant;
  continue the conversation or use `/feat-flow-status`.
- A symlink into a checkout resolves to its real Git location. A nested independent
  repository belongs to that inner repository, not to the enclosing project.
- From an empty/non-Git folder, an unborn checkout, or a project missing its remote
  or project configuration, start enters **AI-led project preparation**. It reports
  the missing local prerequisites and wakes the assistant to discuss the smallest
  setup with you. The preparation handler itself does not initialize Git, create a
  GitHub repository, commit, push, or start implementation. The assistant uses
  ordinary tools under their normal permissions after asking for the required
  consent; preparation is not an operating-system sandbox. A bare repository is not a checkout.
- Preparation is not a local-only run mode. If you decline remote setup, you can
  discuss the requirement, but the formal run stays unstarted. GitHub PR delivery
  and its identity/approval gates remain mandatory.

New runs fetch the configured remote starting branch. The remote must be reachable,
the branch must exist there, and the configured GitHub repository and PR base must
be correct. Use the GitHub identity that can read and push that repository; `gh`
must be authenticated to create PRs. First-time setup needs an interactive session
and usable models. Linear and terminal-host integrations are optional.

During preparation the assistant can submit the standalone
`feat_flow_request({ setup: { projectJson } })` helper. It validates the JSON against
the existing project schema, shows the proposed local configuration for native
confirmation, and saves only that checkout's configuration. Existing runs and
read-only parent contexts cannot use it to replace pinned policy. The assistant
then retries with `feat_flow_request({ start: "the original requirement" })`.
Neither intent bypasses the formal start, worktree, credential, or approval checks.

## Orca host

Orca is optional. Workspace takeover runs only with a real
`ORCA_AGENT_SESSION_ID` or `ORCA_TERMINAL_HANDLE`, or when you explicitly set
`OMP_FEAT_FLOW_WORKSPACE_HOST=orca`. With
`OMP_FEAT_FLOW_WORKSPACE_HOST=none`, the plugin never calls Orca.
The plugin verifies the local runtime, native command/replay capabilities, and
installed OMP before launching. `ORCA_CLI_COMMAND` takes priority; development
sessions use `orca-dev`, and Linux outside an Orca terminal uses `orca-ide`.
An unavailable selected CLI is an error, not permission to try a different host.

New requirements pin the configured remote baseline, then use Orca's native
worktree creation (`--setup skip --no-parent --activate`, without `--agent`).
**Orca chooses the worktree directory**; `git.worktreeRoot` still applies to
plain OMP, not native Orca creation (and is hidden in Orca-native project
onboarding). The plugin verifies the exact Git common directory, branch, and
HEAD, writes the unclaimed run and locator, then launches **OMP** with `--focus`
(and best-effort binds `--linear-issue` when an issue is attached) so Orca
switches focus to the sibling requirement workspace. Your Chat/CLI and model
preferences stay unchanged. Native creation may open an ordinary shell, but
feat-flow never launches its owner agent before state and locator exist. It
does not close the invoking launcher tab automatically, so you can close that
tab once handoff completes.

Selections use the returned local workspace address and identity, checked against
the canonical path and Git identity. They do not follow the visible workspace,
guess names, or silently route to a remote host. New requirements are independent
top-level workspaces; existing runs resume without nesting another worktree.

If needed, the plugin asks before registering the existing main source checkout
in Orca; it never clones it. Native creation needs no external-worktree visibility
change. Attaching an older external checkout can still ask before changing that
repository's visibility preference. Declining leaves existing files intact.

Launch attempts are recorded before starting an agent. Unknown delivery or launch
results require reconciliation rather than another fresh launch. A verified
pre-launch refusal can be retried after checking the exact workspace inventories.
A genuine saved operation ID can replay the same launch from its original
directory and prompt. If replay cannot establish the result, locate the original
session in Orca and run `/feat-flow-start` there to resume the existing run; do not
edit the journal or open another owner. A located session is not a claim that its
task is currently executing. Explicit `/feat-flow-start` can submit one recorded
continuation to the exact saved **done Chat**, never to itself or a working,
blocked, waiting, or ambiguous session. Accepted requests are not proof of
completion. A lost resume acknowledgement stays unknown rather than sending
again; authentic replay also requires the original caller and directory.
Terminal sessions are located, not programmatically woken or typed into.
The state check and send are not atomic: concurrent input can make an accepted
continuation queue behind another turn. The plugin never uses `--now`, interrupts
that turn, or answers its approval prompts.

Creation intents live in `<git-common-dir>/omp-feat-flow/provisioning/`.
After a lost create reply, the plugin can recover only the unique matching
intent marker in a complete local inventory. Missing or ambiguous evidence
requires reconciliation of the named journal and Orca workspace inventory; do
not delete branches, edit state, or launch another owner to bypass it.
Startup never opens a confirmation before Orca is ready.

`/feat-flow-finish close` never deletes an Orca checkout or closes all its terminals.
It can close only a verified recorded non-caller terminal; native Chat and shared
or unverified sessions are retained for Orca's own session management. Failed close
keeps the saved record. Close/release an old owner before resuming in another UI.

From an ordinary session in the target project, `/feat-flow-start` already
creates the requirement's Git worktree and run, then launches OMP through Orca
when host integration is active. You don't need to create another checkout or
agent first. The session's working directory selects the project; writing another
project's name in the requirement does not switch repositories.

Orca native Chat uses OMP's native form protocol; it is not the terminal TUI.
ACP Chat does not render OMP's `setWidget` or status updates. Feat-flow projects
owner phase, pending gates, and slice progress into the **Orca worktree comment
and status**, preserving your notes and custom statuses. Verified issue and PR
URLs are added as references, never guessed or used to alter their remote state.
Metadata failures are visible warnings; they do not undo a successful workflow
transition. Repeated unchanged projections do not issue more CLI calls.
This is not a Chat header/status bar: that requires a separate Orca extension
using its native `statusBarItems` interface, which this OMP plugin does not install.
Use `/feat-flow-status`, chat replies, submission receipts, and native forms for
their respective tasks.
Hosts without form capability fail closed, never treat chat text as approval.

`/feat-flow-start config user` changes machine configuration. Project configuration
and new requirements need a Git checkout. No command argument selects an unrelated
repository path: start the session in the intended checkout.


## First-Time Setup (Interactive, Zero Manual JSON)

1. **User-level onboarding (`~/.omp/agent/omp-feat-flow.json`)**: Choose the author,
   scout, cold-reader, and reviewer models. Linear is an explicit opt-in; a personal
   project does not inherit company collaboration merely because company
   credentials exist on the machine. GitHub uses your existing `gh` authentication.
   Global method overrides are optional.
2. **Project-level onboarding (`<git-common-dir>/omp-feat-flow/project.json`, v2)**:
   Confirm the Git remote, GitHub `owner/repo`, account, PR base, and worktree root.
   The selected account must have access to that repository; an organization name
   is not a login. New repositories default to GitHub-only. Enable Linear
   explicitly as `required` or `optional`; existing configurations retain their
   policy. Bug-controller metadata is a separate opt-in for new configurations.

Reconfigure anytime with `/feat-flow-start config [user|project|all]` (or choose `⚙ 修改个人 / 当前仓库配置...` inside `/feat-flow-start`).

Project policy is pinned into a run. Reconfiguration configures subsequent runs;
it does not silently rewrite an existing run's policy or approval. Omitted Linear
settings in legacy configurations retain their existing required semantics; use an
explicit disabled mode or `linear: null` for GitHub-only configuration.

## GitHub account isolation

Authorize accounts with `gh` on this machine, then confirm the account for each
repository. The plugin verifies the selected login and repository permissions;
it does not use the global active account as an implicit binding. Each run keeps
its own host/login, including across restarts and later project reconfiguration.
An older run without a binding needs explicit confirmation by its owning session
before remote operations. Read-only observers cannot establish that binding.

Plugin-managed Git and GitHub API operations use the same selected identity.
Credentials are retrieved per operation and passed only to child processes.
Tokens are not stored in project/run JSON, placed in command arguments, or shown
in diagnostics. Missing accounts, invalid credentials, denied permissions, and
remote targets that no longer match the configured repository stop the operation;
the plugin does not fall back to another account.

Git network operations use command-scoped HTTPS credentials, including when the
stored remote uses SSH. The remote and SSH configuration stay unchanged, as does
the commit author. Global `gh` account switching is unnecessary. A normal
set-upstream push still records its original named remote for that feature branch.

Local Git commands target their explicit checkout even when OMP starts from a
Git hook. Inherited repository, index, object-store, and inline-config selectors
cannot redirect those commands to the hook's repository. Commit author/editor
settings and normal global/system config selection remain unchanged.

To push intermediate commits for CI, ask the agent to submit
`feat_flow_request({ push: true })`; the host confirms the pinned identity, target,
branch, and HEAD. This pushes only the run's feature branch and does not open a PR.
Use `/feat-flow-finish` for delivery or post-delivery PR updates. Direct remote
mutations through ordinary `bash` are refused instead of being allowed with ambient
credentials. Local post-delivery work remains available.

This is workflow-level credential isolation, not an operating-system sandbox:
arbitrary user-run programs still have normal local permissions. The plugin does
not promise to contain every custom script or daemon.



## Private Bundled Methods (`resources/skills/`)

11 curated methods (`grilling`, `input-maturity`, `tdd`, `code-review`,
`domain-modeling`, `research`, `prototype`, `codebase-design`, `diagnosing-bugs`,
`retro`, `simplify`) are bundled privately under `resources/skills/`, never
top-level `skills/`, so the plugin doesn't register duplicate skill commands.
Each method has explicit upstream vs `bundled/*` provenance verified by
`bun scripts/sync-skills.ts --check`. Methods are content-addressed and pinned
per run. Existing runs keep their original packs; a plugin update doesn't
silently replace their methods.

## Commands

| Command | What it does |
|---|---|
| `/feat-flow-start [需求描述 \| Linear ID/URL \| config]` | Starts AI-led preparation when local prerequisites are missing. Otherwise discovers/resumes a requirement or provisions its worktree and unclaimed run, then attaches OMP through optional Orca integration or reports the plain-terminal continuation. `config` keeps the explicit reconfiguration entry. |
| `/feat-flow-status` | Reports real phase, readiness, wait reason, owner, baseline/HEAD, proof freshness, and build identity. |
| `/feat-flow-approve` | Plan Gate / Knowledge Gate (and legacy mid-checkpoint/amendment recovery): runs deterministic host integrity checks, enforces Linear issue creation/binding when `linear.mode === "required"`, and unlocks implementation (LLM cold-read is advisory only and never blocks explicit human approval). |
| `/feat-flow-sync [abort]` | Rebases the owned worktree onto the latest `prBase` (atomically handing conflicts to AI via `syncConflict` without locking repo writes, or use `abort` for a flow-started rebase). |
| `/feat-flow-finish [reopen \| close]` | Delivery Gate: syncs latest `prBase` (carries forward pre-delivery CR proof on clean identical-diff rebases) -> runs Scheme A architecture-maintenance check -> pushes & opens 1 PR (or when already `delivered`, pushes updates to an `OPEN` PR or cherry-picks follow-up commits onto a fresh branch for a new PR if the prior PR is `MERGED`, always with explicit confirmation). |
| `/feat-flow-update` | Verifies bundled private method integrity, upstream ref (`resources/skills-manifest.json`), and loaded vs installed build identity. |
| `/feat-flow-clear` | Resets model context in place through a fresh session and immediately resumes from the saved checkpoint (Orca Chat: one step, no manual "continue"). Refuses when the run is not owned and ready, has unsettled remote operations, or holds a latched context wrap-up without a saved checkpoint. |

## Product and design alignment

Grilling remains the single alignment host. Existing PRD and approved UI are
reviewed for consequential gaps, not recreated. A screenshot doesn't establish
workflow behavior. Missing product decisions trigger evidence-based discovery;
missing UI triggers interaction exploration. Engineering-only changes skip UI.
Source evidence, human decisions, and assumptions stay distinct.

For uncertain UI, the prototype activity creates a detached, retained worktree
before Gate 1. It uses the repository's real components, theme, and page context,
not a generic wireframe renderer. Ordinary alignment `bash`, `eval`, and repository
writes remain locked. Dependencies must be prepared explicitly; prototype files
are not merged.

You grant execution authorization once for the current prototype activity,
owner, context, and host process. Starting a new activity asks for this native
authorization; an existing activity without it asks on its first `prototype.run`.
It covers **every subsequent arbitrary run command**, not only dependency
installation, builds, previews, or browser actions, without per-command prompts.
Declining executes nothing and saves no authorization.

Authorization ends when the activity completes or is discarded, you clear or
switch context, the owner changes, or the host process exits. `prototype.stop`
only stops the preview and preserves authorization. The preview's 15-minute
lease is not an execution-authorization lifetime.

Gate 1 approves the implementation plan, not this execution permission. Flow's
own push/PR intents, Gate 1, final prototype selection, and snapshot approval
still require their separate native approvals. **Those gates do not isolate or
intercept arbitrary programs' actual side effects.** For example, an authorized
script can push or publish without going through the flow's push/PR gate.

For environment questions, first use
`feat_flow_request({ prototype: { action: "status" } })` and `read` existing
guides instead of repeatedly executing probes. Status works without an existing
prototype, doesn't create one, doesn't invalidate a plan, and doesn't ask for
confirmation or launch commands. It reports the host's in-memory
`process.execPath`, `process.version`, Bun version, platform, and architecture,
plus only the allowed `ORCA_CLI_COMMAND` and `ORCA_DEV_REPO_ROOT` environment
values. These are **host runtime facts**, not the version of the `node`
command found on your PATH. Status also reports `Execution authorization: active`
or `Execution authorization: required` for the current activity and owner/context.

The activity is **not an operating-system sandbox**. Commands inherit your full
local user permissions, network access, environment, and credentials. They can
push, publish, delete files, and write the main worktree; after activity
authorization the host does not prompt for or intercept each command. Review
that full scope before authorizing, use sample data, and disconnect real mutations.
The preview is temporary. Session cleanup stops owned processes; retained files
remain available for inspection instead of being automatically deleted.
Use foreground preview commands. Cleanup tracks POSIX process groups; programs
that daemonize into a new session can escape that tracking. Windows doesn't have
the same process-group/watchdog guarantees. Unknown processes require explicit
reconciliation rather than an automatic kill based on a saved PID.

Inspect the alternatives in the browser. Completion asks you to select one and
confirm the snapshot files, stops the preview, and binds a content-addressed
snapshot to the plan. Gate 1 refuses unfinished activities or invalid references,
including for small changes. Selection survives plan amendments. Prototype code
is design evidence, not tested production code; the handoff records tasks, key
states, interaction/accessibility rules, component reuse, and remaining unknowns.


### Changing an unapproved requirement

Before Gate 1 approval, submit `task` alone to replace the current requirement.
This invalidates any old unapproved candidate and reopens all five boundaries;
old answers aren't silently treated as decisions for the new requirement.
Repeating the same task is refused rather than clearing newly recorded answers.
Task updates aren't an implementation-stage scope-change mechanism.

Boundary submissions merge by category. To reopen a previously decided category,
pass it explicitly in `boundaries.open`; omitted categories retain their answers.
Don't submit a category in both `decided` and `open`. An alignment boundary change
invalidates the old pending candidate and requires a newly aligned plan. Small
plans don't fill unresolved boundaries once alignment answers exist.

`/feat-flow-start reopen` can withdraw a pending, unapproved alignment candidate
and reopen its boundaries while retaining the current task and prototype evidence.
Stop any running prototype command first. If there's no candidate to withdraw,
use explicit `boundaries.open` instead; repeating reopen must not erase fresh
answers. Implementation-stage reopen keeps its existing worktree safety checks.

A plan submission receipt links its HTML and names `/feat-flow-approve`. Until
you approve through that command, implementation remains locked. Discussion,
task changes, and boundary changes aren't approval.

In ACP hosts such as Orca Chat (`supportsEditor === false`), real command failures
and post-approval/post-delivery wakeups dispatch through `pi.sendUserMessage(...)`
before the slash-command handler returns so the ACP turn stays subscribed and
streams the response live to Chat (instead of relying on ACP-dropped custom
notifications or deferred `sendMessage({ triggerTurn: true })` wakes). Terminal
TUI keeps `ui.notify` and scheduled `sendMessage` wakes. Duplicate in-flight
commands and explicit user cancellations do not start an AI turn.
For Medium/Large plans, background LLM cold-read runs asynchronously on submission,
persists its verdict (`PASS`, `FAIL_MISSING`, or `FAIL_BLOAT`) for that candidate,
and surfaces non-PASS findings as advisory context in the alignment stage prompt.
It never hard-blocks explicit human `/feat-flow-approve`; deterministic host checks
(prototype certificates, sealed packet/read-model integrity, Linear requirements,
and owner/candidate binding) remain fail-closed.
Concurrent commands, including automatic delivery, are fenced from startup;
after a failure, you can retry.
Clearing or switching the session during approval invalidates that in-flight
decision; approve again in the current session. Old work cannot approve or record
a cold-read proof against the replacement owner or another candidate.

When `proposalContent` accompanies `plan`, its complete original text is sealed
with the canonical candidate and appears in the read model and HTML appendix.
The bounded summary is navigation, not a replacement for the full proposal.
Editing the body changes its digest; the existing approval authority and gates
remain unchanged.

## Clear and recovery

A context latch belongs to the context identity that triggered it. `/clear`
resets that identity so a stale usage sample cannot immediately relatch it.
Checkpoints retain run-owned snapshots of referenced `local://` materials and
completed agent reports. Artifact reference parsing supports legal OMP `read`
selectors and degrades unrecognized selectors to `UNSAVED` warnings instead of
blocking checkpointing, while path traversal still fails closed. Recovery injects
a progressive brief (L1 recovery brief + on-demand L2 canonical reads) showing
actual sources and warnings; missing or unreadable references are never presented
as saved reports.

In Orca Chat, run `/feat-flow-clear` to reset the model context in place via
`ctx.newSession()` and automatically resume from the saved checkpoint in one
step (prior chat UI bubbles stay visible in the panel while the model context
starts fresh). During implementation in Orca Chat, the host can also dispatch
`/feat-flow-clear` automatically once a checkpoint is saved, bounded by
`MAX_CONSECUTIVE_AUTO_CLEARS_WITHOUT_PROGRESS` (`2`) to prevent no-progress
loops. If you instead use Orca's native `/clear`, send **continue** to start the
next turn and receive the recovery brief. The terminal TUI retains automatic
continuation for both `/clear` and `/feat-flow-clear`. If an older latch has an
unknown source and blocks recovery, first exit the Chat holding the run lock,
then start terminal OMP in the same worktree and run `/clear`; do not start a
second owner.

## Workflow, Gates, & Context Continuity

- **Two Human Gates + Autonomous Execution**:
  - **Align (non-gate)**: Read-only exploration (`scout` allowed in both flat and batch `tasks[]` forms) + `ask` rounds + `knowledge` diff proposals for `GLOSSARY.md` / ADRs, paired with `codebase-design` & `simplify` guidance (reuse existing repo utilities and apply the deletion test before locking new abstractions). Small-tier fixes may submit `plan` (or `boundaries` + `plan`) concisely in one call (default boundaries synthesized when omitted, skipping cold-read); Medium/Large converge 5 boundaries then submit inline `plan` + `signals` + `alignmentDoc` (no temp JSON files needed).
  - **Plan Gate (Gate 1)**: Host builds offline `tech-design.html` (showing this run's exact tier `small|medium|large`, scrollable Workflow Map SVG displaying ONLY steps active for this requirement — universal Security & Compliance, conditional Performance audit, and conditional Architecture Maintenance check when repo/directory candidate docs exist — plus Placement SVG, review badges with trigger reasons, change surface, and decision ledger) and **auto-opens it in the browser once generated** in interactive sessions. Approval enforces deterministic host integrity checks (packet, sealed read-model, prototype certificates, Linear binding) and preflights cross-family reviewer isolation (verified again at delivery); background JSON cold-read runs on Medium/Large plans as a persisted, non-blocking advisory check.
  - **Implement `k/N`, Host Containment, & Deferred Deviations**: Serial TDD slices with `realpath` worktree containment covering `write`, `edit` (`@@:open` scripts), `ast_edit`, and `lsp` `rename`/`rename_file` (`lsp` `code_actions` with `apply: true` fails closed while bound); read-only subagents (`scout`, `adversarial-review-*`, `reviewer`, `security-reviewer`, `vision-describer`) and `local://<name>.md` remain available. Non-readonly `mcp__*` tools and `bash` `mcp__*` / namespaced `mcp-<server>` calls require one-shot interactive confirmation during implementation and the delivery gate; remote git/gh mutations remain workflow-guarded (`GIT_EDITOR=true git rebase --continue`, `async`/`notify` background `bash` jobs, and `name`/`ready` supervised services like `pnpm dev` are allowed). Normal mid-implementation boundary/plan adjustments record silently into `state.deviations` without interrupting the developer (only newly introduced irreversible risk surfaces trigger immediate confirmation, excluding `non-goals`).
  - **Pre-Delivery Two-Layer Quality Chain**: After each slice goes green and across the full `git diff` before `readyForDelivery`, AI runs a `simplify` pass (Reuse, Quality/Deletion Test, Efficiency). `readyForDelivery` then runs **Layer 1** deterministic secret/sink scanning before spawning any LLM, followed by **Layer 2** parallel cross-family audits (re-verifying cross-family isolation): **Independent CR** (receiving the canonical alignment doc pointer, all standards docs, and cross-checking all recorded/unreported deviations), **Security & Compliance** (+ **Performance** whenever declared OR diff-derived `hot-path`/`memory-sensitive`), and **Test Sufficiency** (cross-checking host-observed check receipts) with live heartbeats **before** opening the Delivery Gate, then prompts to confirm/skip developer self-testing (`selfTest: "passed" | "skipped"`). During pending Delivery Gate, repo `edit`/`write` stay locked while `bash` remains open.
  - **Context budget and continuity**: Latches `FINALIZING_SLICE` / `WRAP_UP` at `55%` (with an independent hard cutoff at `68%` that atomically creates/marks `contextWrapUp` on `checkpoint`), preserves authority across same-process `/clear`, `/feat-flow-clear`, `compact`, and clean local sessions (`cleanRelease: true`), re-mints durable `pendingGate` tokens across restarts, and injects a progressive **Recovery Brief** (L1 brief + on-demand L2 canonical reads) via `before_agent_start`. In Orca Chat, `/feat-flow-clear` resets model context in place and resumes automatically, with bounded automatic dispatch during implementation (`MAX_CONSECUTIVE_AUTO_CLEARS_WITHOUT_PROGRESS`); native `/clear` still requires sending **continue**.
  - **Delivery Gate (Gate 2) & post-delivery freedom**: Before PR creation, `/feat-flow-finish` presents any recorded or CR-surfaced deviations for per-item accept/rework confirmation, syncs the configured base, checks review and architecture evidence, pushes the feature branch, and opens or updates its PR. GitHub-only runs need no Linear backwrite. Enabled Linear integrations maintain their configured state/comments; bug-controller routing metadata follows its separate policy. Missing optional backwrites remain visible for retry rather than being reported as completed.

## Development

```bash
npm run typecheck
npm test                 # isolated local cases; scrubs inherited host/Git environment
npm run build:runtime    # writes runtime/index.mjs and runtime/release.json
```

Use `npm test` for local cases, including from Git hooks. Its launcher starts a
new Bun process with an explicitly cleaned environment. A preload alone cannot
clean the startup environment inherited by `Bun.spawn` calls without `env`.
`npm test -- --test-name-pattern '<pattern>'` forwards filters to the same runner.
`test:live` is a separate, explicitly authorized real-system entry point.
