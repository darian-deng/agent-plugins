import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { saveProject } from "../../src/config";
import { createFlow, type FlowController } from "../../src/flow";
import { inspectRepository } from "../../src/git";
import featFlow from "../../src/index";
import { deriveRequirementProfile, parseSealedAlignmentDoc, type AlignmentDocument } from "../../src/profile";
import { executePrototypeAction, inspectPrototype, type PrototypeReference } from "../../src/prototype";
import { locateRun, openRun, RunKernel } from "../../src/run";
import { buildAlignmentReadModel } from "../../src/tech-design";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";

const fixtures: GitFixture[] = [];
const flows: FlowController[] = [];
const kernels: RunKernel[] = [];
const tempDirs: string[] = [];

const origProtoRoot = process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT;

afterEach(async () => {
	for (const f of flows.splice(0)) await f.dispose({ clean: true }).catch(() => {});
	for (const k of kernels.splice(0)) await k.dispose({ clean: true }).catch(() => {});
	for (const fx of fixtures.splice(0)) await fx.cleanup();
	for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true }).catch(() => {});
	if (origProtoRoot === undefined) delete process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT;
	else process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT = origProtoRoot;
});

function makeHost(cwd: string, overrides: Record<string, unknown> = {}) {
	return {
		cwd: () => cwd,
		sessionId: () => "main-sess",
		processInstanceId: "main-proc",
		buildId: "v050-build",
		agentKind: () => "main" as const,
		notify: () => {},
		modelStatus: async () => ({ ready: true, reason: "ready" as const, provider: "p", model: "m", guidance: null }),
		confirm: async () => true,
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => true,
			select: async (_title: string, opts: string[]) => opts[0],
			input: async () => undefined,
		},
		workspace: { kind: "none" as const },
		installedRelease: async () => null,
		activeTools: () => [],
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) },
			createAgentSession: async () => {
				let lastPrompt = "";
				return {
					session: {
						model: { provider: "llm-proxy-v2", id: "glm-5.4" },
						prompt: async (text: string) => { lastPrompt = text; return true; },
						waitForIdle: async () => {},
						getLastAssistantText: () => lastPrompt.includes("questionResults")
							? JSON.stringify({
								verdict: "PASS",
								questionResults: [
									{ questionId: "q1", status: "ANSWERED", sectionId: "tldr", quote: "Prototype backed alignment" },
									{ questionId: "q2", status: "ANSWERED", sectionId: "workflow", quote: "Tier:" },
									{ questionId: "q3", status: "ANSWERED", sectionId: "goals", quote: "Deliver selected variant" },
									{ questionId: "q4", status: "ANSWERED", sectionId: "placement", quote: "src/ui/Page.tsx" },
									{ questionId: "q5", status: "ANSWERED", sectionId: "mechanism", quote: "Reuse PrimaryButton" },
									{ questionId: "q6", status: "ANSWERED", sectionId: "change-surface", quote: "src/ui/Page.tsx" },
									{ questionId: "q7", status: "ANSWERED", sectionId: "verification", quote: "bun test" },
								],
								missing: [],
								contradictions: [],
								bloat: [],
								summary: "All core sections clear.",
							})
							: lastPrompt.includes("Architecture Maintenance Check")
								? JSON.stringify({ needsUpdate: false, targets: [], reason: "Clean." })
								: '{"verdict":"ACCEPT","findings":[],"summary":"Clean."}',
						dispose: () => {},
					},
				};
			},
		}) as never,
		modelRegistry: () => undefined,
		model: () => ({ provider: "openai-codex", id: "gpt-6.1-sol" }) as never,
		resolveRoleModel: () => ({ model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never, effort: "high" as const }),
		availableRoleModels: () => [{ provider: "openai-codex", id: "gpt-6.1-sol" } as never, { provider: "llm-proxy-v2", id: "glm-5.4" } as never],
		contextUsage: () => ({ tokens: 10000, contextWindow: 100000, percent: 10 }),
		...overrides,
	};
}

function makeFakePi(helperSdkOverride?: unknown) {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
	const sentMessages: Array<{ msg: Record<string, unknown>; options?: Record<string, unknown> | undefined }> = [];
	let wakeNotify: (() => void) | null = null;
	const nextWakeMessage = () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		wakeNotify = resolve;
		return promise;
	};
	let toolDef: { name: string; parameters?: z.ZodTypeAny; execute: (id: string, params: unknown) => Promise<unknown> } | null = null;
	const pi = {
		on: (name: string, fn: (...args: unknown[]) => unknown) => { handlers.set(name, fn); },
		registerCommand: (name: string, def: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, def);
		},
		registerTool: (def: { name: string; parameters?: z.ZodTypeAny; execute: (id: string, params: unknown) => Promise<unknown> }) => {
			toolDef = def;
		},
		getActiveTools: () => [],
		getAllTools: () => [],
		setModel: async () => true,
		setThinkingLevel: () => {},
		sendMessage: (msg: Record<string, unknown>, options?: Record<string, unknown>) => {
			sentMessages.push({ msg, options });
			const notify = wakeNotify;
			wakeNotify = null;
			notify?.();
		},
		logger: { info: () => {} },
		zod: z,
		pi: helperSdkOverride ?? {},
	};
	featFlow(pi as never);
	return { handlers, commands, sentMessages, nextWakeMessage, toolDef: toolDef! };
}
const fakeGhAuthentication = `
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ hosts: { "github.com": [{ login: "fixture-user", active: true, state: "success" }] } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "token") {
  if (args[args.indexOf("--user") + 1] !== "fixture-user") process.exit(1);
  console.log("gho_fake_fixture_token");
  process.exit(0);
}
if (args[0] === "api") {
  if (process.env.GH_TOKEN !== "gho_fake_fixture_token") process.exit(1);
  const endpoint = args.find(arg => arg.startsWith("/"));
  if (endpoint === "/user") {
    console.log(JSON.stringify({ login: "fixture-user" }));
    process.exit(0);
  }
  if (endpoint === "/repos/acme/app") {
    console.log(JSON.stringify({ full_name: "acme/app", permissions: { pull: true, push: true } }));
    process.exit(0);
  }
  process.exit(1);
}
`;


function sampleAlignmentDoc(protoRef?: PrototypeReference): AlignmentDocument {
	return {
		tldr: "Prototype backed alignment for Page filter controls",
		problem: "Users lack quick status filter on Page",
		goals: ["Deliver selected variant with existing controls"],
		nonGoals: ["Do not redesign navigation shell"],
		placement: {
			summary: "Render inside src/ui/Page.tsx using PrimaryButton",
			upstreamDownstream: ["Page -> FilterBar -> PrimaryButton"],
			constraints: ["Keep existing theme tokens"],
			nodes: [{ id: "page", label: "Page", kind: "focal" }],
			edges: [],
		},
		mechanism: {
			overview: "Reuse PrimaryButton inside FilterBar",
			contracts: ["Filter state updates URL query"],
			failureModes: ["Empty results show empty state banner"],
			persistenceOrMigration: "None",
		},
		changeSurface: [{ path: "src/ui/Page.tsx", action: "modify", summary: "Add filter controls" }],
		decisions: [],
		risksAndAssumptions: ["Checked real component layout"],
		verification: "bun test",
		productDesign: {
			route: "design",
			evidence: [{ claim: "PrimaryButton exists", basis: "source", reference: "src/ui/Page.tsx" }],
			existingComponents: ["PrimaryButton"],
			userTasks: ["Filter list by status"],
			states: ["default", "empty", "loading"],
			handoff: ["Bind filter to URL search param"],
			...(protoRef ? { prototype: protoRef } : {}),
		},
	};
}

async function setupProjectAndRun(runSlug: string, linearCfg: { mode: "disabled" | "optional" | "required"; routingMetadata?: boolean } = { mode: "disabled" }) {
	const protoRoot = await mkdtemp(join(tmpdir(), "omp-ff-proto-root-"));
	tempDirs.push(protoRoot);
	process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT = protoRoot;

	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: linearCfg,
	}, 0);
	const launcher = createFlow(makeHost(fixture.source));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", runSlug);
	const wt = join(fixture.source, "..", "wts", runSlug);
	return { fixture, loc, wt, protoRoot };
}

test("partial boundaries preserve user answers and small plans reject unresolved boundaries", async () => {
	const { wt } = await setupProjectAndRun("partial-small");
	const origCwd = process.cwd();
	process.chdir(wt);
	try {
		const { handlers, toolDef } = makeFakePi();
		const ctx = {
			hasUI: true,
			cwd: wt,
			agent: { kind: "main" as const, id: "Main", depth: 0 },
			sessionManager: { getSessionId: () => "sess-partial" },
			models: { current: () => ({ provider: "p", id: "m" }), list: () => [{ provider: "p", id: "m" }, { provider: "r", id: "reviewer-m" }], resolve: () => ({ provider: "p", id: "m" }) },
			modelRegistry: { getApiKeyForProvider: async () => "sk" },
			getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
			isIdle: () => true,
			ui: { notify: () => {}, confirm: async () => true, select: async (_t: string, o: string[]) => o[0], input: async () => undefined, setStatus: () => {}, setWidget: () => {} },
		};
		await (handlers.get("session_start") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_start" }, ctx);

		// Round 1: goals + non-goals
		await toolDef.execute("b-r1", {
			boundaries: {
				decided: [
					{ category: "goals", answer: "User goal R1" },
					{ category: "non-goals", answer: "User non-goal R1" },
				],
			},
		});
		// Round 2: partial resubmission adds business-boundary and overrides goals, keeping non-goals!
		await toolDef.execute("b-r2", {
			boundaries: {
				decided: [
					{ category: "goals", answer: "User goal R2" },
					{ category: "business-boundary", answer: "User biz R2" },
				],
			},
		});
		// A small plan must not silently decide the user's remaining acceptance boundary.
		const partialPlan = {
			boundaries: {
				decided: [{ category: "error-path", answer: "User error R3" }],
			},
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["a.txt"],
			proposalScope: "a.txt",
			summary: "Small partial fix",
			plan: {
				activities: [],
				slices: [{ id: "s1", behavior: "fix a", test: "bun test a.test.ts", dependsOn: [] }],
				invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
			},
		};
		await expect(toolDef.execute("bp-small", partialPlan)).rejects.toThrow(/boundar|open|acceptance/i);
		const accepted = await toolDef.execute("bp-complete", {
			...partialPlan,
			boundaries: { decided: [{ category: "acceptance", answer: "User acceptance R4" }] },
		}) as { content: Array<{ text: string }> };
		expect(accepted.content[0]?.text).toContain("/feat-flow-approve");
		expect(accepted.content[0]?.text).toContain("未批准");
		expect(accepted.content[0]?.text).toContain("html:");
		expect(accepted.content[0]?.text).toContain("失效");
		expect(accepted.content[0]?.text).toContain("重新对齐");
		const unchangedBoundaries = await toolDef.execute("bp-unchanged", {
			...partialPlan,
			summary: "Small partial fix with clearer presentation",
			boundaries: { decided: [{ category: "acceptance", answer: "User acceptance R4" }] },
		}) as { content: Array<{ text: string }> };
		expect(unchangedBoundaries.content[0]?.text).toContain("/feat-flow-approve");
		expect(unchangedBoundaries.content[0]?.text).not.toContain("边界已更新");

		const loc = locateRun(await inspectRepository(wt))!;
		const k = await openRun({ repo: loc.repo, runId: loc.runId, buildId: "v050", mode: "inspect", binding: { processInstanceId: "p", sessionId: "s", contextEpoch: 0 } });
		kernels.push(k);
		const view = k.inspect();
		const candidateBeforeStatus = view.candidate;
		const tokenBeforeStatus = view.gateToken;
		const status = await toolDef.execute("host-status", { prototype: { action: "status" } }) as { content: Array<{ text: string }> };
		expect(status.content[0]?.text).toContain("Host runtime");
		expect(k.inspect().candidate).toEqual(candidateBeforeStatus);
		expect(k.inspect().gateToken).toEqual(tokenBeforeStatus);
		expect(k.inspect().prototype).toBeNull();
		expect(view.grilling?.open).toEqual([]);
		const byCat = new Map(view.grilling?.decided.map(d => [d.category, d.answer]));
		expect(byCat.get("goals")).toBe("User goal R2");
		expect(byCat.get("non-goals")).toBe("User non-goal R1");
		expect(byCat.get("business-boundary")).toBe("User biz R2");
		expect(byCat.get("error-path")).toBe("User error R3");
		expect(byCat.get("acceptance")).toBe("User acceptance R4");
		const reopened = await toolDef.execute("b-reopen", {
			boundaries: { decided: [], open: ["goals"] },
		}) as { content: Array<{ text: string }> };
		expect(reopened.content[0]?.text).toContain("失效");
		expect(reopened.content[0]?.text).toContain("重新对齐");
		expect(k.inspect().grilling?.open).toEqual(["goals"]);
		expect(k.inspect().grilling?.decided.some(d => d.category === "goals")).toBe(false);
		await expect(toolDef.execute("bp-reopen", {
			...partialPlan,
			boundaries: { decided: [], open: ["acceptance"] },
		})).rejects.toThrow(/boundar|open|acceptance/i);
		expect(k.inspect().grilling?.open).toContain("acceptance");
		await expect(toolDef.execute("b-conflict", {
			boundaries: { decided: [{ category: "goals", answer: "Conflicting goal" }], open: ["goals"] },
		})).rejects.toThrow();
		const changedTask = await toolDef.execute("task-change", { task: "A different requirement" }) as { content: Array<{ text: string }> };
		expect(changedTask.content[0]?.text).toContain("失效");
		expect(changedTask.content[0]?.text).toContain("重新对齐");
		expect(changedTask.content[0]?.text).toContain("未批准");
		expect(k.inspect().grilling?.decided).toEqual([]);
		await (handlers.get("session_shutdown") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_shutdown" }, ctx);
	} finally {
		process.chdir(origCwd);
	}
});

test("activity authorization follows the real owner/context and survives commands and stop", async () => {
	const { wt } = await setupProjectAndRun("activity-owner");
	const confirmations: string[] = [];
	const ui = {
		hasUI: true, notify: () => {},
		confirm: async (title: string) => { confirmations.push(title); return true; },
		select: async (_title: string, options: string[]) => options[0],
		input: async () => undefined,
	};
	const flow = createFlow(makeHost(wt, { ui }));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.request({ kind: "prototype", action: {
		action: "start", question: "Activity consent", variants: [{ id: "v1", name: "One", rationale: "Compare" }],
	} }, "activity-start");
	const run = (controller: FlowController, text: string) => controller.request({
		kind: "prototype", action: { action: "run", argv: [process.execPath, "-e", `console.log(${JSON.stringify(text)})`] },
	}, `activity-${text}`);
	expect((await run(flow, "first-real-command")).advisory).toContain("first-real-command");
	expect((await run(flow, "second-real-command")).advisory).toContain("second-real-command");
	await flow.request({ kind: "prototype", action: { action: "run", argv: [process.execPath, "-e", "require('node:net').createServer().listen(0, '127.0.0.1')"], preview: true } }, "activity-preview");
	expect(flow.context().view?.prototype?.hasProcess).toBe(true);
	await flow.request({ kind: "prototype", action: { action: "stop" } }, "activity-stop");
	expect(flow.context().view?.prototype?.hasProcess).toBe(false);
	expect((await run(flow, "after-stop")).advisory).toContain("after-stop");
	expect(confirmations).toHaveLength(1);
	expect((await flow.request({ kind: "prototype", action: { action: "status" } }, "activity-status")).advisory)
		.toContain("Execution authorization: active");

	// No preview exists: /clear must still revoke the old activity grant.
	await flow.lifecycle({ type: "session_clear" });
	expect((await flow.request({ kind: "prototype", action: { action: "status" } }, "activity-cleared-status")).advisory)
		.toContain("Execution authorization: required");
	expect((await run(flow, "new-context-command")).advisory).toContain("new-context-command");
	expect(confirmations).toHaveLength(2);
	await flow.dispose({ clean: true });

	// Same process module, different real owner binding: an old grant cannot transfer.
	const next = createFlow(makeHost(wt, { ui, processInstanceId: "next-proc", sessionId: () => "next-session" }));
	flows.push(next);
	await next.lifecycle({ type: "session_start" });
	expect((await next.request({ kind: "prototype", action: { action: "status" } }, "activity-next-status")).advisory)
		.toContain("Execution authorization: required");
	expect((await run(next, "new-owner-command")).advisory).toContain("new-owner-command");
	expect((await run(next, "new-owner-second-command")).advisory).toContain("new-owner-second-command");
	expect(confirmations).toHaveLength(3);
});

test("late activity confirmation is fenced before the next owner can authorize commands", async () => {
	const { wt, protoRoot } = await setupProjectAndRun("activity-late-owner");
	let confirmations = 0;
	const entered = Promise.withResolvers<void>();
	const consent = Promise.withResolvers<boolean>();
	const old = createFlow(makeHost(wt, { ui: {
		hasUI: true, notify: () => {},
		confirm: async () => {
			confirmations += 1;
			if (confirmations === 2) { entered.resolve(); return consent.promise; }
			return true;
		},
		select: async (_title: string, options: string[]) => options[0], input: async () => undefined,
	} }));
	flows.push(old);
	await old.lifecycle({ type: "session_start" });
	await old.request({ kind: "prototype", action: {
		action: "start", question: "Late consent", variants: [{ id: "v1", name: "One", rationale: "Compare" }],
	} }, "late-start");
	await old.lifecycle({ type: "session_clear" });
	const marker = join(protoRoot, "stale-command-marker");
	const pending = old.request({ kind: "prototype", action: {
		action: "run", argv: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed')`],
	} }, "late-run");
	const rejected = pending.then(
		() => { throw new Error("Stale activity command unexpectedly executed."); },
		error => { expect(String(error)).toMatch(/no longer current|context changed/i); },
	);
	await entered.promise;
	await old.dispose({ clean: true });

	let nextConfirmations = 0;
	const next = createFlow(makeHost(wt, {
		processInstanceId: "late-next-proc", sessionId: () => "late-next-session",
		ui: {
			hasUI: true, notify: () => {},
			confirm: async () => { nextConfirmations += 1; return true; },
			select: async (_title: string, options: string[]) => options[0], input: async () => undefined,
		},
	}));
	flows.push(next);
	await next.lifecycle({ type: "session_start" });
	// Per-run serialization keeps the new owner's action queued until the stale callback settles.
	const first = next.request({ kind: "prototype", action: { action: "run", argv: [process.execPath, "-e", "console.log('next-owner-first')"] } }, "late-next-first");
	consent.resolve(true);
	await rejected;
	expect((await first).advisory).toContain("next-owner-first");
	await expect(readFile(marker, "utf8")).rejects.toThrow(/ENOENT/);
	expect((await next.request({ kind: "prototype", action: { action: "status" } }, "late-next-status")).advisory)
		.toContain("Execution authorization: active");
	const second = await next.request({ kind: "prototype", action: { action: "run", argv: [process.execPath, "-e", "console.log('next-owner-second')"] } }, "late-next-second");
	expect(second.advisory).toContain("next-owner-second");
	expect(nextConfirmations).toBe(1);
});

test("blocked clear revokes activity authorization without a process or context handoff", async () => {
	const { wt } = await setupProjectAndRun("activity-blocked-clear");
	let confirmations = 0;
	const flow = createFlow(makeHost(wt, { ui: {
		hasUI: true, notify: () => {},
		confirm: async () => { confirmations += 1; return true; },
		select: async (_title: string, options: string[]) => options[0], input: async () => undefined,
	} }));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.request({ kind: "prototype", action: {
		action: "start", question: "Blocked clear", variants: [{ id: "v1", name: "One", rationale: "Compare" }],
	} }, "blocked-start");
	const loc = locateRun(await inspectRepository(wt))!;
	const path = join(loc.repo.commonDir, "omp-feat-flow", "runs", loc.runId, "state.json");
	const original = JSON.parse(await readFile(path, "utf8"));
	await writeFile(path, JSON.stringify({ ...original, readiness: "blocked", waitingReason: "fixture-blocked" }));
	expect(flow.context().readiness).toBe("blocked");
	await flow.lifecycle({ type: "session_clear" });
	const afterClear = JSON.parse(await readFile(path, "utf8"));
	expect(afterClear.owner).toEqual(original.owner);
	expect(afterClear.ownerEpoch).toBe(original.ownerEpoch);
	expect(afterClear.readiness).toBe("blocked");
	await writeFile(path, JSON.stringify({ ...afterClear, readiness: original.readiness, waitingReason: original.waitingReason }));
	expect((await flow.request({ kind: "prototype", action: { action: "status" } }, "blocked-status")).advisory)
		.toContain("Execution authorization: required");
	const run = await flow.request({ kind: "prototype", action: { action: "run", argv: [process.execPath, "-e", "console.log('after-blocked-clear')"] } }, "blocked-run");
	expect(run.advisory).toContain("after-blocked-clear");
	expect(confirmations).toBe(2);
});

test("prototype lifecycle: alignment guards stay closed, active/stop-only blocks Gate 1 (incl small), start/write invalidate unapproved candidate, post-approval blocks until reopen", async () => {
	const { wt } = await setupProjectAndRun("proto-gates");
	let pct = 10;
	let hasUi = true;
	const flow = createFlow(makeHost(wt, {
		contextUsage: () => ({ tokens: pct * 1000, contextWindow: 100000, percent: pct }),
		ui: {
			get hasUI() { return hasUi; },
			notify: () => {},
			confirm: async () => true,
			select: async (_t: string, opts: string[]) => opts[0],
			input: async () => undefined,
		},
	}));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });

	// Ordinary alignment tools stay closed!
	expect(flow.beforeTool({ toolCallId: "b1", toolName: "bash", input: { command: "echo hi" } })).toMatchObject({ allow: false, reason: "scope-not-approved" });
	expect(flow.beforeTool({ toolCallId: "w1", toolName: "write", input: { path: "x.ts", content: "1" } })).toMatchObject({ allow: false, reason: "scope-not-approved" });
	expect(flow.beforeTool({ toolCallId: "t1", toolName: "task", input: { agent: "task" } })).toMatchObject({ allow: false, reason: "scope-not-approved" });

	// Submit boundaries + small plan candidate BEFORE prototype
	await flow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "Build filter" },
			{ category: "non-goals", answer: "No shell changes" },
			{ category: "business-boundary", answer: "Page only" },
			{ category: "error-path", answer: "Show error state" },
			{ category: "acceptance", answer: "Tests pass" },
		],
		open: [],
	}, "b-init");
	const smallProfile = deriveRequirementProfile({
		signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		declaredFiles: ["src/ui/Page.tsx"],
	});
	await flow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Pre-proto small plan",
		profile: smallProfile,
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "add filter", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "p-pre");
	expect(flow.context().gateToken?.kind).toBe("plan-approval");

	// Starting prototype INVALIDATES existing unapproved candidate + gateToken, while preserving decided boundaries!
	const startRes = await flow.request({
		kind: "prototype",
		action: {
			action: "start",
			question: "List vs focus filter layout?",
			variants: [
				{ id: "v1", name: "List", rationale: "Compact scan" },
				{ id: "v2", name: "Focus", rationale: "Guided flow" },
			],
		},
	}, "proto-start");
	expect(startRes.advisory).toContain("Started isolated prototype");
	expect(flow.context().view?.candidate).toBeNull();
	expect(flow.context().gateToken).toBeNull();
	expect(flow.context().view?.grilling?.decided).toHaveLength(5);
	expect(flow.context().view?.prototype?.status).toBe("active");

	// Write + preview run + stop (hasProcess becomes false, status stays active)
	await flow.request({
		kind: "prototype",
		action: {
			action: "write",
			files: [{
				path: "proto-preview.mjs",
				content: "process.on('SIGTERM', () => process.exit(0)); const keep = () => {}; const t = setInterval(keep, 60000); void t;\n",
			}],
		},
	}, "proto-write");
	await flow.request({
		kind: "prototype",
		action: { action: "run", argv: [process.execPath, "proto-preview.mjs"], preview: true },
	}, "proto-run");
	expect(flow.context().view?.prototype?.hasProcess).toBe(true);

	// Stop is permitted even with hasUI: false for live owned handle!
	hasUi = false;
	await expect(flow.request({ kind: "prototype", action: { action: "write", files: [{ path: "a.txt", content: "x" }] } }, "proto-noui-write"))
		.rejects.toThrow(/hasUI/i);
	const stopRes = await flow.request({ kind: "prototype", action: { action: "stop" } }, "proto-stop");
	expect(stopRes.advisory).toContain("Stopped prototype process");
	expect(flow.context().view?.prototype).toMatchObject({ status: "active", hasProcess: false });
	hasUi = true;

	// Context >= 75% hard cutoff blocks mutating prototype actions in BOTH beforeTool and flow.request!
	pct = 76;
	expect(flow.beforeTool({ toolCallId: "hc-proto", toolName: "feat_flow_request", input: { prototype: { action: "complete", notes: "n", componentRefs: [], states: [], assumptions: [] } } }))
		.toMatchObject({ allow: false, reason: "context-hard-cutoff-checkpoint-required" });
	await expect(flow.request({ kind: "prototype", action: { action: "discard" } }, "proto-hc"))
		.rejects.toThrow(/hard cutoff/i);
	pct = 10;

	// Re-submit small-tier plan while prototype is active (even with no process!) -> Gate 1 approve MUST refuse & ordinary tools stay locked!
	await flow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Plan while active",
		profile: smallProfile,
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "add filter", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "p-active");
	await expect(flow.command("approve", "")).rejects.toThrow(/active/i);
	await expect(flow.decideGate()).rejects.toThrow(/active/i);
	expect(flow.context().phase).toBe("alignment");
	expect(flow.beforeTool({ toolCallId: "w-locked", toolName: "write", input: { path: "src/ui/Page.tsx", content: "x" } }))
		.toMatchObject({ allow: false, reason: "scope-not-approved" });

	// Discard prototype -> re-submit small plan -> approve enters implementation -> prototype refused until reopen!
	await flow.request({ kind: "prototype", action: { action: "discard" } }, "proto-discard");
	expect(flow.context().view?.prototype?.status).toBe("abandoned");
	await flow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Approved after discard",
		profile: smallProfile,
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "add filter", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "p-after-discard");
	await flow.command("approve", "");
	expect(flow.context().phase).toBe("implementation");
	await expect(flow.request({ kind: "prototype", action: { action: "status" } }, "proto-in-impl"))
		.rejects.toThrow(/alignment|reopen/i);
	await flow.command("start", "reopen");
	expect(flow.context().phase).toBe("alignment");
	const statusAfterReopen = await flow.request({ kind: "prototype", action: { action: "status" } }, "proto-reopened");
	expect((statusAfterReopen.advisory ?? "").toLowerCase()).toContain("discarded");
});

test("completed ref sealing, tamper & forged certificate rejection, cross-run replay block, retained drift tolerance, and amendments retain productDesign & reject stale invalidated refs", async () => {
	const { wt } = await setupProjectAndRun("proto-seal");
	const flow = createFlow(makeHost(wt));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });

	await flow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "Deliver filter UI" },
			{ category: "non-goals", answer: "No nav rewrite" },
			{ category: "business-boundary", answer: "Page only" },
			{ category: "error-path", answer: "Show banner" },
			{ category: "acceptance", answer: "Tests pass" },
		],
		open: [],
	}, "b1");

	await flow.request({
		kind: "prototype",
		action: {
			action: "start",
			question: "Variant?",
			variants: [
				{ id: "compact", name: "Compact", rationale: "Dense" },
				{ id: "cards", name: "Cards", rationale: "Visual" },
			],
		},
	}, "ps");
	await flow.request({
		kind: "prototype",
		action: { action: "write", files: [{ path: "proto.tsx", content: "export const Demo = () => null;\n" }] },
	}, "pw");
	const comp = await flow.request({
		kind: "prototype",
		action: {
			action: "complete",
			notes: "Verified Compact variant",
			componentRefs: ["PrimaryButton"],
			states: ["default", "loading"],
			assumptions: ["Stubbed API"],
		},
	}, "pc");
	const ref1 = comp.prototypeReference!;
	expect(ref1.selectedId).toBe("compact");
	expect(flow.context().view?.prototype?.status).toBe("completed");
	expect(flow.context().view?.prototypeCertificates).toHaveLength(1);

	const medProfile = deriveRequirementProfile({
		signals: { expectedFiles: 4, distinctModules: 2, riskFlags: ["untrusted-input"], externalEffects: false, estimatedSlices: 2 },
		declaredFiles: ["src/ui/Page.tsx"],
	});
	const planObj = {
		activities: [{ kind: "prototype" as const, seam: "filter-layout", reason: "Validate layout" }],
		slices: [
			{ id: "s1", behavior: "Add filter state", test: "bun test", dependsOn: [] },
			{ id: "s2", behavior: "Render PrimaryButton", test: "bun test", dependsOn: ["s1"] },
		],
		invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
	};

	// Plan omitting productDesign.prototype when prototype is completed MUST fail!
	await expect(flow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Missing proto ref",
		profile: medProfile,
		alignmentDoc: sampleAlignmentDoc(),
		plan: planObj,
	}, "p-missing-ref")).rejects.toThrow(/completed prototype/i);

	// Forged / cross-run reference MUST fail!
	const { wt: otherWt } = await setupProjectAndRun("proto-other");
	const otherLoc = locateRun(await inspectRepository(otherWt))!;
	await executePrototypeAction({
		commonDir: otherLoc.repo.commonDir,
		runId: otherLoc.runId,
		worktree: otherWt,
		executionAuthority: "raw-core-cross-run-fixture",
		confirm: async () => true,
		select: async (_t, opts) => opts[0],
		hasUI: true,
	}, {
		action: "start",
		question: "Other",
		variants: [{ id: "compact", name: "Compact", rationale: "Other" }],
	});
	const otherComp = await executePrototypeAction({
		commonDir: otherLoc.repo.commonDir,
		runId: otherLoc.runId,
		worktree: otherWt,
		executionAuthority: "raw-core-cross-run-fixture",
		confirm: async () => true,
		select: async (_t, opts) => opts[0],
		hasUI: true,
	}, { action: "complete", notes: "other", componentRefs: [], states: [], assumptions: [] });
	await expect(flow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Cross-run replay",
		profile: medProfile,
		alignmentDoc: sampleAlignmentDoc(otherComp.reference!),
		plan: planObj,
	}, "p-replay")).rejects.toThrow(/host-settled completion certificate|another run|does not match/i);

	// Valid plan WITH ref1 seals candidate & builds HTML/read-model containing productDesign
	await flow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Prototype backed alignment",
		profile: medProfile,
		alignmentDoc: sampleAlignmentDoc(ref1),
		plan: planObj,
	}, "p-valid");
	const html = await readFile(flow.context().view!.techDesignHtmlPath!, "utf8");
	expect(html).toContain("Product &amp; UI Design Alignment");
	expect(html).toContain(ref1.digest);
	expect(html).toContain(ref1.selectionDigest);

	// Retained prototype tree drift AFTER completion does NOT break approval!
	const sealRunLoc = locateRun(await inspectRepository(wt))!;
	const protoSummary = inspectPrototype({ commonDir: sealRunLoc.repo.commonDir, runId: sealRunLoc.runId })!;
	await writeFile(join(protoSummary.prototypeWorktree, "drift.txt"), "extra post-complete note\n");

	// Tampering snapshot file on disk MUST fail approve EVEN if coldReadProof was already cached!
	const snapPath = join(sealRunLoc.repo.commonDir, "omp-feat-flow", "runs", sealRunLoc.runId, "prototype-snapshots", `${ref1.digest}.json`);
	const origSnap = await readFile(snapPath, "utf8");
	await writeFile(snapPath, origSnap.replace("Verified Compact variant", "TAMPERED"));
	await expect(flow.command("approve", "")).rejects.toThrow(/tamper|mismatch/i);
	await writeFile(snapPath, origSnap);

	// Restore valid snapshot & approve!
	await flow.command("approve", "");
	expect(flow.context().phase).toBe("implementation");

	// Complete slice 1, then test plan.amend AND boundaries.amend BOTH preserve productDesign & ref1 in sealed candidate + HTML!
	await writeFile(join(wt, "s1.txt"), "1\n");
	await git(wt, ["add", "s1.txt"]);
	await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "s1"]);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-1");

	// plan.amend omitting alignmentDoc completely
	await flow.request({
		kind: "plan.amend",
		summary: "Refine s2 after slice 1",
		plan: {
			...planObj,
			slices: [
				planObj.slices[0]!,
				{ id: "s2", behavior: "Render PrimaryButton + loading", test: "bun test", dependsOn: ["s1"] },
			],
		},
	}, "pa-1");
	const afterPaApproved = parseSealedAlignmentDoc(readFileSync(flow.context().view!.approvedScope!.contentPath, "utf8"));
	expect(afterPaApproved?.productDesign?.prototype).toEqual(ref1);
	const afterPaDoc = JSON.parse(readFileSync(flow.context().view!.alignmentDocPath!, "utf8")) as { doc: AlignmentDocument };
	expect(afterPaDoc.doc.productDesign?.prototype).toEqual(ref1);
	// boundaries.amend omitting alignmentDoc
	await flow.request({
		kind: "boundaries.amend",
		decided: [
			{ category: "goals", answer: "Deliver filter UI v2" },
			{ category: "non-goals", answer: "No nav rewrite" },
			{ category: "business-boundary", answer: "Page only" },
			{ category: "error-path", answer: "Show banner" },
			{ category: "acceptance", answer: "Tests pass" },
		],
		open: [],
		profile: medProfile,
	}, "ba-1");
	const afterBaMaterial = parseSealedAlignmentDoc(readFileSync(flow.context().view!.approvedScope!.contentPath, "utf8"));
	expect(afterBaMaterial?.productDesign?.prototype).toEqual(ref1);
	const afterBaHtml = readFileSync(flow.context().view!.techDesignHtmlPath!, "utf8");
	expect(afterBaHtml).toContain(ref1.digest);
});

test("B3: completed->discard, new start, and reopen invalidate alignment ref citations and mirrored tool schema bounds", async () => {
	const { toolDef } = makeFakePi();
	expect(toolDef.parameters!.safeParse({ prototype: { action: "start", question: "Q", variants: [] } }).success).toBe(false);
	expect(toolDef.parameters!.safeParse({ prototype: { action: "complete", notes: "" } }).success).toBe(false);
	expect(toolDef.parameters!.safeParse({ prototype: { action: "write", files: [{ path: "a.ts", content: "x".repeat(300_000) }] } }).success).toBe(false);

	// Case 1: completed(v1) -> discard -> plan(v1) MUST fail!
	const { wt: discWt } = await setupProjectAndRun("proto-disc-cite");
	const discFlow = createFlow(makeHost(discWt));
	flows.push(discFlow);
	await discFlow.lifecycle({ type: "session_start" });
	await discFlow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
		],
		open: [],
	}, "db1");
	await discFlow.request({
		kind: "prototype",
		action: { action: "start", question: "Q1", variants: [{ id: "v1", name: "V1", rationale: "R1" }] },
	}, "ds1");
	const discComp = await discFlow.request({
		kind: "prototype",
		action: { action: "complete", notes: "V1 done", componentRefs: [], states: [], assumptions: [] },
	}, "dc1");
	const discRef1 = discComp.prototypeReference!;
	await discFlow.request({ kind: "prototype", action: { action: "discard" } }, "dd1");
	expect(discFlow.context().view?.prototype?.status).toBe("abandoned");
	await expect(discFlow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Cite discarded v1",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/ui/Page.tsx"],
		}),
		alignmentDoc: sampleAlignmentDoc(discRef1),
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "use v1", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "dp-fail")).rejects.toThrow(/current un-discarded completed prototype|discarded|superseded/i);

	// Case 2: completed(v1) -> start(v2) -> complete(v2) -> plan(v1) AND start(v2) -> discard(v2) -> plan(v1) MUST fail!
	const { wt: supWt } = await setupProjectAndRun("proto-sup-cite");
	const supFlow = createFlow(makeHost(supWt));
	flows.push(supFlow);
	await supFlow.lifecycle({ type: "session_start" });
	await supFlow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
		],
		open: [],
	}, "sb1");
	await supFlow.request({
		kind: "prototype",
		action: { action: "start", question: "Q1", variants: [{ id: "v1", name: "V1", rationale: "R1" }] },
	}, "ss1");
	const supComp1 = await supFlow.request({
		kind: "prototype",
		action: { action: "complete", notes: "V1 done", componentRefs: [], states: [], assumptions: [] },
	}, "sc1");
	const supRef1 = supComp1.prototypeReference!;
	await supFlow.request({
		kind: "prototype",
		action: { action: "start", question: "Q2", variants: [{ id: "v2", name: "V2", rationale: "R2" }] },
	}, "ss2");
	await supFlow.request({
		kind: "prototype",
		action: { action: "complete", notes: "V2 done", componentRefs: [], states: [], assumptions: [] },
	}, "sc2");
	await expect(supFlow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Cite superseded v1 while v2 active",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/ui/Page.tsx"],
		}),
		alignmentDoc: sampleAlignmentDoc(supRef1),
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "use v1", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "sp-fail-v2")).rejects.toThrow(/current un-discarded completed prototype|must be referenced accurately/i);
	await supFlow.request({ kind: "prototype", action: { action: "discard" } }, "sd2");
	await expect(supFlow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Cite v1 after v2 discarded",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/ui/Page.tsx"],
		}),
		alignmentDoc: sampleAlignmentDoc(supRef1),
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "use v1", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "sp-fail-after-d2")).rejects.toThrow(/current un-discarded completed prototype|discarded|superseded/i);

	// Case 3: completed(v1) -> plan(v1) -> approve -> /feat-flow-start reopen clears approvedScope AND requires fresh native selection!
	const { wt: reWt } = await setupProjectAndRun("proto-reopen-cite");
	const reFlow = createFlow(makeHost(reWt));
	flows.push(reFlow);
	await reFlow.lifecycle({ type: "session_start" });
	await reFlow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
		],
		open: [],
	}, "reb1");
	await reFlow.request({
		kind: "prototype",
		action: { action: "start", question: "Q1", variants: [{ id: "v1", name: "V1", rationale: "R1" }] },
	}, "res1");
	const reComp1 = await reFlow.request({
		kind: "prototype",
		action: { action: "complete", notes: "V1 done", componentRefs: [], states: [], assumptions: [] },
	}, "rec1");
	const reRef1 = reComp1.prototypeReference!;
	await reFlow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Pre-reopen plan",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/ui/Page.tsx"],
		}),
		alignmentDoc: sampleAlignmentDoc(reRef1),
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "use v1", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "rep1");
	await reFlow.command("approve", "");
	await reFlow.command("start", "reopen");
	expect(reFlow.context().phase).toBe("alignment");
	expect(reFlow.context().view?.prototype?.status).toBe("abandoned");
	await expect(reFlow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Cite pre-reopen ref without fresh selection",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/ui/Page.tsx"],
		}),
		alignmentDoc: sampleAlignmentDoc(reRef1),
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "reuse old v1", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "rep2-fail")).rejects.toThrow(/current un-discarded completed prototype|discarded|superseded/i);
});

test("concurrency fencing, epoch cancellation on switch/clear/rebind, crash recovery unknown without PID kill, and forged cert blocked in RunKernel", async () => {
	const { wt } = await setupProjectAndRun("proto-race");

	// 1) In-flight prototype confirm fences concurrent approve & epoch switch aborts cleanly
	let resolveConfirm!: (ok: boolean) => void;
	const confirmEntered = Promise.withResolvers<void>();
	const slowConfirmFlow = createFlow(makeHost(wt, {
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: () => {
				const deferred = Promise.withResolvers<boolean>();
				resolveConfirm = deferred.resolve;
				confirmEntered.resolve();
				return deferred.promise;
			},
			select: async (_t: string, opts: string[]) => opts[0],
			input: async () => undefined,
		},
	}));
	flows.push(slowConfirmFlow);
	await slowConfirmFlow.lifecycle({ type: "session_start" });
	await slowConfirmFlow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
		],
		open: [],
	}, "rb");
	await slowConfirmFlow.request({
		kind: "plan",
		scope: "a.txt",
		summary: "Small",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["a.txt"],
		}),
		plan: { activities: [], slices: [{ id: "s1", behavior: "a", test: "t", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "rp");

	const pendingProto = slowConfirmFlow.request({
		kind: "prototype",
		action: { action: "start", question: "Q", variants: [{ id: "v1", name: "V1", rationale: "R" }] },
	}, "r-proto");
	await confirmEntered.promise;
	await expect(slowConfirmFlow.command("approve", "")).rejects.toThrow(/in flight/i);
	await expect(slowConfirmFlow.decideGate()).rejects.toThrow(/in flight/i);

	// Epoch cancellation via session_clear
	await slowConfirmFlow.lifecycle({ type: "session_clear" });
	resolveConfirm(true);
	await expect(pendingProto).rejects.toThrow(/no longer current|context changed/i);
	expect(slowConfirmFlow.context().view?.prototype).toBeNull();
	await slowConfirmFlow.dispose({ clean: true });

	// 2) Crash recovery: persisted active process becomes status="unknown" without PID kill on load, refuses approve until stop confirm
	const repoLoc = locateRun(await inspectRepository(wt))!;
	const statePath = join(repoLoc.repo.commonDir, "omp-feat-flow", "runs", repoLoc.runId, "state.json");
	const rawState = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
	rawState.prototype = {
		status: "active",
		hasProcess: true,
		pid: 999999,
		command: "node dev",
		snapshotDigest: null,
		selectionDigest: null,
		selectedId: null,
		summary: null,
	};
	await writeFile(statePath, JSON.stringify(rawState, null, 2) + "\n");
	await writeFile(join(repoLoc.repo.commonDir, "omp-feat-flow", "runs", repoLoc.runId, "prototype.json"), JSON.stringify({
		schemaVersion: 1,
		runId: repoLoc.runId,
		commonDir: repoLoc.repo.commonDir,
		status: "active",
		lifecycleState: "active",
		attempt: 1,
		question: "Q",
		variants: [{ id: "v1", name: "V1", rationale: "R" }],
		baseHead: repoLoc.repo.startSha,
		prototypeWorktree: wt,
		activeProcess: {
			pid: 999999,
			pgid: null,
			hostInstanceId: "crashed-host",
			processToken: "tok-crashed",
			argv: ["node", "dev"],
			preview: true,
			port: 4123,
			url: "http://127.0.0.1:4123",
			startedAt: new Date().toISOString(),
			leaseExpiresAt: new Date(Date.now() + 60000).toISOString(),
		},
		lastPreviewTreeDigest: null,
		sourceModifiedDuringPreview: false,
		completed: null,
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	}, null, 2));

	const recovered = createFlow(makeHost(wt, { processInstanceId: "rec-proc", sessionId: () => "rec-sess" }));
	flows.push(recovered);
	await recovered.lifecycle({ type: "session_start" });
	expect(recovered.context().view?.prototype?.status).toBe("unknown");
	await expect(recovered.command("approve", "")).rejects.toThrow(/unknown/i);
	await expect(recovered.request({ kind: "prototype", action: { action: "discard" } }, "disc-unk")).rejects.toThrow(/unknown|stop/i);

	// Reconcile via stop (interactive confirm) -> active no process -> discard -> approve succeeds!
	await recovered.request({ kind: "prototype", action: { action: "stop" } }, "stop-unk");
	expect(recovered.context().view?.prototype).toMatchObject({ status: "active", hasProcess: false });
	await expect(recovered.command("approve", "")).rejects.toThrow(/active/i);
	await recovered.request({ kind: "prototype", action: { action: "discard" } }, "disc-ok");
	expect(recovered.context().view?.candidate).toBeNull();
	await recovered.request({
		kind: "plan",
		scope: "a.txt",
		summary: "Small after discard",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["a.txt"],
		}),
		plan: { activities: [], slices: [{ id: "s1", behavior: "a", test: "t", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "rp-after-discard");
	await recovered.command("approve", "");
	expect(recovered.context().phase).toBe("implementation");
});

test("index post-delivery wake uses mode+issue+pending across finish, approve, auto-resume, and follow-up; linearAck blocks fake disabled settle", async () => {
	const { wt } = await setupProjectAndRun("gh-wake", { mode: "disabled" });
	const origCwd = process.cwd();
	const origPath = process.env.PATH ?? "";
	const origOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	const fakeBinDir = await mkdtemp(join(tmpdir(), "omp-ff-gh-bin-"));
	tempDirs.push(fakeBinDir);
	const ghStateFile = join(fakeBinDir, "gh-state.json");
	await writeFile(ghStateFile, JSON.stringify({ prs: [], state: "OPEN" }));
	const ghScript = `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
${fakeGhAuthentication}
const stateFile = ${JSON.stringify(ghStateFile)};
const st = JSON.parse(readFileSync(stateFile, "utf8"));
if (args[0] === "pr" && args[1] === "list") {
  console.log(JSON.stringify(st.prs));
} else if (args[0] === "pr" && args[1] === "view") {
  const last = st.prs[st.prs.length - 1];
  console.log(JSON.stringify(last ?? { number: 101, url: "https://github.com/acme/app/pull/101", state: st.state }));
} else if (args[0] === "pr" && args[1] === "create") {
  const num = 101 + st.prs.length;
  const pr = { number: num, url: "https://github.com/acme/app/pull/" + num, state: "OPEN", headRefOid: "" };
  st.prs.push(pr);
  writeFileSync(stateFile, JSON.stringify(st));
  console.log(pr.url);
}
`;
	const ghPath = join(fakeBinDir, "gh");
	await writeFile(ghPath, ghScript);
	await chmod(ghPath, 0o755);
	process.env.PATH = `${fakeBinDir}:${origPath}`;
	process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = "1";
	process.chdir(wt);
	try {
		const helperSdk = makeHost(wt).helperSdk();
		const { handlers, commands, sentMessages, nextWakeMessage, toolDef } = makeFakePi(helperSdk);
		const ctx = {
			hasUI: true,
			cwd: wt,
			agent: { kind: "main" as const, id: "Main", depth: 0 },
			sessionManager: { getSessionId: () => "wake-sess" },
			models: { current: () => ({ provider: "p", id: "m" }), list: () => [{ provider: "p", id: "m" }, { provider: "r", id: "reviewer-m" }], resolve: () => ({ provider: "p", id: "m" }) },
			modelRegistry: { getApiKeyForProvider: async () => "sk" },
			getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
			isIdle: () => true,
			ui: { notify: () => {}, confirm: async () => true, select: async (_t: string, o: string[]) => o[0], input: async () => undefined, setStatus: () => {}, setWidget: () => {} },
		};
		await (handlers.get("session_start") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_start" }, ctx);
		await toolDef.execute("b1", {
			boundaries: {
				decided: [
					{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
					{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
				],
			},
		});
		await toolDef.execute("p1", {
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["f.txt"],
			proposalScope: "f.txt",
			summary: "Disabled wake test",
			plan: {
				activities: [],
				slices: [{ id: "s1", behavior: "write f.txt", test: "bun test", dependsOn: [] }],
				invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
			},
		});
		const approveWake = nextWakeMessage();
		await commands.get("feat-flow-approve")!.handler("", ctx);
		await approveWake;
		sentMessages.length = 0;

		await writeFile(join(wt, "f.txt"), "hello\n");
		await git(wt, ["add", "f.txt"]);
		await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: f"]);
		await toolDef.execute("su1", { sliceUpdate: { sliceId: "s1", status: "done" } });

		// Normal finish in GitHub-only disabled mode: wakes with PR summary ONLY (no Linear/linearAck/Dev Branch instructions)!
		const finishWake = nextWakeMessage();
		await commands.get("feat-flow-finish")!.handler("", ctx);
		await finishWake;
		expect(sentMessages).toHaveLength(1);
		expect(String(sentMessages[0]?.msg.content)).toContain("GitHub-only");
		expect(String(sentMessages[0]?.msg.content)).not.toContain("linearAck");
		expect(String(sentMessages[0]?.msg.content)).not.toContain("Dev Branch:");
		expect(String(sentMessages[0]?.msg.content)).not.toContain("Feature PR:");

		// Follow-up commit + MERGED PR in GitHub-only mode: wakes with follow-up summary ONLY!
		const stData = JSON.parse(await readFile(ghStateFile, "utf8")) as { prs: Array<{ number: number; url: string; state: string }>; state: string };
		stData.prs[0]!.state = "MERGED";
		await writeFile(ghStateFile, JSON.stringify(stData));
		await writeFile(join(wt, "f2.txt"), "followup\n");
		await git(wt, ["add", "f2.txt"]);
		await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "fix: f2"]);
		sentMessages.length = 0;
		const followUpWake = nextWakeMessage();
		await commands.get("feat-flow-finish")!.handler("", ctx);
		await followUpWake;
		expect(sentMessages).toHaveLength(1);
		expect(String(sentMessages[0]?.msg.content)).toContain("GitHub-only");
		expect(String(sentMessages[0]?.msg.content)).not.toContain("linearAck");
		expect(String(sentMessages[0]?.msg.content)).not.toContain("Integration PRs:");

		// linearAck in disabled mode with settled steps MUST be refused (even if stale issue exists)!
		await (handlers.get("session_shutdown") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_shutdown" }, ctx);
		const repoLoc = locateRun(await inspectRepository(wt))!;
		const statePath = join(repoLoc.repo.commonDir, "omp-feat-flow", "runs", repoLoc.runId, "state.json");
		const st = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
		st.issue = "DESK-888";
		await writeFile(statePath, JSON.stringify(st, null, 2) + "\n");

		const freshPi = makeFakePi(helperSdk);
		await (freshPi.handlers.get("session_start") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_start" }, ctx);
		await expect(freshPi.toolDef.execute("fake-ack", { linearAck: { prNumbers: [101] } }))
			.rejects.toThrow(/disabled|no pending/i);

		await (freshPi.handlers.get("session_shutdown") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_shutdown" }, ctx);
	} finally {
		process.env.PATH = origPath;
		if (origOffline === undefined) delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		else process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = origOffline;
		process.chdir(origCwd);
	}
});

test("index post-delivery wake uses GitHub-only summary on delivery-gate approve and agent_end auto-resume", async () => {
	const origCwd = process.cwd();
	const origPath = process.env.PATH ?? "";
	const origOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	const fakeBinDir = await mkdtemp(join(tmpdir(), "omp-ff-gh-bin2-"));
	tempDirs.push(fakeBinDir);
	const ghStateFile = join(fakeBinDir, "gh-state.json");
	await writeFile(ghStateFile, JSON.stringify({ prs: [] }));
	await writeFile(join(fakeBinDir, "gh"), `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
${fakeGhAuthentication}
const stateFile = ${JSON.stringify(ghStateFile)};
const st = JSON.parse(readFileSync(stateFile, "utf8"));
if (args[0] === "pr" && args[1] === "list") {
  console.log(JSON.stringify(st.prs));
} else if (args[0] === "pr" && args[1] === "view") {
  const last = st.prs[st.prs.length - 1];
  console.log(JSON.stringify(last ?? { number: 201, url: "https://github.com/acme/app/pull/201", state: "OPEN" }));
} else if (args[0] === "pr" && args[1] === "create") {
  const num = 201 + st.prs.length;
  const pr = { number: num, url: "https://github.com/acme/app/pull/" + num, state: "OPEN", headRefOid: "" };
  st.prs.push(pr);
  writeFileSync(stateFile, JSON.stringify(st));
  console.log(pr.url);
}
`);
	await chmod(join(fakeBinDir, "gh"), 0o755);
	process.env.PATH = `${fakeBinDir}:${origPath}`;
	process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = "1";
	try {
		// Path 2: feat-flow-approve at delivery gate
		{
			const { wt } = await setupProjectAndRun("gh-approve-wake", { mode: "disabled" });
			process.chdir(wt);
			const modePi = makeFakePi(makeHost(wt).helperSdk());
			const modeCtx = {
				hasUI: true,
				cwd: wt,
				agent: { kind: "main" as const, id: "Main", depth: 0 },
				sessionManager: { getSessionId: () => "sess-approve-wake" },
				models: { current: () => ({ provider: "p", id: "m" }), list: () => [{ provider: "p", id: "m" }, { provider: "r", id: "reviewer-m" }], resolve: () => ({ provider: "p", id: "m" }) },
				modelRegistry: { getApiKeyForProvider: async () => "sk" },
				getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
				isIdle: () => true,
				ui: { notify: () => {}, confirm: async () => true, select: async (_t: string, o: string[]) => o[0], input: async () => undefined, setStatus: () => {}, setWidget: () => {} },
			};
			await (modePi.handlers.get("session_start") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_start" }, modeCtx);
			await modePi.toolDef.execute("mb1", {
				boundaries: {
					decided: [
						{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
						{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
					],
				},
			});
			await modePi.toolDef.execute("mp1", {
				signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
				declaredFiles: ["m.txt"],
				proposalScope: "m.txt",
				summary: "approve wake",
				plan: {
					activities: [],
					slices: [{ id: "s1", behavior: "write m.txt", test: "bun test", dependsOn: [] }],
					invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
				},
			});
			const w1 = modePi.nextWakeMessage();
			await modePi.commands.get("feat-flow-approve")!.handler("", modeCtx);
			await w1;
			modePi.sentMessages.length = 0;

			await writeFile(join(wt, "m.txt"), "data\n");
			await git(wt, ["add", "m.txt"]);
			await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: m"]);
			await modePi.toolDef.execute("msu1", { sliceUpdate: { sliceId: "s1", status: "done" } });
			await modePi.toolDef.execute("mrfd1", { readyForDelivery: { selfTest: "passed" } });
			const w2 = modePi.nextWakeMessage();
			await modePi.commands.get("feat-flow-approve")!.handler("", modeCtx);
			await w2;
			expect(modePi.sentMessages).toHaveLength(1);
			expect(String(modePi.sentMessages[0]?.msg.content)).toContain("GitHub-only");
			expect(String(modePi.sentMessages[0]?.msg.content)).not.toContain("linearAck");
			expect(String(modePi.sentMessages[0]?.msg.content)).not.toContain("Dev Branch:");
			await (modePi.handlers.get("session_shutdown") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_shutdown" }, modeCtx);
		}

		// Path 1: agent_end auto-resume via armed finishContinuation
		{
			const { wt } = await setupProjectAndRun("gh-autoresume-wake", { mode: "disabled" });
			process.chdir(wt);
			let crAttempt = 0;
			const autoResumeSdk = {
				SessionManager: { inMemory: () => ({}) },
				createAgentSession: async (opts?: { model?: { provider: string; id: string } }) => {
					let lastPrompt = "";
					return {
						session: {
							model: opts?.model ?? { provider: "r", id: "reviewer-m" },
							prompt: async (text: string) => { lastPrompt = text; return true; },
							waitForIdle: async () => {},
							getLastAssistantText: () => {
								if (lastPrompt.includes("Architecture Maintenance Check")) {
									return JSON.stringify({ needsUpdate: false, targets: [], reason: "Clean." });
								}
								crAttempt += 1;
								return crAttempt === 1
									? JSON.stringify({ verdict: "REJECT", findings: [{ severity: "high", file: "m.txt", message: "fix" }], summary: "Needs fix" })
									: JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "Clean." });
							},
							dispose: () => {},
						},
					};
				},
			};
			const modePi = makeFakePi(autoResumeSdk);
			const modeCtx = {
				hasUI: true,
				cwd: wt,
				agent: { kind: "main" as const, id: "Main", depth: 0 },
				sessionManager: { getSessionId: () => "sess-autoresume-wake" },
				models: { current: () => ({ provider: "p", id: "m" }), list: () => [{ provider: "p", id: "m" }, { provider: "r", id: "reviewer-m" }], resolve: () => ({ provider: "p", id: "m" }) },
				modelRegistry: { getApiKeyForProvider: async () => "sk" },
				getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
				isIdle: () => true,
				ui: { notify: () => {}, confirm: async () => true, select: async (_t: string, o: string[]) => o[0], input: async () => undefined, setStatus: () => {}, setWidget: () => {} },
			};
			await (modePi.handlers.get("session_start") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_start" }, modeCtx);
			await modePi.toolDef.execute("ab1", {
				boundaries: {
					decided: [
						{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
						{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
					],
				},
			});
			await modePi.toolDef.execute("ap1", {
				signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
				declaredFiles: ["m.txt"],
				proposalScope: "m.txt",
				summary: "auto resume wake",
				plan: {
					activities: [],
					slices: [{ id: "s1", behavior: "write m.txt", test: "bun test", dependsOn: [] }],
					invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
				},
			});
			const w1 = modePi.nextWakeMessage();
			await modePi.commands.get("feat-flow-approve")!.handler("", modeCtx);
			await w1;
			modePi.sentMessages.length = 0;

			await writeFile(join(wt, "m.txt"), "v1\n");
			await git(wt, ["add", "m.txt"]);
			await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: v1"]);
			await modePi.toolDef.execute("asu1", { sliceUpdate: { sliceId: "s1", status: "done" } });
			// First finish triggers CR REJECT -> arms finishContinuation!
			const recoveryWake = modePi.nextWakeMessage();
			await modePi.commands.get("feat-flow-finish")!.handler("", modeCtx);
			await recoveryWake;
			modePi.sentMessages.length = 0;

			await writeFile(join(wt, "m.txt"), "v2\n");
			await git(wt, ["add", "m.txt"]);
			await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: v2"]);
			await modePi.toolDef.execute("arfd1", { readyForDelivery: { selfTest: "passed" } });
			const wAuto = modePi.nextWakeMessage();
			await (modePi.handlers.get("agent_end") as (e: unknown, c: unknown) => Promise<void>)({ type: "agent_end", willContinue: false, awaitingAsyncWork: false }, modeCtx);
			await wAuto;
			expect(modePi.sentMessages).toHaveLength(1);
			expect(String(modePi.sentMessages[0]?.msg.content)).toContain("GitHub-only");
			expect(String(modePi.sentMessages[0]?.msg.content)).not.toContain("linearAck");
			expect(String(modePi.sentMessages[0]?.msg.content)).not.toContain("Dev Branch:");
			await (modePi.handlers.get("session_shutdown") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_shutdown" }, modeCtx);
		}
	} finally {
		process.env.PATH = origPath;
		if (origOffline === undefined) delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		else process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = origOffline;
		process.chdir(origCwd);
	}
}, 20_000);

test("B1: failed start (git worktree add error) with no record settles abandoned + stop safe repair allows approve", async () => {
	const { wt } = await setupProjectAndRun("proto-fail-start");
	const origPath = process.env.PATH ?? "";
	const realGit = Bun.which("git") ?? "/usr/bin/git";
	const fakeGitDir = await mkdtemp(join(tmpdir(), "omp-ff-fail-git-"));
	tempDirs.push(fakeGitDir);
	const fakeGitPath = join(fakeGitDir, "git");
	await writeFile(fakeGitPath, `#!/bin/sh
case " $* " in
  *" worktree add "*)
    echo "fatal: simulated worktree add failure" >&2
    exit 128
    ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`);
	await chmod(fakeGitPath, 0o755);

	const flow = createFlow(makeHost(wt));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
		],
		open: [],
	}, "fs-b1");
	const smallProfile = deriveRequirementProfile({
		signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		declaredFiles: ["a.txt"],
	});

	process.env.PATH = `${fakeGitDir}:${origPath}`;
	try {
		await expect(flow.request({
			kind: "prototype",
			action: { action: "start", question: "Q", variants: [{ id: "v1", name: "V1", rationale: "R1" }] },
		}, "fs-start")).rejects.toThrow(/worktree add/i);
	} finally {
		process.env.PATH = origPath;
	}

	// Must NOT wedge in unknown when no prototype record was written!
	expect(flow.context().view?.prototype?.status).toBe("abandoned");
	const stopRes = await flow.request({ kind: "prototype", action: { action: "stop" } }, "fs-stop");
	expect(stopRes.advisory).toContain("No prototype exists");

	// Also verify stop safe repair recovers a kernel wedged in "unknown" when no prototype record exists on disk
	await flow.dispose({ clean: true });
	const runLoc = locateRun(await inspectRepository(wt))!;
	const statePath = join(runLoc.repo.commonDir, "omp-feat-flow", "runs", runLoc.runId, "state.json");
	const wedgedState = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
	wedgedState.prototype = {
		status: "unknown",
		hasProcess: true,
		pid: 44444,
		command: "node dev",
		snapshotDigest: null,
		selectionDigest: null,
		selectedId: null,
		summary: null,
	};
	await writeFile(statePath, JSON.stringify(wedgedState, null, 2) + "\n");

	const repairedFlow = createFlow(makeHost(wt));
	flows.push(repairedFlow);
	await repairedFlow.lifecycle({ type: "session_start" });
	expect(repairedFlow.context().view?.prototype?.status).toBe("unknown");
	await repairedFlow.request({ kind: "prototype", action: { action: "stop" } }, "fs-repair-stop");
	expect(repairedFlow.context().view?.prototype?.status).toBe("abandoned");

	await repairedFlow.request({
		kind: "plan",
		scope: "a.txt",
		summary: "Recover after failed start",
		profile: smallProfile,
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "ship a.txt", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "fs-plan");
	await repairedFlow.command("approve", "");
	expect(repairedFlow.context().phase).toBe("implementation");
});

test("B2: pending pre-upgrade projectionVersion 2 disabled-mode medium candidate restores read-model and approves", async () => {
	const { wt } = await setupProjectAndRun("v2-disabled-restore", { mode: "disabled" });
	const flow = createFlow(makeHost(wt));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "Ship filter" },
			{ category: "non-goals", answer: "No shell changes" },
			{ category: "business-boundary", answer: "Page only" },
			{ category: "error-path", answer: "Show banner" },
			{ category: "acceptance", answer: "Tests pass" },
		],
		open: [],
	}, "v2-b");
	const medProfile = deriveRequirementProfile({
		signals: { expectedFiles: 4, distinctModules: 2, riskFlags: ["untrusted-input"], externalEffects: false, estimatedSlices: 2 },
		declaredFiles: ["src/ui/Page.tsx"],
	});
	const { productDesign: _omitPd, ...docNoPd } = sampleAlignmentDoc();
	void _omitPd;
	await flow.request({
		kind: "plan",
		scope: "src/ui/Page.tsx",
		summary: "Medium pre-upgrade candidate",
		profile: medProfile,
		alignmentDoc: docNoPd,
		plan: {
			activities: [],
			slices: [
				{ id: "s1", behavior: "Add filter state", test: "bun test", dependsOn: [] },
				{ id: "s2", behavior: "Add filter UI", test: "bun test", dependsOn: ["s1"] },
			],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "v2-p");
	await flow.dispose({ clean: true });

	// Rewrite on-disk artifacts to simulate a pending pre-upgrade projectionVersion: 2 disabled candidate with stale issue
	const runLoc = locateRun(await inspectRepository(wt))!;
	const statePath = join(runLoc.repo.commonDir, "omp-feat-flow", "runs", runLoc.runId, "state.json");
	const rawState = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown> & {
		alignmentDocPath: string;
		currentIntegrationSha: string;
		candidateRevision: number;
		plan: { slices: Array<{ id: string; behavior: string; test: string; dependsOn: string[] }> };
	};
	rawState.issue = "DESK-404";
	await writeFile(statePath, JSON.stringify(rawState, null, 2) + "\n");

	const savedDoc = JSON.parse(await readFile(rawState.alignmentDocPath, "utf8")) as {
		doc: AlignmentDocument;
		profile: ReturnType<typeof deriveRequirementProfile>;
		meta: Parameters<typeof buildAlignmentReadModel>[2];
		readModelDigest: string;
	};
	const v2Meta = {
		...savedDoc.meta,
		issue: "DESK-404",
		linearMode: "disabled" as const,
		projectionVersion: 2 as const,
	};
	const v2Model = buildAlignmentReadModel(savedDoc.doc, savedDoc.profile, v2Meta);
	expect(v2Model.coreText).toContain("DESK-404");
	await writeFile(rawState.alignmentDocPath, JSON.stringify({
		doc: savedDoc.doc,
		profile: savedDoc.profile,
		meta: v2Meta,
		readModelDigest: v2Model.digest,
	}, null, 2) + "\n");

	const restored = createFlow(makeHost(wt));
	flows.push(restored);
	await restored.lifecycle({ type: "session_start" });
	await restored.command("approve", "");
	expect(restored.context().phase).toBe("implementation");
});
