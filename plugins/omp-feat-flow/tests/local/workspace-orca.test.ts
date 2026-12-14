import { expect, test } from "bun:test";
import { assertOrcaOwnerAvailable, attachOrcaWorkspace, closeOrcaSession, ensureOrcaWorkspace, resolveOrcaCommand, type OrcaWorkspaceState } from "../../src/workspace-orca";
import type { Run } from "../../src/workspace";

const root = "/fixture/worktrees/desk-1";
const workspaceId = `repo-1::${root}`;
const request = { runId: "desk-1", repoIdentity: "/fixture/source/.git", worktree: root, launchDir: root, prompt: "Continue desk-1", saved: null as OrcaWorkspaceState | null };
const started: OrcaWorkspaceState = { workspaceId, launchState: "started", kind: "terminal", handle: "term_owned", sessionId: "owned" };
const agent = { orcaSessionId: "owned", kind: "terminal", worktreeId: workspaceId, hostId: "local", paneKey: "tab:leaf", state: "working" };
const terminal = { handle: "term_owned", worktreeId: workspaceId, worktreePath: root, executionHostId: "local", tabId: "tab", leafId: "leaf", connected: true };
const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
const failure = (code: string, data?: unknown) => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message: code, data } }), stderr: "" });

interface Harness {
	run: Run;
	calls: string[][];
	states: OrcaWorkspaceState[];
	count: () => number;
	persist: (state: OrcaWorkspaceState) => Promise<void>;
}

function harness(options: {
	hidden?: boolean; wrongPath?: boolean; wrongRepo?: boolean; agents?: unknown[];
	lost?: boolean; closeFails?: boolean; registered?: boolean; promptOutcome?: string;
	chat?: boolean; wrongTerminal?: boolean; places?: unknown[]; terminals?: unknown[];
	launchRefusal?: { code: string; data?: unknown }; replaySucceeds?: boolean; noOperationId?: boolean;
} = {}): Harness {
	const calls: string[][] = [];
	const states: OrcaWorkspaceState[] = [];
	let visible = !options.hidden;
	let launchCount = 0;
	let launchCalls = 0;
	const run: Run = async (command, args) => {
		calls.push([command, ...args]);
		if (command === "git") {
			if (args.includes("--git-common-dir")) return { code: 0, stdout: options.wrongRepo ? "/fixture/foreign/.git\n" : "/fixture/source/.git\n", stderr: "" };
			if (args.includes("--porcelain")) return { code: 0, stdout: "worktree /fixture/source\nHEAD abc\nbranch refs/heads/main\n\n", stderr: "" };
			throw new Error(`Unexpected git ${args.join(" ")}`);
		}
		expect(args.slice(-3)).toEqual(["--environment", "local", "--json"]);
		const action = args.slice(0, 2).join(" ");
		if (action === "worktree show") return visible ? ok({ worktree: { id: workspaceId, path: options.wrongPath ? "/fixture/other" : root, hostId: "local", environment: { id: "local" }, comment: "user notes" } }) : failure("selector_not_found");
		if (action === "worktree set") {
			expect(args[args.indexOf("--comment") + 1]).toBe("user notes\n[omp-feat-flow:desk-1]");
			return ok({});
		}
		if (action === "repo list") return ok({ repos: options.registered === false ? [] : [{ id: "repo-1", path: "/fixture/source", kind: "git", externalWorktreeVisibility: "hide" }] });
		if (action === "repo add") return ok({ repo: { id: "repo-1", path: "/fixture/source" } });
		if (action === "repo set") { visible = true; return ok({}); }
		if (action === "agent list") return ok({ agents: options.agents ?? [], truncated: false, hostScope: { hostIds: ["local"], omittedHostIds: [] } });
		if (action === "agent show") return ok({ orcaSessionId: "owned", kind: "terminal", places: options.places ?? [agent] });
		if (action === "terminal list") return ok({ terminals: options.terminals ?? [terminal], truncated: false });
		if (action === "terminal show") return ok({ terminal: options.wrongTerminal ? { ...terminal, worktreeId: "foreign" } : terminal });
		if (action === "terminal close") return options.closeFails ? failure("terminal_stop_live") : ok({ close: { handle: "term_owned", ptyKilled: true, ptyStopVerdict: "exited" } });
		if (action === "agent launch") {
			launchCalls++;
			const replay = args.includes("--retry-launch");
			if (!replay) launchCount++;
			else {
				expect(args[args.indexOf("--retry-launch") + 1]).toBe("operation-real");
				expect(states.at(-1)?.replayAttempted).toBe(true);
			}
			expect(states.at(-1)?.launchState).toBe("pending");
			expect(args).toContain(`id:${workspaceId}`);
			expect(args).not.toContain("--focus");
			expect(args).not.toContain("--surface");
			if (options.launchRefusal && launchCalls === 1) return failure(options.launchRefusal.code, options.launchRefusal.data);
			if (options.lost && !(replay && options.replaySucceeds)) return failure("runtime_timeout", options.noOperationId ? undefined : { operationId: "operation-real" });
			return ok({ worktreeId: workspaceId, operationId: "operation-real", outcome: options.chat ? { kind: "structured", handle: "orca_session_id:chat-owned", sessionId: "chat-owned" } : { kind: "terminal", handle: "term_owned" }, receipt: { detail: "host preference" }, prompt: { outcome: options.promptOutcome ?? (options.chat ? "journaled" : "handed-to-terminal") } });
		}
		throw new Error(`Unexpected Orca ${args.join(" ")}`);
	};
	return { run, calls, states, count: () => launchCount, persist: async (state: OrcaWorkspaceState) => { states.push({ ...state }); } };
}

function ensure(h: Harness, saved: OrcaWorkspaceState | null = null, consent = true) {
	return ensureOrcaWorkspace({ ...request, saved, confirm: async () => consent, persist: h.persist }, h.run);
}

test("uses only the exact configured Orca executable or its documented fallback", async () => {
	const original = process.env.ORCA_CLI_COMMAND;
	try {
		for (const executable of ["/custom/Orca CLI", undefined]) {
			if (executable) process.env.ORCA_CLI_COMMAND = executable;
			else delete process.env.ORCA_CLI_COMMAND;
			const h = harness();
			await ensure(h);
			expect(resolveOrcaCommand()).toBe(executable ?? "orca");
			expect(h.calls.filter(c => c[0] !== "git").every(c => c[0] === (executable ?? "orca"))).toBe(true);
		}
	} finally {
		if (original === undefined) delete process.env.ORCA_CLI_COMMAND;
		else process.env.ORCA_CLI_COMMAND = original;
	}
});

test("wrong checkout or Git identity never launches an owner", async () => {
	for (const options of [{ wrongPath: true }, { wrongRepo: true }]) {
		const h = harness(options);
		await expect(ensure(h)).rejects.toThrow();
		expect(h.count()).toBe(0);
	}
});

test("visibility cancellation does not mutate the repo or launch", async () => {
	const h = harness({ hidden: true });
	await expect(ensure(h, null, false)).rejects.toThrow(/cancel/i);
	expect(h.calls.some(c => c[1] === "repo" && c[2] === "set")).toBe(false);
	expect(h.count()).toBe(0);
});

test("explicit legacy attachment verifies identity without launch or owner metadata mutation", async () => {
	const h = harness({ hidden: true });
	expect(await attachOrcaWorkspace({ worktree: root, repoIdentity: request.repoIdentity, confirm: async () => true }, h.run)).toBe(workspaceId);
	expect(h.count()).toBe(0);
	expect(h.states).toEqual([]);
	expect(h.calls.some(c => c[1] === "worktree" && c[2] === "set")).toBe(false);
});

test("adopts the fixed path with permission and persists pending before launch", async () => {
	const h = harness({ hidden: true });
	const state = await ensure(h);
	expect(state).toMatchObject({ workspaceId, launchState: "started", kind: "terminal", handle: "term_owned" });
	expect(h.states.map(s => s.launchState)).toEqual(["pending", "started"]);
	expect(h.calls.some(c => c.includes("--external-worktree-visibility"))).toBe(true);
	expect(h.calls.some(c => c[1] === "worktree" && c[2] === "create")).toBe(false);
});

test("imports the main source checkout, never the linked worktree or a clone", async () => {
	const h = harness({ hidden: true, registered: false });
	await ensure(h);
	const add = h.calls.find(c => c[1] === "repo" && c[2] === "add");
	expect(add).toContain("/fixture/source");
	expect(add).not.toContain(root);
});

test("keeps the host surface preference and journals actual chat identity without terminal fallback", async () => {
	const h = harness({ chat: true });
	expect(await ensure(h)).toMatchObject({ launchState: "started", kind: "chat", sessionId: "chat-owned", handle: "orca_session_id:chat-owned" });
	expect(h.count()).toBe(1);
});

test("lost launch persists authentic operation identity and empty inventory never permits duplicate", async () => {
	const h = harness({ lost: true });
	await expect(ensure(h)).rejects.toThrow();
	const saved = h.states.at(-1)!;
	expect(saved).toMatchObject({ launchState: "unknown", operationId: "operation-real" });
	await expect(ensure(h, saved)).rejects.toThrow(/reconcil/i);
	expect(h.count()).toBe(1);
});

test("pending without identity and closed owner locations stay unknown without launching", async () => {
	for (const saved of [{ workspaceId, launchState: "pending" } as OrcaWorkspaceState, started]) {
		const h = harness({ agents: saved.launchState === "started" ? [agent] : [], places: [] });
		await expect(ensure(h, saved)).rejects.toThrow(/reconcil/i);
		expect(h.states.at(-1)?.launchState).toBe("unknown");
		expect(h.count()).toBe(0);
	}
});

test("a done agent with an exact open place is located, not relaunched", async () => {
	const done = { ...agent, state: "done" };
	const h = harness({ agents: [done], places: [done] });
	expect(await ensure(h, started)).toMatchObject({ launchState: "started", sessionId: "owned" });
	expect(h.calls.some(c => c[1] === "agent" && c[2] === "show")).toBe(true);
	expect(h.count()).toBe(0);
});

test("only proven pre-launch refusal can retry fresh after both inventories are empty", async () => {
	for (const rejection of [
		{ code: "incompatible_runtime" },
		{ code: "invalid_argument" },
		{ code: "launch_denied", data: { effectsApplied: false } },
	]) {
		const h = harness({ launchRefusal: rejection, terminals: [] });
		await expect(ensure(h)).rejects.toThrow();
		const saved = h.states.at(-1)!;
		expect(saved.launchState).toBe("refused");
		expect(await ensure(h, saved)).toMatchObject({ launchState: "started" });
		expect(h.count()).toBe(2);
	}
	const blocked = harness({ terminals: [terminal] });
	await expect(ensure(blocked, { workspaceId, launchState: "refused" })).rejects.toThrow(/feat-flow-start/);
	expect(blocked.count()).toBe(0);
});

test("unknown or expired first-send operation never becomes a fresh-launch refusal", async () => {
	for (const code of ["agent_session_operation_unknown", "agent_session_operation_expired"]) {
		const h = harness({ launchRefusal: { code, data: { effectsApplied: false, operationId: "operation-real" } }, replaySucceeds: true });
		await expect(ensure(h)).rejects.toThrow();
		const saved = h.states.at(-1)!;
		expect(saved).toMatchObject({ launchState: "unknown", operationId: "operation-real" });
		expect(await ensure(h, saved)).toMatchObject({ launchState: "started", replayAttempted: true });
		expect(h.count()).toBe(1);
		expect(h.calls.filter(c => c[1] === "agent" && c[2] === "launch").at(-1)).toContain("--retry-launch");
	}
});

test("authentic operation replay retains the exact prompt and key and never launches fresh", async () => {
	const h = harness({ lost: true, replaySucceeds: true });
	await expect(ensure(h)).rejects.toThrow();
	const saved = h.states.at(-1)!;
	expect(saved).toMatchObject({ prompt: "Continue desk-1", callerCwd: process.env.ORCA_CLI_CWD || process.cwd() });
	expect(await ensure(h, saved)).toMatchObject({ launchState: "started", operationId: "operation-real", replayAttempted: true });
	const attempts = h.calls.filter(c => c[1] === "agent" && c[2] === "launch");
	expect(attempts[1]!.filter((_, index, args) => args[index - 1] !== "--retry-launch" && args[index] !== "--retry-launch")).toEqual(attempts[0]!);
	expect(h.count()).toBe(1);
});

test("malformed launch reply remains unknown and cannot authorize another launch", async () => {
	const h = harness();
	const malformed: Run = async (command, args) => {
		const result = await h.run(command, args);
		return args[0] === "agent" && args[1] === "launch" ? { code: 0, stdout: "{", stderr: "" } : result;
	};
	await expect(ensureOrcaWorkspace({ ...request, confirm: async () => true, persist: h.persist }, malformed)).rejects.toThrow();
	const saved = h.states.at(-1)!;
	expect(saved.launchState).toBe("unknown");
	await expect(ensure(h, saved)).rejects.toThrow(/feat-flow-start/);
	expect(h.count()).toBe(1);
});

test("unreplayable operation stays unknown and is never retried fresh or replayed twice", async () => {
	const h = harness({ lost: true });
	await expect(ensure(h)).rejects.toThrow();
	const replayRefused: Run = async (command, args) => {
		const result = await h.run(command, args);
		return args.includes("--retry-launch") ? failure("agent_session_operation_unknown", { effectsApplied: false, operationId: "different-id" }) : result;
	};
	await expect(ensureOrcaWorkspace({ ...request, saved: h.states.at(-1)!, confirm: async () => true, persist: h.persist }, replayRefused)).rejects.toThrow(/feat-flow-start/);
	const saved = h.states.at(-1)!;
	expect(saved).toMatchObject({ launchState: "unknown", operationId: "operation-real", replayAttempted: true });
	await expect(ensure(h, saved)).rejects.toThrow(/feat-flow-start/);
	expect(h.calls.filter(c => c[1] === "agent" && c[2] === "launch")).toHaveLength(2);
	expect(h.count()).toBe(1);
});

test("missing replay key or changed prompt/cwd offers in-session recovery without fresh launch", async () => {
	const h = harness({ lost: true, noOperationId: true });
	await expect(ensure(h)).rejects.toThrow();
	await expect(ensure(h, h.states.at(-1)!)).rejects.toThrow(/feat-flow-start/);
	expect(h.count()).toBe(1);
	for (const changed of [{ prompt: "changed" }, { callerCwd: "/elsewhere" }]) {
		const target = harness();
		await expect(ensure(target, {
			workspaceId, launchState: "unknown", operationId: "operation-real",
			prompt: request.prompt, callerCwd: process.env.ORCA_CLI_CWD || process.cwd(), ...changed,
		})).rejects.toThrow(/feat-flow-start/);
		expect(target.count()).toBe(0);
	}
});

test("recovers only an exact saved started terminal handle before its first session report", async () => {
	const h = harness();
	const saved: OrcaWorkspaceState = { workspaceId, launchState: "started", kind: "terminal", handle: "term_owned" };
	expect(await ensure(h, saved)).toMatchObject(saved);
	expect(h.count()).toBe(0);
	const unknown = harness();
	await expect(ensure(unknown, { ...saved, launchState: "unknown" })).rejects.toThrow(/reconcil/i);
	expect(unknown.count()).toBe(0);
});

test("unconfirmed prompt delivery is unknown, never a successful handoff", async () => {
	const h = harness({ promptOutcome: "queued" });
	await expect(ensure(h)).rejects.toThrow();
	expect(h.states.at(-1)?.launchState).toBe("unknown");
});

test("foreign session blocks launch while exact saved session recovers without relaunch", async () => {
	const foreign = harness({ agents: [{ ...agent, orcaSessionId: "foreign" }] });
	await expect(ensure(foreign)).rejects.toThrow();
	expect(foreign.count()).toBe(0);
	const own = harness({ agents: [agent] });
	expect(await ensure(own, started)).toMatchObject({ sessionId: "owned", launchState: "started" });
	expect(own.count()).toBe(0);
});

test("owner availability ignores only the exact caller and refuses foreign owners", async () => {
	const h = harness({ agents: [agent] });
	await expect(assertOrcaOwnerAvailable({ worktree: root, currentSessionId: "owned" }, h.run)).resolves.toBeUndefined();
	await expect(assertOrcaOwnerAvailable({ worktree: root, currentTerminalHandle: "term_owned" }, h.run)).resolves.toBeUndefined();
	await expect(assertOrcaOwnerAvailable({ worktree: root }, h.run)).rejects.toThrow();
});

test("close refuses caller, multiple owners, mismatched metadata and chat without destructive calls", async () => {
	for (const [agents, saved, caller] of [
		[[agent], started, { currentSessionId: "owned" }],
		[[agent], started, { currentTerminalHandle: "term_owned" }],
		[[agent, { ...agent, orcaSessionId: "foreign" }], started, {}],
		[[agent], { ...started, workspaceId: "repo-other::/other" }, {}],
		[[agent], { ...started, kind: "chat" as const }, {}],
	] as const) {
		const h = harness({ agents: [...agents] });
		expect(await closeOrcaSession({ worktree: root, saved, ...caller }, h.run)).toBe(false);
		expect(h.calls.some(c => c[1] === "terminal" && c[2] === "close")).toBe(false);
	}
});

test("close requires exact terminal ownership and a confirmed stop receipt", async () => {
	const h = harness({ agents: [agent] });
	expect(await closeOrcaSession({ worktree: root, saved: started }, h.run)).toBe(true);
	const close = h.calls.find(c => c[1] === "terminal" && c[2] === "close")!;
	expect(close).toContain("term_owned");
	expect(close).not.toContain("--all");
	const failed = harness({ agents: [agent], closeFails: true });
	expect(await closeOrcaSession({ worktree: root, saved: started }, failed.run)).toBe(false);
	const wrong = harness({ agents: [agent], wrongTerminal: true });
	expect(await closeOrcaSession({ worktree: root, saved: started }, wrong.run)).toBe(false);
	expect(wrong.calls.some(c => c[1] === "terminal" && c[2] === "close")).toBe(false);
});
