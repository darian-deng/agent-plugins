import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { sha256Hex, writeAtomic } from "./config";
import { inspectRepository, pinRunStart, type PrepareInput, type PreparedWorktree } from "./git";
import { runGitCommand } from "./github-auth";
import { OrcaClient, OrcaFailure, parseOrcaTarget, type OrcaTarget } from "./orca-client";
import type { OrcaWorkspaceState } from "./workspace-orca";
import type { Run } from "./workspace";

const journalSchema = z.object({
	schemaVersion: z.literal(1), inputDigest: z.string(), intentId: z.string().uuid(), repoId: z.string(),
	phase: z.enum(["prepared", "dispatched", "unknown", "created"]), startSha: z.string().nullable(),
	createArgs: z.array(z.string()), requestId: z.string().optional(),
	worktreePath: z.string().nullable(), workspaceId: z.string().nullable(), identity: z.string().optional(),
	address: z.object({ environment: z.literal("local"), worktree: z.string() }).optional(),
}).strict();
type Journal = z.infer<typeof journalSchema>;
type Input = PrepareInput & { requestKey: string };
function journalPath(commonDir: string, runId: string): string {
	if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(runId)) throw new Error("Invalid native provisioning run id.");
	return join(commonDir, "omp-feat-flow", "provisioning", `${runId}.json`);
}
export function hasOrcaProvisioning(commonDir: string, runId: string): boolean {
	return existsSync(journalPath(commonDir, runId));
}
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
async function git(path: string, args: string[]): Promise<string> {
	const result = await runGitCommand(path, args);
	if (result.code !== 0) throw new Error(`Cannot verify native worktree: ${result.stderr.trim() || `git ${args[0]} failed`}`);
	return result.stdout.trim();
}
async function repository(client: OrcaClient, source: string, commonDir: string, confirm: (title: string, message: string) => Promise<boolean>): Promise<string> {
	const listing = await client.call(["repo", "list"]);
	if (!Array.isArray(listing.repos) || listing.truncated === true) throw new Error("Orca repository inventory is incomplete; reconcile registration.");
	let matched: string | null = null;
	for (const value of listing.repos) {
		const row = record(value);
		if (row.kind === "folder" || (row.hostId !== undefined && row.hostId !== "local") || typeof row.path !== "string" || !isAbsolute(row.path) || typeof row.id !== "string") continue;
		let location;
		try { location = await inspectRepository(row.path); } catch { continue; }
		if (location.commonDir !== commonDir) continue;
		if (matched) throw new Error("Multiple local Orca repositories match this Git identity; reconcile registration.");
		matched = row.id;
	}
	if (matched) return matched;
	const first = (await git(source, ["worktree", "list", "--porcelain"])).split("\n")[0];
	const mainPath = first?.startsWith("worktree ") ? first.slice(9) : "";
	if (!isAbsolute(mainPath) || (await inspectRepository(mainPath)).commonDir !== commonDir) throw new Error("Cannot identify the main checkout for Orca registration.");
	if (!await confirm("Register repository in Orca?", `Register the existing main checkout ${mainPath} in local Orca? No clone or global preference change is needed.`)) throw new Error("Orca registration cancelled.");
	const added = record((await client.call(["repo", "add", "--path", mainPath])).repo);
	if (typeof added.id !== "string" || typeof added.path !== "string" || realpathSync(added.path) !== realpathSync(mainPath)) throw new Error("Orca registered a different repository; reconcile registration.");
	return added.id;
}

// The caller holds the repository provisioning lock; an uncertain create is never sent afresh.
export async function prepareOrcaWorktree(input: Input, run: Run, confirm: (title: string, message: string) => Promise<boolean>): Promise<{ repo: PreparedWorktree; workspace: OrcaWorkspaceState }> {
	const location = await inspectRepository(input.repo);
	const path = journalPath(location.commonDir, input.runId);
	const inputDigest = sha256Hex(JSON.stringify([location.commonDir, input.remote, input.startRef, input.prBase, input.runId, input.branch, input.requestKey]));
	const client = new OrcaClient(run);
	await client.preflight();
	const repoId = await repository(client, location.repo, location.commonDir, confirm);
	let saved: Journal;
	if (existsSync(path)) {
		saved = journalSchema.parse(JSON.parse(readFileSync(path, "utf8")));
		if (saved.inputDigest !== inputDigest || saved.repoId !== repoId) throw new Error(`Native provisioning journal belongs to a different request: ${path}`);
	} else {
		const refs = await git(location.repo, ["for-each-ref", "--format=%(refname)", `refs/omp-feat-flow/start/${input.runId}`, `refs/heads/${input.branch}`]);
		if (refs) throw new Error("Native run or branch already exists without its provisioning journal; reconcile instead of adopting it.");
		saved = { schemaVersion: 1, inputDigest, intentId: randomUUID(), repoId, phase: "prepared", startSha: null,
			createArgs: [], worktreePath: null, workspaceId: null };
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await writeAtomic(path, JSON.stringify(saved, null, 2) + "\n");
	}
	const persist = async () => { await writeAtomic(path, JSON.stringify(saved, null, 2) + "\n"); };
	const reconcile = () => new Error(`Native create result is unknown. Reconcile ${path} using Orca worktree ps --json and its exact intent marker; do not delete the branch, edit run state, or create another owner.`);
	if (saved.startSha) {
		const actual = await git(location.repo, ["rev-parse", "--verify", `refs/omp-feat-flow/start/${input.runId}^{commit}`]);
		if (actual !== saved.startSha) throw new Error("Pinned native start changed; refusing to refetch or create another worktree.");
	}
	const pinned = await pinRunStart(input, true);
	if (saved.startSha && saved.startSha !== pinned.startSha) throw new Error("Pinned native start does not match its provisioning journal.");
	saved.startSha = pinned.startSha;
	const marker = `[omp-feat-flow-intent:${input.runId}:${saved.intentId}]`;
	let target: OrcaTarget;
	if (saved.phase === "prepared") {
		if (await git(location.repo, ["for-each-ref", "--format=%(refname)", `refs/heads/${input.branch}`])) {
			throw new Error("The native branch appeared before creation; reconcile it instead of creating a suffixed branch.");
		}
		saved.createArgs = ["worktree", "create", "--repo", `id:${repoId}`, "--name", input.runId, "--branch", input.branch,
			"--base-branch", pinned.privateStartRef, "--setup", "skip", "--no-parent", "--activate", "--comment", marker];
		saved.phase = "dispatched";
		await persist();
		try {
			const result = await client.call(saved.createArgs);
			const receipt = parseOrcaTarget(result.worktree);
			target = await client.show(receipt.path);
			if (target.id !== receipt.id || (receipt.identity && target.identity !== receipt.identity)) throw new Error("Native creation receipt and workspace identity differ.");
		} catch (error) {
			saved.phase = "unknown";
			if (error instanceof OrcaFailure && error.requestId) saved.requestId = error.requestId;
			await persist();
			throw new Error(`${error instanceof Error ? error.message : String(error)} ${reconcile().message}`);
		}
	} else {
		// A receipt-less crash can still be proved by the unique unpredictable marker sent with create.
		const inventory = await client.call(["worktree", "ps", "--limit", "10000"]);
		const scope = record(inventory.hostScope);
		if (!Array.isArray(inventory.worktrees) || inventory.truncated !== false || !Array.isArray(scope.omittedHostIds) || scope.omittedHostIds.length
			|| (typeof inventory.totalCount === "number" && inventory.totalCount > inventory.worktrees.length)) throw reconcile();
		const matches = inventory.worktrees.filter(value => {
			const row = record(value);
			return row.hostId === "local" && row.workspaceKind !== "folder" && typeof row.comment === "string" && row.comment.split(/\r?\n/).includes(marker);
		});
		if (matches.length !== 1) throw reconcile();
		const row = parseOrcaTarget(matches[0]);
		target = await client.show(row.path, saved.address ?? row.address);
		if (target.id !== row.id || (row.identity && target.identity !== row.identity) || (saved.workspaceId && saved.workspaceId !== target.id)
			|| (saved.identity && saved.identity !== target.identity)) throw reconcile();
	}
	const verified = await inspectRepository(target.path);
	if (verified.commonDir !== pinned.commonDir || verified.branch !== input.branch) throw new Error("Native worktree branch or Git identity differs; no run or owner was provisioned.");
	if (await git(target.path, ["rev-parse", "HEAD"]) !== pinned.startSha) throw new Error("Native worktree HEAD differs from the pinned base; no owner was launched.");
	if (await git(target.path, ["status", "--porcelain"])) throw new Error("Native worktree contains unowned changes; reconcile before provisioning.");
	const agents = await client.call(["agent", "list", "--worktree", target.address.worktree]);
	if (!Array.isArray(agents.agents) || agents.truncated === true || agents.agents.length) throw new Error("Native worktree already contains an agent; no feat-flow owner was launched.");
	if (!target.comment?.split(/\r?\n/).includes(marker)) throw new Error("Native worktree lost its provisioning intent marker; reconcile ownership.");
	saved = { ...saved, phase: "created", worktreePath: target.path, workspaceId: target.id, address: target.address,
		...(target.identity ? { identity: target.identity } : {}) };
	await persist();
	return { repo: { ...pinned, worktree: verified.repo, worktreeGitDir: verified.worktreeGitDir },
		workspace: { workspaceId: target.id, address: target.address, ...(target.identity ? { identity: target.identity } : {}), launchState: "prepared" } };
}
