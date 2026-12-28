import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProject, readUserConfig } from "../../src/config";
import { inspectRepository } from "../../src/git";
import { ensureProjectOnboarding, ensureUserOnboarding, type OnboardingUI } from "../../src/onboarding";
import { git, gitFixture } from "../support/git-fixture";

const tempDirs: string[] = [];
afterEach(async () => {
	for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true });
});

test("ensureUserOnboarding guides first-time setup, persists partial progress on cancel, and resumes cleanly", async () => {
	const dir = await mkdtemp(join(tmpdir(), "omp-ff-onboard-"));
	tempDirs.push(dir);
	const cfgPath = join(dir, "omp-feat-flow.json");
	const models = [
		{ spec: "proxy/fast-model", label: "proxy/fast-model" },
		{ spec: "proxy/review-model", label: "proxy/review-model" },
	];

	let step = 0;
	const interruptedUi: OnboardingUI = {
		hasUI: true,
		notify: () => {},
		confirm: async () => true,
		select: async title => {
			step += 1;
			if (title.includes("author")) return "跟随当前 omp 会话 /model（推荐，不强抢临时切换）";
			if (title.includes("Select model")) return step <= 2 ? "proxy/fast-model" : undefined;
			return undefined;
		},
		input: async () => "lin_api_test_key",
	};

	const prevLin = process.env.LINEAR_API_KEY;
	const prevSkipKc = process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	delete process.env.LINEAR_API_KEY;
	process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = "1";
	process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = "1";
	try {
		// Without LINEAR_API_KEY and with Linear MCP connected, formDialog completes with ZERO Linear key prompts!
		let keyPrompted = false;
		const mcpCfg = await ensureUserOnboarding({
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => { keyPrompted = true; return undefined; },
				formDialog: async html => {
					expect(html).toContain("Linear MCP 已连接");
					return {
						authorModel: "follow-session", authorEffort: "high",
						scoutModel: "proxy/fast-model", scoutEffort: "medium",
						coldReaderModel: "proxy/fast-model", coldReaderEffort: "medium",
						reviewerModel: "proxy/review-model", reviewerEffort: "high",
					};
				},
			},
			availableModels: models,
			resolveModel: spec => models.some(m => m.spec === spec),
			hasProviderKey: async () => true,
			hasLinearMcp: true,
			configPath: join(dir, "mcp-no-key.json"),
		});
		expect(keyPrompted).toBe(false);
		expect(mcpCfg.integrations.linear.enabled).toBe(false);

		// Partial interruption during sequential fallback keeps welcome completed and resumes at models
		await expect(ensureUserOnboarding({
			ui: interruptedUi,
			availableModels: models,
			resolveModel: spec => models.some(m => m.spec === spec),
			hasProviderKey: async () => true,
			configPath: cfgPath,
		})).rejects.toThrow(/Cancelled/);

		const partial = readUserConfig(cfgPath);
		expect(partial?.onboarding.status).toBe("in_progress");
		expect(partial?.onboarding.completedSteps).toEqual(["welcome", "linear"]);

		const askedTitles: string[] = [];
		const resumeUi: OnboardingUI = {
			hasUI: true,
			notify: () => {},
			confirm: async title => { askedTitles.push(title); return true; },
			select: async title => {
				askedTitles.push(title);
				if (title.includes("author")) return "跟随当前 omp 会话 /model（推荐，不强抢临时切换）";
				if (title.includes("Select model")) return title.includes("reviewer") ? "proxy/review-model" : "proxy/fast-model";
				if (title.includes("thinking effort")) return title.includes("reviewer") ? "high" : "medium";
				return undefined;
			},
			input: async title => { askedTitles.push(title); return undefined; },
		};

		const completed = await ensureUserOnboarding({
			ui: resumeUi,
			availableModels: models,
			resolveModel: spec => models.some(m => m.spec === spec),
			hasProviderKey: async () => true,
			configPath: cfgPath,
		});
		expect(completed.onboarding.status).toBe("completed");
		expect(completed.roles.reviewer).toEqual({ model: "proxy/review-model", effort: "high" });
		expect(askedTitles.some(t => t.includes("欢迎首次使用"))).toBe(false);
		expect(askedTitles.some(t => t.includes("Select model"))).toBe(true);
		process.env.LINEAR_API_KEY = "lin_api_test_key";
		const repaired = await ensureUserOnboarding({
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async title => (title.includes("thinking effort") ? "high" : "proxy/fast-model"),
				input: async () => undefined,
			},
			availableModels: [{ spec: "proxy/fast-model", label: "proxy/fast-model" }],
			resolveModel: spec => spec === "proxy/fast-model",
			hasProviderKey: async () => true,
			configPath: cfgPath,
		});
		expect(repaired.roles.reviewer).toEqual({ model: "proxy/fast-model", effort: "high" });
	} finally {
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
		if (prevSkipKc === undefined) delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
		else process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = prevSkipKc;
		if (prevOffline === undefined) delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		else process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
	}
});

test("ensureUserOnboarding and ensureProjectOnboarding support single-shot ui.formDialog without blocking on Linear key", async () => {
	const dir = await mkdtemp(join(tmpdir(), "omp-ff-form-"));
	tempDirs.push(dir);
	const cfgPath = join(dir, "user.json");
	const models = [{ spec: "proxy/fast", label: "proxy/fast" }, { spec: "proxy/strong", label: "proxy/strong" }];

	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-onboard-gh-"));
	tempDirs.push(binDir);
	const fakeGhPath = join(binDir, "gh");
	await writeFile(
		fakeGhPath,
		`#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ hosts: { "github.com": [{ login: "acme-dev", active: true, state: "success" }] } }));
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "token") {
  const userIdx = args.indexOf("--user");
  const user = userIdx >= 0 ? args[userIdx + 1] : "";
  if (user !== "acme-dev") process.exit(1);
  console.log("gho_fake_acme_dev_token");
  process.exit(0);
}
if (args[0] === "api") {
  const endpoint = args.find(a => a.startsWith("/")) ?? "";
  if (endpoint === "/user") {
    console.log(JSON.stringify({ login: "acme-dev" }));
    process.exit(0);
  }
  if (endpoint === "/repos/acme/demo-repo") {
    console.log(JSON.stringify({ full_name: "acme/demo-repo", permissions: { pull: true, push: true } }));
    process.exit(0);
  }
}
process.exit(1);
`,
	);
	await Bun.spawn(["chmod", "+x", fakeGhPath]).exited;
	const prevPath = process.env.PATH ?? "";
	const prevLin = process.env.LINEAR_API_KEY;
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	process.env.PATH = `${binDir}:${prevPath}`;
	process.env.LINEAR_API_KEY = "lin_api_test_form";
	process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = "1";
	process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN = "1";
	try {
		let userFormCalls = 0;
		const userCfg = await ensureUserOnboarding({
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async html => {
					userFormCalls += 1;
					expect(html).toContain("<form>");
					expect(html).toContain('name="linearEnabled"');
					expect(html).not.toContain("allowUserOverrides");
					expect(html).not.toContain("linearMode");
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
			configPath: cfgPath,
		});
		expect(userFormCalls).toBe(1);
		expect(userCfg.roles.author).toBeNull();
		expect(userCfg.onboarding.completedSteps).toEqual(["welcome", "linear", "models", "github"]);
		expect(userCfg.integrations.linear.enabled).toBe(true);
		const fixture = await gitFixture();
		try {
			await git(fixture.seed, ["push", "origin", "main:staging"]);
			await git(fixture.source, ["fetch", "origin"]);
			await git(fixture.source, ["remote", "set-url", "origin", "https://github.com/acme/demo-repo.git"]);
			const loc = await inspectRepository(fixture.source);

			delete process.env.LINEAR_API_KEY;
			let projectFormCalls = 0;
			const proj = await ensureProjectOnboarding({
				cwd: fixture.source,
				commonDir: loc.commonDir,
				userConfig: userCfg,
				ui: {
					hasUI: true,
					notify: () => {},
					confirm: async () => true,
					select: async () => undefined,
					input: async () => undefined,
					formDialog: async html => {
						projectFormCalls += 1;
						expect(html).toContain("acme/demo-repo");
						expect(html).toContain("acme-dev");
						return {
							prBase: "staging",
							worktreeRoot: "../wts",
							repository: "acme/demo-repo",
							githubAccount: "acme-dev",
							linearMode: "disabled",
						};
					},
				},
			});
			expect(projectFormCalls).toBe(1);
			expect(proj.config.github?.repository).toBe("acme/demo-repo");
			expect(proj.config.github?.account).toBe("acme-dev");
			expect(readProject(loc.commonDir)?.config.git.prBase).toBe("staging");
		} finally {
			await fixture.cleanup();
		}
	} finally {
		process.env.PATH = prevPath;
		if (prevLin !== undefined) process.env.LINEAR_API_KEY = prevLin;
		else delete process.env.LINEAR_API_KEY;
		if (prevOffline === undefined) delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		else process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
		delete process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN;
	}
});

test("ensureProjectOnboarding hides worktreeRoot in Orca native mode while keeping schema default", async () => {
	const fixture = await gitFixture();
	try {
		await git(fixture.source, ["fetch", "origin"]);
		const loc = await inspectRepository(fixture.source);
		let capturedHtml = "";
		const proj = await ensureProjectOnboarding({
			cwd: fixture.source,
			commonDir: loc.commonDir,
			workspaceHostKind: "orca",
			userConfig: {
				schemaVersion: 1,
				onboarding: { status: "completed", completedSteps: ["welcome", "models", "linear", "github"] },
				roles: { author: null, scout: { model: "default", effort: "medium" }, coldReader: { model: "default", effort: "medium" }, reviewer: { model: "default", effort: "high" } },
				integrations: { linear: { enabled: false, credentialSource: "none" }, githubCliChecked: true },
			},
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async html => {
					capturedHtml = html;
					return {
						prBase: "main",
						repository: "acme/demo-repo",
						linearMode: "disabled",
					};
				},
			},
		});
		expect(capturedHtml).not.toContain('name="worktreeRoot"');
		expect(proj.config.git.worktreeRoot).toBeTruthy();
	} finally {
		await fixture.cleanup();
	}
});
