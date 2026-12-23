import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	effectiveRoutingMetadata,
	projectConfigSchemaV2,
	readProject,
	readUserConfig,
	saveProject,
	saveUserConfig,
	type ProjectConfigV2,
	type UserConfigV1,
} from "../../src/config";
import { createFlow, type FlowController } from "../../src/flow";
import { effectiveLinearMode } from "../../src/flow-context";
import { discoverRuns, inspectRepository } from "../../src/git";
import { resolveGhHost } from "../../src/github-auth";
import { linearClient } from "../../src/linear";
import { ensureProjectOnboarding, ensureUserOnboarding } from "../../src/onboarding";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";

const tempDirs: string[] = [];
const fixtures: GitFixture[] = [];
const flows: FlowController[] = [];

afterEach(async () => {
	for (const flow of flows.splice(0)) await flow.dispose();
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function makeHelperSdk(reply: (opts: { prompt: string }) => Promise<string> | string) {
	return {
		SessionManager: { inMemory: () => ({}) as never },
		createAgentSession: async () => {
			let lastPrompt = "";
			return {
				session: {
					model: { provider: "fixture", id: "reviewer" },
					prompt: async (text: string) => { lastPrompt = text; return true; },
					waitForIdle: async () => {},
					getLastAssistantText: () => reply({ prompt: lastPrompt }),
					dispose: () => {},
				},
			};
		},
	} as never;
}

function makeFlowHost(cwd: string, extra: Record<string, unknown> = {}) {
	return {
		cwd: () => cwd,
		sessionId: () => "port-session",
		processInstanceId: "port-process",
		buildId: "port-build",
		notify: () => {},
		modelStatus: async () => ({ ready: true, reason: "ready" as const, provider: "fixture", model: "fixture", guidance: null }),
		confirm: async () => true,
		workspace: { kind: "none" as const },
		installedRelease: async () => null,
		activeTools: () => [],
		helperSdk: () => makeHelperSdk(({ prompt }) => prompt.includes("Architecture Maintenance Check")
			? JSON.stringify({ needsUpdate: false, targets: [], reason: "Clean" })
			: JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "Clean" })),
		modelRegistry: () => undefined,
		model: () => ({ provider: "openai-codex", id: "gpt-6.1-sol" }) as never,
		resolveRoleModel: () => ({ model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never, effort: "high" as const }),
		availableRoleModels: () => [{ provider: "openai-codex", id: "gpt-6.1-sol" } as never, { provider: "llm-proxy-v2", id: "glm-5.4" } as never],
		...extra,
	};
}

test("config semantics: omitted linear keeps legacy required; routingMetadata defaults legacy true and respects explicit false", () => {
	const legacyOmitted = projectConfigSchemaV2.parse({
		schemaVersion: 2,
		revision: 1,
		git: { prBase: "main" },
	});
	expect(effectiveLinearMode(legacyOmitted)).toBe("required");
	expect(effectiveRoutingMetadata(legacyOmitted)).toBe(true);

	const legacyLinear = projectConfigSchemaV2.parse({
		schemaVersion: 2,
		revision: 1,
		git: { prBase: "main" },
		linear: { mode: "required", teamId: "t1", reviewState: "In Review" },
	});
	expect(effectiveLinearMode(legacyLinear)).toBe("required");
	expect(effectiveRoutingMetadata(legacyLinear)).toBe(true);
	expect(legacyLinear.linear?.routingMetadata).toBeUndefined();

	const newOptOutMetadata = projectConfigSchemaV2.parse({
		schemaVersion: 2,
		revision: 1,
		git: { prBase: "main" },
		linear: { mode: "optional", teamId: "t1", reviewState: "In Review", routingMetadata: false },
	});
	expect(effectiveLinearMode(newOptOutMetadata)).toBe("optional");
	expect(effectiveRoutingMetadata(newOptOutMetadata)).toBe(false);

	const disabledProj = projectConfigSchemaV2.parse({
		schemaVersion: 2,
		revision: 1,
		git: { prBase: "main" },
		linear: null,
	});
	expect(effectiveLinearMode(disabledProj)).toBe("disabled");
	expect(effectiveRoutingMetadata(disabledProj)).toBe(true);
});

test("user onboarding requires explicit opt-in before probing keychain or network, while preserving existing opt-ins", async () => {
	const dir = await mkdtemp(join(tmpdir(), "omp-ff-port-user-"));
	tempDirs.push(dir);
	const models = [
		{ spec: "proxy/fast", label: "proxy/fast" },
		{ spec: "proxy/strong", label: "proxy/strong" },
	];

	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-fake-sec-"));
	tempDirs.push(binDir);
	const secLogPath = join(binDir, "security-calls.log");
	await writeFile(secLogPath, "");
	const fakeSecPath = join(binDir, "security");
	await writeFile(
		fakeSecPath,
		`#!/bin/sh
echo "$*" >> ${JSON.stringify(secLogPath)}
echo "lin_api_keychain_corp"
`,
	);
	await Bun.spawn(["chmod", "+x", fakeSecPath]).exited;

	const prevPath = process.env.PATH ?? "";
	const prevLin = process.env.LINEAR_API_KEY;
	const prevSkipKc = process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	const origFetch = globalThis.fetch;

	let fetchCalls = 0;
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		return new Response(JSON.stringify({
			data: {
				viewer: { id: "viewer-1" },
				teams: { nodes: [{ id: "team-1", key: "DESK", name: "Desktop" }], pageInfo: { hasNextPage: false } },
				workflowStates: { nodes: [{ id: "st-1", name: "In Review", type: "started", team: { id: "team-1" } }], pageInfo: { hasNextPage: false } },
			},
		}), { status: 200 });
	}) as unknown as typeof fetch;

	process.env.PATH = `${binDir}:${prevPath}`;
	delete process.env.LINEAR_API_KEY;
	delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;

	try {
		// 1) formDialog without opting in must NOT probe keychain or Linear network
		const cfgDeclined = await ensureUserOnboarding({
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async html => {
					expect(fetchCalls).toBe(0);
					expect((await Bun.file(secLogPath).text()).split(/\r?\n/).filter(Boolean).length).toBe(0);
					expect(html).toContain('name="linearEnabled"');
					expect(html).not.toContain('name="linearEnabled" value="true" checked');
					return {
						authorModel: "follow-session",
						authorEffort: "high",
						scoutModel: "proxy/fast",
						scoutEffort: "medium",
						coldReaderModel: "proxy/fast",
						coldReaderEffort: "medium",
						reviewerModel: "proxy/strong",
						reviewerEffort: "high",
					};
				},
			},
			availableModels: models,
			resolveModel: spec => models.some(m => m.spec === spec),
			hasProviderKey: async () => true,
			configPath: join(dir, "declined-form.json"),
		});
		expect(fetchCalls).toBe(0);
		expect((await Bun.file(secLogPath).text()).split(/\r?\n/).filter(Boolean).length).toBe(0);
		expect(cfgDeclined.integrations.linear).toEqual({ enabled: false, credentialSource: "none" });

		// 2) Sequential fallback without opting in must NOT probe keychain or Linear network
		const seqPath = join(dir, "declined-seq.json");
		const cfgSeqDeclined = await ensureUserOnboarding({
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async title => !title.includes("Linear"),
				select: async title => {
					if (title.includes("author")) return "跟随当前 omp 会话 /model（推荐，不强抢临时切换）";
					if (title.includes("Select model")) return "proxy/fast";
					if (title.includes("thinking effort")) return "medium";
					return undefined;
				},
				input: async () => undefined,
			},
			availableModels: models,
			resolveModel: spec => models.some(m => m.spec === spec),
			hasProviderKey: async () => true,
			configPath: seqPath,
		});
		expect(fetchCalls).toBe(0);
		expect((await Bun.file(secLogPath).text()).split(/\r?\n/).filter(Boolean).length).toBe(0);
		expect(cfgSeqDeclined.integrations.linear.enabled).toBe(false);

		// 3) Explicit opt-in probes keychain + Linear AFTER form submission and saves enabled=true; preserved opt-in adds no extra fetch
		const optInPath = join(dir, "opted-in.json");
		const cfgOptIn = await ensureUserOnboarding({
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async () => {
					expect(fetchCalls).toBe(0);
					expect((await Bun.file(secLogPath).text()).split(/\r?\n/).filter(Boolean).length).toBe(0);
					return {
						linearEnabled: "true",
						authorModel: "follow-session",
						authorEffort: "high",
						scoutModel: "proxy/fast",
						scoutEffort: "medium",
						coldReaderModel: "proxy/fast",
						coldReaderEffort: "medium",
						reviewerModel: "proxy/strong",
						reviewerEffort: "high",
					};
				},
			},
			availableModels: models,
			resolveModel: spec => models.some(m => m.spec === spec),
			hasProviderKey: async () => true,
			configPath: optInPath,
		});
		expect(fetchCalls).toBe(2);
		if (process.platform === "darwin") {
			expect((await Bun.file(secLogPath).text()).split(/\r?\n/).filter(Boolean).length).toBe(1);
			expect(cfgOptIn.integrations.linear.credentialSource).toBe("keychain");
		}
		expect(cfgOptIn.integrations.linear.enabled).toBe(true);
		expect(cfgOptIn.integrations.linear.defaultTeamKey).toBe("DESK");

		const preserved = await ensureUserOnboarding({
			ui: {
				hasUI: false,
				notify: () => {},
				confirm: async () => false,
				select: async () => undefined,
				input: async () => undefined,
			},
			availableModels: models,
			resolveModel: spec => models.some(m => m.spec === spec),
			hasProviderKey: async () => true,
			configPath: optInPath,
		});
		expect(fetchCalls).toBe(2);
		expect(preserved.integrations.linear.enabled).toBe(true);
		expect(preserved.integrations.linear.defaultTeamKey).toBe("DESK");
	} finally {
		process.env.PATH = prevPath;
		globalThis.fetch = origFetch;
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
		if (prevSkipKc !== undefined) process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = prevSkipKc;
		else delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
		if (prevOffline !== undefined) process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
		else delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	}
});

test("new project onboarding defaults to disabled Linear even with global corporate creds, and defaults routingMetadata off when Linear is opted into", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	await git(fixture.source, ["remote", "set-url", "origin", "https://github.com/personal/my-app.git"]);
	const loc = await inspectRepository(fixture.source);

	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-proj-onboard-gh-"));
	tempDirs.push(binDir);
	const fakeGhPath = join(binDir, "gh");
	await writeFile(
		fakeGhPath,
		`#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ hosts: { "github.com": [{ login: "personal-user", active: true, state: "success" }] } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "token") {
  const userIdx = args.indexOf("--user");
  const user = userIdx >= 0 ? args[userIdx + 1] : "";
  if (user !== "personal-user") process.exit(1);
  console.log("gho_fake_personal_token");
  process.exit(0);
}
if (args[0] === "api") {
  const endpoint = args.find(a => a.startsWith("/")) ?? "";
  if (endpoint === "/user") {
    console.log(JSON.stringify({ login: "personal-user" }));
    process.exit(0);
  }
  if (endpoint === "/repos/personal/my-app") {
    console.log(JSON.stringify({ full_name: "personal/my-app", permissions: { pull: true, push: true } }));
    process.exit(0);
  }
}
process.exit(1);
`,
	);
	await Bun.spawn(["chmod", "+x", fakeGhPath]).exited;
	const prevPath = process.env.PATH ?? "";
	const prevLin = process.env.LINEAR_API_KEY;
	const prevSkipKc = process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	const origFetch = globalThis.fetch;

	globalThis.fetch = (async () => new Response(JSON.stringify({
		data: {
			viewer: { id: "v1" },
			teams: { nodes: [{ id: "t1", key: "DESK", name: "Desktop" }], pageInfo: { hasNextPage: false } },
			workflowStates: { nodes: [{ id: "s1", name: "In QA", type: "started", team: { id: "t1" } }], pageInfo: { hasNextPage: false } },
		},
	}), { status: 200 })) as unknown as typeof fetch;

	process.env.PATH = `${binDir}:${prevPath}`;
	process.env.LINEAR_API_KEY = "lin_api_corporate_key";
	process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = "1";
	delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	const corpUser: UserConfigV1 = {
		schemaVersion: 1,
		onboarding: { status: "completed", completedSteps: ["welcome", "models", "linear", "github"] },
		roles: {
			author: null,
			scout: { model: "proxy/fast", effort: "medium" },
			coldReader: { model: "proxy/fast", effort: "medium" },
			reviewer: { model: "proxy/strong", effort: "high" },
		},
		integrations: {
			linear: { enabled: true, credentialSource: "env", defaultTeamId: "t1", defaultTeamKey: "DESK" },
			githubCliChecked: true,
		},
	};

	try {
		// 1) formDialog on new project defaults linearMode="disabled" and routingMetadata unchecked
		const projDefault = await ensureProjectOnboarding({
			cwd: fixture.source,
			commonDir: loc.commonDir,
			userConfig: corpUser,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async html => {
					expect(html).toContain('<option value="disabled" selected>');
					expect(html).toContain('name="routingMetadata"');
					expect(html).not.toContain('name="routingMetadata" value="true" checked');
					return { prBase: "main", worktreeRoot: "../wts", repository: "personal/my-app" };
				},
			},
		});
		expect(projDefault.config.linear).toBeNull();

		// 2) Sequential fallback on new project presents disabled first
		const projSeqDisabled = await ensureProjectOnboarding({
			cwd: fixture.source,
			commonDir: loc.commonDir,
			userConfig: corpUser,
			forceReconfigure: true,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async (title, options) => {
					if (title.includes("策略")) expect(options[0]).toContain("disabled");
					return options[0];
				},
				input: async () => undefined,
			},
		});
		expect(projSeqDisabled.config.linear).toBeNull();

		// 3) Opting into optional Linear on new onboarding sets routingMetadata=false by default
		const projOptIn = await ensureProjectOnboarding({
			cwd: fixture.source,
			commonDir: loc.commonDir,
			userConfig: corpUser,
			forceReconfigure: true,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async () => ({
					prBase: "main",
					worktreeRoot: "../wts",
					repository: "personal/my-app",
					linearMode: "optional",
					linearTeam: "DESK — Desktop",
					reviewState: "In QA",
				}),
			},
		});
		expect(projOptIn.config.linear).toMatchObject({
			mode: "optional",
			teamId: "t1",
			teamKey: "DESK",
			reviewState: "In QA",
			routingMetadata: false,
		});

		// 4) Legacy configured project (routingMetadata omitted) defaults routingMetadata checkbox to checked on reconfigure
		await saveProject(loc.commonDir, {
			schemaVersion: 2,
			git: { prBase: "main", remote: "origin", startRef: "origin/main", worktreeRoot: "../wts" },
			github: { repository: "personal/my-app" },
			linear: { mode: "required", teamId: "t1", teamKey: "DESK", reviewState: "In QA" },
		}, projOptIn.revision);

		await ensureProjectOnboarding({
			cwd: fixture.source,
			commonDir: loc.commonDir,
			userConfig: corpUser,
			forceReconfigure: true,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async html => {
					expect(html).toContain('<option value="required" selected>');
					expect(html).toContain('name="routingMetadata" value="true" checked');
					return {
						prBase: "main",
						worktreeRoot: "../wts",
						repository: "personal/my-app",
						linearMode: "required",
						linearTeam: "DESK — Desktop",
						reviewState: "In QA",
						routingMetadata: "true",
					};
				},
			},
		});
		expect(readProject(loc.commonDir)?.config.linear?.routingMetadata).toBe(true);
	} finally {
		process.env.PATH = prevPath;
		globalThis.fetch = origFetch;
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
		if (prevSkipKc !== undefined) process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = prevSkipKc;
		else delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
		if (prevOffline !== undefined) process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
		else delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	}
});

test("linearClient with routingMetadata=false skips description mutation and reconcileMetadata while still transitioning state and posting idempotency comments", async () => {
	const origFetch = globalThis.fetch;
	const mutations: Array<{ query: string; variables: Record<string, unknown> }> = [];
	const currentComments: Array<{ body: string }> = [];
	let currentState = "Todo";

	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		const parsed = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables: Record<string, unknown> };
		if (parsed.query.includes("issue(id:")) {
			return new Response(JSON.stringify({
				data: {
					issue: {
						id: "issue-uuid-1",
						identifier: "PERS-42",
						state: { name: currentState },
						description: "Human description only.",
						team: { states: { nodes: [{ id: "st-todo", name: "Todo" }, { id: "st-rev", name: "In Review" }] } },
						comments: { nodes: currentComments, pageInfo: { hasPreviousPage: false, startCursor: null } },
					},
				},
			}), { status: 200 });
		}
		mutations.push(parsed);
		if (parsed.query.includes("issueUpdate")) {
			currentState = "In Review";
			return new Response(JSON.stringify({ data: { issueUpdate: { success: true } } }), { status: 200 });
		}
		if (parsed.query.includes("commentCreate")) {
			const inputObj = parsed.variables.input;
			const body = typeof inputObj === "object" && inputObj !== null && "body" in inputObj ? String(inputObj.body ?? "") : "";
			currentComments.push({ body });
			return new Response(JSON.stringify({ data: { commentCreate: { success: true } } }), { status: 200 });
		}
		return new Response(JSON.stringify({ data: {} }), { status: 200 });
	}) as unknown as typeof fetch;

	try {
		const client = linearClient("lin_api_test", { routingMetadata: false });
		await client.updateIssue("PERS-42", {
			state: "In Review",
			marker: "feat-flow-delivery:run-1",
			prUrl: "https://github.com/personal/app/pull/5",
			branch: "feat/run-1",
		});

		expect(mutations).toHaveLength(2);
		expect(mutations[0]!.variables).toEqual({
			id: "issue-uuid-1",
			input: { stateId: "st-rev" },
		});
		expect(mutations[1]!.query).toContain("commentCreate");
		const comment1Input = mutations[1]!.variables.input;
		expect(typeof comment1Input === "object" && comment1Input !== null && "body" in comment1Input ? String(comment1Input.body) : "").toContain("feat-flow-delivery:run-1");

		// Follow-up comment still posts without mutating description
		await client.updateIssue("PERS-42", {
			marker: "feat-flow-followup:run-1:6",
			prUrl: "https://github.com/personal/app/pull/6",
			branch: "feat/run-1-followup-1",
			isFollowUp: true,
		});
		expect(mutations).toHaveLength(3);
		expect(mutations[2]!.query).toContain("commentCreate");
		const comment2Input = mutations[2]!.variables.input;
		expect(typeof comment2Input === "object" && comment2Input !== null && "body" in comment2Input ? String(comment2Input.body) : "").toContain("feat-flow-followup:run-1:6");

		// reconcileMetadata is a clean no-op when routingMetadata=false
		await client.reconcileMetadata!("PERS-42", {
			prUrl: "https://github.com/personal/app/pull/5",
			branch: "feat/run-1",
		});
		expect(mutations).toHaveLength(3);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("disabled start treats ABC-123 as natural language, never probes Linear, allows selecting existing run, and rejects Linear URL with guidance", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { remote: "origin", startRef: "origin/staging", prBase: "staging", worktreeRoot: "../source-worktrees" },
		github: { repository: "personal/repo" },
		linear: null,
	}, 0);

	const prevLin = process.env.LINEAR_API_KEY;
	const origFetch = globalThis.fetch;
	let fetchCalls = 0;
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		throw new Error("disabled start must never call Linear API");
	}) as unknown as typeof fetch;
	process.env.LINEAR_API_KEY = "lin_api_corporate_key";

	try {
		const launcher = createFlow(makeFlowHost(fixture.source));
		flows.push(launcher);
		await launcher.lifecycle({ type: "session_start" });

		// Explicit Linear URL must be rejected with clear guidance
		await expect(launcher.command("start", "https://linear.app/acme/issue/ABC-123/some-title"))
			.rejects.toThrow(/已禁用 Linear.*config project/);

		// ABC-123 description is treated as natural language without binding or probing Linear
		await launcher.command("start", "ABC-123");
		await launcher.command("start", "ABC-123 fix auth timeout");
		expect(fetchCalls).toBe(0);

		const catalog = await discoverRuns(loc.commonDir, fixture.source);
		const run1 = catalog.runs.find(r => r.initialTask === "ABC-123");
		const run2 = catalog.runs.find(r => r.initialTask === "ABC-123 fix auth timeout");
		expect(run1).toBeDefined();
		expect(run1?.issue).toBeNull();
		expect(run2).toBeDefined();
		expect(run2?.issue).toBeNull();

		// Selecting an existing run via interactive picker resumes it cleanly
		const notifications: string[] = [];
		const selector = createFlow(makeFlowHost(fixture.source, {
			notify: (t: string) => { notifications.push(t); },
			ui: {
				hasUI: true,
				notify: (t: string) => { notifications.push(t); },
				confirm: async () => true,
				select: async (_title: string, options: string[]) => options.find(o => o.startsWith(run1!.runId)),
				input: async () => undefined,
			},
		}));
		flows.push(selector);
		await selector.lifecycle({ type: "session_start" });
		await selector.command("start", "");
		expect(notifications.some(n => n.includes(run1!.runId))).toBe(true);
		expect(fetchCalls).toBe(0);

		// Inside a live disabled worktree, ABC-123 is not bound and Linear URL is rejected
		const wtFlow = createFlow(makeFlowHost(run1!.worktree));
		flows.push(wtFlow);
		await wtFlow.lifecycle({ type: "session_start" });
		await expect(wtFlow.command("start", "https://linear.app/acme/issue/ABC-123/some-title"))
			.rejects.toThrow(/已禁用 Linear/);
		await expect(wtFlow.command("start", "ABC-123")).rejects.toThrow(/already owns run/);
		expect(wtFlow.context().issue).toBeNull();
		expect(fetchCalls).toBe(0);
	} finally {
		globalThis.fetch = origFetch;
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
	}
});

test("disabled finish skips Linear credentials and network on production path without deliveryPorts", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { remote: "origin", startRef: "origin/staging", prBase: "staging", worktreeRoot: "../source-worktrees" },
		github: { repository: "personal/repo", account: "personal-user" },
		linear: null,
	}, 0);

	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-dis-prod-"));
	tempDirs.push(binDir);
	const prsPath = join(binDir, "prs.json");
	await writeFile(prsPath, "[]");
	const secLogPath = join(binDir, "sec.log");
	await writeFile(secLogPath, "");
	const fakeGhPath = join(binDir, "gh");
	await writeFile(
		fakeGhPath,
		`#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
const prs = JSON.parse(readFileSync(${JSON.stringify(prsPath)}, "utf8"));
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ hosts: { "github.com": [{ login: "personal-user", active: true, state: "success" }] } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "token") {
  const userIdx = args.indexOf("--user");
  const user = userIdx >= 0 ? args[userIdx + 1] : "";
  if (user !== "personal-user") process.exit(1);
  console.log("gho_fake_personal_token");
  process.exit(0);
}
if (args[0] === "api") {
  const endpoint = args.find(a => a.startsWith("/")) ?? "";
  if (endpoint === "/user") {
    console.log(JSON.stringify({ login: "personal-user" }));
    process.exit(0);
  }
  if (endpoint === "/repos/personal/repo") {
    console.log(JSON.stringify({ full_name: "personal/repo", permissions: { pull: true, push: true } }));
    process.exit(0);
  }
}
if (args[0] === "pr" && args[1] === "list") {
  const headIdx = args.indexOf("--head");
  const headBranch = headIdx >= 0 ? args[headIdx + 1] : "";
  console.log(JSON.stringify(prs.filter(p => p.head === headBranch)));
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  const head = args[args.indexOf("--head") + 1];
  const base = args[args.indexOf("--base") + 1];
  const body = args[args.indexOf("--body") + 1];
  const oid = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const pr = {
    number: prs.length + 1,
    url: \`https://github.com/personal/repo/pull/\${prs.length + 1}\`,
    headRefOid: oid,
    body,
    baseRefName: base,
    state: "OPEN",
    isCrossRepository: false,
    head,
  };
  prs.push(pr);
  writeFileSync(${JSON.stringify(prsPath)}, JSON.stringify(prs, null, 2));
  console.log(pr.url);
  process.exit(0);
}
process.exit(1);
`,
	);
	const fakeSecPath = join(binDir, "security");
	await writeFile(
		fakeSecPath,
		`#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(secLogPath)}, "called\\n");
process.exit(1);
`,
	);
	await Bun.spawn(["chmod", "+x", fakeGhPath]).exited;
	await Bun.spawn(["chmod", "+x", fakeSecPath]).exited;

	const prevPath = process.env.PATH ?? "";
	const prevLin = process.env.LINEAR_API_KEY;
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	const prevSkipKc = process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	const origFetch = globalThis.fetch;

	process.env.PATH = `${binDir}:${prevPath}`;
	delete process.env.LINEAR_API_KEY;
	delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;

	let fetchCalls = 0;
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		throw new Error("disabled finish must never call Linear network");
	}) as unknown as typeof fetch;

	const notifications: string[] = [];

	try {
		const launcher = createFlow(makeFlowHost(fixture.source));
		flows.push(launcher);
		await launcher.lifecycle({ type: "session_start" });
		await launcher.command("start", "github only feature");

		const catalog = await discoverRuns(loc.commonDir, fixture.source);
		const wtPath = catalog.runs[0]!.worktree;

		// Production path: NO deliveryPorts injected
		const flow = createFlow(makeFlowHost(wtPath, {
			notify: (t: string) => { notifications.push(t); },
		}));
		flows.push(flow);
		await flow.lifecycle({ type: "session_start" });
		await flow.request({ kind: "propose", content: "Change a.txt", scope: "a.txt" }, "p-gh");
		await flow.command("approve", "");
		await writeFile(join(wtPath, "a.txt"), "gh only\n");
		await git(wtPath, ["add", "a.txt"]);
		await git(wtPath, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: gh"]);
		await flow.command("finish", "");

		const prsAfter1 = JSON.parse(await Bun.file(prsPath).text()) as Array<Record<string, unknown>>;
		expect(prsAfter1).toHaveLength(1);
		expect(notifications.some(n => n.includes("正在检查 Linear 收尾"))).toBe(false);
		expect((await Bun.file(secLogPath).text()).trim()).toBe("");
		expect(fetchCalls).toBe(0);

		// Follow-up finish on OPEN PR with no new commits stays clean and never settles linearState or probes keychain/network
		await flow.command("finish", "");
		expect(flow.context().view?.deliveryReceipt?.steps.linearState).toBe("not-started");
		expect((await Bun.file(secLogPath).text()).trim()).toBe("");
		expect(fetchCalls).toBe(0);
	} finally {
		process.env.PATH = prevPath;
		globalThis.fetch = origFetch;
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
		if (prevOffline !== undefined) process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
		else delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		if (prevSkipKc !== undefined) process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = prevSkipKc;
		else delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	}
});

test("optional bound run with no Linear credentials delivers PR, retains durable pending metadata & retry queue, and drains once credentials arrive without mutating description when routingMetadata=false", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	const projectCfg: Omit<ProjectConfigV2, "schemaVersion" | "revision"> = {
		git: { remote: "origin", startRef: "origin/staging", prBase: "staging", worktreeRoot: "../source-worktrees" },
		github: { repository: "personal/repo", account: "personal-user" },
		linear: { mode: "optional", teamId: "t1", teamKey: "PERS", reviewState: "In Review", routingMetadata: false },
	};
	await saveProject(loc.commonDir, projectCfg, 0);

	const prevLin = process.env.LINEAR_API_KEY;
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	const prevSkipKc = process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	const origFetch = globalThis.fetch;

	delete process.env.LINEAR_API_KEY;
	process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = "1";
	process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = "1";

	// Fake `gh` binary in PATH so we exercise the real non-deliveryPorts path in delivery-saga.ts.
	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-fake-gh-"));
	tempDirs.push(binDir);
	const prsPath = join(binDir, "prs.json");
	await writeFile(prsPath, "[]");
	const fakeGhPath = join(binDir, "gh");
	await writeFile(
		fakeGhPath,
		`#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
const prs = JSON.parse(readFileSync(${JSON.stringify(prsPath)}, "utf8"));
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ hosts: { "github.com": [{ login: "personal-user", active: true, state: "success" }] } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "token") {
  const userIdx = args.indexOf("--user");
  const user = userIdx >= 0 ? args[userIdx + 1] : "";
  if (user !== "personal-user") process.exit(1);
  console.log("gho_fake_personal_token");
  process.exit(0);
}
if (args[0] === "api") {
  const endpoint = args.find(a => a.startsWith("/")) ?? "";
  if (endpoint === "/user") {
    console.log(JSON.stringify({ login: "personal-user" }));
    process.exit(0);
  }
  if (endpoint === "/repos/personal/repo") {
    console.log(JSON.stringify({ full_name: "personal/repo", permissions: { pull: true, push: true } }));
    process.exit(0);
  }
}
if (args[0] === "pr" && args[1] === "list") {
  const headIdx = args.indexOf("--head");
  const headBranch = headIdx >= 0 ? args[headIdx + 1] : "";
  console.log(JSON.stringify(prs.filter(p => p.head === headBranch)));
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  const head = args[args.indexOf("--head") + 1];
  const base = args[args.indexOf("--base") + 1];
  const body = args[args.indexOf("--body") + 1];
  const oid = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const pr = {
    number: prs.length + 1,
    url: \`https://github.com/personal/repo/pull/\${prs.length + 1}\`,
    headRefOid: oid,
    body,
    baseRefName: base,
    state: "OPEN",
    isCrossRepository: false,
    head,
  };
  prs.push(pr);
  writeFileSync(${JSON.stringify(prsPath)}, JSON.stringify(prs, null, 2));
  console.log(pr.url);
  process.exit(0);
}
process.exit(1);
`,
	);
	await Bun.spawn(["chmod", "+x", fakeGhPath]).exited;
	const prevPath = process.env.PATH ?? "";
	process.env.PATH = `${binDir}:${prevPath}`;

	const mutations: Array<{ query: string; variables: Record<string, unknown> }> = [];
	const postedComments: string[] = [];
	let currentLinearState = "Todo";

	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		const parsed = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables: Record<string, unknown> };
		if (parsed.query.includes("issue(id:")) {
			return new Response(JSON.stringify({
				data: {
					issue: {
						id: "issue-pers-9",
						identifier: "PERS-9",
						state: { name: currentLinearState },
						description: "Keep my issue body clean.",
						team: { states: { nodes: [{ id: "st-todo", name: "Todo" }, { id: "st-rev", name: "In Review" }] } },
						comments: {
							nodes: postedComments.map(body => ({ body })),
							pageInfo: { hasPreviousPage: false, startCursor: null },
						},
					},
				},
			}), { status: 200 });
		}
		mutations.push(parsed);
		if (parsed.query.includes("issueUpdate")) {
			currentLinearState = "In Review";
			return new Response(JSON.stringify({ data: { issueUpdate: { success: true } } }), { status: 200 });
		}
		if (parsed.query.includes("commentCreate")) {
			const inputObj = parsed.variables.input;
			const body = typeof inputObj === "object" && inputObj !== null && "body" in inputObj ? String(inputObj.body ?? "") : "";
			postedComments.push(body);
			return new Response(JSON.stringify({ data: { commentCreate: { success: true } } }), { status: 200 });
		}
		return new Response(JSON.stringify({ data: {} }), { status: 200 });
	}) as unknown as typeof fetch;

	try {
		const launcher = createFlow(makeFlowHost(fixture.source));
		flows.push(launcher);
		await launcher.lifecycle({ type: "session_start" });
		await launcher.command("start", "PERS-9");
		const wt = join(fixture.source, "..", "source-worktrees", "pers-9");

		const flow = createFlow(makeFlowHost(wt));
		flows.push(flow);
		await flow.lifecycle({ type: "session_start" });
		await flow.request({ kind: "propose", content: "Optional no-cred feature", scope: "f.txt" }, "p-opt");
		await flow.command("approve", "");
		await writeFile(join(wt, "f.txt"), "v1\n");
		await git(wt, ["add", "f.txt"]);
		await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: v1"]);

		// 1) Initial finish with NO credentials succeeds in creating PR #1, retaining pending Linear state
		await flow.command("finish", "");
		const afterPr1 = flow.context().view!;
		expect(afterPr1.phase).toBe("delivered");
		expect(afterPr1.deliveryReceipt?.pr?.number).toBe(1);
		expect(afterPr1.deliveryReceipt?.steps.pr).toBe("settled");
		expect(afterPr1.deliveryReceipt?.steps.linearState).toBe("not-started");
		expect(afterPr1.deliveryReceipt?.steps.linearComment).toBe("not-started");
		expect(afterPr1.deliveryReceipt?.metadataVerified).not.toBe(true);

		// 2) Merge PR #1 and push follow-up PR #2 still with NO credentials -> retains pending queue
		const prsAfter1 = JSON.parse(await Bun.file(prsPath).text()) as Array<Record<string, unknown>>;
		prsAfter1[0]!.state = "MERGED";
		await writeFile(prsPath, JSON.stringify(prsAfter1, null, 2));
		await writeFile(join(fixture.seed, "f.txt"), "merged v1\n");
		await git(fixture.seed, ["add", "f.txt"]);
		await git(fixture.seed, ["-c", "user.name=U", "-c", "user.email=u@e.invalid", "commit", "-m", "merge 1"]);
		await git(fixture.seed, ["push", "origin", "HEAD:staging"]);
		await writeFile(join(wt, "f2.txt"), "v2\n");
		await git(wt, ["add", "f2.txt"]);
		await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: v2"]);

		await flow.command("finish", "");
		const afterPr2 = flow.context().view!;
		expect(afterPr2.deliveryReceipt?.pr?.number).toBe(2);
		expect(afterPr2.deliveryReceipt?.steps.linearState).toBe("not-started");
		expect(afterPr2.deliveryReceipt?.metadataVerified).toBe(false);
		expect(afterPr2.deliveryReceipt?.pendingLinearFollowUps).toEqual([
			{ number: 2, url: "https://github.com/personal/repo/pull/2", branch: "feat/pers-9-followup-1" },
		]);

		// 3) Provide Linear credentials -> rerun finish (same head, PR #2 merged) drains BOTH PR #2 follow-up AND primary PR #1 without mutating description
		const prsAfter2 = JSON.parse(await Bun.file(prsPath).text()) as Array<Record<string, unknown>>;
		prsAfter2[1]!.state = "MERGED";
		await writeFile(prsPath, JSON.stringify(prsAfter2, null, 2));
		delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		process.env.LINEAR_API_KEY = "lin_api_restored";

		await flow.command("finish", "");
		const afterDrain = flow.context().view!;
		expect(afterDrain.deliveryReceipt?.pendingLinearFollowUps).toBeUndefined();
		expect(afterDrain.deliveryReceipt?.steps.linearState).toBe("settled");
		expect(afterDrain.deliveryReceipt?.steps.linearComment).toBe("settled");
		expect(afterDrain.deliveryReceipt?.metadataVerified).toBe(true);

		const issueUpdates = mutations.filter(m => m.query.includes("issueUpdate"));
		expect(issueUpdates.length).toBe(1);
		const issueUpdateInput = issueUpdates[0]!.variables.input;
		expect(typeof issueUpdateInput === "object" && issueUpdateInput !== null && "description" in issueUpdateInput).toBe(false);
		expect(postedComments.some(c => c.includes("feat-flow-followup:pers-9:2"))).toBe(true);
		expect(postedComments.some(c => c.includes("feat-flow-delivery:pers-9"))).toBe(true);
	} finally {
		process.env.PATH = prevPath;
		globalThis.fetch = origFetch;
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
		if (prevOffline !== undefined) process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
		else delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		if (prevSkipKc !== undefined) process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = prevSkipKc;
		else delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	}
});

test("required mode without Linear credentials still blocks delivery", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { remote: "origin", startRef: "origin/staging", prBase: "staging", worktreeRoot: "../source-worktrees" },
		github: { repository: "corp/repo" },
		linear: { mode: "required", teamId: "t1", teamKey: "CORP", reviewState: "In Review" },
	}, 0);

	const prevLin = process.env.LINEAR_API_KEY;
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	const prevSkipKc = process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	delete process.env.LINEAR_API_KEY;
	delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = "1";

	try {
		const launcher = createFlow(makeFlowHost(fixture.source));
		flows.push(launcher);
		await launcher.lifecycle({ type: "session_start" });
		await launcher.command("start", "CORP-55");
		const wt = join(fixture.source, "..", "source-worktrees", "corp-55");

		const flow = createFlow(makeFlowHost(wt));
		flows.push(flow);
		await flow.lifecycle({ type: "session_start" });
		await flow.request({ kind: "propose", content: "Change a.txt", scope: "a.txt" }, "p-req");
		await flow.command("approve", "");
		await writeFile(join(wt, "a.txt"), "req\n");
		await git(wt, ["add", "a.txt"]);
		await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: req"]);

		await expect(flow.command("finish", "")).rejects.toThrow(/no Linear credential is available/);
	} finally {
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
		if (prevOffline !== undefined) process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
		else delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		if (prevSkipKc !== undefined) process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = prevSkipKc;
		else delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	}
});

test("resolveGhHost returns canonical GitHub Enterprise hostname for SSH aliases and github.com for github.com", async () => {
	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-ssh-probe-"));
	tempDirs.push(binDir);
	const fakeSshPath = join(binDir, "ssh");
	await writeFile(
		fakeSshPath,
		`#!/usr/bin/env bun
const host = process.argv[process.argv.length - 1] ?? "";
if (host === "github-personal") {
  console.log("user git\\nhostname github.com\\nport 22");
  process.exit(0);
}
if (host === "ghe-corp") {
  console.log("user git\\nhostname github.enterprise.internal\\nport 22");
  process.exit(0);
}
process.exit(1);
`,
	);
	await Bun.spawn(["chmod", "+x", fakeSshPath]).exited;
	const prevPath = process.env.PATH ?? "";
	process.env.PATH = `${binDir}:${prevPath}`;
	try {
		expect(await resolveGhHost(undefined)).toBe("github.com");
		expect(await resolveGhHost("github.com")).toBe("github.com");
		expect(await resolveGhHost("github-personal")).toBe("github.com");
		expect(await resolveGhHost("ghe-corp")).toBe("github.enterprise.internal");
		expect(await resolveGhHost("ghe.direct.internal")).toBe("ghe.direct.internal");
	} finally {
		process.env.PATH = prevPath;
	}
});

test("B1: project reconfigure preserves existing non-disabled Linear config with warning when teams are unavailable, unless explicitly disabled", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	await git(fixture.source, ["remote", "set-url", "origin", "https://github.com/corp/legacy-app.git"]);
	const loc = await inspectRepository(fixture.source);

	const legacyLinear = {
		mode: "required" as const,
		teamId: "team-legacy",
		teamKey: "DESK",
		reviewState: "In QA",
		promptFields: ["project", "labels"] as Array<"project" | "labels">,
	};
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "main", remote: "origin", startRef: "origin/main", worktreeRoot: "../wts" },
		github: { repository: "corp/legacy-app" },
		linear: legacyLinear,
	}, 0);

	const userNoTeams: UserConfigV1 = {
		schemaVersion: 1,
		onboarding: { status: "completed", completedSteps: ["welcome", "models", "linear", "github"] },
		roles: {
			author: null,
			scout: { model: "proxy/fast", effort: "medium" },
			coldReader: { model: "proxy/fast", effort: "medium" },
			reviewer: { model: "proxy/strong", effort: "high" },
		},
		integrations: {
			linear: { enabled: false, credentialSource: "none" },
			githubCliChecked: true,
		},
	};

	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-b1-gh-"));
	tempDirs.push(binDir);
	const fakeGhPath = join(binDir, "gh");
	await writeFile(
		fakeGhPath,
		`#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ hosts: { "github.com": [{ login: "corp-user", active: true, state: "success" }] } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "token") {
  const userIdx = args.indexOf("--user");
  const user = userIdx >= 0 ? args[userIdx + 1] : "";
  if (user !== "corp-user") process.exit(1);
  console.log("gho_fake_corp_token");
  process.exit(0);
}
if (args[0] === "api") {
  const endpoint = args.find(a => a.startsWith("/")) ?? "";
  if (endpoint === "/user") {
    console.log(JSON.stringify({ login: "corp-user" }));
    process.exit(0);
  }
  if (endpoint === "/repos/corp/legacy-app") {
    console.log(JSON.stringify({ full_name: "corp/legacy-app", permissions: { pull: true, push: true } }));
    process.exit(0);
  }
}
process.exit(1);
`,
	);
	await Bun.spawn(["chmod", "+x", fakeGhPath]).exited;
	const prevPath = process.env.PATH ?? "";
	process.env.PATH = `${binDir}:${prevPath}`;
	try {
		const notices: Array<{ text: string; type?: string | undefined }> = [];

		// 1) formDialog when teams unavailable preserves legacy required config by default
		const preservedForm = await ensureProjectOnboarding({
			cwd: fixture.source,
			commonDir: loc.commonDir,
			userConfig: userNoTeams,
			forceReconfigure: true,
			ui: {
				hasUI: true,
				notify: (text, type) => { notices.push({ text, type }); },
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async html => {
					expect(html).toContain('<option value="required" selected>');
					expect(html).toContain("保留现有 Linear 配置");
					return {
						prBase: "main",
						worktreeRoot: "../wts",
						repository: "corp/legacy-app",
						githubAccount: "corp-user",
						linearMode: "required",
					};
				},
			},
		});
		expect(preservedForm.config.linear).toEqual(legacyLinear);
		expect(notices.some(n => n.type === "warning" && n.text.includes("保留原 Linear 配置"))).toBe(true);

		// 2) Sequential fallback when teams unavailable also preserves legacy required config unless disabled is chosen
		const preservedSeq = await ensureProjectOnboarding({
			cwd: fixture.source,
			commonDir: loc.commonDir,
			userConfig: userNoTeams,
			forceReconfigure: true,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async (title, options) => {
					if (title.includes("保留现有 Linear 配置")) {
						expect(options[0]).toContain("保留现有配置 (required");
					}
					return options[0];
				},
				input: async () => undefined,
			},
		});
		expect(preservedSeq.config.linear).toEqual(legacyLinear);

		// 3) Explicit choice of disabled in unreachable state cleanly disables Linear
		const explicitlyDisabled = await ensureProjectOnboarding({
			cwd: fixture.source,
			commonDir: loc.commonDir,
			userConfig: userNoTeams,
			forceReconfigure: true,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async () => ({
					prBase: "main",
					worktreeRoot: "../wts",
					repository: "corp/legacy-app",
					githubAccount: "corp-user",
					linearMode: "disabled",
				}),
			},
		});
		expect(explicitlyDisabled.config.linear).toBeNull();
	} finally {
		process.env.PATH = prevPath;
	}
});

test("B2 & B3: new follow-up PR with restored credentials reconciles original PR without dragging human-advanced state or guessing In Review", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);

	// Optional project with NO reviewState configured and team lacking "In Review"
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { remote: "origin", startRef: "origin/staging", prBase: "staging", worktreeRoot: "../source-worktrees" },
		github: { repository: "personal/repo", account: "personal-user" },
		linear: { mode: "optional", teamId: "t1", teamKey: "PERS", routingMetadata: false },
	}, 0);

	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-b23-gh-"));
	tempDirs.push(binDir);
	const prsPath = join(binDir, "prs.json");
	await writeFile(prsPath, "[]");
	const fakeGhPath = join(binDir, "gh");
	await writeFile(
		fakeGhPath,
		`#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ hosts: { "github.com": [{ login: "personal-user", active: true, state: "success" }] } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "token") {
  console.log("gho_fake_personal_token");
  process.exit(0);
}
if (args[0] === "api") {
  const endpoint = args.find(a => a.startsWith("/")) ?? "";
  if (endpoint === "/user") { console.log(JSON.stringify({ login: "personal-user" })); process.exit(0); }
  if (endpoint.startsWith("/repos/")) { console.log(JSON.stringify({ permissions: { pull: true, push: true } })); process.exit(0); }
  process.exit(1);
}
const prs = JSON.parse(readFileSync(${JSON.stringify(prsPath)}, "utf8"));
if (args[0] === "pr" && args[1] === "list") {
  const headIdx = args.indexOf("--head");
  const headBranch = headIdx >= 0 ? args[headIdx + 1] : "";
  console.log(JSON.stringify(prs.filter(p => p.head === headBranch)));
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  const head = args[args.indexOf("--head") + 1];
  const base = args[args.indexOf("--base") + 1];
  const body = args[args.indexOf("--body") + 1];
  const oid = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const pr = {
    number: prs.length + 1,
    url: \`https://github.com/personal/repo/pull/\${prs.length + 1}\`,
    headRefOid: oid,
    body,
    baseRefName: base,
    state: "OPEN",
    isCrossRepository: false,
    head,
  };
  prs.push(pr);
  writeFileSync(${JSON.stringify(prsPath)}, JSON.stringify(prs, null, 2));
  console.log(pr.url);
  process.exit(0);
}
process.exit(1);
`,
	);
	await Bun.spawn(["chmod", "+x", fakeGhPath]).exited;

	const prevPath = process.env.PATH ?? "";
	const prevLin = process.env.LINEAR_API_KEY;
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	const prevSkipKc = process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	const origFetch = globalThis.fetch;

	process.env.PATH = `${binDir}:${prevPath}`;
	delete process.env.LINEAR_API_KEY;
	process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = "1";
	process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = "1";

	const issueUpdateInputs: unknown[] = [];
	const postedComments: string[] = [];
	let failPrimaryRead = false;

	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		const parsed = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables: Record<string, unknown> };
		if (parsed.query.includes("issue(id:")) {
			if (failPrimaryRead && postedComments.some(c => c.includes("feat-flow-followup"))) {
				throw new Error("transient read failure on original reconcile");
			}
			// Human already advanced state to "Done" and team has no "In Review" state
			return new Response(JSON.stringify({
				data: {
					issue: {
						id: "issue-pers-77",
						identifier: "PERS-77",
						state: { name: "Done" },
						description: "Issue body.",
						team: { states: { nodes: [{ id: "st-todo", name: "Todo" }, { id: "st-done", name: "Done" }] } },
						comments: {
							nodes: postedComments.map(body => ({ body })),
							pageInfo: { hasPreviousPage: false, startCursor: null },
						},
					},
				},
			}), { status: 200 });
		}
		if (parsed.query.includes("issueUpdate")) {
			issueUpdateInputs.push(parsed.variables.input);
			return new Response(JSON.stringify({ data: { issueUpdate: { success: true } } }), { status: 200 });
		}
		if (parsed.query.includes("commentCreate")) {
			const inputObj = parsed.variables.input;
			const body = typeof inputObj === "object" && inputObj !== null && "body" in inputObj ? String(inputObj.body ?? "") : "";
			postedComments.push(body);
			return new Response(JSON.stringify({ data: { commentCreate: { success: true } } }), { status: 200 });
		}
		return new Response(JSON.stringify({ data: {} }), { status: 200 });
	}) as unknown as typeof fetch;

	try {
		const launcher = createFlow(makeFlowHost(fixture.source));
		flows.push(launcher);
		await launcher.lifecycle({ type: "session_start" });
		await launcher.command("start", "PERS-77");
		const wt = join(fixture.source, "..", "source-worktrees", "pers-77");

		const flow = createFlow(makeFlowHost(wt));
		flows.push(flow);
		await flow.lifecycle({ type: "session_start" });
		await flow.request({ kind: "propose", content: "Optional feature", scope: "b23.txt" }, "p-b23");
		await flow.command("approve", "");
		await writeFile(join(wt, "b23.txt"), "v1\n");
		await git(wt, ["add", "b23.txt"]);
		await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: v1"]);

		// 1) Initial finish with NO credentials -> PR #1 created, primary steps stay not-started
		await flow.command("finish", "");
		expect(flow.context().view?.deliveryReceipt?.steps.linearState).toBe("not-started");

		// 2) Original PR #1 merged + new local commits + credentials present, BUT primary reconcile fails -> must NOT mark settled
		const prs1 = JSON.parse(await Bun.file(prsPath).text()) as Array<Record<string, unknown>>;
		prs1[0]!.state = "MERGED";
		await writeFile(prsPath, JSON.stringify(prs1, null, 2));
		await writeFile(join(fixture.seed, "b23.txt"), "merged v1\n");
		await git(fixture.seed, ["add", "b23.txt"]);
		await git(fixture.seed, ["-c", "user.name=U", "-c", "user.email=u@e.invalid", "commit", "-m", "merge 1"]);
		await git(fixture.seed, ["push", "origin", "HEAD:staging"]);
		await writeFile(join(wt, "b23-f1.txt"), "f1\n");
		await git(wt, ["add", "b23-f1.txt"]);
		await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: f1"]);

		delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		process.env.LINEAR_API_KEY = "lin_api_restored";
		failPrimaryRead = true;

		await flow.command("finish", "");
		const afterPartial = flow.context().view!;
		expect(afterPartial.deliveryReceipt?.pr?.number).toBe(2);
		expect(afterPartial.deliveryReceipt?.pendingLinearFollowUps).toBeUndefined();
		expect(afterPartial.deliveryReceipt?.steps.linearState).toBe("not-started");
		expect(afterPartial.deliveryReceipt?.metadataVerified).toBe(false);

		// 2b) Immediately mark PR #2 merged and retry finish with NO new commits once primary reads succeed -> reconciles original PR #1 without creating PR #3
		const prs2b = JSON.parse(await Bun.file(prsPath).text()) as Array<Record<string, unknown>>;
		prs2b[1]!.state = "MERGED";
		await writeFile(prsPath, JSON.stringify(prs2b, null, 2));
		failPrimaryRead = false;
		await flow.command("finish", "");
		const prsAfterRetry = JSON.parse(await Bun.file(prsPath).text()) as Array<Record<string, unknown>>;
		expect(prsAfterRetry).toHaveLength(2);
		const afterRetry = flow.context().view!;
		expect(afterRetry.deliveryReceipt?.metadataVerified).toBe(true);
		expect(afterRetry.deliveryReceipt?.steps.linearState).toBe("settled");
		expect(afterRetry.deliveryReceipt?.steps.linearComment).toBe("settled");
		expect(issueUpdateInputs).toEqual([]);
		const primaryComment = postedComments.find(c => c.includes("feat-flow-delivery:pers-77"));
		expect(primaryComment).toContain("delivery recorded; state unchanged");
		expect(primaryComment).not.toContain("follow-up PR recorded");

		// 3) Human already posted primary delivery marker via MCP & moved state to "Done"; new commit PR #3 preserves "Done"
		postedComments.length = 0;
		postedComments.push("Delivered via `feat-flow-delivery:pers-77` via Linear MCP");
		await writeFile(join(fixture.seed, "b23-f1.txt"), "merged f1\n");
		await git(fixture.seed, ["add", "b23-f1.txt"]);
		await git(fixture.seed, ["-c", "user.name=U", "-c", "user.email=u@e.invalid", "commit", "-m", "merge 2"]);
		await git(fixture.seed, ["push", "origin", "HEAD:staging"]);
		await writeFile(join(wt, "b23-f2.txt"), "f2\n");
		await git(wt, ["add", "b23-f2.txt"]);
		await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: f2"]);

		await flow.command("finish", "");
		const afterDone = flow.context().view!;
		expect(afterDone.deliveryReceipt?.pr?.number).toBe(3);
		expect(afterDone.deliveryReceipt?.steps.linearState).toBe("settled");
		expect(afterDone.deliveryReceipt?.metadataVerified).toBe(true);
		expect(issueUpdateInputs).toEqual([]);
		expect(postedComments.some(c => c.includes("feat-flow-followup:pers-77:3"))).toBe(true);

		// 4) Unmarked issue with unconfigured reviewState posts primary delivery comment (without guessing "In Review" or saying "follow-up")
		const prs3 = JSON.parse(await Bun.file(prsPath).text()) as Array<Record<string, unknown>>;
		prs3[2]!.state = "MERGED";
		await writeFile(prsPath, JSON.stringify(prs3, null, 2));
		await writeFile(join(fixture.seed, "b23-f2.txt"), "merged f2\n");
		await git(fixture.seed, ["add", "b23-f2.txt"]);
		await git(fixture.seed, ["-c", "user.name=U", "-c", "user.email=u@e.invalid", "commit", "-m", "merge 3"]);
		await git(fixture.seed, ["push", "origin", "HEAD:staging"]);
		await writeFile(join(wt, "b23-f3.txt"), "f3\n");
		await git(wt, ["add", "b23-f3.txt"]);
		await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: f3"]);
		postedComments.length = 0;
		const statePath = join(loc.commonDir, "omp-feat-flow", "runs", "pers-77", "state.json");
		await flow.lifecycle({ type: "session_shutdown" });
		const rawState = JSON.parse(await Bun.file(statePath).text()) as Record<string, unknown>;
		const dr = rawState.deliveryReceipt;
		if (typeof dr === "object" && dr !== null && "steps" in dr && typeof dr.steps === "object" && dr.steps !== null) {
			Object.assign(dr, { metadataVerified: false });
			Object.assign(dr.steps, { linearState: "not-started", linearComment: "not-started" });
		}
		await writeFile(statePath, JSON.stringify(rawState, null, 2));
		await flow.lifecycle({ type: "session_start" });

		await flow.command("finish", "");
		expect(flow.context().view?.deliveryReceipt?.steps.linearState).toBe("settled");
		expect(flow.context().view?.deliveryReceipt?.metadataVerified).toBe(true);
		expect(issueUpdateInputs).toEqual([]);
		const unmarkedPrimaryComment = postedComments.find(c => c.includes("feat-flow-delivery:pers-77"));
		expect(unmarkedPrimaryComment).toContain("delivery recorded; state unchanged");
		expect(postedComments.some(c => c.includes("feat-flow-followup:pers-77:4"))).toBe(true);
	} finally {
		process.env.PATH = prevPath;
		globalThis.fetch = origFetch;
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
		if (prevOffline !== undefined) process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
		else delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		if (prevSkipKc !== undefined) process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = prevSkipKc;
		else delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	}
}, 20_000);

test("executeStart skips global Linear credential drift on disabled and unconfigured repos without wiping global opt-in, while preserving role drift and required-project Linear drift", async () => {
	const dir = await mkdtemp(join(tmpdir(), "omp-ff-port-xproj-"));
	tempDirs.push(dir);
	const userCfgPath = join(dir, "user.json");
	await saveUserConfig({
		schemaVersion: 1,
		onboarding: { status: "completed", completedSteps: ["welcome", "models", "linear", "github"] },
		roles: {
			author: null,
			scout: { model: "proxy/fast", effort: "medium" },
			coldReader: { model: "proxy/fast", effort: "medium" },
			reviewer: { model: "proxy/strong", effort: "high" },
		},
		integrations: {
			linear: { enabled: true, credentialSource: "keychain", defaultTeamId: "t1", defaultTeamKey: "CORP" },
			githubCliChecked: true,
		},
	}, userCfgPath);

	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-xproj-sec-"));
	tempDirs.push(binDir);
	const secLogPath = join(binDir, "sec.log");
	await writeFile(secLogPath, "");
	const fakeSecPath = join(binDir, "security");
	await writeFile(
		fakeSecPath,
		`#!/bin/sh
echo "$*" >> ${JSON.stringify(secLogPath)}
exit 1
`,
	);
	await Bun.spawn(["chmod", "+x", fakeSecPath]).exited;

	const prevPath = process.env.PATH ?? "";
	const prevLin = process.env.LINEAR_API_KEY;
	const prevSkipKc = process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	process.env.PATH = `${binDir}:${prevPath}`;
	delete process.env.LINEAR_API_KEY;
	delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;

	const onboardingPort = (hasModelKey = true) => ({
		enabled: true,
		userConfigPath: userCfgPath,
		availableModels: () => [
			{ spec: "proxy/fast", label: "proxy/fast" },
			{ spec: "proxy/strong", label: "proxy/strong" },
		],
		resolveModel: (spec: string) => spec === "proxy/fast" || spec === "proxy/strong",
		hasProviderKey: async () => hasModelKey,
	});

	try {
		// 1) Configured disabled repo in noUI mode works with zero keychain probes & preserves global linear.enabled=true
		const disabledFx = await gitFixture();
		fixtures.push(disabledFx);
		await git(disabledFx.seed, ["push", "origin", "main:staging"]);
		await git(disabledFx.source, ["fetch", "origin"]);
		const disabledLoc = await inspectRepository(disabledFx.source);
		await saveProject(disabledLoc.commonDir, {
			schemaVersion: 2,
			git: { remote: "origin", startRef: "origin/staging", prBase: "staging", worktreeRoot: "../source-worktrees" },
			github: { repository: "personal/gh-only" },
			linear: null,
		}, 0);

		const disabledFlow = createFlow(makeFlowHost(disabledFx.source, {
			onboarding: onboardingPort(true),
		}));
		flows.push(disabledFlow);
		await disabledFlow.lifecycle({ type: "session_start" });
		await disabledFlow.command("start", "personal task without corp key");
		expect((await Bun.file(secLogPath).text()).trim()).toBe("");
		expect(readUserConfig(userCfgPath)?.integrations.linear.enabled).toBe(true);
		const disabledCatalog = await discoverRuns(disabledLoc.commonDir, disabledFx.source);
		expect(disabledCatalog.runs).toHaveLength(1);

		// 2) Model/role drift still enforces on a disabled repo in noUI mode
		const modelDriftFlow = createFlow(makeFlowHost(disabledFx.source, {
			onboarding: onboardingPort(false),
		}));
		flows.push(modelDriftFlow);
		await modelDriftFlow.lifecycle({ type: "session_start" });
		await expect(modelDriftFlow.command("start", "blocked by model drift"))
			.rejects.toThrow(/unauthenticated:.*linearMissing: false/);
		expect((await Bun.file(secLogPath).text()).trim()).toBe("");

		// 3) New repositories now enter AI preparation without touching company integration or writing config.
		const unconfiguredFx = await gitFixture();
		fixtures.push(unconfiguredFx);
		await git(unconfiguredFx.seed, ["push", "origin", "main:staging"]);
		await git(unconfiguredFx.source, ["fetch", "origin"]);
		const unconfiguredLoc = await inspectRepository(unconfiguredFx.source);
		const newRepoFlow = createFlow(makeFlowHost(unconfiguredFx.source, {
			onboarding: onboardingPort(true),
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async () => ({
					prBase: "main",
					worktreeRoot: "../source-worktrees",
					repository: "personal/brand-new",
					linearMode: "disabled",
				}),
			},
		}));
		flows.push(newRepoFlow);
		await newRepoFlow.lifecycle({ type: "session_start" });
		await expect(newRepoFlow.command("start", "brand new personal task")).rejects.toThrow("project.json");
		expect(readProject(unconfiguredLoc.commonDir)).toBeNull();
		expect((await discoverRuns(unconfiguredLoc.commonDir, unconfiguredFx.source)).runs).toHaveLength(0);
		expect((await Bun.file(secLogPath).text()).trim()).toBe("");
		expect(readUserConfig(userCfgPath)?.integrations.linear.enabled).toBe(true);

		// 4) Configured required repo in noUI mode STILL enforces Linear credential drift (probes keychain and fails)
		const reqFx = await gitFixture();
		fixtures.push(reqFx);
		await git(reqFx.seed, ["push", "origin", "main:staging"]);
		await writeFile(secLogPath, "");
		await git(reqFx.source, ["fetch", "origin"]);
		const reqLoc = await inspectRepository(reqFx.source);
		await saveProject(reqLoc.commonDir, {
			schemaVersion: 2,
			git: { remote: "origin", startRef: "origin/staging", prBase: "staging", worktreeRoot: "../source-worktrees" },
			github: { repository: "corp/required-repo" },
			linear: { mode: "required", teamId: "t1", teamKey: "CORP", reviewState: "In Review" },
		}, 0);

		const reqFlow = createFlow(makeFlowHost(reqFx.source, {
			onboarding: onboardingPort(true),
		}));
		flows.push(reqFlow);
		await reqFlow.lifecycle({ type: "session_start" });
		await expect(reqFlow.command("start", "CORP-99"))
			.rejects.toThrow(/linearMissing: true/);
		if (process.platform === "darwin") {
			expect((await Bun.file(secLogPath).text()).split(/\r?\n/).filter(Boolean).length).toBeGreaterThanOrEqual(1);
		}
	} finally {
		process.env.PATH = prevPath;
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
		if (prevSkipKc !== undefined) process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = prevSkipKc;
		else delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
		if (prevOffline !== undefined) process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
		else delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	}
});
