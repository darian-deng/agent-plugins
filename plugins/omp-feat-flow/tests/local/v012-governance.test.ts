import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createFlow, FeatFlowRecoveryError, type NativeHost } from "../../src/flow";
import {
	buildDeviationsConfirmationFormHtml,
	classifyVerificationCommand,
	formatDeviationsForConfirmation,
	isEmptyVerificationOutput,
	mergeDeviations,
	orderDeviationsForConfirmation,
	parseDeviationsConfirmationForm,
	type DeviationRecord,
} from "../../src/verification-receipts";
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

	// 3) Re-submit WITHOUT any new boundary amendment (reusing rework items) -> MUST STILL pop Delivery Gate confirmation!
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd2");
	confirmAnswer = true;
	await flow.command("finish", "");
	expect(confirmDialogs).toHaveLength(2);
	expect(confirmDialogs[1]?.message).toContain("上轮退回返工");
	expect(confirmDialogs[1]?.message).toContain("Adjusted cache TTL behavior");
	expect(flow.context().phase).toBe("delivered");
	expect(prs).toHaveLength(1);
	expect(flow.context().view?.deviations?.every(d => d.status === "accepted")).toBe(true);
});

test("v0.12.1: D3 unwraps version-manager/exec wrappers & node/playwright/check; D7/D2 filter dirty & stale HEAD receipts; done clears stale remaining", async () => {
	// 1) Runtime wrapper & runner classification
	expect(classifyVerificationCommand("fnm exec --using 24.23.0 pnpm check")).toBe("other");
	expect(classifyVerificationCommand("fnm exec --using 24.23.0 node --import tsx --test tests/a.test.ts")).toBe("test");
	expect(classifyVerificationCommand("fnm exec --using 24.23.0 pnpm exec playwright test tests/ui.spec.ts")).toBe("test");
	expect(classifyVerificationCommand("fnm exec --using 24.23.0 pnpm check && fnm exec --using 24.23.0 pnpm build && fnm exec --using 24.23.0 node --import tsx --test tests/a.test.ts")).toBe("test");
	expect(classifyVerificationCommand("mise exec node@22 -- pnpm --filter web run type-check")).toBe("typecheck");
	expect(classifyVerificationCommand("volta run npx playwright test")).toBe("test");
	expect(classifyVerificationCommand("uv run pytest -q")).toBe("test");
	expect(classifyVerificationCommand("deno test")).toBe("test");
	expect(classifyVerificationCommand("pnpm run test:unit")).toBe("test");
	expect(classifyVerificationCommand("npm run --silent test:integration")).toBe("test");
	expect(classifyVerificationCommand("npm run --workspace foo test")).toBe("test");
	expect(classifyVerificationCommand("yarn workspace web test")).toBe("test");
	expect(classifyVerificationCommand("bun x vitest run")).toBe("test");
	// Metadata / pipe / list / no-run / watch / option-smuggling / post-entry --test / non-check scripts fail-closed!
	expect(classifyVerificationCommand("pnpm exec --filter vitest echo")).toBeNull();
	expect(classifyVerificationCommand("npm run --workspace test echo")).toBeNull();
	expect(classifyVerificationCommand("node script.js --test")).toBeNull();
	expect(classifyVerificationCommand("pnpm run test:gen")).toBeNull();
	expect(classifyVerificationCommand("pnpm run build:docs")).toBeNull();
	expect(classifyVerificationCommand("pnpm run check:version")).toBeNull();
	expect(classifyVerificationCommand("deno test --no-run")).toBeNull();
	expect(classifyVerificationCommand("cargo test --no-run")).toBeNull();
	expect(classifyVerificationCommand("vitest list")).toBeNull();
	expect(classifyVerificationCommand("npx vitest list")).toBeNull();
	expect(classifyVerificationCommand("pnpm run test:watch")).toBeNull();
	expect(classifyVerificationCommand("npm run --if-present test")).toBeNull();
	expect(classifyVerificationCommand("pnpm run --if-present test:unit")).toBeNull();
	// 1a) Zero-target / zero-test runner output is never recorded as a verification receipt.
	for (const empty of [
		' No projects matched the filters in "/repo/packages/web"',
		"\x1b[31m\x1b[1mNo workspaces found\x1b[0m",
		"No test files found, exiting with code 0",
		"Ran 0 tests across 0 files. [0.05s]",
		"0 tests ran",
		"collected 0 items",
	]) {
		expect(isEmptyVerificationOutput(empty)).toBe(true);
	}
	for (const nonEmpty of [
		"",
		"   ",
		" 481 pass\n 1 fail\nRan 482 tests across 43 files. [325.94s]",
		"16 pass, 0 fail",
		"(pass) handles No tests found message\n 5 pass",
		"✓ collected 0 items is rejected",
		"Tests: 0 failed, 16 passed, 16 total",
	]) {
		expect(isEmptyVerificationOutput(nonEmpty)).toBe(false);
	}
	expect(classifyVerificationCommand("fnm exec --using 24.23.0 pnpm exec playwright test --list")).toBeNull();
	expect(classifyVerificationCommand("fnm exec --using 24.23.0 node --version")).toBeNull();
	expect(classifyVerificationCommand("fnm exec --using 24.23.0 pnpm test | tee out.log")).toBeNull();

	// 1b) Deviation ledger capacity: evicts oldest accepted, fails closed when all 64 entries are unresolved!
	const sixtyFourUnresolved: DeviationRecord[] = Array.from({ length: 64 }, (_, i) => ({
		id: `dev-u-${i}`,
		source: "author",
		category: "scope",
		summary: `Unresolved deviation number ${i}`,
		before: "a",
		after: `b${i}`,
		rationale: "r",
		recordedAtRevision: i + 1,
		status: i % 2 === 0 ? "pending" : "rework",
	}));
	expect(() => mergeDeviations(sixtyFourUnresolved, [{ category: "scope", summary: "Brand new reviewer deviation" }], 65))
		.toThrow(/64 unresolved-entry limit/);
	const withOneAccepted = sixtyFourUnresolved.map((d, i) => i === 0 ? { ...d, status: "accepted" as const } : d);
	const evicted = mergeDeviations(withOneAccepted, [{ category: "scope", summary: "Brand new reviewer deviation" }], 65);
	expect(evicted).toHaveLength(64);
	expect(evicted.some(d => d.id === "dev-u-0")).toBe(false);
	expect(evicted.some(d => d.summary === "Brand new reviewer deviation")).toBe(true);

	// 2) D7 warns when testProof is declared with ZERO or dirty/stale receipts, and D2 receives ONLY clean current-HEAD receipts!
	const notices: string[] = [];
	const d2Prompts: string[] = [];
	const { wt, flow } = await setupApprovedSmallRun("gov-v0121-d2d7", {
		notify: (msg: string) => { notices.push(msg); },
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async () => {
				let lastPrompt = "";
				return {
					session: {
						model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never,
						prompt: async (text: string) => {
							lastPrompt = text;
							if (text.includes("D2 independent test-sufficiency")) d2Prompts.push(text);
							return true;
						},
						waitForIdle: async () => {},
						getLastAssistantText: () => lastPrompt.includes("Architecture Maintenance Check")
							? JSON.stringify({ needsUpdate: false, targets: [], reason: "Clean" })
							: JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "Clean" }),
						dispose: () => {},
					},
				};
			},
		}),
	});

	// Mark s1 partial with remaining, then record dirty + stale-HEAD check receipts.
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "partial", remaining: "still wiring tests" }, "su-partial");
	expect(flow.context().view?.plan?.slices[0]?.remaining).toBe("still wiring tests");

	const oldHead = await git(wt, ["rev-parse", "HEAD"]);
	await writeFile(join(wt, "feature.ts"), "export const x = 1;\n");
	const nowIso = new Date().toISOString();
	await flow.recordVerifiedCheck({ command: "fnm exec --using 24.23.0 node --import tsx --test", worktree: wt, head: oldHead, dirty: true, exitCode: 0, ranAt: nowIso, outputTail: "ok", kind: "test" });
	await git(wt, ["add", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: add x"]);
	const newHead = await git(wt, ["rev-parse", "HEAD"]);
	// Also record a dirty receipt on newHead -> MUST NOT count for D7 or D2!
	await flow.recordVerifiedCheck({ command: "fnm exec --using 24.23.0 pnpm check", worktree: wt, head: newHead, dirty: true, exitCode: 0, ranAt: nowIso, outputTail: "ok", kind: "other" });

	// Completing s1 without a clean receipt on newHead emits warning AND auto-clears stale remaining!
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done", commitSha: newHead, testProof: "node --test passed" }, "su-done-dirty");
	expect(notices.some(n => n.includes("未在干净提交") && n.includes(newHead.slice(0, 8)))).toBe(true);
	expect(flow.context().view?.plan?.slices[0]?.remaining).toBeNull();
	expect(flow.context().view?.proofs.some(p => p.kind === "check" && p.head === newHead)).toBe(false);

	// Ready for delivery -> D2 receives ZERO receipts (dirty & stale-HEAD filtered out!).
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-d2-empty");
	expect(d2Prompts).toHaveLength(1);
	expect(d2Prompts[0]).toContain("Host-observed check receipts:\n[]");

	// Cancel, make a new commit head2, record a CLEAN receipt on head2, re-run delivery -> D2 runs on head2 and receives ONLY head2's clean receipt!
	await flow.request({ kind: "delivery.cancel" }, "dc-d2");
	await writeFile(join(wt, "feature.ts"), "export const x = 2;\n");
	await git(wt, ["add", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: bump x"]);
	const head2 = await git(wt, ["rev-parse", "HEAD"]);
	await flow.recordVerifiedCheck({ command: "fnm exec --using 24.23.0 node --import tsx --test", worktree: wt, head: head2, dirty: false, exitCode: 0, ranAt: nowIso, outputTail: "ok", kind: "test" });
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-d2-clean");
	expect(d2Prompts).toHaveLength(2);
	expect(d2Prompts.at(-1)).toContain(head2);
	expect(d2Prompts.at(-1)).toContain('"dirty":false');
	expect(d2Prompts.at(-1)).not.toContain(newHead);

	// 3) D7 attributes a descendant HEAD receipt to proofHead = head2 (NOT older targetSha = newHead)!
	await flow.request({ kind: "delivery.cancel" }, "dc-d7-head");
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done", commitSha: newHead, testProof: "verified at head2" }, "su-d7-head2");
	const d7Proof = flow.context().view?.proofs.find(p => p.kind === "check" && p.name === "slice:s1");
	expect(d7Proof?.head).toBe(head2);
	expect(d7Proof?.head).not.toBe(newHead);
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

	// Case 0: Missing cross-family resolver -> fails closed immediately at Gate 1 preflight!
	await expect(setupApprovedSmallRun("gov-xfam-nores", {
		model: () => authorModel,
		resolveRoleModel: undefined as never,
	})).rejects.toThrow(/requires a cross-family model resolver/i);

	// Case A1: Only author family available -> fails closed immediately at Gate 1 preflight!
	await expect(setupApprovedSmallRun("gov-xfam-fail-g1", {
		model: () => authorModel,
		resolveRoleModel: () => ({ model: authorModel, effort: "high" }),
		availableRoleModels: () => [authorModel],
	})).rejects.toThrow(/requires a cross-family model/i);

	// Case A2: Cross-family candidate disappears mid-implementation -> ready_for_delivery still fails closed!
	let crossFamilyAvailable = true;
	const { wt: wtFail, flow: flowFail } = await setupApprovedSmallRun("gov-xfam-fail", {
		model: () => authorModel,
		resolveRoleModel: () => ({ model: authorModel, effort: "high" }),
		availableRoleModels: () => (crossFamilyAvailable ? [authorModel, altModel] : [authorModel]),
	});
	crossFamilyAvailable = false;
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

test("v0.14.0: deviation evidence/risk enrichment, bounded formatting, safe HTML form defaults, and fail-closed parsing", () => {
	const authorPending: DeviationRecord = {
		id: "dev-a1",
		source: "author",
		category: "goals",
		summary: "Adjusted cache TTL behavior",
		before: "A".repeat(400),
		after: "B".repeat(400),
		rationale: "Needed for rate limits\nwith extra detail",
		recordedAtRevision: 5,
		status: "pending",
	};
	const merged = mergeDeviations(
		[authorPending],
		[
			{
				category: "goals",
				summary: "Adjusted cache TTL behavior",
				file: "src/cache.ts",
				evidence: "src/cache.ts:42 sets ttlMs = 300_000",
				risk: "Low: cache entries expire 5m later",
			},
			{
				category: "business-boundary",
				summary: "Added <script>alert(1)</script> header",
				before: "No custom header",
				after: "Emits X-Retry-After",
				rationale: "Observed in sealed diff",
				file: "src/http.ts",
				evidence: "src/http.ts:18 res.setHeader('X-Retry-After', ...)",
				risk: "Medium: callers parsing headers see a new key",
			},
		],
		8,
	);
	expect(merged).toHaveLength(2);
	const enrichedAuthor = merged.find(d => d.id === "dev-a1")!;
	expect(enrichedAuthor.source).toBe("author");
	expect(enrichedAuthor.file).toBe("src/cache.ts");
	expect(enrichedAuthor.evidence).toContain("src/cache.ts:42");
	expect(enrichedAuthor.risk).toContain("Low:");

	// Repeated review updates pending evidence/risk/file when a later CR sharpens or escalates them, while preserving prior values if omitted.
	const reReviewed = mergeDeviations(
		merged,
		[
			{
				category: "goals",
				summary: "Adjusted cache TTL behavior",
				evidence: "src/cache.ts:45 increases ttlMs to 300_000 on shared store",
				risk: "High: stale auth sessions persist 5m longer",
			},
		],
		9,
	);
	const refreshedAuthor = reReviewed.find(d => d.id === "dev-a1")!;
	expect(refreshedAuthor.file).toBe("src/cache.ts");
	expect(refreshedAuthor.evidence).toContain("src/cache.ts:45");
	expect(refreshedAuthor.risk).toContain("High:");

	const formatted = formatDeviationsForConfirmation(merged);
	expect(formatted).toContain("src/http.ts");
	expect(formatted).toContain("src/cache.ts");
	expect(formatted).toContain("证据：src/cache.ts:42");
	expect(formatted).toContain("风险：Low:");
	expect(formatted).toContain("…");
	expect(formatted.indexOf("src/http.ts")).toBeLessThan(formatted.indexOf("src/cache.ts"));

	const longFilePath = `packages/deeply/nested/${"segment/".repeat(24)}handler.ts`;
	const ordered = orderDeviationsForConfirmation([
		{ ...merged[1]!, file: longFilePath },
		merged[0]!,
	]);
	const html = buildDeviationsConfirmationFormHtml(ordered);
	expect(html).not.toContain("<script>");
	expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
	expect(html).not.toMatch(/<style|style=|<button/i);
	expect(html).toContain(`<code>${longFilePath}</code>`);
	// Reviewer item (dev_0) defaults to rework; fresh author item (dev_1) defaults to accepted.
	expect(html).toContain('name="dev_0" value="rework" checked');
	expect(html).toContain('name="dev_1" value="accepted" checked');

	// Cancel fails closed to all rework; missing/unexpected values fail closed to rework.
	const cancelled = parseDeviationsConfirmationForm(ordered, undefined);
	expect(cancelled.cancelled).toBe(true);
	expect(cancelled.accepted).toHaveLength(0);
	expect(cancelled.rework).toHaveLength(2);

	const malformed = parseDeviationsConfirmationForm(ordered, { dev_0: "unexpected", dev_1: "accepted" });
	expect(malformed.cancelled).toBe(false);
	expect(malformed.accepted.map(d => d.id)).toEqual(["dev-a1"]);
	expect(malformed.rework.map(d => d.id)).toEqual([ordered[0]!.id]);
});

test("v0.14.0: per-item formDialog resolves accepted vs rework independently and only re-prompts rework items on retry", async () => {
	const forms: string[] = [];
	let formAnswers: Array<Record<string, unknown> | undefined> = [
		// First finish: dev_0 is reviewer deviation -> rework; dev_1 is author deviation -> accepted!
		{ dev_0: "rework", dev_1: "accepted" },
		// Second finish: only dev_0 remains -> accepted!
		{ dev_0: "accepted" },
	];

	const { wt, flow, prs } = await setupApprovedSmallRun("gov-per-item-dev", {
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => { throw new Error("should use formDialog when available"); },
			select: async () => undefined,
			input: async () => undefined,
			formDialog: async html => {
				forms.push(html);
				return formAnswers.shift();
			},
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
											file: "src/feature.ts",
											evidence: "src/feature.ts:1 sets ttl = 300",
											risk: "Low: cache TTL increased to 5m",
										},
										{
											category: "business-boundary",
											summary: "Added fallback retry header",
											before: "Standard local config",
											after: "Also emits X-Retry-After header",
											rationale: "Discovered in diff without author note",
											file: "src/feature.ts",
											evidence: "src/feature.ts:2 exports retryHeader",
											risk: "Medium: new outbound response header",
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
	}, "ba-per-item");

	await writeFile(join(wt, "feature.ts"), "export const ttl = 300;\nexport const retryHeader = 'X-Retry-After';\n");
	await git(wt, ["add", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: add cache ttl and header"]);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-pi1");
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-pi1");

	// First finish: accepts author deviation, sends only reviewer deviation back for rework!
	await expect(flow.command("finish", "")).rejects.toBeInstanceOf(FeatFlowRecoveryError);
	expect(forms).toHaveLength(1);
	expect(forms[0]).toContain("src/feature.ts");
	expect(forms[0]).toContain("证据：src/feature.ts:2 exports retryHeader");
	expect(forms[0]).toContain("风险：Medium: new outbound response header");
	expect(prs).toHaveLength(0);
	const afterFirst = flow.context().view!;
	expect(afterFirst.phase).toBe("implementation");
	expect(afterFirst.deviations?.find(d => d.source === "author")?.status).toBe("accepted");
	expect(afterFirst.deviations?.find(d => d.source === "reviewer")?.status).toBe("rework");
	expect(afterFirst.lastRecoveryNotice?.reason).toContain("Added fallback retry header");
	expect(afterFirst.lastRecoveryNotice?.reason).not.toContain("Adjusted cache TTL behavior");

	// Second finish: already-accepted author deviation is NOT re-prompted; only the reworked reviewer item appears!
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-pi2");
	await flow.command("finish", "");
	expect(forms).toHaveLength(2);
	expect(forms[1]).toContain("Added fallback retry header");
	expect(forms[1]).not.toContain("Adjusted cache TTL behavior");
	expect(flow.context().phase).toBe("delivered");
	expect(prs).toHaveLength(1);
	expect(flow.context().view?.deviations?.every(d => d.status === "accepted")).toBe(true);
});

test("diff-derived performance risk enables sec-perf performance axis, projectVocabulary loads all standards docs, and non-goals amendments avoid false-positive irreversible prompts", async () => {
	const confirmDialogs: Array<{ title: string; message: string }> = [];
	const reviewPrompts: string[] = [];
	const secPerfPrompts: string[] = [];
	const { wt, flow } = await setupApprovedSmallRun("gov-perf-std-nongoals", {
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async (title, message) => {
				confirmDialogs.push({ title, message });
				return true;
			},
			select: async () => undefined,
			input: async () => undefined,
		},
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async () => {
				return {
					session: {
						model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never,
						prompt: async (text: string) => {
							if (text.includes("Security and Compliance")) secPerfPrompts.push(text);
							else if (text.includes("Review this change against the approved scope")) reviewPrompts.push(text);
							return true;
						},
						waitForIdle: async () => {},
						getLastAssistantText: () => JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "ok" }),
						dispose: () => {},
					},
				};
			},
		}),
	});

	// 1. Updating non-goals & alignmentDoc.nonGoals with irreversible keywords must NOT trigger immediate confirmation.
	await flow.request({
		kind: "boundaries.amend",
		decided: [
			{ category: "goals", answer: "Deliver feature cleanly" },
			{ category: "non-goals", answer: "No payment or db schema changes" },
			{ category: "business-boundary", answer: "Standard local config" },
			{ category: "error-path", answer: "Return structured errors" },
			{ category: "acceptance", answer: "Unit tests pass" },
		],
		open: [],
		summary: "Clarify non-goals explicitly",
		alignmentDoc: {
			tldr: "Small feature",
			problem: "Need small feature",
			goals: ["Deliver feature cleanly"],
			nonGoals: ["No payment or db schema changes"],
			placement: { summary: "src/feature.ts", upstreamDownstream: [], constraints: [], nodes: [], edges: [] },
			mechanism: { overview: "Pure helper", contracts: [], failureModes: [], persistenceOrMigration: "No persistence or migration change." },
			changeSurface: [{ path: "src/feature.ts", action: "add", summary: "Feature module" }],
			decisions: [],
			risksAndAssumptions: [],
			verification: "bun test",
		},
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["src/feature.ts"],
		}),
	}, "ba-nongoals-safe");
	expect(confirmDialogs).toHaveLength(0);

	// 2. Add both CODING_STANDARDS.md and CONTRIBUTING.md plus a diff containing Buffer.allocUnsafe (author declared riskFlags: []).
	await writeFile(join(wt, "CODING_STANDARDS.md"), "RULE_CS: prefer boring explicit code.\n");
	await writeFile(join(wt, "CONTRIBUTING.md"), "RULE_CONTRIB: keep commits focused.\n");
	await writeFile(join(wt, "feature.ts"), "export const rawBuf = () => Buffer.allocUnsafe(1024);\nexport const tick = () => requestAnimationFrame(() => {});\n");
	await git(wt, ["add", "CODING_STANDARDS.md", "CONTRIBUTING.md", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: add buffer and frame helper"]);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-perf1");
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-perf1");

	// Independent CR receives BOTH standards files and canonical alignment doc pointer.
	expect(reviewPrompts).toHaveLength(1);
	expect(reviewPrompts[0]).toContain("RULE_CS: prefer boring explicit code.");
	expect(reviewPrompts[0]).toContain("RULE_CONTRIB: keep commits focused.");
	expect(reviewPrompts[0]).toContain("Canonical Alignment Doc JSON:");

	// Sec-perf review flips includePerformance=true from diff-derived memory-sensitive/hot-path flags even with riskFlags: [].
	expect(secPerfPrompts).toHaveLength(1);
	expect(secPerfPrompts[0]).toContain("Security and Compliance and Performance review (deep)");
	expect(secPerfPrompts[0]).toContain("7. Performance:");
});

test("executeFinish merges native self-test confirmation (#8) and defers cleanly on cancel", async () => {
	let selectChoice: string | undefined = undefined;
	let selectCalls = 0;
	const { flow, wt, repo, prs } = await setupApprovedSmallRun("selftest-gate", {
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => true,
			select: async () => {
				selectCalls += 1;
				return selectChoice;
			},
			input: async () => undefined,
		},
	});

	await writeFile(join(wt, "feature.ts"), "export const ok = 1;\n");
	await git(wt, ["add", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: add helper"]);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-selftest");

	const statePath = join(repo.commonDir, "omp-feat-flow", "runs", "selftest-gate", "state.json");
	selectChoice = "返回修改";
	await expect(flow.command("finish", "")).rejects.toThrow("Cancelled: delivery deferred before self-test confirmation.");
	expect(selectCalls).toBe(1);
	expect(prs).toHaveLength(0);
	expect(readRunState(statePath)?.selfTestConfirmation).toBeNull();

	selectChoice = "自测通过并立即交付";
	await flow.command("finish", "");
	expect(selectCalls).toBe(2);
	expect(prs).toHaveLength(1);
	const finalState = readRunState(statePath);
	expect(finalState?.selfTestConfirmation?.status).toBe("passed");
	expect(finalState?.phase).toBe("delivered");
});

test("deviation form Esc/Cancel defers without resolving deviations or reopening implementation (#9)", async () => {
	let formCalls = 0;
	const { flow, wt, repo } = await setupApprovedSmallRun("dev-cancel", {
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => true,
			select: async () => "自测通过并立即交付",
			input: async () => undefined,
			formDialog: async () => {
				formCalls += 1;
				return undefined;
			},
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
						getLastAssistantText: () => lastPrompt.includes("cold reader")
							? JSON.stringify({ verdict: "PASS", selectedOptionId: "approve", answers: { decision: "ok" }, missing: [], contradictions: [], bloat: [], rationale: "ok" })
							: lastPrompt.includes("Architecture Maintenance Check")
								? JSON.stringify({ needsUpdate: false, targets: [], reason: "Clean" })
								: lastPrompt.includes("NOT style")
									? JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "Tests look good" })
									: JSON.stringify({
										verdict: "ACCEPT",
										findings: [],
										summary: "Clean",
										deviations: [{ category: "scope", summary: "Added extra export", file: "feature.ts" }],
									}),
						dispose: () => {},
					},
				};
			},
		}),
	});

	await writeFile(join(wt, "feature.ts"), "export const ok = 1;\nexport const extra = 2;\n");
	await git(wt, ["add", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: add helper"]);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-dev-cancel");

	const devStatePath = join(repo.commonDir, "omp-feat-flow", "runs", "dev-cancel", "state.json");
	await expect(flow.command("finish", "")).rejects.toThrow("Cancelled: deviation confirmation deferred; no changes were made.");
	expect(formCalls).toBe(1);
	const state = readRunState(devStatePath);
	expect(state?.deviations?.length).toBeGreaterThan(0);
	expect(state?.deviations?.every(d => d.status === "pending")).toBe(true);
	expect(state?.lastRecoveryNotice ?? null).toBeNull();
});

test("OPEN PR follow-up blocks collaborator overwrite (#2) and runs incremental review (#16)", async () => {
	let remoteTipSha = "";
	const pushedLeases: string[] = [];
	let incrementalReviewCalls = 0;
	const { flow, wt } = await setupApprovedSmallRun("followup-guard", {
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => true,
			select: async () => "自测通过并立即交付",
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
							if (text.includes("lightweight cross-family incremental review")) {
								incrementalReviewCalls += 1;
							}
							return true;
						},
						waitForIdle: async () => {},
						getLastAssistantText: () => lastPrompt.includes("cold reader")
							? JSON.stringify({ verdict: "PASS", selectedOptionId: "approve", answers: { decision: "ok" }, missing: [], contradictions: [], bloat: [], rationale: "ok" })
							: lastPrompt.includes("Architecture Maintenance Check")
								? JSON.stringify({ needsUpdate: false, targets: [], reason: "Clean" })
								: lastPrompt.includes("lightweight cross-family incremental review")
									? JSON.stringify({ verdict: "ACCEPT", summary: "Delta looks good", findings: [] })
									: JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "Clean" }),
						dispose: () => {},
					},
				};
			},
		}),
		deliveryPorts: () => ({
			async git(args) {
				if (args[0] === "ls-remote") {
					return { code: 0, stdout: remoteTipSha ? `${remoteTipSha}\trefs/heads/feat/followup-guard\n` : "", stderr: "" };
				}
				if (args[0] === "push") {
					const leaseArg = args.find(a => a.startsWith("--force-with-lease=")) ?? "";
					pushedLeases.push(leaseArg);
					return { code: 0, stdout: "", stderr: "" };
				}
				return { code: 0, stdout: "", stderr: "" };
			},
			github: {
				async findPullRequests() {
					return remoteTipSha
						? [{ number: 77, url: "https://github.com/acme/app/pull/77", headRefOid: remoteTipSha, body: "", base: "main", state: "OPEN" }]
						: [];
				},
				async createPullRequest(input) {
					return { number: 77, url: "https://github.com/acme/app/pull/77", headRefOid: remoteTipSha || "a".repeat(40), body: input.body, base: "main", state: "OPEN" };
				},
			},
			linear: { async getIssue() { return null; }, async updateIssue() {} },
		}),
	});

	await writeFile(join(wt, "feature.ts"), "export const ok = 1;\n");
	await git(wt, ["add", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: initial"]);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-followup");
	await flow.command("finish", "");
	const firstDeliveredHead = await git(wt, ["rev-parse", "HEAD"]);
	remoteTipSha = firstDeliveredHead;

	// 1. Pure docs delta skips incremental LLM review and pushes with exact lease.
	await writeFile(join(wt, "README.md"), "# Follow-up docs\n");
	await git(wt, ["add", "README.md"]);
	await git(wt, ["commit", "-m", "docs: update readme"]);
	await flow.command("finish", "");
	expect(incrementalReviewCalls).toBe(0);
	expect(pushedLeases.at(-1)).toBe(`--force-with-lease=refs/heads/feat/followup-guard:${firstDeliveredHead}`);
	const docsHead = await git(wt, ["rev-parse", "HEAD"]);
	remoteTipSha = docsHead;

	// 2. Collaborator commit on remote (non-ancestor) refuses to overwrite.
	await writeFile(join(wt, "feature.ts"), "export const ok = 2;\n");
	await git(wt, ["add", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: update helper"]);
	remoteTipSha = "f".repeat(40);
	await expect(flow.command("finish", "")).rejects.toThrow("Refusing to overwrite remote branch");
	expect(incrementalReviewCalls).toBe(1);

	// 3. When remote tip matches last delivered head, code delta runs 1 incremental review and pushes.
	remoteTipSha = docsHead;
	await flow.command("finish", "");
	expect(incrementalReviewCalls).toBe(2);
	expect(pushedLeases.at(-1)).toBe(`--force-with-lease=refs/heads/feat/followup-guard:${docsHead}`);
	const codeHead = await git(wt, ["rev-parse", "HEAD"]);
	remoteTipSha = codeHead;

	// 4. Mechanical security scan blocks secret in follow-up delta before pushing.
	await writeFile(join(wt, "secret.ts"), 'export const token = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";\n');
	await git(wt, ["add", "secret.ts"]);
	await git(wt, ["commit", "-m", "chore: accidental secret"]);
	await expect(flow.command("finish", "")).rejects.toThrow("Follow-up incremental security scan blocked delivery");
});

test("OPEN PR merged mid-push preserves targetHead so next /feat-flow-finish opens a follow-up PR without a new commit", async () => {
	let prState: "OPEN" | "MERGED" = "OPEN";
	let initialPrCreated = false;
	const createdPrs: Array<{ head: string; base: string }> = [];
	const { flow, wt } = await setupApprovedSmallRun("followup-race", {
		ui: {
			hasUI: true,
			notify: () => {},
			confirm: async () => true,
			select: async () => "自测通过并立即交付",
			input: async () => undefined,
		},
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async () => {
				let lastPrompt = "";
				return {
					session: {
						prompt: async (text: string) => { lastPrompt = text; return true; },
						waitForIdle: async () => {},
						getLastAssistantText: () =>
							lastPrompt.includes("needsUpdate") || lastPrompt.includes("architecture")
								? JSON.stringify({ needsUpdate: false, targets: [], reason: "ok" })
								: JSON.stringify({ verdict: "ACCEPT", summary: "ok", findings: [] }),
						dispose: async () => {},
					},
				};
			},
		}),
		deliveryPorts: () => ({
			git: async (cmd: string[], cwdArg: string) => {
				if (cmd[0] === "push" && initialPrCreated) {
					// Simulate PR getting merged right during the follow-up push!
					prState = "MERGED";
				}
				try {
					const stdout = await git(cwdArg, cmd);
					return { code: 0, stdout, stderr: "" };
				} catch (err) {
					return { code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
				}
			},
			github: {
				findPullRequests: async (headBranch: string) => {
					if (headBranch === "feat/followup-race" && initialPrCreated) {
						return [{ number: 42, url: "https://github.com/acme/app/pull/42", headRefOid: "", body: "feat-flow-delivery:followup-race", state: prState, base: "main" }];
					}
					return [];
				},
				createPullRequest: async (input: { head: string; base: string; title: string; body: string }) => {
					createdPrs.push({ head: input.head, base: input.base });
					if (createdPrs.length === 1) initialPrCreated = true;
					const num = createdPrs.length === 1 ? 42 : 43;
					return { number: num, url: `https://github.com/acme/app/pull/${num}`, headRefOid: "", body: input.body, state: "OPEN", base: input.base };
				},
			},
			linear: { getIssue: async () => null, updateIssue: async () => {} },
		}),
	});

	await writeFile(join(wt, "feature.ts"), "export const v = 1;\n");
	await git(wt, ["add", "feature.ts"]);
	await git(wt, ["commit", "-m", "feat: initial"]);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "su-race-1");
	await flow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-race-1");
	await flow.command("finish", "");
	const initialDeliveredHead = await git(wt, ["rev-parse", "HEAD"]);
	expect(flow.context().view?.deliveryReceipt?.targetHead).toBe(initialDeliveredHead);

	// Follow-up commit; PR merges mid-push so post-push check aborts WITHOUT advancing targetHead.
	await writeFile(join(wt, "README.md"), "# follow-up after merge race\n");
	await git(wt, ["add", "README.md"]);
	await git(wt, ["commit", "-m", "docs: follow-up"]);
	await expect(flow.command("finish", "")).rejects.toThrow(/no longer OPEN \(MERGED\)/);
	expect(flow.context().view?.deliveryReceipt?.targetHead).toBe(initialDeliveredHead);

	// Re-running /feat-flow-finish WITHOUT any new commit immediately opens follow-up PR #43!
	await flow.command("finish", "");
	expect(createdPrs).toHaveLength(2);
	expect(createdPrs[1]!.head).toMatch(/^feat\/followup-race-followup-/);
});
