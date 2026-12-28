import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { createFlow, type FlowController, type NativeHost } from "../../src/flow";
import { inspectRepository, prepare } from "../../src/git";
import { provisionRun, saveProject } from "../../src/run";
import { gitFixture, type GitFixture } from "../support/git-fixture";

const fixtures: GitFixture[] = [];
const flows: FlowController[] = [];
afterEach(async () => {
	for (const flow of flows.splice(0)) await flow.dispose();
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

async function scenario(unsupported: boolean, foreign = false, kind: "orca" | "none" = "orca") {
	const fixture = await gitFixture(); fixtures.push(fixture);
	const repo = await prepare({ repo: fixture.source, remote: "origin", startRef: "main", prBase: "main", runId: "orca-owner", branch: "feat/orca-owner", worktree: join(fixture.root, "owner") });
	await saveProject(repo.commonDir, { schemaVersion: 2, git: { prBase: "main" }, linear: null }, 0);
	const id = `fixture::${repo.worktree}`;
	await provisionRun({ repo, runId: repo.runId, buildId: "orca-test", workspace:
		{ host: "orca", orca: { workspaceId: id, launchState: "started", sessionId: "orca-self", kind: "chat" }, workspaceId: id, ownedByRun: true, verified: true, continuation: "omp", handoff: "started" } });
	const statePath = join(repo.commonDir, "omp-feat-flow", "runs", repo.runId, "state.json");
	if (unsupported) {
		const state = JSON.parse(await readFile(statePath, "utf8"));
		state.workspace = { host: "retired", workspaceId: "unsupported-workspace", ownedByRun: true, verified: true, continuation: "omp", handoff: "switched" };
		await writeFile(statePath, JSON.stringify(state));
	}
	let confirms = 0;
	const host: NativeHost = {
		cwd: () => repo.worktree, sessionId: () => "omp-self", processInstanceId: "process-self", buildId: "orca-test",
		notify: () => {}, confirm: async () => { confirms++; return false; },
		modelStatus: async () => ({ ready: true, reason: "ready", provider: "test", model: "test", guidance: null }),
		workspace: { kind, run: async (_command, args) => {
			if (args[0] === "worktree" && args[1] === "show") return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { worktree: { id, path: repo.worktree, hostId: "local" } } }) };
			if (args[0] === "agent" && args[1] === "list") return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { agents: [{ worktreeId: id, orcaSessionId: foreign ? "orca-other" : "orca-self", kind: "chat" }], truncated: false } }) };
			throw new Error(`Unexpected host mutation ${args.join(" ")}`);
		} },
		installedRelease: async () => null, activeTools: () => [], helperSdk: () => { throw new Error("No model needed"); },
		modelRegistry: () => undefined, model: () => undefined,
	};
	const flow = createFlow(host); flows.push(flow);
	return { flow, repo, statePath, host, confirms: () => confirms };
}

test("unsupported workspace association is rejected without handoff approval or state mutation", async () => {
	const { flow, repo, statePath, confirms } = await scenario(true);
	const before = await readFile(statePath, "utf8");
	await flow.lifecycle({ type: "session_start" });
	expect(flow.context().isOwner).toBe(false);
	await expect(flow.command("start", "")).rejects.toThrow(/unsupported.*workspace|workspace.*unsupported/i);
	expect(confirms()).toBe(0);
	expect(await readFile(statePath, "utf8")).toBe(before);
	expect((await inspectRepository(repo.worktree)).repo).toBe(repo.worktree);
});

test("plain start also rejects unsupported workspace associations without claiming an owner", async () => {
	const { flow, statePath, confirms } = await scenario(true, false, "none");
	const before = await readFile(statePath, "utf8");
	await expect(flow.command("start", "")).rejects.toThrow(/unsupported.*workspace|workspace.*unsupported/i);
	expect(confirms()).toBe(0);
	expect(flow.context().isOwner).toBe(false);
	expect(await readFile(statePath, "utf8")).toBe(before);
});

test("a broken native warning surface cannot invalidate owner recovery or prevent cleanup", async () => {
	const previous = process.env.ORCA_AGENT_SESSION_ID;
	process.env.ORCA_AGENT_SESSION_ID = "orca-self";
	try {
		const self = await scenario(false);
		self.host.reportOrca = () => { throw new Error("notice surface closed"); };
		await self.flow.lifecycle({ type: "session_start" });
		expect(self.flow.context().isOwner).toBe(true);
		await self.flow.dispose({ clean: true });
		expect(self.flow.context().isOwner).toBe(false);
	} finally {
		if (previous === undefined) delete process.env.ORCA_AGENT_SESSION_ID;
		else process.env.ORCA_AGENT_SESSION_ID = previous;
	}
});

test("a new Orca self session acquires an unclaimed run, but a proven foreign session cannot", async () => {
	const previous = process.env.ORCA_AGENT_SESSION_ID;
	process.env.ORCA_AGENT_SESSION_ID = "orca-self";
	try {
		const self = await scenario(false);
		await self.flow.lifecycle({ type: "session_start" });
		expect(self.flow.context()).toMatchObject({ isOwner: true, runId: "orca-owner", phase: "alignment" });
		const foreign = await scenario(false, true);
		await foreign.flow.lifecycle({ type: "session_start" });
		expect(foreign.flow.context().isOwner).toBe(false);
		expect(foreign.confirms()).toBe(0);
		await expect(foreign.flow.command("start", "reopen")).rejects.toThrow(/orca-owner-conflict:/);
	} finally {
		if (previous === undefined) delete process.env.ORCA_AGENT_SESSION_ID;
		else process.env.ORCA_AGENT_SESSION_ID = previous;
	}
});
