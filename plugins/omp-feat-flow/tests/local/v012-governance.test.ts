import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createFlow, FeatFlowRecoveryError, type NativeHost } from "../../src/flow";
import { deriveRequirementProfile } from "../../src/profile";
import { prepare } from "../../src/git";
import { provisionRun, readRunState, saveProject } from "../../src/run";
import { gitFixture, type GitFixture } from "../support/git-fixture";

const run = promisify(execFile);
const fixtures: GitFixture[] = [];
const flows: Array<{ dispose(options?: { clean?: boolean }): Promise<void> }> = [];

afterEach(async () => {
	while (flows.length > 0) await flows.pop()!.dispose({ clean: true }).catch(() => {});
	while (fixtures.length > 0) await fixtures.pop()!.cleanup();
});

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await run("git", ["-C", cwd, ...args]);
	return stdout.trim();
}

function makeHost(
	cwd: string,
	overrides: Partial<NativeHost> = {},
): NativeHost {
	return {
		cwd: () => cwd,
		sessionId: () => "sess-v012",
		processInstanceId: "proc-v012",
		buildId: "build-v012",
		notify: () => {},
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => true,
			select: async () => undefined,
			input: async () => undefined,
		},
		installedRelease: async () => ({ buildId: "build-v012", version: "0.12.0" }),
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async () => {
				let lastPrompt = "";
				return {
					session: {
						model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never,
						prompt: async (text: string) => { lastPrompt = text; return true; },
						waitForIdle: async () => {},
						getLastAssistantText: () => lastPrompt.includes("cold reader")
							? JSON.stringify({ verdict: "PASS", selectedOptionId: "approve", answers: { decision: "ok" }, missing: [], contradictions: [], bloat: [], rationale: "ok" })
							: lastPrompt.includes("Architecture Maintenance Check")
								? JSON.stringify({ needsUpdate: false, targets: [], reason: "Clean" })
								: JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "Clean" }),
						dispose: () => {},
					},
				};
			},
		}),
		confirm: async () => true,
		workspace: { kind: "none" },
		activeTools: () => ["read", "grep", "glob", "bash", "edit", "write"],
		modelStatus: async () => ({ ready: true, reason: "ready", provider: "openai-codex", model: "gpt-6.1-sol", guidance: null }),
		modelRegistry: () => undefined,
		model: () => ({ provider: "openai-codex", id: "gpt-6.1-sol" } as never),
		resolveRoleModel: () => ({ model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never, effort: "high" }),
		availableRoleModels: () => [{ provider: "openai-codex", id: "gpt-6.1-sol" } as never, { provider: "llm-proxy-v2", id: "glm-5.4" } as never],
		...overrides,
	};
}

async function setupApprovedSmallRun(
	runId: string,
	hostOverrides: Partial<NativeHost> = {},
) {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	const wt = join(fixture.root, runId);
	const repo = await prepare({
		repo: fixture.source,
		remote: "origin",
		startRef: "main",
		prBase: "main",
		runId,
		branch: `feat/${runId}`,
		worktree: wt,
	});
	await saveProject(repo.commonDir, {
		schemaVersion: 2,
		git: { remote: "origin", startRef: "main", prBase: "main" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);
	await provisionRun({ repo, runId, buildId: "build-v012" });
	const prs: Array<{ number: number; url: string; headRefOid: string; base: string; state: string; head: string; body: string }> = [];
	const flow = createFlow(makeHost(wt, {
		deliveryPorts: ({ worktree }) => ({
			git: async (args: string[], cwdArg?: string) => {
				const p = Bun.spawn(["git", "-C", cwdArg || worktree, ...args], { stdout: "pipe", stderr: "pipe" });
				const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
				return { code, stdout, stderr };
			},
			github: {
				findPullRequests: async (branch: string) => prs.filter(p => p.head === branch),
				createPullRequest: async (input: { head: string; base: string; body: string }) => {
					const h = await git(worktree, ["rev-parse", "HEAD"]);
					const pr = { number: prs.length + 1, url: `https://example.invalid/pr/${prs.length + 1}`, headRefOid: h, base: input.base, state: "OPEN", head: input.head, body: input.body };
					prs.push(pr);
					return pr;
				},
			},
			linear: {
				getIssue: async () => null,
				updateIssue: async () => {},
			},
		}),
		...hostOverrides,
	}));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "Deliver feature cleanly" },
			{ category: "non-goals", answer: "Do not change unrelated subsystems" },
			{ category: "business-boundary", answer: "Standard local config" },
			{ category: "error-path", answer: "Return structured errors" },
			{ category: "acceptance", answer: "Unit tests pass" },
		],
		open: [],
	}, "b1");
	await flow.request({
		kind: "plan",
		scope: "src/feature.ts",
		summary: "Small feature",
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "Implement feature", test: "tests/feature.test.ts passes", dependsOn: [] }],
			invariant: "serial behavioral slices; single writer",
		},
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/feature.ts"],
		}),
	}, "p1");
	await flow.command("approve", "");
	return { fixture, repo, wt, flow, prs };
}

test("v0.12.0: non-irreversible boundaries.amend is zero-popup, CR surfaces unreported deviations, and Delivery Gate confirms all in one screen (rework vs accept)", async () => {
	const confirmDialogs: Array<{ title: string; message: string }> = [];
	let confirmAnswer = false;

	const { wt, flow, prs } = await setupApprovedSmallRun("gov-deviations", {
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async (title, message) => {
				confirmDialogs.push({ title, message });
				return confirmAnswer;
			},
			select: async () => undefined,
			input: async () => undefined,
		},
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async () => {
				let lastPrompt = "";
				return {
					session: {
						model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never,
						prompt: async (text: string) => { lastPrompt = text; return true; },
						waitForIdle: async () => {},
						getLastAssistantText: () => {
							if (lastPrompt.includes("Architecture Maintenance Check")) {
								return JSON.stringify({ needsUpdate: false, targets: [], reason: "Clean" });
							}
							if (lastPrompt.includes("Review this change")) {
								return JSON.stringify({
									verdict: "ACCEPT",
									findings: [],
									summary: "Accepted with deviations",
									deviations: [
										{
											category: "goals",
											summary: "Adjusted cache TTL behavior",
											before: "Deliver feature cleanly",
											after: "Deliver feature with 5m cache TTL",
											rationale: "Needed for rate limits",
										},
										{
											category: "business-boundary",
											summary: "Added fallback retry header",
											before: "Standard local config",
											after: "Also emits X-Retry-After header",
											rationale: "Discovered in diff without author note",
											file: "src/feature.ts",
										},
									],
								});
							}
							return JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "Clean" });
						},
						dispose: () => {},
					},
				};
			},
		}),
	});

	// 1) Normal mid-implementation boundary update -> ZERO popups, persisted as pending author deviation.
	await flow.request({
		kind: "boundaries.amend",
		decided: [
			{ category: "goals", answer: "Deliver feature with 5m cache TTL" },
			{ category: "non-goals", answer: "Do not change unrelated subsystems" },
			{ category: "business-boundary", answer: "Standard local config" },
			{ category: "error-path", answer: "Return structured errors" },
			{ category: "acceptance", answer: "Unit tests pass" },
		],
		open: [],
		summary: "Adjusted cache TTL behavior",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/feature.ts"],
		}),
	}, "ba-silent");
	expect(confirmDialogs).toHaveLength(0);
	expect(flow.context().view?.deviations?.filter(d => d.source === "author" && d.status === "pending")).toHaveLength(1);

	await writeFile(join(wt, "feature.ts"), "export const ttl = 300;\n");
	await git(wt, ["add", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: add cache ttl"]);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su1");
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd1");

	// CR deduplicated author deviation and added unreported reviewer deviation.
	const merged = flow.context().view?.deviations ?? [];
	expect(merged.some(d => d.source === "author" && d.category === "goals")).toBe(true);
	expect(merged.some(d => d.source === "reviewer" && d.summary.includes("retry header"))).toBe(true);

	// 2) Declining Delivery Gate deviation confirmation reopens implementation for rework (no PR created).
	confirmAnswer = false;
	await expect(flow.command("finish", "")).rejects.toBeInstanceOf(FeatFlowRecoveryError);
	expect(confirmDialogs).toHaveLength(1);
	expect(confirmDialogs[0]?.message).toContain("未提前申报");
	expect(confirmDialogs[0]?.message).toContain("Added fallback retry header");
	expect(confirmDialogs[0]?.message).toContain("Adjusted cache TTL behavior");
	expect(prs).toHaveLength(0);
	expect(flow.context().phase).toBe("implementation");

	// 3) Re-submit and accept on Delivery Gate -> resolves accepted and opens PR!
	await flow.request({
		kind: "boundaries.amend",
		decided: [
			{ category: "goals", answer: "Deliver feature with 5m cache TTL and header" },
			{ category: "non-goals", answer: "Do not change unrelated subsystems" },
			{ category: "business-boundary", answer: "Standard local config" },
			{ category: "error-path", answer: "Return structured errors" },
			{ category: "acceptance", answer: "Unit tests pass" },
		],
		open: [],
		summary: "Confirmed header addition",
	}, "ba-silent-2");
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd2");
	confirmAnswer = true;
	await flow.command("finish", "");
	expect(flow.context().phase).toBe("delivered");
	expect(prs).toHaveLength(1);
	expect(flow.context().view?.deviations?.every(d => d.status !== "pending")).toBe(true);
});

test("v0.12.0: universal Layer 1 blocks leaked secrets fail-closed and B6 diff risk scanner upgrades small-tier security review to deep", async () => {
	const securityPrompts: string[] = [];
	const { wt, flow } = await setupApprovedSmallRun("gov-security", {
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async () => {
				return {
					session: {
						model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never,
						prompt: async (text: string) => {
							if (text.includes("Security and Compliance")) securityPrompts.push(text);
							return true;
						},
						waitForIdle: async () => {},
						getLastAssistantText: () => JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "Clean" }),
						dispose: () => {},
					},
				};
			},
		}),
	});

	// 1) Leaked secret in committed diff -> Layer 1 deterministic scanner blocks before calling security LLM, redacting raw secret.
	const leaked = ["AKIA", "1234567890ABCDEF"].join("");
	await writeFile(join(wt, "config.ts"), `export const key = "${leaked}";\n`);
	await git(wt, ["add", "config.ts"]);
	await git(wt, ["commit", "-m", "feat: add config"]);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-sec");

	let errText = "";
	try {
		await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-secret");
	} catch (error) {
		errText = error instanceof Error ? error.message : String(error);
	}
	expect(errText).toContain("Deterministic security scanner blocked delivery");
	expect(errText).not.toContain(leaked);
	expect(securityPrompts).toHaveLength(0);

	// 2) Replace secret with clean auth/oauth file (author declared riskFlags: []) -> B6 mechanical scan upgrades security review to deep!
	await writeFile(join(wt, "config.ts"), "export const oauthIssuer = 'https://auth.example.invalid';\n");
	await git(wt, ["add", "config.ts"]);
	await git(wt, ["commit", "-m", "fix: remove secret and use oauth issuer"]);
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-clean");
	expect(securityPrompts).toHaveLength(1);
	expect(securityPrompts[0]).toContain("review (deep)");
	expect(securityPrompts[0]).toContain("OWASP ASVS 5.0");
});

test("v0.12.0: cross-family enforcement auto-switches when alternative exists and fails closed when only author family exists", async () => {
	const notices: string[] = [];
	const usedModels: Array<{ provider: string; id: string } | undefined> = [];
	const authorModel = { provider: "openai-codex", id: "gpt-6.1-sol" } as never;
	const altModel = { provider: "llm-proxy-v2", id: "glm-5.4" } as never;

	// Case 0: Missing cross-family resolver -> fails closed (never falls back to author model)!
	const { wt: wtNoRes, flow: flowNoRes } = await setupApprovedSmallRun("gov-xfam-nores", {
		model: () => authorModel,
		resolveRoleModel: undefined as never,
	});
	await writeFile(join(wtNoRes, "z.ts"), "export const z = 0;\n");
	await git(wtNoRes, ["add", "z.ts"]);
	await git(wtNoRes, ["commit", "-m", "feat: z"]);
	await flowNoRes.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-xf0");
	await expect(flowNoRes.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-xf0"))
		.rejects.toThrow(/requires a cross-family model resolver/i);

	// Case A: Only author family available -> fails closed!
	const { wt: wtFail, flow: flowFail } = await setupApprovedSmallRun("gov-xfam-fail", {
		model: () => authorModel,
		resolveRoleModel: () => ({ model: authorModel, effort: "high" }),
		availableRoleModels: () => [authorModel],
	});
	await writeFile(join(wtFail, "a.ts"), "export const a = 1;\n");
	await git(wtFail, ["add", "a.ts"]);
	await git(wtFail, ["commit", "-m", "feat: a"]);
	await flowFail.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-xf1");
	await expect(flowFail.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-xf1"))
		.rejects.toThrow(/requires a cross-family model/i);

	// Case B: Distinct-family candidate available -> auto-switches and runs review with cross-family model!
	const { wt: wtOk, flow: flowOk } = await setupApprovedSmallRun("gov-xfam-ok", {
		model: () => authorModel,
		notify: text => notices.push(text),
		resolveRoleModel: () => ({ model: authorModel, effort: "high" }),
		availableRoleModels: () => [authorModel, altModel],
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async opts => {
				usedModels.push(opts.model ? { provider: opts.model.provider, id: opts.model.id } : undefined);
				return {
					session: {
						model: opts.model,
						prompt: async () => true,
						waitForIdle: async () => {},
						getLastAssistantText: () => JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "ok" }),
						dispose: () => {},
					},
				};
			},
		}),
	});
	await writeFile(join(wtOk, "b.ts"), "export const b = 2;\n");
	await git(wtOk, ["add", "b.ts"]);
	await git(wtOk, ["commit", "-m", "feat: b"]);
	await flowOk.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-xf2");
	await flowOk.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-xf2");
	expect(usedModels.length).toBeGreaterThanOrEqual(3);
	expect(usedModels.every(m => m?.id === "glm-5.4")).toBe(true);
	expect(notices.some(n => n.includes("自动切换为跨家族模型"))).toBe(true);
});

test("v0.12.0: D3/D7 host CheckReceipt records kind=check proof, D2 test-verify rejects fake-green tests, and E10 blocks self-bypass of archMaintenance=skipped", async () => {
	let testVerifyRejectOnce = true;
	let archFlagged = true;
	let confirmAnswer = false;
	const testVerifyPrompts: string[] = [];

	const { wt, repo, flow } = await setupApprovedSmallRun("gov-receipts-e10", {
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => confirmAnswer,
			select: async () => undefined,
			input: async () => undefined,
		},
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async () => {
				let lastPrompt = "";
				return {
					session: {
						model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never,
						prompt: async (text: string) => {
							lastPrompt = text;
							if (text.includes("test-sufficiency")) testVerifyPrompts.push(text);
							return true;
						},
						waitForIdle: async () => {},
						getLastAssistantText: () => {
							if (lastPrompt.includes("Architecture Maintenance Check")) {
								return JSON.stringify({
									needsUpdate: archFlagged,
									targets: archFlagged ? ["README.md"] : [],
									reason: archFlagged ? "README.md contract changed" : "Clean",
								});
							}
							if (lastPrompt.includes("test-sufficiency") && testVerifyRejectOnce) {
								testVerifyRejectOnce = false;
								return JSON.stringify({
									verdict: "REJECT",
									findings: ["tests/feature.test.ts:1: assertion is tautological"],
									summary: "Fake-green test detected",
								});
							}
							return JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "Clean" });
						},
						dispose: () => {},
					},
				};
			},
		}),
	});

	await writeFile(join(wt, "README.md"), "# App\n");
	await writeFile(join(wt, "feature.ts"), "export const x = 1;\n");
	await git(wt, ["add", "README.md", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: add feature"]);
	const head = await git(wt, ["rev-parse", "HEAD"]);

	// D3: Host records verified check receipt -> D7 binds kind="check" proof on slice done.
	await flow.recordVerifiedCheck({
		command: "bun test tests/feature.test.ts",
		worktree: wt,
		head,
		dirty: false,
		exitCode: 0,
		ranAt: new Date().toISOString(),
		outputTail: "1 pass, 0 fail",
		kind: "test",
	});
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done", testProof: "bun test passed" }, "su-chk");
	const afterSlice = flow.context().view!;
	expect(afterSlice.lastVerifiedCheckHead).toBe(head);
	expect(afterSlice.proofs.some(p => p.kind === "check" && p.name === "slice:s1" && p.head === head)).toBe(true);

	// D2: First ready_for_delivery fails on test-verify REJECT; prompt received real host check receipt.
	await expect(flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-tv-fail"))
		.rejects.toThrow(/Test sufficiency audit rejected/i);
	expect(testVerifyPrompts[0]).toContain("bun test tests/feature.test.ts");

	// E10 pre-check guard: model cannot pre-emptively pass archMaintenance="skipped" before arch-check runs!
	await expect(flow.request({ kind: "ready_for_delivery", selfTest: "passed", archMaintenance: "skipped" }, "rfd-precheck-skip"))
		.rejects.toThrow(/in response to a post-sync architecture maintenance check finding/i);

	// Second attempt passes test-verify, opens delivery gate, then finish triggers arch-check needsUpdate=true.
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-tv-pass");
	await expect(flow.command("finish", "")).rejects.toBeInstanceOf(FeatFlowRecoveryError);
	expect(flow.context().view?.lastRecoveryNotice?.kind).toBe("arch-maintenance-needed");

	// E10: Declining human confirm blocks model-initiated archMaintenance: "skipped"!
	confirmAnswer = false;
	await expect(flow.request({ kind: "ready_for_delivery", selfTest: "passed", archMaintenance: "skipped" }, "rfd-e10-deny"))
		.rejects.toThrow(/declined by the user/i);

	// Accepting human confirm allows skip cleanly.
	confirmAnswer = true;
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed", archMaintenance: "skipped" }, "rfd-e10-ok");
	expect(flow.context().view?.archMaintenance?.status).toBe("skipped");

	// Cancel delivery gate first, then test plan-only boundaries.amend with irreversible text (payment/migration) and riskFlags: [] still pops immediate confirm!
	await flow.request({ kind: "delivery.cancel" }, "dc-plan-only");
	confirmAnswer = false;
	const curDecided = flow.context().view!.grilling!.decided;
	await expect(flow.request({
		kind: "boundaries.amend",
		decided: curDecided,
		open: [],
		plan: {
			activities: [],
			slices: [
				{ id: "s1", behavior: "Implement feature", test: "tests/feature.test.ts passes", dependsOn: [] },
				{ id: "s2", behavior: "Add payment billing migration", test: "migration test", dependsOn: ["s1"] },
			],
			invariant: "serial behavioral slices; single writer",
		},
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 2, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 2 },
			declaredFiles: ["src/feature.ts", "src/billing.ts"],
		}),
	}, "ba-plan-only-irrev")).rejects.toThrow(/cancelled by the user/i);

	// Non-irreversible plan-only boundaries.amend records a pending category="plan" deviation silently!
	await flow.request({
		kind: "boundaries.amend",
		decided: curDecided,
		open: [],
		plan: {
			activities: [],
			slices: [
				{ id: "s1", behavior: "Implement feature", test: "tests/feature.test.ts passes", dependsOn: [] },
				{ id: "s2", behavior: "Polish log formatting", test: "log format test", dependsOn: ["s1"] },
			],
			invariant: "serial behavioral slices; single writer",
		},
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 2, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 2 },
			declaredFiles: ["src/feature.ts", "src/log.ts"],
		}),
	}, "ba-plan-only-safe");
	const planDev = flow.context().view?.deviations?.find(d => d.category === "plan" && d.status === "pending");
	expect(planDev).toBeDefined();
	expect(planDev?.before).not.toBe(planDev?.after);
	expect(planDev?.after).toContain("Polish log formatting");

	// alignmentDoc.mechanism.persistenceOrMigration with irreversible text (Migrate production DB) also triggers immediate confirm!
	confirmAnswer = false;
	await expect(flow.request({
		kind: "boundaries.amend",
		decided: curDecided,
		open: [],
		scope: "src/feature.ts",
		alignmentDoc: {
			tldr: "Small tweak",
			problem: "Formatting cleanup",
			goals: ["Clean logs"],
			nonGoals: ["No unrelated changes"],
			placement: { summary: "Inside feature module", upstreamDownstream: [], constraints: [], nodes: [], edges: [] },
			mechanism: {
				overview: "Adjust formatter",
				contracts: [],
				failureModes: [],
				persistenceOrMigration: "Migrate production DB table columns",
			},
			changeSurface: [{ path: "src/feature.ts", action: "modify", summary: "Update formatter" }],
			verification: "Run unit tests",
			decisions: [],
			risksAndAssumptions: [],
		},
		plan: {
			activities: [],
			slices: [
				{ id: "s1", behavior: "Implement feature", test: "tests/feature.test.ts passes", dependsOn: [] },
				{ id: "s2", behavior: "Polish log formatting v2", test: "log format test", dependsOn: ["s1"] },
			],
			invariant: "serial behavioral slices; single writer",
		},
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 2, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 2 },
			declaredFiles: ["src/feature.ts", "src/log.ts"],
		}),
	}, "ba-align-doc-irrev")).rejects.toThrow(/cancelled by the user/i);

	// Backward compatibility: v0.11.0 state.json without verifiedChecks/deviations parses cleanly.
	const statePath = join(repo.commonDir, "omp-feat-flow", "runs", "gov-receipts-e10", "state.json");
	await flow.dispose({ clean: true });
	const raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
	delete raw.verifiedChecks;
	delete raw.deviations;
	writeFileSync(statePath, JSON.stringify(raw, null, 2));
	const parsed = readRunState(statePath);
	expect(parsed?.verifiedChecks).toEqual([]);
	expect(parsed?.deviations).toEqual([]);
});

test("v0.12.0: irreversible boundary text triggers immediate confirmation even with riskFlags: [], and headless delivery fails closed on pending deviations", async () => {
	const confirmDialogs: string[] = [];
	const headlessUi = { hasUI: false, notify: () => {}, confirm: async () => { throw new Error("headless must not confirm"); }, select: async () => undefined, input: async () => undefined };
	const { flow } = await setupApprovedSmallRun("gov-headless", {
		ui: { ...headlessUi, hasUI: true, confirm: async (_title: string, message: string) => { confirmDialogs.push(message); return true; } },
	});

	// riskFlags: [] but the boundary introduces an irreversible surface -> still confirms immediately.
	await flow.request({
		kind: "boundaries.amend",
		decided: [
			{ category: "goals", answer: "Deliver feature cleanly" },
			{ category: "non-goals", answer: "Do not change unrelated subsystems" },
			{ category: "business-boundary", answer: "Standard local config" },
			{ category: "error-path", answer: "Migrate DB schema on failure" },
			{ category: "acceptance", answer: "Unit tests pass" },
		],
		open: [],
		summary: "Schema migration on error path",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/feature.ts"],
		}),
	}, "ba-text-risk");
	expect(confirmDialogs).toHaveLength(1);
	expect(confirmDialogs[0]).toContain("db-schema");
	expect(flow.context().view?.deviations?.some(d => d.category === "error-path" && d.status === "accepted")).toBe(true);

	// Headless: a normal amendment records silently, and delivery with a pending deviation fails closed.
	await flow.dispose({ clean: true });
	const headlessSetup = await setupApprovedSmallRun("gov-headless-pending", { ui: headlessUi });
	const { wt: headlessWt, flow: headless } = headlessSetup;
	await headless.request({
		kind: "boundaries.amend",
		decided: [
			{ category: "goals", answer: "Deliver feature cleanly, cache TTL 5m" },
			{ category: "non-goals", answer: "Do not change unrelated subsystems" },
			{ category: "business-boundary", answer: "Standard local config" },
			{ category: "error-path", answer: "Return structured errors" },
			{ category: "acceptance", answer: "Unit tests pass" },
		],
		open: [],
		summary: "Adjusted cache TTL behavior",
	}, "ba-headless");
	await writeFile(join(headlessWt, "feature.ts"), "export const ttl = 300;\n");
	await git(headlessWt, ["add", "feature.ts"]);
	await git(headlessWt, ["commit", "-m", "feat: add cache ttl"]);
	await headless.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-headless");
	await headless.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-headless");
	await expect(headless.command("finish", "")).rejects.toThrow(/interactive confirmation/i);
	expect(headless.context().view?.deviations?.some(d => d.source === "author" && d.status === "pending")).toBe(true);
	expect(headless.context().phase).toBe("implementation");
});
