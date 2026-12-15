import { afterEach, expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { prepareOrcaWorktree, hasOrcaProvisioning } from "../../src/orca-provision";
import { inspectRepository } from "../../src/git";
import { locateRun, provisionRun } from "../../src/run";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";
import { orcaDiscoveryResponse } from "../support/orca-host";
import type { Run } from "../../src/workspace";

const fixtures: GitFixture[] = [];
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.cleanup(); });

async function scenario(options: { lost?: boolean; lostBeforeCreate?: boolean; truncated?: boolean; incompleteScope?: boolean; wrongHead?: boolean; wrongBranch?: boolean; duplicate?: boolean } = {}) {
	const fixture = await gitFixture(); fixtures.push(fixture);
	const source = realpathSync(fixture.source);
	const commonDir = realpathSync(join(source, ".git"));
	const path = join(realpathSync(fixture.root), "native-tree");
	const id = `repo::${path}`;
	const identity = "wt2:local:11111111-1111-4111-8111-111111111111";
	let marker = "";
	let created = false;
	let creates = 0;
	const calls: string[][] = [];
	const row = () => ({ id, worktreeId: id, path, workspaceKind: "git", hostId: "local", environment: { id: "local" },
		comment: marker, identity: { key: identity, executionHostId: "local" }, address: { environment: "local", worktree: `identity:${identity}` } });
	const run: Run = async (command, args) => {
		calls.push([command, ...args]);
		if (command === "git") {
			try { return { code: 0, stdout: await git(args[1]!, args.slice(2)), stderr: "" }; }
			catch (error) { return { code: 1, stdout: "", stderr: String(error) }; }
		}
		const discovery = orcaDiscoveryResponse(args); if (discovery) return discovery;
		const action = args.slice(0, 2).join(" ");
		let result: unknown;
		if (action === "repo list") result = { repos: [{ id: "repo", path: source, kind: "git", hostId: "local" }], truncated: false };
		else if (action === "worktree create") {
			creates++;
			if (options.lostBeforeCreate) return { code: 1, stdout: "", stderr: "request outcome unknown" };
			expect(args).not.toContain("--agent"); expect(args).not.toContain("--activate");
			expect(args[args.indexOf("--setup") + 1]).toBe("skip");
			const branch = args[args.indexOf("--branch") + 1]!;
			const base = args[args.indexOf("--base-branch") + 1]!;
			marker = args[args.indexOf("--comment") + 1]!;
			const journal = JSON.parse(readFileSync(join(commonDir, "omp-feat-flow", "provisioning", "native-1.json"), "utf8"));
			expect(journal.phase).toBe("dispatched");
			await git(source, ["worktree", "add", "-b", options.wrongBranch ? "feat/unexpected" : branch, path, options.wrongHead ? "HEAD" : base]);
			created = true;
			if (options.wrongHead) {
				await Bun.write(join(path, "unowned.txt"), "unowned change\n");
				await git(path, ["add", "."]); await git(path, ["commit", "-m", "fixture: unowned commit"]);
			}
			if (options.lost) return { code: 1, stdout: "", stderr: "reply lost after native create" };
			result = { worktree: row() };
		} else if (action === "worktree show") result = { worktree: row() };
		else if (action === "worktree ps") result = { worktrees: created ? (options.duplicate ? [row(), row()] : [row()]) : [], truncated: options.truncated ?? false, hostScope: options.incompleteScope ? {} : { omittedHostIds: [] } };
		else if (action === "agent list") result = { agents: [], truncated: false };
		else throw new Error(`Unexpected Orca command: ${args.join(" ")}`);
		return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
	};
	const input = { repo: source, remote: "origin", startRef: "main", prBase: "main", runId: "native-1", branch: "feat/native-1", worktree: join(fixture.root, "legacy-root"), requestKey: "fixed-request" };
	return { fixture, commonDir, path, calls, input, run, creates: () => creates };
}

test("native provision pins the configured base and accepts only the native Git checkout", async () => {
	const h = await scenario();
	await git(h.fixture.seed, ["checkout", "-b", "staging"]);
	await Bun.write(join(h.fixture.seed, "from-staging.txt"), "remote base\n");
	await git(h.fixture.seed, ["add", "."]); await git(h.fixture.seed, ["commit", "-m", "fixture: staging"]); await git(h.fixture.seed, ["push", "origin", "staging"]);
	const expected = (await git(h.fixture.seed, ["rev-parse", "HEAD"])).trim();
	const result = await prepareOrcaWorktree({ ...h.input, startRef: "origin/staging" }, h.run, async () => true);
	expect(result.repo.worktree).toBe(h.path);
	expect(result.repo.startSha).toBe(expected);
	expect((await git(h.path, ["rev-parse", "HEAD"])).trim()).toBe(expected);
	expect(result.workspace.address?.worktree).toStartWith("identity:wt2:local:");
	expect(result.workspace.launchState).toBe("prepared");
	expect(h.calls.some(c => c[1] === "agent" && c[2] === "launch")).toBe(false);
});

test("native lost create reply is recovered by its exact persisted marker without another create", async () => {
	const h = await scenario({ lost: true });
	await expect(prepareOrcaWorktree(h.input, h.run, async () => true)).rejects.toThrow(/reconcil|unknown|reply/i);
	expect(hasOrcaProvisioning(h.commonDir, h.input.runId)).toBe(true);
	const recovered = await prepareOrcaWorktree(h.input, h.run, async () => true);
	expect(recovered.repo.worktree).toBe(h.path);
	expect(h.creates()).toBe(1);
	await expect(prepareOrcaWorktree({ ...h.input, requestKey: "different-task" }, h.run, async () => true)).rejects.toThrow(/different|match/i);
	expect(h.creates()).toBe(1);
});

test("native ambiguous lost receipt never creates another checkout", async () => {
	const h = await scenario({ lost: true, duplicate: true });
	await expect(prepareOrcaWorktree(h.input, h.run, async () => true)).rejects.toThrow();
	await expect(prepareOrcaWorktree(h.input, h.run, async () => true)).rejects.toThrow(/reconcil|unknown|unique/i);
	expect(h.creates()).toBe(1);
});

test("native zero or truncated recovery inventories cannot authorize a fresh create", async () => {
	for (const options of [{ lostBeforeCreate: true }, { lost: true, truncated: true }, { lost: true, incompleteScope: true }]) {
		const h = await scenario(options);
		await expect(prepareOrcaWorktree(h.input, h.run, async () => true)).rejects.toThrow();
		await expect(prepareOrcaWorktree(h.input, h.run, async () => true)).rejects.toThrow(/Reconcile|unknown/);
		expect(h.creates()).toBe(1);
	}
});

test("native HEAD changed after creation refuses to attach a run", async () => {
	const h = await scenario({ wrongHead: true });
	await expect(prepareOrcaWorktree(h.input, h.run, async () => true)).rejects.toThrow(/HEAD/);
	expect(h.creates()).toBe(1);
});

test("native state-before-locator crash repairs only the unchanged unclaimed initial run", async () => {
	const h = await scenario();
	const prepared = await prepareOrcaWorktree(h.input, h.run, async () => true);
	const input = { repo: prepared.repo, runId: h.input.runId, buildId: "test-build" };
	await provisionRun(input);
	await rm(join(prepared.repo.worktreeGitDir, "omp-feat-flow.json"));
	expect(locateRun(await inspectRepository(h.path))).toBeNull();
	const repaired = await provisionRun(input);
	expect(repaired.owner).toBeNull();
	expect(repaired.revision).toBe(1);
	expect(locateRun(await inspectRepository(h.path))?.runId).toBe(h.input.runId);
	expect(h.creates()).toBe(1);
});

test("native unexpected branch refuses provisioning and preserves the created tree for reconciliation", async () => {
	const h = await scenario({ wrongBranch: true });
	await expect(prepareOrcaWorktree(h.input, h.run, async () => true)).rejects.toThrow(/branch/i);
	expect((await git(h.path, ["branch", "--show-current"])).trim()).toBe("feat/unexpected");
	expect(h.calls.some(c => c.includes("remove") || c.includes("-D"))).toBe(false);
});
