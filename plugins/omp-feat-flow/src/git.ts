import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { buildGitLocalEnv, runGitCommand, type GithubIdentity } from "./github-auth";
const execute = promisify(execFile);

export interface PrepareInput {
  repo: string;
  remote: string;
  startRef: string;
  prBase: string;
  runId: string;
  branch: string;
  worktree: string;
  githubIdentity?: GithubIdentity | null;
  githubRepository?: string | null;
  githubHost?: string | null;
}

export interface PreparedWorktree {
  runId: string;
  repo: string;
  repoIdentity: string;
  commonDir: string;
  worktree: string;
  worktreeGitDir: string;
  branch: string;
  remote: string;
  prBase: string;
  startSha: string;
  currentIntegrationSha: string;
  privateStartRef: string;
}

async function git(
  cwd: string,
  args: string[],
  options?: { identity?: GithubIdentity | null; repository?: string | null; host?: string | null; remote?: string },
): Promise<string> {
  const res = await runGitCommand(cwd, args, {
    ...(options?.identity !== undefined ? { identity: options.identity } : {}),
    ...(options?.repository ? { repository: options.repository } : {}),
    ...(options?.host ? { host: options.host } : {}),
    ...(options?.remote ? { remote: options.remote } : {}),
  });
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `git ${args[0] ?? ""} failed (exit ${res.code})`);
  }
  return res.stdout.endsWith("\n") ? res.stdout.slice(0, -1) : res.stdout;
}

export async function gitNoLock(cwd: string, args: string[], timeoutMs = 5000): Promise<string> {
  const { stdout } = await execute("git", [
    "--no-optional-locks",
    "-c", "core.fsmonitor=false",
    "-c", "diff.external=",
    ...args,
  ], {
    cwd,
    env: { ...buildGitLocalEnv(), GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
}

export type AncestryProbe = "yes" | "no" | "probe-error";

export async function probeAncestry(worktree: string, ancestorSha: string, descendantRef = "HEAD", timeoutMs = 5000): Promise<AncestryProbe> {
  if (!/^[a-f0-9]{7,64}$/i.test(ancestorSha.trim())) return "probe-error";
  try {
    const proc = Bun.spawn([
      "git",
      "-C", worktree,
      "--no-optional-locks",
      "-c", "core.fsmonitor=false",
      "-c", "diff.external=",
      "merge-base",
      "--is-ancestor",
      ancestorSha.trim(),
      descendantRef,
    ], {
      stdout: "ignore",
      stderr: "ignore",
      env: { ...buildGitLocalEnv(), GIT_OPTIONAL_LOCKS: "0" },
    });
    const code = await Promise.race([
      proc.exited,
      new Promise<number>(resolveTimeout => {
        setTimeout(() => {
          try { proc.kill(); } catch { /* ignore */ }
          resolveTimeout(-1);
        }, timeoutMs);
      }),
    ]);
    if (code === 0) return "yes";
    if (code === 1) return "no";
    return "probe-error";
  } catch {
    return "probe-error";
  }
}

export function boundConflictedFiles(files: readonly string[]): string[] {
  const bounded = files.slice(0, 200).map(p => (p.length > 512 ? `${p.slice(0, 495)}…` : p));
  if (files.length > 200) {
    bounded.push(`(+${files.length - 200} more conflicted files; run git status)`);
  }
  return bounded;
}

export function boundSchemaText(text: string, max = 4000): string {
  if (text.length <= max) return text;
  const suffix = "… [truncated]";
  return `${text.slice(0, Math.max(0, max - suffix.length))}${suffix}`;
}

export interface ConflictGitSnapshot {
  probeOk: boolean;
  branch: string | null;
  detachedHead: boolean;
  head: string | null;
  rebaseMerge: boolean;
  rebaseApply: boolean;
  rebaseActive: boolean;
  rebaseHeadName: string | null;
  rebaseOnto: string | null;
  rebaseOrigHead: string | null;
  rebaseAttemptToken: string | null;
  unmergedFiles: string[];
  porcelain: string;
  dirty: boolean;
}

function readTrimmedFile(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export async function readConflictGitSnapshot(worktree: string, worktreeGitDir: string, timeoutMs = 5000): Promise<ConflictGitSnapshot> {
  const rebaseMerge = existsSync(join(worktreeGitDir, "rebase-merge"));
  const rebaseApply = existsSync(join(worktreeGitDir, "rebase-apply"));
  const rebaseActive = rebaseMerge || rebaseApply;
  const activeDir = rebaseMerge ? join(worktreeGitDir, "rebase-merge") : rebaseApply ? join(worktreeGitDir, "rebase-apply") : null;
  const rebaseHeadName = activeDir ? readTrimmedFile(join(activeDir, "head-name")) : null;
  const rebaseOnto = activeDir ? readTrimmedFile(join(activeDir, "onto")) : null;
  const rebaseOrigHead = activeDir ? readTrimmedFile(join(activeDir, "orig-head")) : null;
  const rebaseAttemptToken = activeDir ? readTrimmedFile(join(activeDir, ".feat-flow-attempt")) : null;

  let branchOk = false;
  let currentBranch = "";
  try {
    currentBranch = (await gitNoLock(worktree, ["branch", "--show-current"], timeoutMs)).trim();
    branchOk = true;
  } catch { /* probe failed */ }

  let head: string | null = null;
  try {
    const h = (await gitNoLock(worktree, ["rev-parse", "HEAD"], timeoutMs)).trim();
    if (/^[a-f0-9]{40,64}$/i.test(h)) head = h.toLowerCase();
  } catch { /* probe failed */ }

  let unmergedOk = false;
  let unmergedFiles: string[] = [];
  try {
    const raw = await gitNoLock(worktree, ["diff", "--name-only", "--diff-filter=U"], timeoutMs);
    unmergedFiles = boundConflictedFiles(raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean));
    unmergedOk = true;
  } catch { /* probe failed */ }

  let porcelainOk = false;
  let porcelain = "";
  try {
    porcelain = await gitNoLock(worktree, ["status", "--porcelain=v1", "-uall"], timeoutMs);
    porcelainOk = true;
  } catch { /* probe failed */ }

  const branch = rebaseActive
    ? (rebaseHeadName?.startsWith("refs/heads/") ? rebaseHeadName.slice("refs/heads/".length) : null)
    : (currentBranch || null);
  const detachedHead = !rebaseActive && branchOk && currentBranch === "";
  return {
    probeOk: branchOk && head !== null && unmergedOk && porcelainOk,
    branch,
    detachedHead,
    head,
    rebaseMerge,
    rebaseApply,
    rebaseActive,
    rebaseHeadName,
    rebaseOnto: rebaseOnto ? rebaseOnto.toLowerCase() : null,
    rebaseOrigHead: rebaseOrigHead ? rebaseOrigHead.toLowerCase() : null,
    rebaseAttemptToken,
    unmergedFiles,
    porcelain,
    dirty: porcelain.trim().length > 0,
  };
}

export type PinnedRunStart = Omit<PreparedWorktree, "worktree" | "worktreeGitDir">;

// Recovery is only for an already persisted native provisioning intent; never move its pinned base.
export async function pinRunStart(input: Omit<PrepareInput, "worktree">, recover = false): Promise<PinnedRunStart> {
  const repo = await realpath(await git(input.repo, ["rev-parse", "--show-toplevel"]));
  const commonDir = await realpath(await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const privateStartRef = `refs/omp-feat-flow/start/${input.runId}`;
  const start = input.startRef.startsWith(`refs/remotes/${input.remote}/`)
    ? input.startRef.slice(`refs/remotes/${input.remote}/`.length)
    : input.startRef.startsWith(`${input.remote}/`)
      ? input.startRef.slice(input.remote.length + 1)
      : input.startRef;
  const sourceRef = start.startsWith("refs/heads/") ? start : `refs/heads/${start}`;
  await git(repo, ["check-ref-format", "--branch", input.branch]);
  await git(repo, ["check-ref-format", sourceRef]);
  await git(repo, ["check-ref-format", privateStartRef]);
  const refs = (await git(repo, ["for-each-ref", "--format=%(refname)", privateStartRef, `refs/heads/${input.branch}`])).split(/\r?\n/).filter(Boolean);
  if (!recover && refs.length) throw new Error("This run or branch already exists; reconcile it instead of preparing again.");
  if (!refs.includes(privateStartRef)) {
    if (refs.length) throw new Error("Native branch exists without its pinned start; reconcile instead of refetching.");
    try {
      await git(repo, ["fetch", "--no-tags", "--no-write-fetch-head", "--", input.remote, `${sourceRef}:${privateStartRef}`], {
        ...(input.githubIdentity !== undefined ? { identity: input.githubIdentity } : {}),
        ...(input.githubRepository !== undefined ? { repository: input.githubRepository } : {}),
        ...(input.githubHost !== undefined ? { host: input.githubHost } : {}),
        remote: input.remote,
      });
    } catch (error) {
      if (!recover) await git(repo, ["update-ref", "-d", privateStartRef]).catch(() => {});
      throw error;
    }
  }
  const startSha = await git(repo, ["rev-parse", "--verify", `${privateStartRef}^{commit}`]);
  return { runId: input.runId, repo, repoIdentity: commonDir, commonDir, branch: input.branch,
    remote: input.remote, prBase: input.prBase, startSha, currentIntegrationSha: startSha, privateStartRef };
}

export async function prepare(input: PrepareInput): Promise<PreparedWorktree> {
  const source = await realpath(await git(input.repo, ["rev-parse", "--show-toplevel"]));
  const worktree = resolve(source, input.worktree);
  const existing = await lstat(worktree).catch((error: unknown) => {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  if (existing) throw new Error("The requested worktree path already exists and is not adopted.");
  const pinned = await pinRunStart(input);
  const { repo, privateStartRef, startSha } = pinned;
  let createdWorktree = false;
  try {
    await git(repo, ["worktree", "add", "-b", input.branch, "--", worktree, startSha]);
    createdWorktree = true;
    const worktreeGitDir = await realpath(await git(worktree, ["rev-parse", "--absolute-git-dir"]));
    return { ...pinned, worktree: await realpath(worktree), worktreeGitDir };
  } catch (error) {
    if (createdWorktree) {
      await git(repo, ["worktree", "remove", "--force", worktree]).catch(() => {});
      await rm(worktree, { recursive: true, force: true }).catch(() => {});
      await git(repo, ["worktree", "prune"]).catch(() => {});
    }
    await git(repo, ["branch", "-D", input.branch]).catch(() => {});
    await git(repo, ["update-ref", "-d", privateStartRef]).catch(() => {});
    throw error;
  }
}

export interface RepositoryLocation {
  repo: string;
  repoIdentity: string;
  commonDir: string;
  worktreeGitDir: string;
  branch: string | null;
}

export async function inspectRepository(cwd: string): Promise<RepositoryLocation> {
  const repo = await realpath(await git(cwd, ["rev-parse", "--show-toplevel"]));
  const commonDir = await realpath(await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const worktreeGitDir = await realpath(await git(repo, ["rev-parse", "--absolute-git-dir"]));
  let branch = await git(repo, ["branch", "--show-current"]);
  if (!branch) {
    for (const dir of ["rebase-merge", "rebase-apply"]) {
      const headNamePath = join(worktreeGitDir, dir, "head-name");
      if (existsSync(headNamePath)) {
        const raw = readFileSync(headNamePath, "utf8").trim();
        if (raw.startsWith("refs/heads/")) {
          branch = raw.slice("refs/heads/".length);
          break;
        }
      }
    }
  }
  return { repo, repoIdentity: commonDir, commonDir, worktreeGitDir, branch: branch || null };
}

export interface SyncInput {
  repo: PreparedWorktree;
  /** Operation id recorded by the controller before any mutation. */
  operationId: string;
  /** Persists the exact fetched targetBase & preSyncHead before mutating the worktree. */
  onResolvedTarget?: (info: { preSyncHead: string; targetBase: string }) => Promise<void>;
  githubIdentity?: GithubIdentity | null;
  githubRepository?: string | null;
  githubHost?: string | null;
}

export type SyncOutcome = "synced" | "unchanged" | "conflict" | "foreign-dirt" | "unknown";

export interface SyncResult {
  outcome: SyncOutcome;
  /** The run's immutable origin SHA, never replaced by a sync. */
  startSha: string;
  previousIntegrationSha: string;
  /** Only a real, observed post-sync commit is reported; an unknown outcome carries the previous one. */
  newIntegrationSha: string;
  baseRef: string;
  detail: string;
  targetBase?: string;
  preSyncHead?: string;
  conflictedFiles?: string[];
  attemptToken?: string | null;
}

/**
 * Advance the review base from the configured remote/base without touching origin history, the run's
 * start SHA, or foreign working-tree changes. The new base is reported only when Git actually moved.
 */
export async function sync(input: SyncInput): Promise<SyncResult> {
  const { repo } = input;
  const baseRef = `refs/feat-flow/${repo.runId}/base`;
  const result: SyncResult = { outcome: "unknown", startSha: repo.startSha,
    previousIntegrationSha: repo.currentIntegrationSha, newIntegrationSha: repo.currentIntegrationSha, baseRef, detail: "" };
  try {
    await git(repo.repo, ["fetch", "--no-tags", repo.remote, `+refs/heads/${repo.prBase}:${baseRef}`], {
      ...(input.githubIdentity !== undefined ? { identity: input.githubIdentity } : {}),
      ...(input.githubRepository !== undefined ? { repository: input.githubRepository } : {}),
      ...(input.githubHost !== undefined ? { host: input.githubHost } : {}),
      remote: repo.remote,
    });
  } catch (error) {
    return { ...result, detail: `fetch failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const base = (await gitNoLock(repo.repo, ["rev-parse", `${baseRef}^{commit}`]).catch(() => "")).trim().toLowerCase();
  if (!base) return { ...result, detail: "the fetched base ref is unreadable" };
  const preSyncHead = (await gitNoLock(repo.worktree, ["rev-parse", "HEAD"]).catch(() => "")).trim().toLowerCase();
  if (!preSyncHead) return { ...result, targetBase: base, detail: "the current worktree HEAD is unreadable" };

  const dirty = await gitNoLock(repo.worktree, ["status", "--porcelain=v1", "-uall"]);
  if (dirty.trim()) return { ...result, targetBase: base, preSyncHead, outcome: "foreign-dirt", detail: "the worktree has changes this sync does not own" };

  if (base === repo.currentIntegrationSha) {
    const alreadyContains = (await probeAncestry(repo.worktree, base, "HEAD")) === "yes";
    if (alreadyContains) {
      return { ...result, targetBase: base, preSyncHead, outcome: "unchanged", detail: "the review base already matches" };
    }
  }

  if (input.onResolvedTarget) {
    await input.onResolvedTarget({ preSyncHead, targetBase: base });
  }

  try {
    await git(repo.worktree, ["rebase", base]);
  } catch (error) {
    const rebaseMerge = existsSync(join(repo.worktreeGitDir, "rebase-merge"));
    const rebaseApply = existsSync(join(repo.worktreeGitDir, "rebase-apply"));
    const unmergedRaw = await gitNoLock(repo.worktree, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "");
    const conflictedFiles = boundConflictedFiles(unmergedRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean));
    if (!rebaseMerge && !rebaseApply && conflictedFiles.length === 0) {
      return {
        ...result,
        targetBase: base,
        preSyncHead,
        outcome: "unknown",
        detail: boundSchemaText(`rebase failed without active rebase state: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`, 4000),
      };
    }
    let attemptToken: string | null = null;
    if (rebaseMerge || rebaseApply) {
      const dir = join(repo.worktreeGitDir, rebaseMerge ? "rebase-merge" : "rebase-apply");
      try {
        const token = randomUUID();
        writeFileSync(join(dir, ".feat-flow-attempt"), token + "\n", "utf8");
        attemptToken = token;
      } catch {
        attemptToken = null;
      }
    }
    return {
      ...result,
      outcome: "conflict",
      targetBase: base,
      preSyncHead,
      conflictedFiles,
      attemptToken,
      detail: boundSchemaText(`rebase stopped (${rebaseMerge || rebaseApply ? "rebase in progress" : "unmerged files"}); unmerged: ${conflictedFiles.join(", ") || "none"}. ${error instanceof Error ? error.message.slice(0, 200) : ""}`, 4000),
    };
  }
  const head = await gitNoLock(repo.worktree, ["rev-parse", "HEAD"]);
  // Rebase rewrote the feature commits onto the base; HEAD's parent chain must now contain it.
  const contains = (await probeAncestry(repo.worktree, base, "HEAD")) === "yes";
  if (!contains) return { ...result, targetBase: base, preSyncHead, outcome: "unknown", detail: "the rebase did not place the feature on the new base" };
  return { ...result, outcome: "synced", targetBase: base, preSyncHead, newIntegrationSha: base,
    detail: `rebased onto ${base.slice(0, 12)}; feature head ${head.slice(0, 12)}` };
}

export interface DiscoveredRunEntry {
  runId: string;
  branch: string;
  worktree: string;
  workSubdir: string | null;
  phase: string;
  issue: string | null;
  settledIssue: string | null;
  initialTask: string | null;
  workspaceId: string | null;
  worktreeExists: boolean;
}

export type DiscoveryMatch =
  | { kind: "run"; run: DiscoveredRunEntry }
  | { kind: "orphan-branch"; branch: string }
  | { kind: "path-exists"; path: string }
  | { kind: "none" };

export interface DiscoveryCatalog {
  runs: DiscoveredRunEntry[];
  branches: Set<string>;
  worktreePaths: Set<string>;
  match(query: { slug: string; boundIssue: string | null; targetWorktree?: string }): DiscoveryMatch;
}

export async function discoverRuns(commonDir: string, cwd: string): Promise<DiscoveryCatalog> {
  const runsDir = join(commonDir, "omp-feat-flow", "runs");
  const runs: DiscoveredRunEntry[] = [];
  if (existsSync(runsDir)) {
    for (const entry of await readdir(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const statePath = join(runsDir, entry.name, "state.json");
      if (!existsSync(statePath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(statePath, "utf8")) as {
          runId?: string;
          branch?: string;
          worktree?: string;
          workSubdir?: string | null;
          phase?: string;
          issue?: string | null;
          initialTask?: string | null;
          operations?: Array<{ type?: string; status?: string; outcome?: string; receipt?: { reference?: string } | null }>;
          workspace?: { workspaceId?: string | null } | null;
        };
        if (!parsed.runId || !parsed.branch || !parsed.worktree) continue;
        const settledIssue = parsed.operations?.find(op =>
          op.type === "linear-issue" && op.status === "settled" && op.outcome === "applied" && op.receipt?.reference,
        )?.receipt?.reference ?? null;
        runs.push({
          runId: parsed.runId,
          branch: parsed.branch,
          worktree: parsed.worktree,
          workSubdir: typeof parsed.workSubdir === "string" && parsed.workSubdir ? parsed.workSubdir : null,
          phase: parsed.phase ?? "alignment",
          issue: parsed.issue ?? null,
          settledIssue,
          initialTask: typeof parsed.initialTask === "string" ? parsed.initialTask : null,
          workspaceId: parsed.workspace?.workspaceId ?? null,
          worktreeExists: existsSync(parsed.worktree),
        });
      } catch {
        // Isolate a corrupted run directory so other runs remain discoverable.
      }
    }
  }
  const branchesRaw = await git(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).catch(() => "");
  const branches = new Set(branchesRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean));

  const wtRaw = await git(cwd, ["worktree", "list", "--porcelain"]).catch(() => "");
  const worktreePaths = new Set<string>();
  for (const line of wtRaw.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      const p = line.slice("worktree ".length).trim();
      try { worktreePaths.add(await realpath(p)); } catch { worktreePaths.add(p); }
    }
  }

  return {
    runs,
    branches,
    worktreePaths,
    match({ slug, boundIssue, targetWorktree }) {
      if (boundIssue) {
        const byIssue = runs.find(r => r.issue === boundIssue || r.settledIssue === boundIssue);
        if (byIssue) return { kind: "run", run: byIssue };
      }
      const byId = runs.find(r => r.runId === slug);
      if (byId) return { kind: "run", run: byId };
      const expectedBranch = `feat/${slug}`;
      const byBranch = runs.find(r => r.branch === expectedBranch);
      if (byBranch) return { kind: "run", run: byBranch };
      if (branches.has(expectedBranch)) return { kind: "orphan-branch", branch: expectedBranch };
      if (targetWorktree) {
        let resolvedTarget = resolve(targetWorktree);
        try { resolvedTarget = realpathSync(resolvedTarget); } catch { /* path does not exist yet */ }
        if (existsSync(targetWorktree) || worktreePaths.has(resolvedTarget)) {
          return { kind: "path-exists", path: targetWorktree };
        }
      }
      return { kind: "none" };
    },
  };
}
