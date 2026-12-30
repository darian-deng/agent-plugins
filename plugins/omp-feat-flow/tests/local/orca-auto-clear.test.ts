import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readProject, saveProject } from "../../src/config";
import { prepare } from "../../src/git";
import featFlow, { setOrcaAutoClearExecForTests } from "../../src/index";
import {
	buildAutoClearToken,
	canAutoClearAfterCheckpoint,
	computeAutoClearProgressKey,
	dispatchOrcaAutoClear,
	extractHumanPromptResidual,
	isAutoClearEligibleState,
	isOrcaAutoClearEnabled,
	lastAssistantStopReason,
	MAX_CONSECUTIVE_ALIGNMENT_AUTO_CLEARS,
	markAutoClearCompleted,
	parseAutoClearCommandArgs,
	readAutoClearState,
	resetAutoClearOnHumanInput,
	resetAutoClearOnManualClear,
	type OrcaAutoClearState,
	validateAutoClearToken,
	verifyLocalOrcaChatTarget,
	writeAutoClearState,
	type AutoClearCommandExecResult,
	type AutoClearExec,
	type SyntheticUserMessageRecord,
} from "../../src/orca-auto-clear";
import type { RecoveryProjection } from "../../src/flow-context";
import { provisionRun, type RunView } from "../../src/run";
import { gitFixture, type GitFixture } from "../support/git-fixture";

const temps: string[] = [];
const fixtures: GitFixture[] = [];

afterEach(async () => {
	setOrcaAutoClearExecForTests(null);
	for (const f of fixtures.splice(0)) await f.cleanup();
	for (const dir of temps.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempGitWorktree(): Promise<{ root: string; commonDir: string; runId: string }> {
	const root = await mkdtemp(join(tmpdir(), "ff-auto-clear-"));
	temps.push(root);
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
	await writeFile(join(root, "a.txt"), "v1\n");
	execFileSync("git", ["add", "a.txt"], { cwd: root });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
	const commonDir = join(root, ".git");
	const runId = "run-auto-clear-1";
	await mkdir(join(commonDir, "omp-feat-flow", "runs", runId), { recursive: true });
	return { root, commonDir, runId };
}

function makeView(commonDir: string, worktree: string, runId: string, overrides: Partial<RunView> = {}): RunView {
	return {
		schemaVersion: 2,
		runId,
		revision: 42,
		phase: "implementation",
		readiness: "ready",
		waitingReason: null,
		initialTask: "ship feature",
		currentTask: "S01",
		branch: "feat/test",
		worktree,
		commonDir,
		baseRef: "main",
		startCommit: "0000000",
		issue: null,
		githubIdentity: null,
		owner: { sessionId: "sess-1", processInstanceId: "proc-1", epoch: 1, acquiredAt: "2026-12-24T00:00:00Z" },
		grilling: { decided: [], open: [] },
		plan: {
			activities: [],
			invariant: "keep it green",
			slices: [{ id: "S01", behavior: "do work", test: "bun test", dependsOn: [], status: "in_progress", commitSha: null, testProof: null, remaining: null }],
		},
		approvedScope: {
			digest: "d1",
			approvedAt: "2026-12-24T00:00:00Z",
			revision: 1,
			reviewTier: "standard",
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		},
		candidate: null,
		pendingGate: null,
		pendingAmendment: null,
		syncConflict: null,
		lastRecoveryNotice: null,
		handoff: {
			savedAt: "2026-12-24T00:00:00Z",
			revision: 42,
			reason: "context-wrap-up",
			activeSliceId: "S01",
			currentState: "working",
			remainingInSlice: "finish",
			discoveries: [],
			pendingQuestions: [],
			lastVerification: null,
			gitHead: "abc1234",
			gitDirty: false,
			artifactWarnings: [],
		},
		contextWrapUp: {
			atPct: 56,
			thresholdPct: 55,
			checkpointed: true,
			sourceSessionId: "sess-1",
			latchedAt: "2026-12-24T00:00:00Z",
		},
		proofs: [],
		verifiedChecks: [],
		deviations: [],
		operations: [],
		...overrides,
	} as unknown as RunView;
}

function makeSnap(view: RunView | null, overrides: Partial<RecoveryProjection> = {}): RecoveryProjection {
	return {
		located: Boolean(view),
		isOwner: Boolean(view),
		reason: null,
		runId: view?.runId ?? null,
		revision: view?.revision ?? null,
		phase: view?.phase ?? null,
		readiness: view?.readiness ?? null,
		waitingReason: null,
		ownerStatus: "self",
		initialTask: view?.initialTask ?? null,
		currentTask: view?.currentTask ?? null,
		approvedScopeDigest: "d1",
		issue: null,
		worktree: view?.worktree ?? null,
		unresolvedOperations: 0,
		unknownOperations: 0,
		openBoundaries: [],
		planSlices: view?.plan?.slices.length ?? 0,
		gateToken: null,
		techDesignHtmlPath: null,
		view,
		...overrides,
	};
}

function createFakePi() {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
	const sentMessages: Array<{ msg: Record<string, unknown>; options?: Record<string, unknown> | undefined }> = [];
	const sentUserMessages: Array<{ content: string; options?: Record<string, unknown> | undefined }> = [];
	let toolDef: { name: string; parameters: z.ZodTypeAny; execute: (id: string, params: unknown) => Promise<unknown> } | null = null;
	const pi = {
		on: (name: string, fn: (...args: unknown[]) => unknown) => { handlers.set(name, fn); },
		registerCommand: (name: string, def: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, def);
		},
		registerTool: (def: { name: string; parameters: z.ZodTypeAny; execute: (id: string, params: unknown) => Promise<unknown> }) => {
			toolDef = def;
		},
		getActiveTools: () => [],
		setModel: async () => true,
		setThinkingLevel: () => {},
		sendMessage: (msg: Record<string, unknown>, options?: Record<string, unknown>) => {
			sentMessages.push({ msg, options });
		},
		sendUserMessage: async (content: string, options?: Record<string, unknown>) => {
			sentUserMessages.push({ content, options });
		},
		logger: { info: () => {} },
		zod: z,
		pi: {},
	};
	featFlow(pi as never);
	return { handlers, commands, sentMessages, sentUserMessages, toolDef: toolDef! };
}

test("policyDigestFor preserves pre-change digests across context undefined, {}, true, and false", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ff-cfg-digest-"));
	temps.push(dir);
	const commonDir = join(dir, ".git");
	await mkdir(commonDir, { recursive: true });

	await saveProject(commonDir, {
		schemaVersion: 2,
		git: { prBase: "main" },
	}, 0);
	const digestUndefined = readProject(commonDir)!.policyDigest;

	await saveProject(commonDir, {
		schemaVersion: 2,
		git: { prBase: "main" },
		context: { stageClearPct: 25, wrapUpPct: 55 },
	}, 1);
	const digestEmptyContext = readProject(commonDir)!.policyDigest;

	await saveProject(commonDir, {
		schemaVersion: 2,
		git: { prBase: "main" },
		context: { stageClearPct: 25, wrapUpPct: 55, autoClearInOrca: true },
	}, 2);
	const digestTrue = readProject(commonDir)!.policyDigest;

	await saveProject(commonDir, {
		schemaVersion: 2,
		git: { prBase: "main" },
		context: { stageClearPct: 25, wrapUpPct: 55, autoClearInOrca: false },
	}, 3);
	const digestFalse = readProject(commonDir)!.policyDigest;

	expect(digestTrue).toBe(digestEmptyContext);
	expect(digestFalse).toBe(digestEmptyContext);
	expect(digestUndefined).not.toBe(digestEmptyContext);
	expect(isOrcaAutoClearEnabled({ commonDir }, true, { ORCA_STRUCTURED_SESSION: "1", ORCA_AGENT_SESSION_ID: "sid-1" })).toBe(false);
});

test("parseAutoClearCommandArgs and validateAutoClearToken enforce canonical tokens and preconditions", async () => {
	expect(parseAutoClearCommandArgs("")).toEqual({ mode: "manual" });
	expect(parseAutoClearCommandArgs("  ")).toEqual({ mode: "manual" });
	expect(parseAutoClearCommandArgs("--auto sess-1:42")).toEqual({
		mode: "auto",
		sessionId: "sess-1",
		revision: 42,
		token: "sess-1:42",
	});
	for (const bad of ["--auto", "--auto sess-1", "--auto sess-1:01", "--auto sess-1:-1", "--auto sess-1:99999999999999999999", "--foo bar", "--auto a:1 extra"]) {
		expect(parseAutoClearCommandArgs(bad)).toEqual({ mode: "invalid" });
	}

	const { root, commonDir, runId } = await makeTempGitWorktree();
	const view = makeView(commonDir, root, runId);
	expect(validateAutoClearToken(makeSnap(view), "sess-1", "sess-1", 42)).toBe(true);
	expect(validateAutoClearToken(makeSnap(view), "sess-2", "sess-1", 42)).toBe(false);
	expect(validateAutoClearToken(makeSnap(view), "sess-1", "sess-1", 43)).toBe(false);
	// Alignment eligibility: open alignment & paired plan-approval gate are allowed; active prototypes or non-plan gates stay blocked.
	const alignOpen = makeView(commonDir, root, runId, { phase: "alignment", pendingGate: null, prototype: null });
	expect(validateAutoClearToken(makeSnap(alignOpen), "sess-1", "sess-1", 42)).toBe(true);
	const alignPlanGate = makeView(commonDir, root, runId, {
		phase: "alignment",
		pendingGate: { kind: "plan-approval", candidateDigest: "d1", afterSliceId: null, summary: "s" },
		prototype: { status: "abandoned", hasProcess: false, pid: null, command: null, snapshotDigest: null, selectionDigest: null, selectedId: null, summary: null },
	});
	const planGateToken: RecoveryProjection["gateToken"] = {
		id: "gt-plan", kind: "plan-approval", ownerEpoch: 1, contextEpoch: 0, gateRevision: 42, candidateDigest: "d1",
	};
	const deliveryGateToken: RecoveryProjection["gateToken"] = {
		id: "gt-deliv", kind: "delivery", ownerEpoch: 1, contextEpoch: 0, gateRevision: 42, candidateDigest: "d1",
	};
	expect(validateAutoClearToken(makeSnap(alignPlanGate, { gateToken: planGateToken }), "sess-1", "sess-1", 42)).toBe(true);
	// Stale plan-approval gateToken without matching pendingGate must be rejected.
	expect(isAutoClearEligibleState(makeSnap(alignOpen, { gateToken: planGateToken }))).toBe(false);
	// Non-plan-approval gates in alignment or implementation stay blocked.
	expect(isAutoClearEligibleState(makeSnap(makeView(commonDir, root, runId, { phase: "alignment", pendingGate: { kind: "knowledge-approval" } as RunView["pendingGate"] })))).toBe(false);
	expect(isAutoClearEligibleState(makeSnap(alignPlanGate, { gateToken: deliveryGateToken }))).toBe(false);
	expect(validateAutoClearToken(makeSnap(makeView(commonDir, root, runId, { pendingGate: { kind: "delivery" } as RunView["pendingGate"] })), "sess-1", "sess-1", 42)).toBe(false);
	// Active or unsettled prototypes block alignment auto-clear; completed/abandoned with no process allow it.
	for (const status of ["preparing", "active", "stopping", "unknown"] as const) {
		const protoBlocked = makeView(commonDir, root, runId, {
			phase: "alignment",
			prototype: { status, hasProcess: false, pid: null, command: null, snapshotDigest: null, selectionDigest: null, selectedId: null, summary: null },
		});
		expect(canAutoClearAfterCheckpoint(protoBlocked)).toBe(false);
		expect(validateAutoClearToken(makeSnap(protoBlocked), "sess-1", "sess-1", 42)).toBe(false);
	}
	const protoHasProcess = makeView(commonDir, root, runId, {
		phase: "alignment",
		prototype: { status: "abandoned", hasProcess: true, pid: 123, command: "node", snapshotDigest: null, selectionDigest: null, selectedId: null, summary: null },
	});
	expect(canAutoClearAfterCheckpoint(protoHasProcess)).toBe(false);
	expect(validateAutoClearToken(makeSnap(makeView(commonDir, root, runId, { handoff: { ...view.handoff!, artifactWarnings: ["missing"] } })), "sess-1", "sess-1", 42)).toBe(false);
});

test("verifyLocalOrcaChatTarget validates places[] strictly and strips remote pairing env", async () => {
	const { root } = await makeTempGitWorktree();
	let capturedArgs: readonly string[] = [];
	let capturedEnv: NodeJS.ProcessEnv = {};
	const okExec: AutoClearExec = async (_cmd, args, opts) => {
		capturedArgs = args;
		capturedEnv = opts.env;
		return {
			code: 0,
			stdout: JSON.stringify({
				ok: true,
				result: {
					orcaSessionId: "orca-1",
					kind: "chat",
					places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `repo-id::${root}` }],
				},
			}),
			stderr: "",
		};
	};
	const ok = await verifyLocalOrcaChatTarget("orca-1", root, okExec, {
		ORCA_CLI_COMMAND: "/mock/orca",
		ORCA_ENVIRONMENT: "remote-box",
		ORCA_PAIRING_CODE: "orca://pair?x",
		ORCA_REMOTE_PAIRING: "1",
	});
	expect(ok).toEqual({ ok: true });
	expect(capturedArgs).toEqual(["agent", "show", "--id", "orca_session_id:orca-1", "--environment", "local", "--json"]);
	expect(capturedEnv.ORCA_ENVIRONMENT).toBeUndefined();
	expect(capturedEnv.ORCA_PAIRING_CODE).toBeUndefined();
	expect(capturedEnv.ORCA_REMOTE_PAIRING).toBeUndefined();

	const multiPlace: AutoClearExec = async () => ({
		code: 0,
		stdout: JSON.stringify({
			ok: true,
			result: {
				kind: "chat",
				places: [
					{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `r::${root}` },
					{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `r::${root}` },
				],
			},
		}),
		stderr: "",
	});
	expect((await verifyLocalOrcaChatTarget("orca-1", root, multiPlace)).ok).toBe(false);

	const wrongHost: AutoClearExec = async () => ({
		code: 0,
		stdout: JSON.stringify({
			ok: true,
			result: { kind: "chat", places: [{ kind: "chat", hostId: "remote", agent: "omp", worktreeId: `r::${root}` }] },
		}),
		stderr: "",
	});
	expect((await verifyLocalOrcaChatTarget("orca-1", root, wrongHost)).ok).toBe(false);

	const wrongWt: AutoClearExec = async () => ({
		code: 0,
		stdout: JSON.stringify({
			ok: true,
			result: { kind: "chat", places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: "r::/tmp/other-wt" }] },
		}),
		stderr: "",
	});
	expect((await verifyLocalOrcaChatTarget("orca-1", root, wrongWt)).ok).toBe(false);
});

test("dispatchOrcaAutoClear enforces single-shot dedup, real-progress loop cap, and uncommitted edit progress", async () => {
	const { root, commonDir, runId } = await makeTempGitWorktree();
	const calls: Array<{ cmd: string; args: readonly string[] }> = [];
	const mockExec: AutoClearExec = async (cmd, args, opts) => {
		calls.push({ cmd, args });
		if (cmd === "git") {
			const out = execFileSync("git", [...args], { encoding: "utf8", env: opts.env });
			return { code: 0, stdout: out, stderr: "" };
		}
		if (args[0] === "agent" && args[1] === "show") {
			return {
				code: 0,
				stdout: JSON.stringify({
					ok: true,
					result: { kind: "chat", places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `r::${root}` }] },
				}),
				stderr: "",
			};
		}
		const sendIndex = calls.filter(c => c.args[0] === "agent" && c.args[1] === "send").length;
		return {
			code: 0,
			stdout: JSON.stringify({
				id: `env-${sendIndex}`,
				ok: true,
				result: { status: "accepted", receipt: { orcaSessionId: "orca-1", requestId: `srv-req-${sendIndex}` } },
			}),
			stderr: "",
		};
	};

	const env = { ORCA_CLI_COMMAND: "/mock/orca", ORCA_STRUCTURED_SESSION: "1", ORCA_AGENT_SESSION_ID: "orca-1" };
	const view1 = makeView(commonDir, root, runId, { revision: 10 });

	// 1st clear (baseline progressKey): succeeds without --retry-request and persists server receipt requestId
	const r1 = await dispatchOrcaAutoClear({ view: view1, sessionId: "sess-1", orcaSessionId: "orca-1", exec: mockExec, env });
	expect(r1).toEqual({ ok: true, token: "sess-1:10", requestId: "srv-req-1" });
	const firstSend = calls.find(c => c.args[0] === "agent" && c.args[1] === "send");
	expect(firstSend?.args).toEqual([
		"agent",
		"send",
		"--id",
		"orca_session_id:orca-1",
		"--environment",
		"local",
		"--text",
		"/feat-flow-clear --auto sess-1:10",
		"--json",
	]);
	expect(firstSend?.args.includes("--retry-request")).toBe(false);
	expect(readAutoClearState(commonDir, runId).pendingRequestId).toBe("srv-req-1");

	// Same token replay: deduped without calling Orca again
	const callCountAfterR1 = calls.length;
	const r1Dup = await dispatchOrcaAutoClear({ view: view1, sessionId: "sess-1", orcaSessionId: "orca-1", exec: mockExec, env });
	expect(r1Dup.ok).toBe(false);
	if (!r1Dup.ok) expect(r1Dup.reason).toBe("already-dispatched");
	expect(calls.length).toBe(callCountAfterR1);

	// 2nd clear with zero repo/slice/proof progress (only checkpoint revision changed): 1st repeat allowed
	const view2 = makeView(commonDir, root, runId, { revision: 11, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-2" } });
	const r2 = await dispatchOrcaAutoClear({ view: view2, sessionId: "sess-2", orcaSessionId: "orca-1", exec: mockExec, env });
	expect(r2.ok).toBe(true);
	expect(readAutoClearState(commonDir, runId).consecutiveWithoutProgress).toBe(1);

	// 3rd clear with still zero progress: hits MAX_CONSECUTIVE_AUTO_CLEARS_WITHOUT_PROGRESS (2) -> blocked!
	const view3 = makeView(commonDir, root, runId, { revision: 12, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-3" } });
	const r3 = await dispatchOrcaAutoClear({ view: view3, sessionId: "sess-3", orcaSessionId: "orca-1", exec: mockExec, env });
	expect(r3.ok).toBe(false);
	if (!r3.ok) expect(r3.reason).toBe("loop-cap");

	// Uncommitted edit in worktree changes progressKey -> resets consecutive counter and allows auto-clear!
	await writeFile(join(root, "a.txt"), "v2 uncommitted work\n");
	const kBefore = await computeAutoClearProgressKey(view2, mockExec, env);
	expect(kBefore).not.toBe(readAutoClearState(commonDir, runId).lastProgressKey);
	const r4 = await dispatchOrcaAutoClear({ view: view3, sessionId: "sess-3", orcaSessionId: "orca-1", exec: mockExec, env });
	expect(r4.ok).toBe(true);
	expect(readAutoClearState(commonDir, runId).consecutiveWithoutProgress).toBe(0);

	// Server send rejections (mismatched receipt session, non-accepted status, exit 1 error envelope) fail closed and clear pending state
	const makeSendResponseExec = (sendReply: { code: number; stdout: string; stderr?: string }): AutoClearExec => async (cmd, args, opts) => {
		if (cmd === "git") {
			const out = execFileSync("git", [...args], { encoding: "utf8", env: opts.env });
			return { code: 0, stdout: out, stderr: "" };
		}
		if (args[0] === "agent" && args[1] === "show") {
			return {
				code: 0,
				stdout: JSON.stringify({
					ok: true,
					result: { kind: "chat", places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `r::${root}` }] },
				}),
				stderr: "",
			};
		}
		return { code: sendReply.code, stdout: sendReply.stdout, stderr: sendReply.stderr ?? "" };
	};

	await writeFile(join(root, "a.txt"), "v3 uncommitted work\n");
	const rBadReceipt = await dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { revision: 13, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-bad" } }),
		sessionId: "sess-bad",
		orcaSessionId: "orca-1",
		exec: makeSendResponseExec({
			code: 0,
			stdout: JSON.stringify({
				id: "env-bad",
				ok: true,
				result: { status: "accepted", receipt: { orcaSessionId: "other-orca", requestId: "srv-bad" } },
			}),
		}),
		env,
	});
	expect(rBadReceipt.ok).toBe(false);
	if (!rBadReceipt.ok) expect(rBadReceipt.reason).toBe("send-failed");
	expect(readAutoClearState(commonDir, runId).pendingToken).toBeNull();
	expect(readAutoClearState(commonDir, runId).pendingRequestId).toBeNull();

	await writeFile(join(root, "a.txt"), "v4 uncommitted work\n");
	const rNonAccepted = await dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { revision: 14, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-non-accepted" } }),
		sessionId: "sess-non-accepted",
		orcaSessionId: "orca-1",
		exec: makeSendResponseExec({
			code: 0,
			stdout: JSON.stringify({ id: "env-refused", ok: true, result: { status: "refused" } }),
		}),
		env,
	});
	expect(rNonAccepted.ok).toBe(false);
	if (!rNonAccepted.ok) expect(rNonAccepted.reason).toBe("send-failed");
	expect(readAutoClearState(commonDir, runId).pendingToken).toBeNull();

	await writeFile(join(root, "a.txt"), "v5 uncommitted work\n");
	const rCliErr = await dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { revision: 15, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-err" } }),
		sessionId: "sess-err",
		orcaSessionId: "orca-1",
		exec: makeSendResponseExec({
			code: 1,
			stdout: JSON.stringify({
				id: "env-err-1",
				ok: false,
				error: { code: "retry_not_replayable", message: "no receipt to replay" },
			}),
		}),
		env,
	});
	expect(rCliErr.ok).toBe(false);
	if (!rCliErr.ok) {
		expect(rCliErr.reason).toBe("send-failed");
		expect(rCliErr.errorCode).toBe("retry_not_replayable");
	}
	expect(readAutoClearState(commonDir, runId).pendingToken).toBeNull();

	// Missing result/status/receipt.orcaSessionId MUST fail closed instead of treating bare ok:true as accepted
	await writeFile(join(root, "a.txt"), "v6 uncommitted work\n");
	const rMissingReceipt = await dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { revision: 16, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-no-receipt" } }),
		sessionId: "sess-no-receipt",
		orcaSessionId: "orca-1",
		exec: makeSendResponseExec({
			code: 0,
			stdout: JSON.stringify({ id: "corr-only-id", ok: true, result: { status: "accepted" } }),
		}),
		env,
	});
	expect(rMissingReceipt.ok).toBe(false);
	if (!rMissingReceipt.ok) expect(rMissingReceipt.reason).toBe("send-failed");
	expect(readAutoClearState(commonDir, runId).pendingToken).toBeNull();

	await writeFile(join(root, "a.txt"), "v6b uncommitted work\n");
	const rBareOk = await dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { revision: 17, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-bare-ok" } }),
		sessionId: "sess-bare-ok",
		orcaSessionId: "orca-1",
		exec: makeSendResponseExec({
			code: 0,
			stdout: JSON.stringify({ ok: true }),
		}),
		env,
	});
	expect(rBareOk.ok).toBe(false);
	if (!rBareOk.ok) expect(rBareOk.reason).toBe("send-failed");

	// Accepted send with matching receipt.orcaSessionId and empty/blank requestId normalizes to null (never mislabels envelope id)
	await writeFile(join(root, "a.txt"), "v7 uncommitted work\n");
	const rBlankReqId = await dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { revision: 18, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-blank-req" } }),
		sessionId: "sess-blank-req",
		orcaSessionId: "orca-1",
		exec: makeSendResponseExec({
			code: 0,
			stdout: JSON.stringify({
				id: "corr-only-id",
				ok: true,
				result: { status: "accepted", receipt: { orcaSessionId: "orca-1", requestId: "   " } },
			}),
		}),
		env,
	});
	expect(rBlankReqId).toEqual({ ok: true, token: "sess-blank-req:18", requestId: null });
	expect(readAutoClearState(commonDir, runId).pendingRequestId).toBeNull();
 
 	// An error code outside the safe charset is dropped rather than echoed into logs or ACP notices
 	await writeFile(join(root, "a.txt"), "v8 uncommitted work\n");
 	const rUnsafeCode = await dispatchOrcaAutoClear({
 		view: makeView(commonDir, root, runId, { revision: 19, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-unsafe-code" } }),
 		sessionId: "sess-unsafe-code",
 		orcaSessionId: "orca-1",
 		exec: makeSendResponseExec({
 			code: 0,
 			stdout: JSON.stringify({ id: "env-unsafe", ok: false, error: { code: "bad code</script>", message: "unsafe" } }),
 		}),
 		env,
 	});
 	expect(rUnsafeCode).toEqual({
 		ok: false,
 		reason: "send-failed",
 		detail: `orca agent send failed (exit 0): ${JSON.stringify({ id: "env-unsafe", ok: false, error: { code: "bad code</script>", message: "unsafe" } })}`,
 	});
 	expect(readAutoClearState(commonDir, runId).pendingToken).toBeNull();

	// Untracked file inside an untracked directory: editing its contents changes progressKey!
	await mkdir(join(root, "newdir"), { recursive: true });
	await writeFile(join(root, "newdir", "draft.ts"), "export const v = 1;\n");
	const kUntracked1 = await computeAutoClearProgressKey(view3, mockExec, env);
	await writeFile(join(root, "newdir", "draft.ts"), "export const v = 2;\n");
	const kUntracked2 = await computeAutoClearProgressKey(view3, mockExec, env);
	expect(kUntracked1).not.toBeNull();
	expect(kUntracked2).not.toBeNull();
	expect(kUntracked2).not.toBe(kUntracked1);

	// Git failure returns fingerprint-unavailable and NEVER advances consecutiveWithoutProgress
	const stateBeforeGitFail = readAutoClearState(commonDir, runId);
	const failingGitExec: AutoClearExec = async cmd =>
		cmd === "git" ? { code: 128, stdout: "", stderr: "fatal: timeout" } : { code: 0, stdout: "{}", stderr: "" };
	const rGitFail = await dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { revision: 99, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-99" } }),
		sessionId: "sess-99",
		orcaSessionId: "orca-1",
		exec: failingGitExec,
		env,
	});
	expect(rGitFail.ok).toBe(false);
	if (!rGitFail.ok) expect(rGitFail.reason).toBe("fingerprint-unavailable");
	expect(readAutoClearState(commonDir, runId)).toEqual(stateBeforeGitFail);

	// In-flight cancellation during deferred `agent show` prevents stale send & state resurrection
	const deferredShow = Promise.withResolvers<void>();
	let stillCurrent = true;
	let sendCallsAfterCancel = 0;
	const deferredExec: AutoClearExec = async (cmd, args, opts) => {
		if (cmd === "git") {
			const out = execFileSync("git", [...args], { encoding: "utf8", env: opts.env });
			return { code: 0, stdout: out, stderr: "" };
		}
		if (args[0] === "agent" && args[1] === "show") {
			await deferredShow.promise;
			return {
				code: 0,
				stdout: JSON.stringify({
					ok: true,
					result: { kind: "chat", places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `r::${root}` }] },
				}),
				stderr: "",
			};
		}
		sendCallsAfterCancel += 1;
		return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
	};
	const viewCancel = makeView(commonDir, root, runId, { revision: 100, contextWrapUp: { ...view1.contextWrapUp!, sourceSessionId: "sess-100" } });
	const pendingDispatch = dispatchOrcaAutoClear({
		view: viewCancel,
		sessionId: "sess-100",
		orcaSessionId: "orca-1",
		exec: deferredExec,
		env,
		isStillCurrent: () => stillCurrent,
	});
	stillCurrent = false;
	await resetAutoClearOnManualClear(commonDir, runId);
	deferredShow.resolve();
	const cancelRes = await pendingDispatch;
	expect(cancelRes.ok).toBe(false);
	if (!cancelRes.ok) expect(cancelRes.reason).toBe("cancelled");
	expect(sendCallsAfterCancel).toBe(0);
	expect(readAutoClearState(commonDir, runId).pendingToken).toBeNull();
	expect(readAutoClearState(commonDir, runId).lastDispatchedToken).toBeNull();
});

test("lastAssistantStopReason reads the final assistant message in event.messages", () => {
	expect(lastAssistantStopReason([{ role: "user" }, { role: "assistant", stopReason: "stop" }, { role: "assistant", stopReason: "aborted" }])).toBe("aborted");
	expect(lastAssistantStopReason([{ role: "user" }])).toBeUndefined();
	expect(lastAssistantStopReason(undefined)).toBeUndefined();
});

test("extension end-to-end: Orca ACP auto-dispatches /feat-flow-clear --auto, prevents TOCTOU double-clear, skips aborted/subagent, and reconciles timeouts", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	const repo = await prepare({
		repo: fixture.source,
		remote: "origin",
		startRef: "main",
		prBase: "main",
		runId: "auto-clear-e2e",
		branch: "feat/auto-clear-e2e",
		worktree: join(fixture.root, "auto-clear-e2e"),
	});
	await saveProject(repo.commonDir, {
		schemaVersion: 2,
		git: { remote: "origin", startRef: "main", prBase: "main" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);
	await provisionRun({ repo, runId: repo.runId, buildId: "extension-test" });

	const prevStruct = process.env.ORCA_STRUCTURED_SESSION;
	const prevOrcaSid = process.env.ORCA_AGENT_SESSION_ID;
	const prevOrcaBin = process.env.ORCA_CLI_COMMAND;
	const prevAutoClear = process.env.OMP_FEAT_FLOW_AUTO_CLEAR;
	delete process.env.ORCA_STRUCTURED_SESSION;
	delete process.env.ORCA_AGENT_SESSION_ID;
	delete process.env.ORCA_CLI_COMMAND;
	delete process.env.OMP_FEAT_FLOW_AUTO_CLEAR;

	const sentTexts: string[] = [];
	let onReconcileTimerScheduled: (() => void) | null = null;
	let failNextSend: string | null = null;
	const sendFailureSeen = Promise.withResolvers<void>();
	const scheduledTimers: Array<{ id: number; ms: number; fn: () => void }> = [];
	let nextTimerId = 1;
	const flushTimers = async (maxMs?: number) => {
		const due = scheduledTimers.filter(t => maxMs === undefined || t.ms <= maxMs);
		for (const item of due) {
			const idx = scheduledTimers.indexOf(item);
			if (idx >= 0) scheduledTimers.splice(idx, 1);
			item.fn();
		}
		await new Promise<void>(resolve => setImmediate(resolve));
	};

	setOrcaAutoClearExecForTests(async (cmd, args, opts) => {
		if (cmd === "git") {
			const out = execFileSync("git", [...args], { encoding: "utf8", env: opts.env });
			return { code: 0, stdout: out, stderr: "" };
		}
		if (args[0] === "agent" && args[1] === "show") {
			return {
				code: 0,
				stdout: JSON.stringify({
					ok: true,
					result: { kind: "chat", places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `r::${repo.worktree}` }] },
				}),
				stderr: "",
			};
		}
		if (args[0] === "agent" && args[1] === "send") {
			expect(args.includes("--retry-request")).toBe(false);
			if (failNextSend !== null) {
				const stdout = failNextSend;
				failNextSend = null;
				sendFailureSeen.resolve();
				return { code: 1, stdout, stderr: "" };
			}
			const textIdx = args.indexOf("--text");
			if (textIdx >= 0 && args[textIdx + 1]) sentTexts.push(args[textIdx + 1]!);
			return {
				code: 0,
				stdout: JSON.stringify({
					id: "e2e-env-1",
					ok: true,
					result: { status: "accepted", receipt: { orcaSessionId: "orca-e2e-sid", requestId: "e2e-req-1" } },
				}),
				stderr: "",
			};
		}
		return { code: 1, stdout: "", stderr: "unexpected" };
	});

	try {
		const fake = createFakePi();
		let activeSid = "acp-sess-1";
		let newSessionCalls = 0;
		const makeAcpCtx = (opts: { agentKind?: "main" | "sub"; onWaitForIdle?: () => Promise<void> } = {}) => ({
			cwd: repo.worktree,
			hasUI: true,
			agent: { kind: opts.agentKind ?? ("main" as const), id: "Main", name: "main", depth: 0 },
			models: {
				current: () => ({ provider: "p", id: "m" }),
				list: () => [{ provider: "p", id: "m" }, { provider: "r", id: "reviewer-m" }],
				resolve: (spec?: string) => (spec === "r/reviewer-m" ? { provider: "r", id: "reviewer-m" } : { provider: "p", id: "m" }),
			},
			modelRegistry: { getApiKeyForProvider: async () => "sk-test" },
			getContextUsage: () => ({ tokens: 600_000, contextWindow: 1_000_000, percent: 60 }),
			isIdle: () => true,
			hasPendingMessages: () => false,
			setTimeout: (fn: () => void, ms: number) => {
				const id = nextTimerId++;
				scheduledTimers.push({ id, ms, fn });
				if (ms === 20_000 && onReconcileTimerScheduled) {
					const notify = onReconcileTimerScheduled;
					onReconcileTimerScheduled = null;
					notify();
				}
				return id as unknown as NodeJS.Timeout;
			},
			ui: {
				supportsEditor: false,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				setStatus: () => {},
				setWidget: () => {},
			},
			sessionManager: {
				getSessionId: () => activeSid,
				getArtifactsDir: () => null,
				getSessionFile: () => undefined,
				getBranch: () => [],
			},
			waitForIdle: opts.onWaitForIdle ?? (async () => {}),
			newSession: async () => {
				newSessionCalls += 1;
				activeSid = `acp-sess-${newSessionCalls + 1}`;
				await fake.handlers.get("session_switch")!({ reason: "new" }, makeAcpCtx());
				return { cancelled: false };
			},
		});

		const ctx1 = makeAcpCtx();
		await fake.handlers.get("session_start")!({ type: "session_start" }, ctx1);
		await fake.toolDef.execute("plan-1", {
			boundaries: {
				decided: ["goals", "non-goals", "business-boundary", "error-path", "acceptance"].map(category => ({ category, answer: category })),
				open: [],
			},
			plan: {
				activities: [],
				invariant: "all tests green",
				slices: [{ id: "S01", behavior: "do s1", test: "bun test", dependsOn: [] }],
			},
			proposalScope: "one local file",
			summary: "plan summary",
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
			declaredFiles: ["a.txt"],
			alignmentDoc: {
				tldr: "t", problem: "p", goals: ["g"], nonGoals: ["ng"],
				placement: { summary: "s" }, mechanism: { overview: "m" },
				changeSurface: [{ path: "a.txt", action: "modify", summary: "x" }],
				verification: "bun test",
			},
		});
		await fake.commands.get("feat-flow-approve")!.handler("", ctx1);
		process.env.ORCA_STRUCTURED_SESSION = "1";
		process.env.ORCA_AGENT_SESSION_ID = "orca-e2e-sid";
		process.env.ORCA_CLI_COMMAND = "/mock/orca";

		// Latch contextWrapUp at 60% via tool_result then save checkpoint
		await fake.handlers.get("tool_result")!({ toolCallId: "t1", toolName: "read", isError: false, content: [] }, ctx1);
		await fake.toolDef.execute("cp-1", {
			checkpoint: { reason: "context-wrap-up", activeSliceId: "S01", currentState: "ready to clear" },
		});

		// 1) Subagent must NEVER dispatch even with inherited ORCA_AGENT_SESSION_ID
		await fake.handlers.get("agent_end")!({ willContinue: false, awaitingAsyncWork: false, messages: [{ role: "assistant", stopReason: "stop" }] }, makeAcpCtx({ agentKind: "sub" }));
		await flushTimers();
		expect(sentTexts).toHaveLength(0);

		// 2) Aborted turn must NOT auto-dispatch, and emits ACP-visible manual notice
		const beforeAbortMsgs = fake.sentMessages.length;
		await fake.handlers.get("agent_end")!({ willContinue: false, awaitingAsyncWork: false, messages: [{ role: "assistant", stopReason: "aborted" }] }, ctx1);
		await flushTimers();
		expect(sentTexts).toHaveLength(0);
		expect(fake.sentMessages.slice(beforeAbortMsgs).some(e => String(e.msg.content).includes("aborted"))).toBe(true);

		// 3) Normal stop turn auto-dispatches `/feat-flow-clear --auto acp-sess-1:<rev>`
		const reconcileScheduled = Promise.withResolvers<void>();
		onReconcileTimerScheduled = reconcileScheduled.resolve;
		await fake.handlers.get("agent_end")!({ willContinue: false, awaitingAsyncWork: false, messages: [{ role: "assistant", stopReason: "stop" }] }, ctx1);
		await flushTimers(200);
		await reconcileScheduled.promise;
		expect(sentTexts).toHaveLength(1);
		expect(readAutoClearState(repo.commonDir, repo.runId).pendingRequestId).toBe("e2e-req-1");
		const dispatched = sentTexts[0]!;
		expect(dispatched).toMatch(/^\/feat-flow-clear --auto acp-sess-1:\d+$/);
		const autoArgs = dispatched.slice("/feat-flow-clear ".length);

		// 4) 20s reconciliation timer fires if queued auto-clear never executed -> clears pendingToken & posts cautious fallback notice
		const beforeTimeoutMsgs = fake.sentMessages.length;
		await flushTimers(20_000);
		// Drain the per-run auto-clear state lock with a non-matching token so the fire-and-forget markAutoClearCompleted has flushed.
		await markAutoClearCompleted(repo.commonDir, repo.runId, "__drain-lock__");
		expect(readAutoClearState(repo.commonDir, repo.runId).pendingToken).toBeNull();
		expect(fake.sentMessages.slice(beforeTimeoutMsgs).some(e => String(e.msg.content).includes("尚未确认生效"))).toBe(true);

		// 5) Happy-path `/feat-flow-clear --auto <sid>:<rev>`: executes newSession(), clears pending state, dispatches ACP resume, and replay no-ops!
		const clearCmd = fake.commands.get("feat-flow-clear")!;
		const beforeResumeUserMsgs = fake.sentUserMessages.length;
		await clearCmd.handler(autoArgs, ctx1);
		expect(newSessionCalls).toBe(1);
		expect(readAutoClearState(repo.commonDir, repo.runId).pendingToken).toBeNull();
		expect(fake.sentUserMessages.length).toBeGreaterThan(beforeResumeUserMsgs);
		// Replaying the same auto command on the new session MUST silently no-op
		await clearCmd.handler(autoArgs, makeAcpCtx());
		expect(newSessionCalls).toBe(1);

		// 5b) newSession() rejection cleans up inFlightCommand/clearCommandActive cleanly so subsequent clear still works
		const ctxErr = makeAcpCtx();
		await fake.handlers.get("tool_result")!({ toolCallId: "t-err", toolName: "read", isError: false, content: [] }, ctxErr);
		const cpErrRes = await fake.toolDef.execute("cp-err", {
			checkpoint: { reason: "context-wrap-up", activeSliceId: "S01", currentState: "ready before failing newSession" },
		});
		const errRev = Number(/r(\d+)/.exec(JSON.stringify(cpErrRes))![1]);
		const failingCtx = {
			...makeAcpCtx(),
			newSession: async () => { throw new Error("host newSession boom"); },
		};
		await clearCmd.handler(`--auto ${buildAutoClearToken(activeSid, errRev)}`, failingCtx);
		expect(newSessionCalls).toBe(1);
		// Subsequent manual clear succeeds cleanly (inFlightCommand was released)
		await clearCmd.handler("", makeAcpCtx());
		expect(newSessionCalls).toBe(2);
		// Stale auto command from before the manual clear MUST no-op!
		await clearCmd.handler(`--auto ${buildAutoClearToken("acp-sess-2", errRev)}`, makeAcpCtx());
		expect(newSessionCalls).toBe(2);

		// 5c) A rejected `orca agent send` clears pending state and surfaces the sanitized Orca error code in the ACP fallback notice
		const ctxFail = makeAcpCtx();
		await fake.handlers.get("tool_result")!({ toolCallId: "t-fail", toolName: "read", isError: false, content: [] }, ctxFail);
		await fake.toolDef.execute("cp-fail", {
			checkpoint: { reason: "context-wrap-up", activeSliceId: "S01", currentState: "ready before rejected send" },
		});
		failNextSend = JSON.stringify({ id: "env-e2e-fail", ok: false, error: { code: "retry_not_replayable", message: "no receipt to replay" } });
		const beforeFailMsgs = fake.sentMessages.length;
		await fake.handlers.get("agent_end")!({ willContinue: false, awaitingAsyncWork: false, messages: [{ role: "assistant", stopReason: "stop" }] }, ctxFail);
		await flushTimers(200);
		await sendFailureSeen.promise;
		await new Promise<void>(resolve => setImmediate(resolve));
		// Drain the per-run auto-clear state lock so the fire-and-forget markAutoClearCompleted has flushed.
		await markAutoClearCompleted(repo.commonDir, repo.runId, "__drain-lock__");
		expect(readAutoClearState(repo.commonDir, repo.runId).pendingToken).toBeNull();
		expect(fake.sentMessages.slice(beforeFailMsgs).some(e => String(e.msg.content).includes("自动清空上下文失败（send-failed: retry_not_replayable）"))).toBe(true);
 	expect(newSessionCalls).toBe(2);
 
 	// 6) TOCTOU drift during waitForIdle(): revision advances before newSession() -> MUST no-op!
		const ctx2 = makeAcpCtx();
		await fake.handlers.get("tool_result")!({ toolCallId: "t2", toolName: "read", isError: false, content: [] }, ctx2);
		const cpRes = await fake.toolDef.execute("cp-2", {
			checkpoint: { reason: "context-wrap-up", activeSliceId: "S01", currentState: "ready to clear 2" },
		});
		const revMatch = /r(\d+)/.exec(JSON.stringify(cpRes));
		const currentRev = Number(revMatch![1]);
		const toctouCtx = makeAcpCtx({
			onWaitForIdle: async () => {
				await fake.toolDef.execute("cp-drift", {
					checkpoint: { reason: "manual", activeSliceId: "S01", currentState: "drifted during waitForIdle" },
				});
			},
		});
		await clearCmd.handler(`--auto ${buildAutoClearToken(activeSid, currentRev)}`, toctouCtx);
		expect(newSessionCalls).toBe(2);

		// 7) Restart reconciliation: stale pendingToken matching active checkpoint clears pendingToken & posts manual notice
		const staleRev = currentRev + 1;
		await writeAutoClearState(repo.commonDir, repo.runId, {
			consecutiveWithoutProgress: 1,
			consecutiveAlignmentAutoClears: 0,
			lastProgressKey: "k",
			pendingToken: buildAutoClearToken(activeSid, staleRev),
			pendingRequestId: "req-stale",
			pendingSentAt: "2026-12-24T00:00:00Z",
			lastDispatchedToken: buildAutoClearToken(activeSid, staleRev),
		});
		const beforeRestartMsgs = fake.sentMessages.length;
		await fake.handlers.get("session_start")!({ type: "session_start" }, makeAcpCtx());
		expect(readAutoClearState(repo.commonDir, repo.runId).pendingToken).toBeNull();
		expect(fake.sentMessages.slice(beforeRestartMsgs).some(e => String(e.msg.content).includes("未生效"))).toBe(true);
		await markAutoClearCompleted(repo.commonDir, repo.runId);
		await fake.handlers.get("session_shutdown")!({ type: "session_shutdown" }, makeAcpCtx());
	} finally {
		if (prevStruct === undefined) delete process.env.ORCA_STRUCTURED_SESSION; else process.env.ORCA_STRUCTURED_SESSION = prevStruct;
		if (prevOrcaSid === undefined) delete process.env.ORCA_AGENT_SESSION_ID; else process.env.ORCA_AGENT_SESSION_ID = prevOrcaSid;
		if (prevOrcaBin === undefined) delete process.env.ORCA_CLI_COMMAND; else process.env.ORCA_CLI_COMMAND = prevOrcaBin;
		if (prevAutoClear === undefined) delete process.env.OMP_FEAT_FLOW_AUTO_CLEAR; else process.env.OMP_FEAT_FLOW_AUTO_CLEAR = prevAutoClear;
	}
});

test("dispatchOrcaAutoClear releases latch on definite non-delivery and preserves latch on timeout or corrupted JSON", async () => {
	const dir = await mkdtemp(join(tmpdir(), "omp-ff-ac-latch-"));
	try {
		const commonDir = join(dir, ".git");
		const worktree = join(dir, "wt");
		await mkdir(join(commonDir, "omp-feat-flow", "runs", "r-latch"), { recursive: true });
		await mkdir(worktree, { recursive: true });
		const view = {
			runId: "r-latch",
			commonDir,
			worktree,
			revision: 7,
			phase: "implement",
			readiness: "ready",
			plan: { slices: [] },
			proofs: [],
			verifiedChecks: [],
			deviations: [],
			handoff: { gitHead: "abc123" },
		} as unknown as RunView;

		const makeExec = (sendResult: AutoClearCommandExecResult): AutoClearExec => async (cmd, args) => {
			if (cmd === "git") return { code: 0, stdout: "", stderr: "" };
			if (args[0] === "agent" && args[1] === "show") {
				return {
					code: 0,
					stdout: JSON.stringify({
						ok: true,
						result: {
							kind: "chat",
							places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `repo-1::${worktree}` }],
						},
					}),
					stderr: "",
				};
			}
			return sendResult;
		};

		// 1) Definite non-delivery (effectsApplied: false) -> restores lastDispatchedToken so same revision can retry
		const resDefinite = await dispatchOrcaAutoClear({
			view,
			sessionId: "sid-1",
			orcaSessionId: "orca-1",
			exec: makeExec({
				code: 1,
				stdout: JSON.stringify({ ok: false, error: { code: "session_not_found", effectsApplied: false } }),
				stderr: "",
			}),
		});
		expect(resDefinite.ok).toBe(false);
		expect(readAutoClearState(commonDir, "r-latch").lastDispatchedToken).toBeNull();
		expect(readAutoClearState(commonDir, "r-latch").pendingToken).toBeNull();

		// 2) Timeout -> preserves lastDispatchedToken to prevent duplicate delivery
		const resTimeout = await dispatchOrcaAutoClear({
			view,
			sessionId: "sid-1",
			orcaSessionId: "orca-1",
			exec: makeExec({
				code: 1,
				stdout: JSON.stringify({ ok: false, error: { code: "session_not_found", effectsApplied: false } }),
				stderr: "timed out",
				timedOut: true,
				signal: "SIGTERM",
			}),
		});
		expect(resTimeout.ok).toBe(false);
		expect(readAutoClearState(commonDir, "r-latch").lastDispatchedToken).toBe("sid-1:7");

		// 3) Corrupted JSON on a new revision with new progress -> preserves lastDispatchedToken
		const view2 = { ...view, revision: 8, handoff: { gitHead: "def456" } } as unknown as RunView;
		const resCorrupt = await dispatchOrcaAutoClear({
			view: view2,
			sessionId: "sid-1",
			orcaSessionId: "orca-1",
			exec: makeExec({ code: 1, stdout: "{not-json", stderr: "boom" }),
		});
		expect(resCorrupt.ok).toBe(false);
		expect(readAutoClearState(commonDir, "r-latch").lastDispatchedToken).toBe("sid-1:8");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("alignment progress fingerprint uses on-disk checkpoint snapshot dirs only, fails closed on non-ENOENT, and enforces alignment cap + human reset", async () => {
	const { root, commonDir, runId } = await makeTempGitWorktree();
	const checkpointsDir = join(commonDir, "omp-feat-flow", "runs", runId, "materials", "checkpoints");
	const alignView = makeView(commonDir, root, runId, { phase: "alignment", pendingGate: null });
	const implView = makeView(commonDir, root, runId, { phase: "implementation", pendingGate: null });

	// 1) Missing checkpoints dir (ENOENT) -> valid key; fake 64-hex inside currentState text does NOT change key.
	const kAlign0 = await computeAutoClearProgressKey(alignView);
	expect(kAlign0).not.toBeNull();
	const fakeDigest = "a".repeat(64);
	const alignFakeText = makeView(commonDir, root, runId, {
		phase: "alignment",
		handoff: { ...alignView.handoff!, currentState: `materials/checkpoints/${fakeDigest}/local/fake.md` },
	});
	expect(await computeAutoClearProgressKey(alignFakeText)).toBe(kAlign0);

	// 2) Creating a real on-disk 64-hex snapshot directory changes alignment key, NOT implementation key.
	const kImplBefore = await computeAutoClearProgressKey(implView);
	await mkdir(join(checkpointsDir, "b".repeat(64)), { recursive: true });
	const kAlign1 = await computeAutoClearProgressKey(alignView);
	expect(kAlign1).not.toBeNull();
	expect(kAlign1).not.toBe(kAlign0);
	expect(await computeAutoClearProgressKey(implView)).toBe(kImplBefore);

	// 3) Definite transport failure does NOT burn alignment or no-progress budgets.
	const failExec: AutoClearExec = async (_cmd, args) => {
		if (args[0] === "agent" && args[1] === "show") {
			return {
				code: 0,
				stdout: JSON.stringify({ ok: true, result: { kind: "chat", places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `r1::${root}` }] } }),
				stderr: "",
			};
		}
		if (args[0] === "agent" && args[1] === "send") {
			return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "session_not_found", effectsApplied: false } }), stderr: "" };
		}
		return { code: 0, stdout: "", stderr: "" };
	};
	const failed = await dispatchOrcaAutoClear({ view: alignView, sessionId: "s-align", orcaSessionId: "orca-a", exec: failExec });
	expect(failed.ok).toBe(false);
	expect(readAutoClearState(commonDir, runId)).toMatchObject({
		consecutiveWithoutProgress: 0,
		consecutiveAlignmentAutoClears: 0,
		lastProgressKey: null,
		lastDispatchedToken: null,
	});

	// 4) Hard alignment cap (MAX_CONSECUTIVE_ALIGNMENT_AUTO_CLEARS = 5) stops 6th clear even when on-disk snapshot changes every time.
	const okExec: AutoClearExec = async (_cmd, args) => {
		if (args[0] === "agent" && args[1] === "show") {
			return {
				code: 0,
				stdout: JSON.stringify({ ok: true, result: { kind: "chat", places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `r1::${root}` }] } }),
				stderr: "",
			};
		}
		if (args[0] === "agent" && args[1] === "send") {
			return {
				code: 0,
				stdout: JSON.stringify({ ok: true, result: { status: "accepted", receipt: { requestId: "req-a", orcaSessionId: "orca-a" } } }),
				stderr: "",
			};
		}
		return { code: 0, stdout: "", stderr: "" };
	};
	for (let i = 1; i <= MAX_CONSECUTIVE_ALIGNMENT_AUTO_CLEARS; i += 1) {
		await mkdir(join(checkpointsDir, i.toString(16).padStart(64, "0")), { recursive: true });
		const res = await dispatchOrcaAutoClear({
			view: makeView(commonDir, root, runId, { phase: "alignment", revision: 100 + i }),
			sessionId: "s-align",
			orcaSessionId: "orca-a",
			exec: okExec,
		});
		expect(res.ok).toBe(true);
	}
	await mkdir(join(checkpointsDir, "f".repeat(64)), { recursive: true });
	const capped = await dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { phase: "alignment", revision: 200 }),
		sessionId: "s-align",
		orcaSessionId: "orca-a",
		exec: okExec,
	});
	expect(capped).toMatchObject({ ok: false, reason: "loop-cap" });

	// 5) Genuine human input resets both counters (preserving lastDispatchedToken) so next alignment auto-clear succeeds.
	await resetAutoClearOnHumanInput(commonDir, runId);
	expect(readAutoClearState(commonDir, runId)).toMatchObject({
		consecutiveWithoutProgress: 0,
		consecutiveAlignmentAutoClears: 0,
		lastDispatchedToken: `s-align:${100 + MAX_CONSECUTIVE_ALIGNMENT_AUTO_CLEARS}`,
	});
	const afterHuman = await dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { phase: "alignment", revision: 201 }),
		sessionId: "s-align",
		orcaSessionId: "orca-a",
		exec: okExec,
	});
	expect(afterHuman.ok).toBe(true);

	// 6) Non-ENOENT error (ENOTDIR: checkpoints path is a file) returns null (fingerprint-unavailable).
	await rm(checkpointsDir, { recursive: true, force: true });
	await writeFile(checkpointsDir, "not-a-dir", "utf8");
	expect(await computeAutoClearProgressKey(alignView)).toBeNull();
});

test("extractHumanPromptResidual distinguishes synthetic batches, mixed human batches, and command prompts", () => {
	const marker = "请优先基于最新 feat-flow-recovery 交接摘要";
	const synthetics: SyntheticUserMessageRecord[] = [
		{ text: "synthetic wake A", at: 1000 },
		{ text: "synthetic wake B", at: 1000 },
	];
	// Synthetic-only queued batch -> empty residual and both consumed.
	expect(extractHumanPromptResidual("synthetic wake A\n\nsynthetic wake B", synthetics, marker, 1500)).toBe("");
	expect(synthetics).toHaveLength(0);

	// Mixed synthetic + genuine human message -> returns only the human part.
	synthetics.push({ text: "synthetic wake C", at: 2000 });
	expect(extractHumanPromptResidual("synthetic wake C\n\n请继续查一下 Notion 源码", synthetics, marker, 2500)).toBe("请继续查一下 Notion 源码");
	expect(synthetics).toHaveLength(0);

	// Clear-resume marker, command failure, and slash commands are never counted as human conversational prompts.
	expect(extractHumanPromptResidual(`上下文已清空。${marker}继续未完成任务`, synthetics, marker, 3000)).toBe("");
	expect(extractHumanPromptResidual("[feat-flow command output] /feat-flow-status", synthetics, marker, 3000)).toBe("");
	expect(extractHumanPromptResidual("/feat-flow-status", synthetics, marker, 3000)).toBe("");
});

test("ACP /feat-flow-clear --auto in alignment auto-continues when remainingInSlice is set and stays silent when waiting on human", async () => {
	const prevEnv = {
		ORCA_STRUCTURED_SESSION: process.env.ORCA_STRUCTURED_SESSION,
		ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID,
		OMP_FEAT_FLOW_WORKSPACE_HOST: process.env.OMP_FEAT_FLOW_WORKSPACE_HOST,
	};
	process.env.OMP_FEAT_FLOW_WORKSPACE_HOST = "git";
	try {
		const runCase = async (remainingInSlice: string | null) => {
			delete process.env.ORCA_STRUCTURED_SESSION;
			delete process.env.ORCA_AGENT_SESSION_ID;
			const fixture = await gitFixture(); fixtures.push(fixture);
			const repo = await prepare({
				repo: fixture.source, remote: "origin", startRef: "main", prBase: "main",
				runId: remainingInSlice ? "align-auto-cont" : "align-auto-wait",
				branch: remainingInSlice ? "feat/align-auto-cont" : "feat/align-auto-wait",
				worktree: join(fixture.root, remainingInSlice ? "wt-cont" : "wt-wait"),
			});
			await saveProject(repo.commonDir, { schemaVersion: 2, git: { prBase: "main" }, linear: null }, 0);
			await provisionRun({ repo, runId: repo.runId, buildId: "test-build" });
			const statePath = join(repo.commonDir, "omp-feat-flow", "runs", repo.runId, "state.json");

			let currentSid = "s-old";
			const fake = createFakePi();
			const makeCtx = () => ({
				cwd: repo.worktree,
				hasUI: true,
				isIdle: () => true,
				hasPendingMessages: () => false,
				sessionManager: {
					getSessionId: () => currentSid,
					getBranch: () => [],
					getArtifactsDir: () => null,
					getSessionFile: () => undefined,
				},
				ui: {
					supportsEditor: false,
					notify: () => {},
					confirm: async () => true,
					select: async () => undefined,
					input: async () => undefined,
					setWidget: () => {},
					setStatus: () => {},
				},
				models: { list: () => [], current: () => undefined, resolve: () => undefined },
				modelRegistry: undefined,
				getContextUsage: () => ({ percent: 56, contextWindow: 100000, tokens: 56000 }),
				waitForIdle: async () => {},
				newSession: async () => {
					currentSid = "s-new";
					await fake.handlers.get("session_switch")!({ reason: "new" }, makeCtx());
					return { cancelled: false };
				},
			});
			const ctx = makeCtx();
			await fake.handlers.get("session_start")!({ type: "session_start" }, ctx);
			// Propose Gate 1 plan (leaves run in alignment + pendingGate: plan-approval + paired gateToken: plan-approval)
			await fake.toolDef.execute("plan-align", {
				boundaries: {
					decided: ["goals", "non-goals", "business-boundary", "error-path", "acceptance"].map(category => ({ category, answer: category })),
					open: [],
				},
				plan: {
					activities: [],
					invariant: "all tests green",
					slices: [{ id: "S01", behavior: "do s1", test: "bun test", dependsOn: [] }],
				},
				proposalScope: "one local file",
				summary: "plan summary",
				signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
				declaredFiles: ["a.txt"],
				alignmentDoc: {
					tldr: "t", problem: "p", goals: ["g"], nonGoals: ["ng"],
					placement: { summary: "s" }, mechanism: { overview: "m" },
					changeSurface: [{ path: "a.txt", action: "modify", summary: "x" }],
					verification: "bun test",
				},
			});
			process.env.ORCA_STRUCTURED_SESSION = "1";
			process.env.ORCA_AGENT_SESSION_ID = "orca-align-e2e";
			// Latch contextWrapUp at 56% via tool_result and save checkpoint
			await fake.handlers.get("tool_result")!({ toolCallId: "t-align", toolName: "read", isError: false, content: [] }, ctx);
			await fake.toolDef.execute("cp-align", {
				checkpoint: {
					reason: "context-wrap-up",
					activeSliceId: null,
					currentState: "researching Notion source",
					...(remainingInSlice !== null ? { remainingInSlice } : {}),
				},
			});
			const rev = JSON.parse(await Bun.file(statePath).text()).revision;
			const token = buildAutoClearToken("s-old", rev);
			await fake.commands.get("feat-flow-clear")!.handler(`--auto ${token}`, ctx);
			await fake.handlers.get("session_shutdown")!({ type: "session_shutdown" }, makeCtx());
			return { sentUserMessages: fake.sentUserMessages, finalState: JSON.parse(await Bun.file(statePath).text()) };
		};

		// Case 1: alignment + plan-approval + non-empty remainingInSlice -> clears lock AND dispatches resume prompt.
		const cont = await runCase("continue inspecting Notion source");
		expect(cont.finalState.contextWrapUp).toBeNull();
		expect(cont.finalState.pendingGate?.kind).toBe("plan-approval");
		expect(cont.sentUserMessages).toHaveLength(1);
		expect(cont.sentUserMessages[0]!.content).toContain("不得进入实施或自动批准");

		// Case 2: alignment + plan-approval + null remainingInSlice -> clears lock WITHOUT triggering a spurious AI turn.
		const wait = await runCase(null);
		expect(wait.finalState.contextWrapUp).toBeNull();
		expect(wait.finalState.pendingGate?.kind).toBe("plan-approval");
		expect(wait.sentUserMessages).toHaveLength(0);
	} finally {
		if (prevEnv.ORCA_STRUCTURED_SESSION === undefined) delete process.env.ORCA_STRUCTURED_SESSION;
		else process.env.ORCA_STRUCTURED_SESSION = prevEnv.ORCA_STRUCTURED_SESSION;
		if (prevEnv.ORCA_AGENT_SESSION_ID === undefined) delete process.env.ORCA_AGENT_SESSION_ID;
		else process.env.ORCA_AGENT_SESSION_ID = prevEnv.ORCA_AGENT_SESSION_ID;
		if (prevEnv.OMP_FEAT_FLOW_WORKSPACE_HOST === undefined) delete process.env.OMP_FEAT_FLOW_WORKSPACE_HOST;
		else process.env.OMP_FEAT_FLOW_WORKSPACE_HOST = prevEnv.OMP_FEAT_FLOW_WORKSPACE_HOST;
	}
});

test("dispatchOrcaAutoClear commits counters only after Orca accepts and rolls the reservation back on pre-send cancellation", async () => {
	const { root, commonDir, runId } = await makeTempGitWorktree();
	const alignView = makeView(commonDir, root, runId, { phase: "alignment", pendingGate: null, prototype: null });
	const seeded: OrcaAutoClearState = {
		consecutiveWithoutProgress: 1,
		consecutiveAlignmentAutoClears: 2,
		lastProgressKey: "k-prev",
		pendingToken: null,
		pendingRequestId: null,
		pendingSentAt: null,
		lastDispatchedToken: "sess-old:7",
	};
	const showOk = {
		code: 0,
		stdout: JSON.stringify({ ok: true, result: { kind: "chat", places: [{ kind: "chat", hostId: "local", agent: "omp", worktreeId: `r::${root}` }] } }),
		stderr: "",
	};
	const deferredExec = (gate: Promise<void>, onSend?: () => void): AutoClearExec => async (cmd, args, opts) => {
		if (cmd === "git") {
			const out = execFileSync("git", [...args], { encoding: "utf8", env: opts.env });
			return { code: 0, stdout: out, stderr: "" };
		}
		if (args[0] === "agent" && args[1] === "show") return showOk;
		if (args[0] === "agent" && args[1] === "send") {
			onSend?.();
			await gate;
			return { code: 0, stdout: JSON.stringify({ ok: true, result: { status: "accepted", receipt: { requestId: "req-1", orcaSessionId: "orca-1" } } }), stderr: "" };
		}
		return { code: 0, stdout: "", stderr: "" };
	};

	// Pre-send cancellation: reservation rolled back to the exact prior state (previous token restored, no budget burned).
	await writeAutoClearState(commonDir, runId, seeded);
	const sendGate = Promise.withResolvers<void>();
	let stillCurrent = true;
	let sendCalls = 0;
	const preSendCancel = dispatchOrcaAutoClear({
		view: makeView(commonDir, root, runId, { phase: "alignment", pendingGate: null, prototype: null, revision: 300 }),
		sessionId: "sess-300",
		orcaSessionId: "orca-1",
		exec: deferredExec(sendGate.promise, () => { sendCalls += 1; }),
		isStillCurrent: () => stillCurrent,
	});
	stillCurrent = false;
	const preSendRes = await preSendCancel;
	sendGate.resolve();
	expect(preSendRes).toMatchObject({ ok: false, reason: "cancelled" });
	expect(sendCalls).toBe(0);
	expect(readAutoClearState(commonDir, runId)).toEqual(seeded);

	// Accepted send: counters commit from the live state, and a cancellation that lands mid-flight clears only the pending reservation.
	await writeAutoClearState(commonDir, runId, seeded);
	const flightGate = Promise.withResolvers<void>();
	const sendEntered = Promise.withResolvers<void>();
	stillCurrent = true;
	sendCalls = 0;
	const inFlight = dispatchOrcaAutoClear({
		view: alignView,
		sessionId: "sess-1",
		orcaSessionId: "orca-1",
		exec: deferredExec(flightGate.promise, () => { sendCalls += 1; sendEntered.resolve(); }),
		isStillCurrent: () => stillCurrent,
	});
	await sendEntered.promise;
	stillCurrent = false;
	flightGate.resolve();
	const inFlightRes = await inFlight;
	expect(sendCalls).toBe(1);
	expect(inFlightRes).toMatchObject({ ok: false, reason: "cancelled" });
	expect(readAutoClearState(commonDir, runId)).toEqual({
		consecutiveWithoutProgress: 0,
		consecutiveAlignmentAutoClears: 3,
		lastProgressKey: await computeAutoClearProgressKey(alignView),
		pendingToken: null,
		pendingRequestId: null,
		pendingSentAt: null,
		lastDispatchedToken: "sess-1:42",
	});
});
