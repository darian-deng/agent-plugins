import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFlow, type FlowController } from "../../src/flow";
import { inspectRepository } from "../../src/git";
import { saveProject } from "../../src/config";
import { deriveRequirementProfile } from "../../src/profile";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";

const fixtures: GitFixture[] = [];
const flows: FlowController[] = [];

afterEach(async () => {
	for (const f of flows.splice(0)) await f.dispose();
	for (const fx of fixtures.splice(0)) await fx.cleanup();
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
		workspace: { enabled: false },
		installedRelease: async () => null,
		activeTools: () => [],
		helperSdk: () => { throw new Error("not used in local unit test"); },
		modelRegistry: () => undefined,
		model: () => undefined,
		contextUsage: () => undefined,
		...overrides,
	};
}

test("subagent sessions never open run ownership and scout is strictly read-only", async () => {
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
	await launcher.command("start", "sub-test");
	const wt = join(fixture.source, "..", "wts", "sub-test");

	const main = createFlow(makeHost(wt));
	flows.push(main);
	await main.lifecycle({ type: "session_start" });
	expect(main.context().worktree).toBeTruthy();

	// Subagent factory rebound in the same worktree MUST NOT steal owner or admit writes.
	const sub = createFlow(makeHost(wt, { agentKind: () => "sub" as const, sessionId: () => "scout-1" }));
	flows.push(sub);
	await sub.lifecycle({ type: "session_start" });
	expect(sub.context().located).toBe(false);
	expect(sub.beforeTool({ toolCallId: "sr", toolName: "read" }).allow).toBe(true);
	expect(sub.beforeTool({ toolCallId: "sw", toolName: "write" })).toMatchObject({ allow: false, reason: "subagent-read-only" });
	expect(sub.beforeTool({ toolCallId: "sb", toolName: "bash" })).toMatchObject({ allow: false, reason: "subagent-read-only" });
});

test("linear.mode=required blocks Plan Gate approval when no Linear issue is bound", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "required", teamId: "team-1", teamKey: "DESK", reviewState: "In QA" },
	}, 0);

	const launcher = createFlow(makeHost(fixture.source));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "no-issue-yet");
	const wt = join(fixture.source, "..", "wts", "no-issue-yet");

	const flow = createFlow(makeHost(wt));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "Fix bug" },
			{ category: "non-goals", answer: "None" },
			{ category: "business-boundary", answer: "Desktop only" },
			{ category: "error-path", answer: "Throw typed error" },
			{ category: "acceptance", answer: "Unit test passes" },
		],
		open: [],
	}, "req-b");

	await flow.request({
		kind: "plan",
		scope: "src/a.ts",
		summary: "Fix bug in src/a.ts",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		}),
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "Fix bug", test: "a.test.ts", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "req-p");

	// Without linear issue creation/bind (offline & no resolver), approval MUST refuse unlocking implementation.
	const prevOffline = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
	process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = "1";
	try {
		await expect(flow.command("approve", "")).rejects.toThrow(/Linear issue required/i);
		expect(flow.context().phase).toBe("alignment");
		expect(flow.beforeTool({ toolCallId: "w1", toolName: "write" }).allow).toBe(false);
	} finally {
		if (prevOffline === undefined) delete process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE;
		else process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE = prevOffline;
	}
});

test("implementation enforces bash workflow guard, FINALIZING_SLICE wrap-up, host-verified slice.update, and seamless /clear", async () => {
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

	let pct = 20;
	const launcher = createFlow(makeHost(fixture.source));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "guard-test");
	const wt = join(fixture.source, "..", "wts", "guard-test");

	const flow = createFlow(makeHost(wt, {
		contextUsage: () => ({ tokens: pct * 1000, contextWindow: 100000, percent: pct }),
	}));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" },
			{ category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" },
			{ category: "error-path", answer: "e" },
			{ category: "acceptance", answer: "a" },
		],
		open: [],
	}, "req-b");
	await flow.request({
		kind: "plan",
		scope: "src/a.ts",
		summary: "Do s1",
		profile: deriveRequirementProfile({ signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 } }),
		plan: {
			activities: [],
			slices: [
				{ id: "s1", behavior: "b1", test: "t1", dependsOn: [] },
				{ id: "s2", behavior: "b2", test: "t2", dependsOn: ["s1"] },
			],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "req-p");
	await flow.command("approve", "");
	expect(flow.context().phase).toBe("implementation");

	// Bash workflow guard allows non-force push ONLY to this run's own feature branch, while blocking prBase, force, bare HEAD, chaining, remote mutations, and PR/API writes.
	expect(flow.beforeTool({ toolCallId: "b-push-ok", toolName: "bash", input: { command: "git push origin feat/guard-test" } }).allow).toBe(true);
	expect(flow.beforeTool({ toolCallId: "b-push-u-ok", toolName: "bash", input: { command: "git push -u origin HEAD:feat/guard-test" } }).allow).toBe(true);
	for (const blockedCmd of [
		"git push",
		"git push origin",
		"git push origin HEAD",
		"git push origin staging",
		"git push origin main",
		"git push origin feat/guard-test:staging",
		"git push --force origin feat/guard-test",
		"git push origin feat/guard-test -f",
		"git push --force-with-lease origin feat/guard-test",
		"git push origin :feat/guard-test",
		"git -c remote.origin.url=https://evil.invalid/r.git push origin feat/guard-test",
		"GIT_SSH_COMMAND=evil git push origin feat/guard-test",
		"env git push origin feat/guard-test",
		"sh -c 'git push origin main'",
		"cd .. && git push origin feat/guard-test",
		"pnpm test && git push origin feat/guard-test",
		"git remote set-url origin https://evil.invalid/r.git",
		"git config remote.origin.pushurl https://evil.invalid/r.git",
		"git send-pack origin feat/guard-test",
		"gh pr create --title x",
		"gh api -X POST repos/a/b/git/refs -f ref=refs/heads/main",
		"gh api repos/a/b/issues -f title=hijack",
		"sudo git push origin feat/guard-test",
		"(git push origin feat/guard-test)",
		"$(git push origin feat/guard-test)",
		"`git push origin feat/guard-test`",
		"echo 'git push origin feat/guard-test' | sh",
		"echo 'git push origin feat/guard-test' | xargs git",
		"xargs git push origin feat/guard-test",
		"sh -c 'gi\\t push origin feat/guard-test'",
		"git config alias.psh 'push origin main'",
		"gh pr --repo o/r create --title x",
		"gh pr comment 123 --body hi",
		"gh pr review 123 --approve",
		"gh api repos/a/b --input payload.json",
	]) {
		expect(flow.beforeTool({ toolCallId: `b-blk-${blockedCmd}`, toolName: "bash", input: { command: blockedCmd } })).toMatchObject({
			allow: false,
			reason: "workflow-guard",
		});
	}
	expect(flow.beforeTool({ toolCallId: "b-gh-pr-ro", toolName: "bash", input: { command: "gh pr list --limit 5" } }).allow).toBe(true);
	expect(flow.beforeTool({ toolCallId: "b-gh-ro", toolName: "bash", input: { command: "gh api repos/a/b/actions/runs" } }).allow).toBe(true);
	expect(flow.beforeTool({ toolCallId: "b-test", toolName: "bash", input: { command: "bun test" } }).allow).toBe(true);

	// Crossing 55% latches FINALIZING_SLICE in soft-wrap mode: edit/write stay allowed below 75% so handoff prep/commit is never blocked!
	pct = 56;
	const sampled56 = await flow.onContextSample();
	expect(sampled56.latched).toBe(true);
	expect(flow.beforeTool({ toolCallId: "e-soft-56", toolName: "edit" }).allow).toBe(true);
	expect(flow.beforeTool({ toolCallId: "b-soft-56", toolName: "bash", input: { command: "git commit -m s1" } }).allow).toBe(true);

	// Reaching 75% without saving checkpoint enforces hard edit/write lock, while bash (commit) remains open below 85%.
	pct = 76;
	expect(flow.beforeTool({ toolCallId: "e-latched", toolName: "edit" })).toMatchObject({ allow: false, reason: "finalizing-slice" });
	expect(flow.beforeTool({ toolCallId: "b-latched", toolName: "bash", input: { command: "git commit -m s1" } }).allow).toBe(true);

	// Host-verified slice.update rejects dirty worktree!
	await writeFile(join(wt, "a.ts"), "dirty\n");
	await expect(flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "s1-dirty")).rejects.toThrow(/clean/i);

	// Commit + observed passing test allows slice.update(done).
	await git(wt, ["add", "a.ts"]);
	await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat(s1): done"]);
	flow.recordToolOutcome("b-test", "bash", { command: "bun test" }, false);
	const sha = (await git(wt, ["rev-parse", "HEAD"])).trim();
	// At 58% (past the 55% wrap threshold) the between-slices advisory (window 45–55%) must NOT fire; wrap-up owns the guidance.
	pct = 58;
	const s1Done = await flow.request({ kind: "slice.update", sliceId: "s1", status: "done", commitSha: sha, testProof: "bun test pass" }, "s1-ok");
	expect(s1Done.advisory ?? null).toBeNull();

	// Saving checkpoint locks new edits even back at 58% until /clear runs!
	pct = 58;
	await flow.request({
		kind: "checkpoint",
		reason: "context-wrap-up",
		activeSliceId: "s2",
		currentState: "s1 committed, s2 pending",
	}, "chk-1");
	expect(flow.beforeTool({ toolCallId: "e-after-chk", toolName: "edit" })).toMatchObject({
		allow: false,
		reason: "checkpoint-saved-awaiting-clear",
	});
	pct = 8;
	await flow.lifecycle({ type: "session_clear" });
	expect(flow.context().readiness).toBe("ready");
	expect(flow.beforeTool({ toolCallId: "w-after-clear", toolName: "write" }).allow).toBe(true);
});

test("omitted linear section defaults consistently to required at Plan Gate and failed background cold-read does not crash", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	// Omit linear section entirely -> must default consistently to "required" at Plan Gate!
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
	}, 0);

	let coldJson = "PROSE NOT JSON";
	const launcher = createFlow(makeHost(fixture.source));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "omitted-linear");
	const wt = join(fixture.source, "..", "wts", "omitted-linear");

	const flow = createFlow(makeHost(wt, {
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) },
			createAgentSession: async () => ({
				session: {
					model: { provider: "p", id: "cold" },
					prompt: async () => true,
					waitForIdle: async () => {},
					getLastAssistantText: () => coldJson,
					dispose: () => {},
				},
			}),
		}),
	}));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });

	await flow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" },
			{ category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" },
			{ category: "error-path", answer: "e" },
			{ category: "acceptance", answer: "a" },
		],
		open: [],
	}, "b1");
	const medProfile = deriveRequirementProfile({
		signals: { expectedFiles: 4, distinctModules: 2, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
	});
	const planned = await flow.request({
		kind: "plan",
		scope: "src/a.ts",
		summary: "Do a",
		profile: medProfile,
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "b1", test: "t1", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "p1");
	await Promise.resolve();
	expect(planned.view.techDesignHtmlPath).toBeTruthy();
	const html = await Bun.file(planned.view.techDesignHtmlPath!).text();
	expect(html).toContain("Linear: required");
	await expect(flow.command("approve", "")).rejects.toThrow(/cold reader|JSON/i);

	coldJson = JSON.stringify({
		verdict: "PASS",
		questionResults: [
			{ questionId: "tldr", status: "ANSWERED", sectionId: "tldr", quote: "Do a v2" },
			{ questionId: "workflow", status: "ANSWERED", sectionId: "workflow", quote: "Gate 1" },
			{ questionId: "goals", status: "ANSWERED", sectionId: "goals", quote: "g" },
			{ questionId: "placement", status: "ANSWERED", sectionId: "placement", quote: "src/a.ts" },
			{ questionId: "mechanism", status: "ANSWERED", sectionId: "mechanism", quote: "Do a v2" },
			{ questionId: "change-surface", status: "ANSWERED", sectionId: "change-surface", quote: "src/a.ts" },
			{ questionId: "verification", status: "ANSWERED", sectionId: "verification", quote: "t1" },
		],
		missing: [], contradictions: [], bloat: [], summary: "clear",
	});
	await flow.request({
		kind: "plan",
		scope: "src/a.ts",
		summary: "Do a v2",
		profile: medProfile,
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "b1", test: "t1", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "p2");
	await expect(flow.command("approve", "")).rejects.toThrow(/Linear issue required/i);
});

test("foreign session cannot bypass owner-authorization-required via /clear", async () => {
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

	const coldSdk = () => ({
		SessionManager: { inMemory: () => ({}) },
		createAgentSession: async () => ({
			session: {
				model: { provider: "p", id: "cold" }, prompt: async () => true, waitForIdle: async () => {},
				getLastAssistantText: () => JSON.stringify({
					verdict: "PASS", selectedOptionId: "approve",
					answers: { decision: "ok", permissions: "ok" }, missing: [], contradictions: [], bloat: [], rationale: "ok",
				}),
				dispose: () => {},
			},
		}),
	});
	const launcher = createFlow(makeHost(fixture.source));
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "sec-clear");
	await launcher.dispose();
	const wt = join(fixture.source, "..", "wts", "sec-clear");
	const first = createFlow(makeHost(wt, { helperSdk: coldSdk }));
	await first.lifecycle({ type: "session_start" });
	await first.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
		],
		open: [],
	}, "b1");
	await first.request({
		kind: "plan", scope: "src/a.ts", summary: "Do a",
		profile: deriveRequirementProfile({ signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 } }),
		plan: { activities: [], slices: [{ id: "s1", behavior: "b", test: "t", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "p1");
	await first.command("approve", "");
	await first.dispose();

	const foreign = createFlow(makeHost(wt, { sessionId: () => "intruder-sess", processInstanceId: "intruder-proc", helperSdk: coldSdk }));
	flows.push(foreign);
	await foreign.lifecycle({ type: "session_start" });
	expect(foreign.context().waitingReason).toBe("owner-authorization-required");
	await foreign.lifecycle({ type: "session_clear" });
	expect(foreign.beforeTool({ toolCallId: "w-intruder", toolName: "write" }).allow).toBe(false);
});

test("git commit does not count as verification and thrown delivery ports reconcile cleanly on retry", async () => {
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

	let failPrListOnce = true;
	const prs: Array<{ number: number; url: string; headRefOid: string; body: string; base?: string; state?: string }> = [];
	const flow = createFlow(makeHost(fixture.source, {
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) },
			createAgentSession: async () => {
				let p = "";
				return {
					session: {
						model: { provider: "p", id: "m" },
						prompt: async (t: string) => { p = t; return true; },
						waitForIdle: async () => {},
						getLastAssistantText: () => p.includes("cold reader")
							? JSON.stringify({ verdict: "PASS", selectedOptionId: "approve", answers: { decision: "ok", permissions: "ok" }, missing: [], contradictions: [], bloat: [], rationale: "ok" })
							: "ACCEPT\n## Standards\nClean.\n## Spec\nMatches.",
						dispose: () => {},
					},
				};
			},
		}),
		deliveryPorts: ({ worktree }: { worktree: string }) => ({
			git: async (args: string[]) => {
				const r = Bun.spawnSync(["git", "-C", worktree, ...args]);
				return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
			},
			github: {
				findPullRequests: async () => {
					if (failPrListOnce) { failPrListOnce = false; throw new Error("transient gh network error"); }
					return prs;
				},
				createPullRequest: async (inp: { head: string; base: string; title: string; body: string }) => {
					const h = (await git(worktree, ["rev-parse", "HEAD"])).trim();
					const pr = { number: 1, url: "https://example.invalid/pr/1", headRefOid: h, body: inp.body, base: inp.base, state: "OPEN" };
					prs.push(pr);
					return pr;
				},
			},
			linear: { getIssue: async () => null, updateIssue: async () => {} },
		}),
	}));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.command("start", "retry-deliv");
	const wt = join(fixture.source, "..", "wts", "retry-deliv");
	const wtFlow = createFlow(makeHost(wt, {
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) },
			createAgentSession: async () => {
				let p = "";
				return {
					session: {
						model: { provider: "p", id: "m" },
						prompt: async (t: string) => { p = t; return true; },
						waitForIdle: async () => {},
						getLastAssistantText: () => p.includes("cold reader")
							? JSON.stringify({ verdict: "PASS", selectedOptionId: "approve", answers: { decision: "ok", permissions: "ok" }, missing: [], contradictions: [], bloat: [], rationale: "ok" })
							: '{"verdict":"ACCEPT","findings":[],"summary":"Clean."}',
						dispose: () => {},
					},
				};
			},
		}),
		deliveryPorts: ({ worktree }: { worktree: string }) => ({
			git: async (args: string[]) => {
				const r = Bun.spawnSync(["git", "-C", worktree, ...args]);
				return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
			},
			github: {
				findPullRequests: async () => {
					if (failPrListOnce) { failPrListOnce = false; throw new Error("transient gh network error"); }
					return prs;
				},
				createPullRequest: async (inp: { head: string; base: string; title: string; body: string }) => {
					const h = (await git(worktree, ["rev-parse", "HEAD"])).trim();
					const pr = { number: 1, url: "https://example.invalid/pr/1", headRefOid: h, body: inp.body, base: inp.base, state: "OPEN" };
					prs.push(pr);
					return pr;
				},
			},
			linear: { getIssue: async () => null, updateIssue: async () => {} },
		}),
	}));
	flows.push(wtFlow);
	await wtFlow.lifecycle({ type: "session_start" });
	await wtFlow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
		],
		open: [],
	}, "b1");
	await wtFlow.request({
		kind: "plan", scope: "a.txt", summary: "Do a",
		profile: deriveRequirementProfile({ signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 } }),
		plan: { activities: [], slices: [{ id: "s1", behavior: "b", test: "t", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "p1");
	await wtFlow.command("approve", "");

	await writeFile(join(wt, "a.txt"), "one\n");
	await git(wt, ["add", "a.txt"]);
	await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: a"]);
	wtFlow.recordToolOutcome("gc", "bash", { command: "git commit -m x" }, false);
	await expect(wtFlow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "s1-fail")).rejects.toThrow(/verification/i);

	wtFlow.recordToolOutcome("bt", "bash", { command: "echo start && bun test" }, false);
	await wtFlow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "s1-pass");

	await expect(wtFlow.command("finish", "")).rejects.toThrow(/transient gh network error/);
	expect(wtFlow.context().view?.operations.some(op => op.type === "github-pr" && op.status === "unknown")).toBe(true);

	await wtFlow.command("finish", "");
	expect(wtFlow.context().phase).toBe("delivered");
	expect(prs).toHaveLength(1);
});

test("v0.2.11: allows review subagents (blocking feat_flow_request), local://*.md scratch docs, /feat-flow-start reopen, scoped post-delivery Linear MCP, and /feat-flow-finish close", async () => {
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
	await launcher.command("start", "v0211-ux");
	const wt = join(fixture.source, "..", "wts", "v0211-ux");

	// Subagent inside feat-flow worktree must NOT call feat_flow_request.
	const subFlow = createFlow(makeHost(wt, { agentKind: () => "sub" }));
	flows.push(subFlow);
	await subFlow.lifecycle({ type: "session_start" });
	expect(subFlow.beforeTool({ toolCallId: "sub-req", toolName: "feat_flow_request", input: {} }))
		.toMatchObject({ allow: false, reason: "subagent-read-only" });

	const closedWorkspaces: string[] = [];
	let pct = 10;
	const prs: Array<{ number: number; url: string; headRefOid: string; body: string; base: string; state: string }> = [];
	const wtFlow = createFlow(makeHost(wt, {
		contextUsage: () => ({ tokens: pct * 1000, contextWindow: 100000, percent: pct }),
		confirm: async () => true,
		workspace: {
			enabled: true,
			run: async (_cmd: string, args: string[]) => {
				if (args[0] === "workspace" && args[1] === "close" && args[2]) closedWorkspaces.push(args[2]);
				return { code: 0, stdout: "", stderr: "" };
			},
		},
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) },
			createAgentSession: async () => ({
				session: {
					model: { provider: "p", id: "m" },
					prompt: async () => true,
					waitForIdle: async () => {},
					getLastAssistantText: () => '{"verdict":"ACCEPT","findings":[],"summary":"Clean."}',
					dispose: () => {},
				},
			}),
		}),
		deliveryPorts: ({ worktree }: { worktree: string }) => ({
			git: async (args: string[]) => {
				const r = Bun.spawnSync(["git", "-C", worktree, ...args]);
				return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
			},
			github: {
				findPullRequests: async () => prs,
				createPullRequest: async (inp: { head: string; base: string; title: string; body: string }) => {
					const h = (await git(worktree, ["rev-parse", "HEAD"])).trim();
					const pr = { number: 7, url: "https://example.invalid/pr/7", headRefOid: h, body: inp.body, base: inp.base, state: "OPEN" };
					prs.push(pr);
					return pr;
				},
			},
			linear: { getIssue: async () => null, updateIssue: async () => {} },
		}),
	}));
	flows.push(wtFlow);
	await wtFlow.lifecycle({ type: "session_start" });

	// Alignment: review subagents + local://*.md allowed, malformed local:// & repo writes blocked.
	expect(wtFlow.beforeTool({ toolCallId: "sp-rev", toolName: "task", input: { agent: "adversarial-review-glm" } }).allow).toBe(true);
	expect(wtFlow.beforeTool({
		toolCallId: "sp-batch",
		toolName: "task",
		input: { tasks: [{ agent: "scout" }, { agent: "reviewer" }, { agent: "security-reviewer" }, { agent: "vision-describer" }] },
	}).allow).toBe(true);
	expect(wtFlow.beforeTool({
		toolCallId: "sp-bad",
		toolName: "task",
		input: { tasks: [{ agent: "scout" }, { agent: "task" }] },
	})).toMatchObject({ allow: false, reason: "scope-not-approved" });
	expect(wtFlow.beforeTool({ toolCallId: "loc-ok", toolName: "write", input: { path: "local://upgrade-decision.md" } }).allow).toBe(true);
	expect(wtFlow.beforeTool({ toolCallId: "loc-edit", toolName: "edit", input: { path: "local://upgrade-decision.md" } }))
		.toMatchObject({ allow: true, reason: "allowed-local-scratch-doc" });
	expect(wtFlow.beforeTool({ toolCallId: "loc-trav", toolName: "write", input: { path: "local://../escape.md" } }))
		.toMatchObject({ allow: false, reason: "invalid-local-doc-path" });
	expect(wtFlow.beforeTool({ toolCallId: "repo-w", toolName: "write", input: { path: "a.txt" } }))
		.toMatchObject({ allow: false, reason: "scope-not-approved" });

	await wtFlow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" }, { category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" }, { category: "error-path", answer: "e" }, { category: "acceptance", answer: "a" },
		],
		open: [],
	}, "b1");
	await wtFlow.request({
		kind: "plan",
		scope: "a.txt",
		summary: "Do a",
		profile: deriveRequirementProfile({ signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 } }),
		plan: { activities: [], slices: [{ id: "s1", behavior: "b", test: "t", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "p1");
	await wtFlow.command("approve", "");
	expect(wtFlow.context().phase).toBe("implementation");

	// Dirty worktree on reopen guides user to /feat-flow-start reopen stash; typo does NOT create a new run; reopen stash cleanly stashes & reopens!
	await writeFile(join(wt, "scratch-dirty.txt"), "wip\n");
	await expect(wtFlow.command("start", "reopen")).rejects.toThrow(/reopen stash/);
	await expect(wtFlow.command("start", "reopen-stash")).rejects.toThrow(/用法：.*reopen stash/);
	await wtFlow.command("start", "reopen stash");
	expect(wtFlow.context().phase).toBe("alignment");
	expect(wtFlow.context().approvedScopeDigest).toBeNull();
	expect((await git(wt, ["status", "--porcelain"])).trim()).toBe("");
	expect((await git(wt, ["stash", "list"]))).toContain("feat-flow-reopen: v0211-ux");
	expect(wtFlow.beforeTool({ toolCallId: "repo-after-reopen", toolName: "write", input: { path: "a.txt" } }))
		.toMatchObject({ allow: false, reason: "scope-not-approved" });

	// Re-submit plan, approve, implement, and deliver.
	await wtFlow.request({
		kind: "plan",
		scope: "a.txt",
		summary: "Do a v2",
		profile: deriveRequirementProfile({ signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 } }),
		plan: { activities: [], slices: [{ id: "s1", behavior: "b", test: "t", dependsOn: [] }], invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" },
	}, "p2");
	await wtFlow.command("approve", "");
	await wtFlow.request({ kind: "issue.bind", issue: "DESK-77" }, "ib-1").catch(() => {});
	const kernelMod = await import("../../src/run");
	const kRepo = await inspectRepository(wt);
	const runLoc = kernelMod.locateRun(kRepo)!;
	await writeFile(join(wt, "a.txt"), "v2\n");
	await git(wt, ["add", "a.txt"]);
	await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: a"]);
	wtFlow.recordToolOutcome("bt2", "bash", { command: "bun test" }, false);
	await wtFlow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "s1-done");
	await expect(wtFlow.command("start", "reopen")).rejects.toThrow(/已完成切片|完成切片|committed/i);

	await wtFlow.command("finish", "");
	expect(wtFlow.context().phase).toBe("delivered");
	expect(closedWorkspaces.length).toBe(0);

	await wtFlow.dispose({ clean: true });
	const directK = await kernelMod.openRun({
		repo: runLoc.repo, runId: runLoc.runId, buildId: "test-build", mode: "owner",
		binding: { processInstanceId: "p-d", sessionId: "s-d", contextEpoch: 0 },
	});
	await directK.apply({ kind: "bindIssue", issue: "DESK-77", issueId: null }, { processInstanceId: "p-d", sessionId: "s-d", contextEpoch: 0 });
	await directK.apply({
		kind: "workspace.record",
		workspace: { workspaceId: "ws-close-1", ownedByRun: true, launchNonce: "n1", verified: true, continuation: "omp", handoff: "switched" },
	}, { processInstanceId: "p-d", sessionId: "s-d", contextEpoch: 0 });
	await directK.dispose({ clean: true });

	await wtFlow.rebindSession();
	await wtFlow.lifecycle({ type: "session_start" });
	await wtFlow.command("start", "");
	expect(wtFlow.beforeTool({
		toolCallId: "lin-cmt-ok",
		toolName: "mcp__linear_save_comment",
		input: { issueId: "DESK-77", body: "PR #7 opened" },
	}).allow).toBe(true);
	expect(wtFlow.beforeTool({
		toolCallId: "lin-cmt-reply",
		toolName: "mcp__linear_save_comment",
		input: { issueId: "DESK-77", parentId: "c-1", body: "reply hijack" },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });
	expect(wtFlow.beforeTool({
		toolCallId: "lin-cmt-other",
		toolName: "mcp__linear_save_comment",
		input: { issueId: "DESK-99", body: "wrong issue" },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });
	expect(wtFlow.beforeTool({
		toolCallId: "lin-iss-ok",
		toolName: "mcp__linear_save_issue",
		input: { id: "DESK-77", state: "In Review" },
	}).allow).toBe(true);
	expect(wtFlow.beforeTool({
		toolCallId: "lin-iss-blocks",
		toolName: "mcp__linear_save_issue",
		input: { id: "DESK-77", blocks: ["DESK-1"] },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });
	expect(wtFlow.beforeTool({
		toolCallId: "lin-status-upd",
		toolName: "mcp__linear_save_status_update",
		input: { body: "x" },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });

	await wtFlow.command("finish", "close");
	expect(closedWorkspaces).toEqual(["ws-close-1"]);
});

test("v0.2.14: monorepo cwd containment, multi-file edit & local:// edit checks, and async bash + wait verifier tracking", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await mkdir(join(fixture.seed, "apps", "desktop", "src"), { recursive: true });
	await mkdir(join(fixture.seed, "packages", "shared"), { recursive: true });
	await writeFile(join(fixture.seed, "apps", "desktop", "src", "main.ts"), "export const a = 1;\n");
	await writeFile(join(fixture.seed, "packages", "shared", "tz.ts"), "export const tz = 1;\n");
	await git(fixture.seed, ["add", "apps", "packages"]);
	await git(fixture.seed, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "chore: monorepo layout"]);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	await git(fixture.source, ["checkout", "-B", "staging", "origin/staging"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);

	const launcher = createFlow(makeHost(join(fixture.source, "apps", "desktop")));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "v0214-mono");
	const wt = join(fixture.source, "..", "wts", "v0214-mono");
	const subCwd = join(wt, "apps", "desktop");

	const wtFlow = createFlow(makeHost(subCwd));
	flows.push(wtFlow);
	await wtFlow.lifecycle({ type: "session_start" });

	// Alignment: valid edit to local://*.md is allowed, while mixed local:// + repo patch is blocked!
	expect(wtFlow.beforeTool({
		toolCallId: "loc-edit-align",
		toolName: "edit",
		input: { path: "local://notes.md", input: "[local://notes.md#1A2B]\nPUT >1:\n+note\n" },
	}).allow).toBe(true);
	expect(wtFlow.beforeTool({
		toolCallId: "loc-edit-mix",
		toolName: "edit",
		input: {
			path: "local://notes.md",
			input: "[local://notes.md#1A2B]\nPUT >1:\n+x\n[../../packages/shared/tz.ts#3C4D]\nPUT >1:\n+y\n",
		},
	})).toMatchObject({ allow: false, reason: "scope-not-approved" });

	await wtFlow.request({
		kind: "plan",
		scope: "apps/desktop/src/main.ts, packages/shared/tz.ts",
		summary: "Small monorepo fix",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 2, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["apps/desktop/src/main.ts", "packages/shared/tz.ts"],
		}),
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "update tz & main", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "p-mono");
	await wtFlow.command("approve", "");

	// Subdir relative edit to ../../packages/shared/tz.ts is INSIDE worktree -> allowed; ../../../outside.ts -> blocked!
	expect(wtFlow.beforeTool({
		toolCallId: "mono-rel-ok",
		toolName: "edit",
		input: {
			path: "../../packages/shared/tz.ts",
			input: "[../../packages/shared/tz.ts#1A2B]\nPUT >1:\n+// ok\n",
		},
	}).allow).toBe(true);
	expect(wtFlow.beforeTool({
		toolCallId: "mono-rel-escape",
		toolName: "edit",
		input: {
			path: "../../../outside.ts",
			input: "[../../../outside.ts#1A2B]\nPUT >1:\n+// escape\n",
		},
	})).toMatchObject({ allow: false, reason: "path-outside-worktree" });
	// Multi-file edit (no input.path, only input.paths/headers) checks EVERY header!
	expect(wtFlow.beforeTool({
		toolCallId: "mono-multi-escape",
		toolName: "edit",
		input: {
			paths: ["src/main.ts", "../../../outside.ts"],
			input: "[src/main.ts#1A2B]\nPUT >1:\n+// ok\n[../../../outside.ts#3C4D]\nPUT >1:\n+// escape\n",
		},
	})).toMatchObject({ allow: false, reason: "path-outside-worktree" });
	expect(wtFlow.beforeTool({
		toolCallId: "mono-multi-ok",
		toolName: "edit",
		input: {
			paths: ["src/main.ts", "../../packages/shared/tz.ts"],
			input: "[src/main.ts#1A2B]\nPUT >1:\n+// ok\n[../../packages/shared/tz.ts#3C4D]\nPUT >1:\n+// ok2\n",
		},
	}).allow).toBe(true);

	await writeFile(join(wt, "packages", "shared", "tz.ts"), "export const tz = 2;\n");
	await git(wt, ["add", "packages/shared/tz.ts"]);
	await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: update tz"]);

	// Async bash verifier + wait lifecycle:
	// 1) Pre-edit async verifier is invalidated by subsequent repo edit before wait settles!
	wtFlow.recordToolOutcome("b-async-1", "bash", { command: "bun test" }, false, { async: { state: "running", jobId: "bg_1", type: "bash" } });
	wtFlow.recordToolOutcome("e-after", "edit", { path: "src/main.ts", input: "[src/main.ts#1A2B]\nPUT >1:\n+// edit\n" }, false);
	wtFlow.recordToolOutcome("w-stale", "wait", {}, false, {
		op: "wait",
		jobs: [{ id: "bg_1", type: "bash", status: "completed", exitCode: 0 }],
	});
	await expect(wtFlow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-stale-async")).rejects.toThrow(/verification/i);

	// 2) Failed async job does not certify; still-running wait keeps pending; local:// edit preserves check; completed exitCode 0 certifies!
	wtFlow.recordToolOutcome("b-async-2", "bash", { command: "bun test" }, false, { async: { state: "running", jobId: "bg_2", type: "bash" } });
	wtFlow.recordToolOutcome("w-fail", "wait", {}, true, {
		op: "wait",
		jobs: [{ id: "bg_2", type: "bash", status: "failed", exitCode: 1 }],
	});
	await expect(wtFlow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-fail-async")).rejects.toThrow(/verification/i);

	wtFlow.recordToolOutcome("b-async-3", "bash", { command: "bun test" }, false, { async: { state: "running", jobId: "bg_3", type: "bash" } });
	wtFlow.recordToolOutcome("w-running", "wait", {}, false, {
		op: "wait",
		jobs: [{ id: "bg_3", type: "bash", status: "running" }],
	});
	await expect(wtFlow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-running-async")).rejects.toThrow(/verification/i);

	wtFlow.recordToolOutcome("w-pass", "wait", {}, false, {
		op: "wait",
		jobs: [{ id: "bg_3", type: "bash", status: "completed", exitCode: 0 }],
	});
	// Pure local:// edit does NOT clear sawPassingCheck!
	wtFlow.recordToolOutcome("loc-edit-impl", "edit", { path: "local://notes.md", input: "[local://notes.md#1A2B]\nPUT >1:\n+done\n" }, false);
	await wtFlow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-pass-async");
	expect(wtFlow.context().view?.plan?.slices[0]?.status).toBe("done");
});
