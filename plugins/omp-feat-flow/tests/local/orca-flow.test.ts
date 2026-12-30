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

test("saved Orca owner tolerates a finished omp tab during load and refreshes stale workspaceId/identity without leaking titles", async () => {
	const previous = process.env.ORCA_AGENT_SESSION_ID;
	process.env.ORCA_AGENT_SESSION_ID = "orca-self";
	try {
		const fixture = await gitFixture(); fixtures.push(fixture);
		const repo = await prepare({ repo: fixture.source, remote: "origin", startRef: "main", prBase: "main", runId: "orca-refresh", branch: "feat/orca-refresh", worktree: join(fixture.root, "owner") });
		await saveProject(repo.commonDir, { schemaVersion: 2, git: { prBase: "main" }, linear: null }, 0);
		const staleId = `stale-repo::${repo.worktree}`;
		const freshId = `fresh-repo::${repo.worktree}`;
		await provisionRun({ repo, runId: repo.runId, buildId: "orca-test", workspace: {
			host: "orca",
			orca: {
				workspaceId: staleId,
				address: { environment: "local", worktree: `id:${staleId}` },
				identity: "wt2:local:stale-identity",
				launchState: "started",
				sessionId: "orca-self",
				kind: "chat",
			},
			workspaceId: staleId,
			ownedByRun: true,
			verified: true,
			continuation: "omp",
			handoff: "started",
		} });
		const notices: Array<{ text: string; type?: string | undefined }> = [];
		const host: NativeHost = {
			cwd: () => repo.worktree, sessionId: () => "omp-self", processInstanceId: "process-self", buildId: "orca-test",
			notify: (text, type) => notices.push({ text, type }), confirm: async () => true,
			modelStatus: async () => ({ ready: true, reason: "ready", provider: "test", model: "test", guidance: null }),
			workspace: { kind: "orca", run: async (_cmd, args) => {
				if (args[0] === "worktree" && args[1] === "show") {
					const sel = args[args.indexOf("--worktree") + 1] ?? "";
					if (sel === `id:${staleId}`) {
						return { code: 1, stderr: "", stdout: JSON.stringify({ ok: false, error: { code: "selector_not_found", message: "not found" } }) };
					}
					// Fresh snapshot omits `identity` to verify stale identity is cleared rather than preserved.
					return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { worktree: { id: freshId, path: repo.worktree, hostId: "local" } } }) };
				}
				if (args[0] === "agent" && args[1] === "list") {
					return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { agents: [
						{ worktreeId: freshId, orcaSessionId: "orca-self", kind: "chat", agent: "omp", state: "done", mainAgentState: "done" },
						{ worktreeId: freshId, orcaSessionId: "orca-done-extra", kind: "chat", agent: "omp", state: "done", mainAgentState: "done", title: "DO NOT LEAK" },
					], truncated: false } }) };
				}
				throw new Error(`Unexpected host call ${args.join(" ")}`);
			} },
			installedRelease: async () => null, activeTools: () => [], helperSdk: () => { throw new Error("No model needed"); },
			modelRegistry: () => undefined, model: () => undefined,
		};
		const flow = createFlow(host); flows.push(flow);
		await flow.lifecycle({ type: "session_start" });
		expect(flow.context()).toMatchObject({ isOwner: true, runId: "orca-refresh" });
		expect(notices.some(n => n.type === "warning" && n.text.includes("orca-done-extra") && !n.text.includes("DO NOT LEAK"))).toBe(true);
		const statePath = join(repo.commonDir, "omp-feat-flow", "runs", repo.runId, "state.json");
		const saved = JSON.parse(await readFile(statePath, "utf8"));
		expect(saved.workspace.workspaceId).toBe(freshId);
		expect(saved.workspace.orca.workspaceId).toBe(freshId);
		expect(saved.workspace.orca.address).toEqual({ environment: "local", worktree: `id:${freshId}` });
		expect(saved.workspace.orca.identity).toBeUndefined();
	} finally {
		if (previous === undefined) delete process.env.ORCA_AGENT_SESSION_ID;
		else process.env.ORCA_AGENT_SESSION_ID = previous;
	}
});

test("orca-owner-conflict exposes static stagePrompt without titles, self-heals on retry once duplicate closes, and serializes with start", async () => {
	const previous = process.env.ORCA_AGENT_SESSION_ID;
	process.env.ORCA_AGENT_SESSION_ID = "orca-self";
	try {
		const fixture = await gitFixture(); fixtures.push(fixture);
		const repo = await prepare({ repo: fixture.source, remote: "origin", startRef: "main", prBase: "main", runId: "orca-heal", branch: "feat/orca-heal", worktree: join(fixture.root, "owner") });
		await saveProject(repo.commonDir, { schemaVersion: 2, git: { prBase: "main" }, linear: null }, 0);
		const id = `fixture::${repo.worktree}`;
		await provisionRun({ repo, runId: repo.runId, buildId: "orca-test", workspace: {
			host: "orca",
			orca: { workspaceId: id, launchState: "started", sessionId: "orca-self", kind: "chat" },
			workspaceId: id, ownedByRun: true, verified: true, continuation: "omp", handoff: "started",
		} });
		let duplicateOpen = true;
		const host: NativeHost = {
			cwd: () => repo.worktree, sessionId: () => "omp-self", processInstanceId: "process-self", buildId: "orca-test",
			notify: () => {}, confirm: async () => true,
			modelStatus: async () => ({ ready: true, reason: "ready", provider: "test", model: "test", guidance: null }),
			workspace: { kind: "orca", run: async (_cmd, args) => {
				if (args[0] === "worktree" && args[1] === "show") {
					return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { worktree: { id, path: repo.worktree, hostId: "local" } } }) };
				}
				if (args[0] === "agent" && args[1] === "list") {
					const agents = duplicateOpen
						? [
							{ worktreeId: id, orcaSessionId: "orca-self", kind: "chat", agent: "omp", state: "done" },
							{ worktreeId: id, orcaSessionId: "c540760c-abc6-4ecf-85eb-7e7dd3454d81", kind: "chat", agent: "omp", state: "waiting", title: "PROMPT INJECTION PAYLOAD" },
						]
						: [{ worktreeId: id, orcaSessionId: "orca-self", kind: "chat", agent: "omp", state: "done" }];
					return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { agents, truncated: false } }) };
				}
				if (args[0] === "-C" && args[2] === "rev-parse") return { code: 0, stderr: "", stdout: `${repo.commonDir}\n` };
				throw new Error(`Unexpected host call ${args.join(" ")}`);
			} },
			installedRelease: async () => null, activeTools: () => [], helperSdk: () => { throw new Error("No model needed"); },
			modelRegistry: () => undefined, model: () => undefined,
		};
		const flow = createFlow(host); flows.push(flow);
		await flow.lifecycle({ type: "session_start" });
		expect(flow.context().isOwner).toBe(false);
		expect(flow.context().reason).toContain("orca-owner-conflict:");
		expect(flow.context().reason).toContain("c540760c(chat/omp,state=waiting)");
		expect(flow.context().reason).not.toContain("PROMPT INJECTION");

		const prompt = flow.stagePrompt();
		expect(prompt).toContain("[feat-flow · Orca Owner Conflict]");
		expect(prompt).not.toContain("PROMPT INJECTION");
		expect(prompt).not.toContain("c540760c");

		// Close duplicate tab -> retryTransientUnavailable self-heals to owner without restart!
		duplicateOpen = false;
		await flow.retryTransientUnavailable();
		expect(flow.context()).toMatchObject({ isOwner: true, runId: "orca-heal" });

		// Verify stale load after rebindSession never overwrites fresh lifecycle state.
		await flow.rebindSession();
		const { promise: enteredList, resolve: markEnteredList } = Promise.withResolvers<void>();
		const { promise: gate, resolve: gateResolve } = Promise.withResolvers<void>();
		let holdFirst = true;
		const origRun = host.workspace.run!;
		host.workspace.run = async (cmd, args) => {
			if (args[0] === "agent" && args[1] === "list" && holdFirst) {
				holdFirst = false;
				markEnteredList();
				await gate;
				return { code: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { agents: [
					{ worktreeId: id, orcaSessionId: "foreign-stale", kind: "chat", agent: "omp", state: "waiting" },
				], truncated: false } }) };
			}
			return origRun(cmd, args);
		};
		const staleLoad = flow.lifecycle({ type: "session_start" });
		await enteredList;
		const rebindPromise = flow.rebindSession();
		gateResolve();
		await Promise.all([staleLoad, rebindPromise]);
		// After rebindSession completes, stale conflict must NOT remain cached in unavailable; next load succeeds cleanly.
		await flow.lifecycle({ type: "session_start" });
		expect(flow.context()).toMatchObject({ isOwner: true, runId: "orca-heal" });

		// Verify concurrent executeStart + retryTransientUnavailable serialize cleanly without RunBusyError.
		await flow.rebindSession();
		duplicateOpen = true;
		await flow.lifecycle({ type: "session_start" });
		expect(flow.context().isOwner).toBe(false);
		duplicateOpen = false;
		const { promise: startGate, resolve: releaseStartGate } = Promise.withResolvers<void>();
		let holdStartList = true;
		host.workspace.run = async (cmd, args) => {
			if (args[0] === "agent" && args[1] === "list" && holdStartList) {
				holdStartList = false;
				await startGate;
			}
			return origRun(cmd, args);
		};
		const startPromise = flow.command("start", "");
		const retryPromise = flow.retryTransientUnavailable();
		releaseStartGate();
		await Promise.all([startPromise, retryPromise]);
		expect(flow.context()).toMatchObject({ isOwner: true, runId: "orca-heal" });
	} finally {
		if (previous === undefined) delete process.env.ORCA_AGENT_SESSION_ID;
		else process.env.ORCA_AGENT_SESSION_ID = previous;
	}
});
