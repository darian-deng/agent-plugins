import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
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

async function scenario(legacy: boolean, foreign = false) {
	const fixture = await gitFixture(); fixtures.push(fixture);
	const repo = await prepare({ repo: fixture.source, remote: "origin", startRef: "main", prBase: "main", runId: "orca-owner", branch: "feat/orca-owner", worktree: join(fixture.root, "owner") });
	await saveProject(repo.commonDir, { schemaVersion: 2, git: { prBase: "main" }, linear: null }, 0);
	const id = `fixture::${repo.worktree}`;
	await provisionRun({ repo, runId: repo.runId, buildId: "orca-test", workspace: legacy
		? { workspaceId: "legacy-cmux", ownedByRun: true, launchNonce: "old", verified: true, continuation: "omp", handoff: "switched" }
		: { host: "orca", orca: { workspaceId: id, launchState: "started", sessionId: "orca-self", kind: "chat" }, workspaceId: id, ownedByRun: true, launchNonce: null, verified: true, continuation: "omp", handoff: "started" } });
	let confirms = 0;
	const host: NativeHost = {
		cwd: () => repo.worktree, sessionId: () => "omp-self", processInstanceId: "process-self", buildId: "orca-test",
		notify: () => {}, confirm: async () => { confirms++; return false; },
		modelStatus: async () => ({ ready: true, reason: "ready", provider: "test", model: "test", guidance: null }),
		workspace: { enabled: true, kind: "orca", run: async (_command, args) => {
			if (args[0] === "worktree" && args[1] === "show") return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { worktree: { id, path: repo.worktree, hostId: "local" } } }) };
			if (args[0] === "agent" && args[1] === "list") return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { agents: [{ worktreeId: id, orcaSessionId: foreign ? "orca-other" : "orca-self", kind: "chat" }], truncated: false } }) };
			throw new Error(`Unexpected host mutation ${args.join(" ")}`);
		} },
		installedRelease: async () => null, activeTools: () => [], helperSdk: () => { throw new Error("No model needed"); },
		modelRegistry: () => undefined, model: () => undefined,
	};
	const flow = createFlow(host); flows.push(flow);
	return { flow, repo, confirms: () => confirms };
}

test("Orca session startup does not ask a legacy handoff question before the host is ready", async () => {
	const { flow, repo, confirms } = await scenario(true);
	await flow.lifecycle({ type: "session_start" });
	expect(confirms()).toBe(0);
	expect(flow.context()).toMatchObject({ isOwner: false, reason: "legacy-workspace-authorization-needed" });
	await expect(flow.command("start", "")).rejects.toThrow("Cancelled legacy host handoff");
	expect(confirms()).toBe(1);
	expect(flow.context().isOwner).toBe(false);
	expect((await inspectRepository(repo.worktree)).repo).toBe(repo.worktree);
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
	} finally {
		if (previous === undefined) delete process.env.ORCA_AGENT_SESSION_ID;
		else process.env.ORCA_AGENT_SESSION_ID = previous;
	}
});
