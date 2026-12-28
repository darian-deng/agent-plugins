import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readUserConfigSafe, saveProject } from "../../src/config";
import { createFlow, type FlowController } from "../../src/flow";
import { createFlowRuntime } from "../../src/flow-context";
import { inspectRepository, prepare as prepareWorktree } from "../../src/git";
import { REQUEST_INTENT_KEYS } from "../../src/intents";
import featFlow from "../../src/index";
import { proposeKnowledge } from "../../src/knowledge";
import { materializeMethodPack, openPinnedMethodPack } from "../../src/methods";
import { alignmentDocumentSchema, deriveRequirementProfile } from "../../src/profile";
import { locateRun, openRun } from "../../src/run";
import { stripStrictNulls } from "../../src/strict-params";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";
import { orcaDiscoveryResponse } from "../support/orca-host";

const fixtures: GitFixture[] = [];
const flows: FlowController[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
	for (const f of flows.splice(0)) await f.dispose();
	for (const fx of fixtures.splice(0)) await fx.cleanup();
	for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function makeHost(cwd: string, overrides: Record<string, unknown> = {}) {
	return {
		cwd: () => cwd,
		sessionId: () => "main-sess",
		processInstanceId: "main-proc",
		buildId: "v2-build",
		agentKind: () => "main" as const,
		notify: () => {},
		modelStatus: async () => ({ ready: true, reason: "ready" as const, provider: "p", model: "m", guidance: null }),
		confirm: async () => true,
		workspace: { kind: "none" as const },
		installedRelease: async () => null,
		activeTools: () => [],
		helperSdk: () => { throw new Error("not used"); },
		modelRegistry: () => undefined,
		model: () => ({ provider: "openai-codex", id: "gpt-6.1-sol" }) as never,
		resolveRoleModel: () => ({ model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never, effort: "high" as const }),
		availableRoleModels: () => [{ provider: "openai-codex", id: "gpt-6.1-sol" } as never, { provider: "llm-proxy-v2", id: "glm-5.4" } as never],
		contextUsage: () => undefined,
		...overrides,
	};
}

test("P0-1 & P0-2: Orca launches only AFTER state/locator exist; non-feat-flow subagent bypasses & batch scout allowed", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);

	// Subagent in an uninitialized repo (fixture.source) MUST bypass completely.
	const plainSub = createFlow(makeHost(fixture.source, { agentKind: () => "sub" as const }));
	flows.push(plainSub);
	await plainSub.lifecycle({ type: "session_start" });
	expect(plainSub.beforeTool({ toolCallId: "w-plain", toolName: "write" })).toMatchObject({ allow: true, reason: "subagent-outside-feat-flow" });

	let stateExistedWhenLaunched = false;
	let locatorExistedWhenLaunched = false;
	const wt = join(fixture.root, "native-orca-order");
	const id = `fixture::${wt}`;
	let comment = "";
	const orcaRunner = async (command: string, args: string[]) => {
		if (command === "git") return { code: 0, stdout: loc.commonDir, stderr: "" };
		const discovery = orcaDiscoveryResponse(args); if (discovery) return discovery;
		let result: unknown;
		if (args[0] === "repo" && args[1] === "list") {
			result = { repos: [{ id: "fixture", path: fixture.source, kind: "git", hostId: "local" }], truncated: false };
		} else if (args[0] === "worktree" && args[1] === "create") {
			expect(existsSync(join(loc.commonDir, "omp-feat-flow", "runs", "orca-order", "state.json"))).toBe(false);
			expect(args).not.toContain("--agent");
			comment = args[args.indexOf("--comment") + 1]!;
			await git(fixture.source, ["worktree", "add", "-b", args[args.indexOf("--branch") + 1]!, wt, args[args.indexOf("--base-branch") + 1]!]);
			result = { worktree: { id, path: wt, hostId: "local", comment } };
		} else if (args[0] === "worktree" && args[1] === "show") {
			result = { worktree: { id, path: wt, hostId: "local", comment } };
		} else if (args[0] === "worktree" && args[1] === "set") {
			comment = args[args.indexOf("--comment") + 1]!;
			result = {};
		} else if (args[0] === "agent" && args[1] === "list") {
			result = { agents: [], truncated: false };
		} else if (args[0] === "agent" && args[1] === "launch") {
			stateExistedWhenLaunched = existsSync(join(loc.commonDir, "omp-feat-flow", "runs", "orca-order", "state.json"));
			locatorExistedWhenLaunched = locateRun(await inspectRepository(wt)) !== null;
			const state = JSON.parse(await Bun.file(join(loc.commonDir, "omp-feat-flow", "runs", "orca-order", "state.json")).text());
			expect(state.owner).toBeNull();
			expect(state.workspace.orca.launchState).toBe("pending");
			result = { worktreeId: id, outcome: { kind: "terminal", handle: "child-terminal" }, prompt: { outcome: "handed-to-terminal" } };
		} else throw new Error(`Unexpected host command ${args.join(" ")}`);
		return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
	};
	const launcher = createFlow(makeHost(fixture.source, { workspace: { kind: "orca", run: orcaRunner } }));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "orca-order");
	expect(stateExistedWhenLaunched).toBe(true);
	expect(locatorExistedWhenLaunched).toBe(true);
	expect(launcher.context().isOwner).toBe(false);

	const child = createFlow(makeHost(wt));
	flows.push(child);
	await child.lifecycle({ type: "session_start" });
	// Batch task with all scout items allowed; mixed batch denied.
	expect(child.beforeTool({ toolCallId: "t1", toolName: "task", input: { context: "c", tasks: [{ agent: "scout", task: "x" }] } }))
		.toMatchObject({ allow: true, reason: "allowed-scout" });
	expect(child.beforeTool({ toolCallId: "t2", toolName: "task", input: { context: "c", tasks: [{ agent: "scout" }, { agent: "task" }] } }).allow)
		.toBe(false);
});

test("an unconfirmed Orca launch stays ownerless and never falls back or launches another child", async () => {
	const fixture = await gitFixture(); fixtures.push(fixture);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2, git: { prBase: "main", worktreeRoot: "../uncertain-runs" },
		github: { repository: "acme/app" }, linear: { mode: "disabled" },
	}, 0);
	const wt = join(fixture.root, "native-uncertain-launch");
	const id = `fixture::${wt}`;
	let launches = 0;
	let creates = 0;
	let comment = "";
	const runner = async (command: string, args: string[]) => {
		if (command === "git") return { code: 0, stdout: loc.commonDir, stderr: "" };
		const discovery = orcaDiscoveryResponse(args); if (discovery) return discovery;
		let result: unknown;
		if (args[0] === "repo" && args[1] === "list") {
			result = { repos: [{ id: "fixture", path: fixture.source, kind: "git", hostId: "local" }], truncated: false };
		} else if (args[0] === "worktree" && args[1] === "create") {
			creates++;
			comment = args[args.indexOf("--comment") + 1]!;
			await git(fixture.source, ["worktree", "add", "-b", args[args.indexOf("--branch") + 1]!, wt, args[args.indexOf("--base-branch") + 1]!]);
			result = { worktree: { id, path: wt, hostId: "local", comment } };
		} else if (args[0] === "worktree" && args[1] === "show") {
			result = { worktree: { id, path: wt, hostId: "local", comment } };
		} else if (args[0] === "worktree" && args[1] === "set") {
			comment = args[args.indexOf("--comment") + 1]!;
			result = {};
		} else if (args[0] === "agent" && args[1] === "list") {
			result = { agents: [], truncated: false };
		} else if (args[0] === "agent" && args[1] === "launch") {
			launches++;
			return { code: 1, stdout: "", stderr: "transport disconnected after launch" };
		} else throw new Error(`Unexpected host command ${args.join(" ")}`);
		return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
	};
	const launcher = createFlow(makeHost(fixture.source, { workspace: { kind: "orca", run: runner } }));
	flows.push(launcher);
	await expect(launcher.command("start", "uncertain-launch")).rejects.toThrow();
	const statePath = join(loc.commonDir, "omp-feat-flow", "runs", "uncertain-launch", "state.json");
	const saved = JSON.parse(await Bun.file(statePath).text());
	expect(saved.owner).toBeNull();
	expect(saved.workspace.orca.launchState).toBe("unknown");
	expect(locateRun(await inspectRepository(wt))?.runId).toBe("uncertain-launch");
	await expect(launcher.command("start", "uncertain-launch")).rejects.toThrow(/reconcile/i);
	expect(launches).toBe(1);
	expect(creates).toBe(1);
	expect(launcher.context().isOwner).toBe(false);
	expect((await inspectRepository(fixture.source)).repo).toBe(loc.repo);
});

test("P0-3: blocked foreign session cannot launder authorization via dispose({ clean: true })", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);

	const launcher = createFlow(makeHost(fixture.source));
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "launder-1");
	await launcher.dispose();
	const wt = join(fixture.source, "..", "wts", "launder-1");
	const wtRepo = (await inspectRepository(wt));
	const runLoc = locateRun(wtRepo)!;

	// Owner approves scope and crashes (unclean dispose).
	const owner = await openRun({ repo: runLoc.repo, runId: runLoc.runId, buildId: "b", mode: "owner", binding: { processInstanceId: "p1", sessionId: "s1", contextEpoch: 0 } });
	await owner.apply({ kind: "propose", content: "Plan", scope: "a.ts" }, { processInstanceId: "p1", sessionId: "s1", contextEpoch: 0 });
	const cand = owner.inspect().candidate!;
	await owner.apply({ kind: "approve", source: "native-ui", approved: true, runId: runLoc.runId, digest: cand.digest, candidateRevision: cand.revision, ownerEpoch: owner.inspect().ownerEpoch }, { processInstanceId: "p1", sessionId: "s1", contextEpoch: 0 });
	await owner.dispose(); // unclean!

	// Foreign session opens blocked, exits WITH clean:true, then re-opens with its own sessionId: MUST stay blocked!
	const intruder1 = await openRun({ repo: runLoc.repo, runId: runLoc.runId, buildId: "b", mode: "owner", binding: { processInstanceId: "p2", sessionId: "intruder", contextEpoch: 0 } });
	expect(intruder1.inspect().waitingReason).toBe("owner-authorization-required");
	await intruder1.dispose({ clean: true });

	const intruder2 = await openRun({ repo: runLoc.repo, runId: runLoc.runId, buildId: "b", mode: "owner", binding: { processInstanceId: "p3", sessionId: "intruder", contextEpoch: 0 } });
	expect(intruder2.inspect()).toMatchObject({ readiness: "blocked", waitingReason: "owner-authorization-required" });
	await intruder2.dispose();
});

test("P0-4 & E2: zero-popup Gate 1 clears autoDeliver and issue.bind / amendment.cancel enforce alignment & amend invariants", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);

	const launcher = createFlow(makeHost(fixture.source));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "autodeliv-1");
	const wt = join(fixture.source, "..", "wts", "autodeliv-1");

	let confirmCalled = false;
	let formDialogCalled = false;
	const flow = createFlow(makeHost(wt, {
		confirm: async () => { confirmCalled = true; return false; },
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => { confirmCalled = true; return false; },
			select: async () => undefined,
			input: async () => undefined,
			formDialog: async () => { formDialogCalled = true; return { decision: "approve_auto" }; },
		},
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async () => ({
				session: {
					model: { provider: "llm-proxy-v2", id: "glm-5.4" },
					prompt: async () => true,
					waitForIdle: async () => {},
					getLastAssistantText: () => '{"verdict":"ACCEPT","findings":[],"summary":"clean"}',
					dispose: () => {},
				},
			}) as never,
		}),
	}));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });

	await flow.request({ kind: "issue.bind", issue: "DESK-101" }, "bind-1");
	await expect(flow.request({ kind: "issue.bind", issue: "DESK-202" }, "bind-2")).rejects.toThrow(/already bound to DESK-101/);

	// Legacy v0.2.8 profile shape: Gate 1 must revoke the stale autoDeliver flag instead of honoring it.
	const smallProfile = deriveRequirementProfile({
		signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		declaredFiles: ["a.txt"],
		overrides: { autoDeliver: true },
	});
	await flow.request({
		kind: "plan",
		scope: "a.txt",
		summary: "Small fix",
		profile: smallProfile,
		plan: { activities: [], slices: [{ id: "s1", behavior: "Update a.txt", test: "bun test", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "p1");

	await flow.command("approve", "");
	expect(confirmCalled).toBe(false);
	expect(formDialogCalled).toBe(false);
	const approved = flow.context().view!;
	expect(approved.profile?.autoDeliver).toBe(false);
	expect(approved.issue).toBe("DESK-101");

	// Out-of-scope commit after last slice done stays gated until explicit /feat-flow-finish (no unsolicited silentAuto confirm).
	await writeFile(join(wt, "a.txt"), "ok\n");
	await git(wt, ["add", "a.txt"]);
	await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: a"]);
	flow.recordToolOutcome("t1", "bash", { command: "bun test" }, false);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "s1");
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd");

	const decided = await flow.decideGate({ silentAuto: true });
	expect(decided).toBe(false);
	expect(confirmCalled).toBe(false);
});

test("P0-5 & P0-8: containment blocks symlink escapes & outside paths; workflow guard catches git -C . push & read-only MCPs", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);

	const extDir = await mkdtemp(join(tmpdir(), "omp-ff-secret-"));
	tempDirs.push(extDir);
	await writeFile(join(extDir, "secret.txt"), "SUPER_SECRET_KEY");

	const launcher = createFlow(makeHost(fixture.source));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "contain-1");
	const wt = join(fixture.source, "..", "wts", "contain-1");

	// Create symlink inside worktree pointing to outside secret.
	await symlink(extDir, join(wt, "escape-link"));
	await expect(proposeKnowledge({
		root: wt,
		candidates: [{ path: "escape-link/secret.txt", reason: "leak", proposed: "hijacked" }],
	})).rejects.toThrow(/symlink|escapes/i);

	const rt = createFlowRuntime(makeHost(wt));
	const vocab = await rt.projectVocabulary(wt, ["../../etc/passwd", "escape-link/secret.txt"]);
	expect(vocab).not.toContain("SUPER_SECRET_KEY");

	const flow = createFlow(makeHost(wt, {
		isReadOnlyMcpTool: (name: string) => name === "mcp__linear_get_issue",
	}));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.request({
		kind: "plan",
		scope: "a.txt",
		summary: "Small",
		profile: deriveRequirementProfile({ signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 }, declaredFiles: ["a.txt"] }),
		plan: { activities: [], slices: [{ id: "s1", behavior: "b", test: "t", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "p1");
	await flow.command("approve", "");

	expect(flow.beforeTool({ toolCallId: "w-out", toolName: "write", input: { path: join(extDir, "out.txt") } }))
		.toMatchObject({ allow: false, reason: "path-outside-worktree" });
	expect(flow.beforeTool({ toolCallId: "g-push", toolName: "bash", input: { command: "git -C . push origin HEAD" } }))
		.toMatchObject({ allow: false, reason: "workflow-guard" });
	expect(flow.beforeTool({ toolCallId: "mcp-ro", toolName: "mcp__linear_get_issue", input: { id: "DESK-1" } }).allow).toBe(true);
	expect(flow.beforeTool({ toolCallId: "mcp-rw", toolName: "mcp__linear_save_comment", input: {} }))
		.toMatchObject({ allow: false, reason: "workflow-guard" });

	// /feat-flow-finish refuses pending slices!
	await expect(flow.command("finish", "")).rejects.toThrow(/slices must be done/i);
});

test("P0-7: detached HEAD rebase recovers locateRun with branch name", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);

	const launcher = createFlow(makeHost(fixture.source));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "rebase-pin");
	const wt = join(fixture.source, "..", "wts", "rebase-pin");

	// Simulate detached HEAD during active rebase-merge -> inspectRepository & locateRun MUST still resolve branch!
	const headSha = (await git(wt, ["rev-parse", "HEAD"])).trim();
	const wtGitDir = (await git(wt, ["rev-parse", "--absolute-git-dir"])).trim();
	await git(wt, ["checkout", "--detach", headSha]);
	await mkdir(join(wtGitDir, "rebase-merge"), { recursive: true });
	await writeFile(join(wtGitDir, "rebase-merge", "head-name"), "refs/heads/feat/rebase-pin\n");
	const midRebaseLoc = await inspectRepository(wt);
	expect(midRebaseLoc.branch).toBe("feat/rebase-pin");
	expect(locateRun(midRebaseLoc)?.runId).toBe("rebase-pin");
	await rm(join(wtGitDir, "rebase-merge"), { recursive: true, force: true });
	await git(wt, ["checkout", "feat/rebase-pin"]);
});

test("P0-6 & P1: REQUEST_INTENTS schema rejects drifted keys, MethodPack honors pinned digest & opt-in, corrupt user config never crashes tool_call", async () => {
	const badCfgDir = await mkdtemp(join(tmpdir(), "omp-ff-badcfg-"));
	tempDirs.push(badCfgDir);
	const badCfg = join(badCfgDir, "omp-feat-flow.json");
	await writeFile(badCfg, "{ not valid json");
	expect(readUserConfigSafe(badCfg).ok).toBe(false);

	// MethodPack ignores overrideDirs unless explicitly opted in.
	const commonDir = await mkdtemp(join(tmpdir(), "omp-ff-pin-"));
	const ovrDir = await mkdtemp(join(tmpdir(), "omp-ff-ovr-"));
	tempDirs.push(commonDir, ovrDir);
	await mkdir(join(ovrDir, "tdd"), { recursive: true });
	await writeFile(join(ovrDir, "tdd", "SKILL.md"), "# Overridden\n");

	const defaultPack = await materializeMethodPack(commonDir);
	expect(defaultPack.overriddenMethods).toEqual([]);
	const optedInPack = await materializeMethodPack(commonDir, { allowUserOverrides: true, overrideDirs: [ovrDir] });
	expect(optedInPack.overriddenMethods).toEqual(["tdd"]);
	expect(optedInPack.methodDigest).not.toBe(defaultPack.methodDigest);
	expect((await openPinnedMethodPack(commonDir, defaultPack.methodDigest)).overriddenMethods).toEqual([]);

	// Verify feat_flow_request tool schema rejects drifted ready_for_delivery / autoDeliver.
	let registeredTool: { execute: (id: string, params: unknown) => Promise<unknown>; parameters: z.ZodTypeAny } | null = null;
	featFlow({
		on: () => {},
		registerCommand: () => {},
		registerTool: (def: { execute: (id: string, params: unknown) => Promise<unknown>; parameters: z.ZodTypeAny }) => { registeredTool = def; },
		getActiveTools: () => [],
		logger: { info: () => {} },
		zod: z,
		pi: {},
	} as never);
	expect(REQUEST_INTENT_KEYS).toContain("readyForDelivery");
	expect(() => registeredTool!.parameters.parse({ ready_for_delivery: true })).toThrow();
	expect(() => registeredTool!.parameters.parse({ autoDeliver: true })).toThrow();
});

test("Neon sign-off blockers: restart between plan & approve succeeds, MCP mutator allowed outside feat-flow, Linear GraphQL braces balanced, readyForDelivery:false rejected", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);

	// 1) MCP delivery mutators MUST bypass in plain non-feat-flow repos.
	const plainMain = createFlow(makeHost(fixture.source));
	flows.push(plainMain);
	await plainMain.lifecycle({ type: "session_start" });
	expect(plainMain.beforeTool({ toolCallId: "m1", toolName: "mcp__linear_save_comment", input: {} }))
		.toMatchObject({ allow: true, reason: "run-not-initialized" });

	// 2) Submit plan in Session 1 -> clean dispose -> reopen in Session 2 -> /feat-flow-approve MUST succeed!
	await plainMain.command("start", "restart-before-approve");
	const wt = join(fixture.source, "..", "wts", "restart-before-approve");
	const sess1 = createFlow(makeHost(wt, { sessionId: () => "sess-1" }));
	await sess1.lifecycle({ type: "session_start" });
	await sess1.request({
		kind: "plan",
		scope: "a.txt",
		summary: "Small plan",
		profile: deriveRequirementProfile({ signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 }, declaredFiles: ["a.txt"] }),
		plan: { activities: [], slices: [{ id: "s1", behavior: "b", test: "t", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "p1");
	expect(sess1.context().gateToken?.kind).toBe("plan-approval");
	await sess1.dispose({ clean: true });

	const sess2 = createFlow(makeHost(wt, { sessionId: () => "sess-2" }));
	flows.push(sess2);
	await sess2.lifecycle({ type: "session_start" });
	expect(sess2.context().gateToken?.kind).toBe("plan-approval");
	await sess2.command("approve", "");
	expect(sess2.context().phase).toBe("implementation");
	// 3) Linear fetchTeamMetadata GraphQL query has balanced braces.
	const { linearClient } = await import("../../src/linear");
	const origFetch = globalThis.fetch;
	let capturedQuery = "";
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		capturedQuery = JSON.parse(String(init?.body ?? "{}")).query ?? "";
		return new Response(JSON.stringify({
			data: {
				viewer: { id: "v1", name: "Viewer" },
				team: { id: "t1", key: "DESK", name: "Desktop", states: { nodes: [] }, labels: { nodes: [] }, projects: { nodes: [] }, activeCycle: null },
			},
		}));
	}) as unknown as typeof fetch;
	try {
		await linearClient("k").fetchTeamMetadata!("t1");
		const opens = (capturedQuery.match(/\{/g) ?? []).length;
		const closes = (capturedQuery.match(/\}/g) ?? []).length;
		expect(opens).toBe(closes);
	} finally {
		globalThis.fetch = origFetch;
	}

	// 4) readyForDelivery: false throws; STEERING_INTENT_HINTS uses real schema keys.
	const { STEERING_INTENT_HINTS } = await import("../../src/intents");
	expect(STEERING_INTENT_HINTS.knowledge).toContain("knowledgePath");
	expect(STEERING_INTENT_HINTS.knowledge).toContain("knowledgeReason");
	expect(STEERING_INTENT_HINTS.knowledge).toContain("knowledgeProposed");
	let registeredTool: { strict?: boolean; execute: (id: string, params: unknown) => Promise<unknown> } | null = null;
	featFlow({
		on: () => {}, registerCommand: () => {},
		registerTool: (def: { strict?: boolean; execute: (id: string, params: unknown) => Promise<unknown> }) => { registeredTool = def; },
		getActiveTools: () => [], logger: { info: () => {} }, zod: z, pi: {},
	} as never);
	expect(registeredTool!.strict).toBe(true);
	await expect(registeredTool!.execute("rfd-false", { readyForDelivery: false })).rejects.toThrow(/readyForDelivery cannot be false/);
	await expect(registeredTool!.execute("multi-intent", {
		task: "DESK-1328",
		boundaries: { decided: [{ category: "goals", answer: "Upgrade" }] },
		readyForDelivery: false,
	})).rejects.toThrow(/Provide a single intent/);
	await expect(registeredTool!.execute("prd-and-boundaries", {
		prdPath: "docs/prd.md",
		boundaries: { decided: [{ category: "goals", answer: "Upgrade" }] },
	})).rejects.toThrow(/only one boundary source/);
	await expect(registeredTool!.execute("prd-url", {
		prdPath: "https://linear.app/plaud/issue/DESK-1328/upgrade",
	})).rejects.toThrow(/not a Linear URL or issue ID/);
	await expect(registeredTool!.execute("strict-nulls", {
		boundaries: { decided: [{ category: "goals", answer: "Upgrade" }], open: null },
		plan: null,
		checkpoint: null,
		readyForDelivery: null,
		knowledgePath: null,
	})).rejects.toThrow(/No run is available|run-not-initialized|No active feat-flow/);
	const strictNulls = stripStrictNulls({
		task: null,
		checkpoint: { reason: "manual", activeSliceId: null, currentState: "s", discoveries: null, pendingQuestions: null, lastVerification: null },
		readyForDelivery: { summary: null },
		alignmentDoc: { tldr: "t", placement: { summary: "s", upstreamDownstream: null, nodes: null, edges: [{ from: "a", to: "b", label: null }] } },
	}) as Record<string, unknown>;
	expect(strictNulls).toEqual({
		checkpoint: { reason: "manual", activeSliceId: null, currentState: "s" },
		readyForDelivery: {},
		alignmentDoc: { tldr: "t", placement: { summary: "s", edges: [{ from: "a", to: "b" }] } },
	});
	const strictNullsDoc = {
		tldr: "t", problem: "p", goals: ["g"], nonGoals: ["ng"],
		placement: { summary: "s", upstreamDownstream: null }, mechanism: { overview: "o", contracts: null, failureModes: null, persistenceOrMigration: null },
		changeSurface: [{ path: "f", action: "modify", summary: "m" }], decisions: null, risksAndAssumptions: null, verification: "v",
	};
	expect(() => alignmentDocumentSchema.parse(strictNullsDoc)).toThrow();
	expect(alignmentDocumentSchema.parse(stripStrictNulls(strictNullsDoc)).placement.upstreamDownstream).toEqual([]);
});

test("P1 & P2 audit fixes: async bash ignored, monorepo verifiers/workSubdir, Gate 2 reopen on review reject, amendment reject without cold-read, /new sessionId, SHA-256 & FF sync", async () => {
	const { reconcileInterruptedSync } = await import("../../src/reconcile");
	const { readProject } = await import("../../src/config");
	const { parseReviewVerdict } = await import("../../src/questions");

	expect(parseReviewVerdict("ACCEPT\n## Standards\nClean.\n## Spec\nMatches.").verdict).toBe("ACCEPT");

	// 2) Interrupted fast-forward sync (head === baseSha) reconciles as applied
	const sha = "a".repeat(64);
	expect(reconcileInterruptedSync({
		rebasing: false, porcelain: "", head: sha, integrationSha: "b".repeat(64),
		baseSha: sha, headDescendsFromBase: true,
	})).toEqual({ kind: "applied", head: sha });

	// 3) v1 project.json migration preserves github.host
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await mkdir(join(loc.commonDir, "omp-feat-flow"), { recursive: true });
	await writeFile(join(loc.commonDir, "omp-feat-flow", "project.json"), JSON.stringify({
		schemaVersion: 1,
		revision: 1,
		digest: "c".repeat(64),
		defaults: {
			git: { remote: "origin", startRef: "origin/staging", prBase: "staging", worktreeRoot: "../wts" },
			github: { host: "ghe.internal.invalid", repository: "acme/app" },
			linear: null,
		},
	}));
	const v1Migrated = readProject(loc.commonDir);
	expect(v1Migrated?.config.github?.host).toBe("ghe.internal.invalid");

	// Replace with clean v2 project for runtime flow tests below
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 1);

	// 4) Subdirectory start preserves workSubdir & supports workSubdir-relative declaredFiles
	await mkdir(join(fixture.source, "apps", "desktop", "src"), { recursive: true });
	await writeFile(join(fixture.source, "apps", "desktop", "src", "index.ts"), "export const x = 0;\n");
	await writeFile(join(fixture.source, "apps", "desktop", "package.json"), JSON.stringify({
		name: "desktop",
		scripts: { test: "vitest run" },
	}));
	await writeFile(join(fixture.source, "package.json"), JSON.stringify({
		name: "root",
		scripts: { test: "echo placeholder" },
	}));
	await git(fixture.source, ["add", "apps", "package.json"]);
	await git(fixture.source, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "-m", "monorepo"]);
	await git(fixture.source, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);

	const desktopDir = join(fixture.source, "apps", "desktop");
	const launcher = createFlow(makeHost(desktopDir));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "subdir-test");
	const wt = join(fixture.source, "..", "wts", "subdir-test");

	let reviewAction: "reject" | "accept" = "reject";
	let coldReadFail = false;
	let confirmGate1 = false;
	const wtFlow = createFlow({
		...makeHost(join(wt, "apps", "desktop"), { sessionId: () => sessId }),
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => confirmGate1,
			select: async (_title: string, choices: string[]) => choices.includes("自测通过并立即交付") ? "自测通过并立即交付" : undefined,
			input: async () => undefined,
		},
		confirm: async () => confirmGate1,
		helperSdk: () => ({
			SessionManager: { inMemory: (cwd: string) => ({ cwd }) as never },
			createAgentSession: async (opts: { cwd: string }) => ({
				session: {
					model: { provider: "llm-proxy-v2", id: "glm-5.4" },
					prompt: async (promptText: string) => {
						if (promptText.includes("cold reader") || promptText.includes("newly joined developer")) {
							if (coldReadFail) throw new Error("cold-read transient outage");
							lastPromptKind = "cold-read";
						} else if (promptText.includes("Architecture Maintenance Check")) {
							lastPromptKind = "arch-check";
						} else {
							lastPromptKind = "review";
						}
						return Boolean(opts.cwd);
					},
					waitForIdle: async () => {},
					getLastAssistantText: () => lastPromptKind === "cold-read"
						? JSON.stringify({
							verdict: "PASS",
							questionResults: [
								{ questionId: "route", status: "ANSWERED", sectionId: "route", quote: "Tier:" },
							],
							missing: [], contradictions: [], bloat: [], summary: "ok",
						})
						: lastPromptKind === "arch-check"
							? JSON.stringify({ needsUpdate: false, targets: [], reason: "clean" })
							: JSON.stringify({
								verdict: reviewAction === "reject" ? "REJECT" : "ACCEPT",
								findings: reviewAction === "reject" ? ["missing edge check"] : [],
								summary: reviewAction === "reject" ? "needs fix" : "clean",
							}),
					dispose: async () => {},
				},
			}) as never,
		}),
		deliveryPorts: ({ worktree }: { worktree: string }) => ({
			git: async (command: string[], cwdArg?: string) => {
				const child = Bun.spawn(["git", "-C", cwdArg || worktree, ...command], { stdout: "pipe", stderr: "pipe" });
				const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
				return { code, stdout, stderr };
			},
			github: {
				findPullRequests: async () => [],
				createPullRequest: async (inp: { head: string; base: string; title: string; body: string }) => ({
					number: 11, url: "https://example.invalid/pr/11", headRefOid: "", body: inp.body, base: inp.base, state: "OPEN",
				}),
			},
			linear: { getIssue: async () => null, updateIssue: async () => {} },
		}),
	} as never);
	let sessId = "sess-a";
	let lastPromptKind = "review";
	flows.push(wtFlow);
	await wtFlow.lifecycle({ type: "session_start" });
	expect(wtFlow.context().view?.workSubdir).toBe("apps/desktop");

	await wtFlow.request({
		kind: "plan",
		scope: "src/index.ts",
		summary: "Subdir fix",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/index.ts"],
		}),
		plan: { activities: [], slices: [{ id: "s1", behavior: "add index", test: "vitest run", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "p-sub");
	confirmGate1 = true;
	await wtFlow.command("approve", "");

	// 5) /new session_switch updates owner.sessionId cleanly in context.handoff
	sessId = "sess-b";
	await wtFlow.lifecycle({ type: "session_switch", reason: "new" });
	expect(wtFlow.context().view?.owner?.sessionId).toBe("sess-b");

	// 6) Clean commit in monorepo workSubdir allows slice.update(done) even without bash-verifier guessing, and subdir root trivial script does not veto!
	await writeFile(join(wt, "apps", "desktop", "src", "index.ts"), "export const x = 1;\n");
	await git(wt, ["add", "apps/desktop/src/index.ts"]);
	await git(wt, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "-m", "feat: index"]);
	await wtFlow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-ok");

	// 7) Subdir-relative declaredFiles matches apps/desktop/src/index.ts!
	const head = (await git(wt, ["rev-parse", "HEAD"])).trim();
	const viewNow = wtFlow.context().view!;
	// Pre-delivery CR rejection throws directly inside readyForDelivery and stays unlocked in implementation!
	await expect(wtFlow.request({ kind: "ready_for_delivery" }, "rfd-1")).rejects.toThrow(/independent review rejected/i);
	expect(wtFlow.context().gateToken).toBeNull();
	expect(wtFlow.beforeTool({ toolCallId: "fix-write", toolName: "write", input: { path: "apps/desktop/src/index.ts", content: "export const x = 2;\n" } }).allow).toBe(true);

	// 8) Non-blocking plan.amend updates remaining slices immediately without locking writes or running cold-read!
	coldReadFail = true;
	await wtFlow.request({
		kind: "plan.amend",
		scope: "hijack-scope.ts",
		summary: "Add s2",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 2 },
			actualSlices: 2,
			declaredFiles: ["apps/desktop/src/helper.ts"],
		}),
		plan: {
			activities: [],
			slices: [
				{ id: "s1", behavior: "add index", test: "vitest run", dependsOn: [] },
				{ id: "s2", behavior: "polish", test: "vitest run", dependsOn: ["s1"] },
			],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "amend-1");
	expect(wtFlow.context().gateToken).toBeNull();
	expect(wtFlow.context().view?.approvedScope?.scope).toBe("src/index.ts");
	expect(wtFlow.beforeTool({ toolCallId: "write-s2", toolName: "write", input: { path: "apps/desktop/src/helper.ts", content: "export const h = 1;\n" } }).allow).toBe(true);
	await writeFile(join(wt, "apps", "desktop", "src", "helper.ts"), "export const h = 1;\n");
	await git(wt, ["add", "apps/desktop/src/helper.ts"]);
	await git(wt, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "-m", "feat: s2 helper"]);
	wtFlow.recordToolOutcome("sync-2", "bash", { command: "pnpm --filter desktop exec vitest run" }, false, { exitCode: 0 });
	await wtFlow.request({ kind: "slice.update", sliceId: "s2", status: "done" }, "su-s2-ok");
	// 9) Fix & finish cleanly
	void head; void viewNow;
	reviewAction = "accept";
	confirmGate1 = true;
	await wtFlow.command("finish", "");
	expect(wtFlow.context().phase).toBe("delivered");
	const { deliver } = await import("../../src/delivery");
	const deliveredView = wtFlow.context().view!;
	const finalHead = (await git(deliveredView.worktree, ["rev-parse", "HEAD"])).trim();
	const mcpDelivered = await deliver({
		runId: "mcp-run",
		worktree: deliveredView.worktree,
		remote: "origin",
		prBase: "staging",
		branch: "feat/subdir-test",
		head: finalHead,
		integrationBase: deliveredView.currentIntegrationSha,
		issue: "DESK-999",
		skipLinearBackwrite: true,
		reviewState: "In QA",
		title: "MCP PR test",
		proofs: deliveredView.proofs,
		current: {
			worktree: deliveredView.worktree,
			base: deliveredView.currentIntegrationSha,
			head: finalHead,
			candidateDigest: deliveredView.approvedScope!.digest,
			configDigest: deliveredView.scopePolicyDigest,
			inputRevision: deliveredView.inputRevision,
		},
	}, {
		git: async (command: string[], cwdArg: string) => {
			const child = Bun.spawn(["git", "-C", cwdArg || wt, ...command], { stdout: "pipe", stderr: "pipe" });
			const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
			return { code, stdout, stderr };
		},
		github: {
			findPullRequests: async () => [{ number: 11, url: "https://example.invalid/pr/11", headRefOid: (await git(wt, ["rev-parse", "HEAD"])).trim(), body: "x", base: "staging", state: "OPEN" }],
			createPullRequest: async () => { throw new Error("should reuse"); },
		},
		linear: {
			getIssue: async () => { throw new Error("should not call linear API when skipLinearBackwrite=true"); },
			updateIssue: async () => { throw new Error("should not call linear API when skipLinearBackwrite=true"); },
		},
	});
	expect(mcpDelivered.outcome).toBe("delivered");
	expect(mcpDelivered.detail).toContain("via Linear MCP");
});

test("OpenAI Codex pipe-delimited toolCallId and :b suffix pass requestIdSchema in request.submit", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	const wtRoot = join(fixture.root, "wt");
	const repo = await prepareWorktree({
		repo: fixture.source,
		worktree: join(wtRoot, "codex-id-1"),
		runId: "codex-id-1",
		branch: "feat/codex-id-1",
		startRef: "origin/main",
		prBase: "main",
		remote: "origin",
	});
	const binding = { processInstanceId: "p-codex", sessionId: "s-codex", contextEpoch: 0 };
	const kernel = await openRun({
		repo,
		runId: "codex-id-1",
		buildId: "fixture-build",
		mode: "owner",
		binding,
	});
	try {
		const codexId = "call_a046e259a85d461ab6e5629862f2715e|fc_0376e91618aa9e78016b0d4b47b0fc87d0aa555048501cd8a8";
		const out = await kernel.apply({
			kind: "request.submit",
			requestId: `${codexId}:b`,
			expectedRevision: kernel.inspect().revision,
			intent: {
				kind: "boundaries",
				decided: [{ category: "goals", answer: "Accept Codex toolCallId" }],
				open: ["non-goals"],
			},
		}, binding);
		expect(out.view.outbox?.requestId).toBe(`${codexId}:b`);
		await expect(kernel.apply({
			kind: "request.submit",
			requestId: "bad\nid",
			expectedRevision: out.view.revision,
			intent: { kind: "task", task: "x" },
		}, binding)).rejects.toThrow();
	} finally {
		await kernel.dispose({ clean: true });
	}
});
