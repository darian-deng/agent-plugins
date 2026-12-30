import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { RunView } from "../../src/run";
import { buildParentContextBrief, buildPostDeliveryWakePrompt, buildRecoveryBrief, buildStagePrompt, buildStageWidget, computeRecoveryFingerprint } from "../../src/steering";
import { displayWidth } from "../../src/tech-design";
import { sha256Hex } from "../../src/config";

function baseView(overrides: Partial<RunView> = {}): RunView {
	return {
		schemaVersion: 2,
		runId: "desk-805",
		repoIdentity: "/repos/app/.git",
		commonDir: "/repos/app/.git",
		worktree: "/repos/app-wt/desk-805",
		branch: "feat/desk-805",
		git: { remote: "origin", prBase: "staging", privateStartRef: "refs/omp-feat-flow/start/desk-805", worktreeGitDir: "/repos/app/.git/worktrees/desk-805" },
		startSha: "a".repeat(40),
		currentIntegrationSha: "a".repeat(40),
		loadedBuildId: "b1",
		methodDigest: "m".repeat(64),
		ownerEpoch: 1,
		owner: { processInstanceId: "p1", sessionId: "s1", contextEpoch: 0, epoch: 1 },
		ownerStatus: "self",
		revision: 3,
		phase: "implementation",
		issue: "DESK-805",
		issueId: "uuid-805",
		workspace: null,
		initialTask: null,
		currentTask: "s2",
		knowledgeCandidate: null,
		candidateRevision: 1,
		candidate: null,
		approvedScope: {
			digest: "c".repeat(64),
			revision: 1,
			scope: "src/sync/*",
			contentPath: "/tmp/c.json",
			configDigest: "d".repeat(64),
			inputRevision: 1,
		},
		project: null,
		operations: [],
		lastIntentDigest: null,
		consumedIntents: [],
		consumedRequestIds: [],
		deliveryGateEpoch: 0,
		knowledgeGateEpoch: 0,
		coldReadProof: null,
		autoDeliverGrant: null,
		deliveryReceipt: null,
		lastVerifiedCheckHead: null,
		syncContext: null,
		syncConflict: null,
		lastRecoveryNotice: null,
		outbox: null,
		grilling: {
			decided: [
				{ category: "goals", answer: "Offline sync queue" },
				{ category: "non-goals", answer: "No server schema rewrite" },
			],
			open: [],
		},
		boundaryRevisions: [],
		plan: {
			activities: [],
			slices: [
				{ id: "s1", behavior: "Queue store", test: "queue.test.ts", dependsOn: [], status: "done", commitSha: "1111111" },
				{ id: "s2", behavior: "Retry backoff", test: "retry.test.ts", dependsOn: ["s1"], status: "in_progress" },
			],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
		profile: {
			tier: "medium",
			tierSource: "derived",
			signals: { expectedFiles: 4, distinctModules: 2, riskFlags: ["untrusted-input"], externalEffects: false, estimatedSlices: 2 },
			reviews: {
				security: { enabled: true, triggers: ["untrusted-input"], reason: "untrusted-input", overridden: false },
				performance: { enabled: false, triggers: [], reason: "none", overridden: false },
			},
			autoDeliver: false,
			declaredFiles: ["src/sync/queue.ts", "src/sync/retry.ts"],
		},
		alignmentDocPath: null,
		techDesignHtmlPath: "/tmp/tech-design.html",
		gateToken: null,
		pendingGate: null,
		midCheckpointAfterSliceId: null,
		midCheckpointCompleted: false,
		pendingAmendment: null,
		contextWrapUp: null,
		handoff: {
			updatedAtRevision: 2,
			reason: "between-slices",
			activeSliceId: "s2",
			currentState: "Starting retry backoff",
			remainingInSlice: null,
			discoveries: ["Use exponential jitter capped at 30s"],
			pendingQuestions: [],
			lastVerification: "queue.test.ts pass",
			gitHead: "1111111",
			gitDirty: false,
		},
		proofs: [],
		historyProofs: [],
		deliveredAt: null,
		readiness: "ready",
		waitingReason: null,
		scopePolicyDigest: "d".repeat(64),
		configDigest: "d".repeat(64),
		inputRevision: 1,
		...overrides,
	};
}

test("recovery uses digest-verified canonical navigation and never promotes a sidecar to approval", () => {
	const root = mkdtempSync(join(tmpdir(), "steering-canonical-"));
	try {
		const sidecar = join(root, "sidecar.json"), canonical = join(root, "candidate.json");
		writeFileSync(sidecar, JSON.stringify({ doc: { tldr: "UNTRUSTED SIDECAR" } }));
		const body = JSON.stringify({
			scope: "safe scope", configDigest: "d".repeat(64), inputRevision: 1,
			content: JSON.stringify({ alignmentDoc: {
				tldr: "Canonical navigation", problem: "problem", goals: ["goal"], nonGoals: ["non-goal"],
				placement: { summary: "placement" }, mechanism: { overview: "mechanism" },
				changeSurface: [{ path: "src/a.ts", action: "modify", summary: "change" }], verification: "verify",
			} }),
		}) + "\n";
		writeFileSync(canonical, body);
		const candidate = { digest: sha256Hex(body), contentPath: canonical, scope: "safe scope", configDigest: "d".repeat(64), inputRevision: 1, revision: 1 };
		const pending = baseView({ phase: "alignment", approvedScope: null, candidate, alignmentDocPath: sidecar });
		const snapshot = { head: "a".repeat(40), logOneline: [], dirtyFiles: [] };
		const brief = buildRecoveryBrief(pending, snapshot, null);
		expect(brief).toContain("Candidate (NOT approved) Architecture Navigation");
		expect(brief).toContain("Canonical navigation");
		expect(brief).toContain(canonical);
		expect(brief).toContain("MUST read the complete canonical material and all listed original sources");
		expect(brief).not.toContain("UNTRUSTED SIDECAR");
		expect(brief).not.toContain("Approved Architecture");
		expect(buildRecoveryBrief(baseView({ candidate, approvedScope: candidate, alignmentDocPath: sidecar }), snapshot, null)).toContain("Approved Architecture Navigation");
		writeFileSync(canonical, body.replace("Canonical navigation", "TAMPERED"));
		const tampered = buildRecoveryBrief(pending, snapshot, null);
		expect(tampered).not.toContain("TAMPERED");
		expect(tampered).toContain("verification failed");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("clear guidance preserves TUI auto-resume, requires Chat continuation and escapes unproven legacy checkpoints", () => {
	const view = baseView({
		contextWrapUp: { mode: "wrap_up", atPct: 60, thresholdPct: 55, latchedAtRevision: 3, checkpointed: true, sourceSessionId: "s1" },
	});
	for (const text of [
		buildStageWidget(view, undefined, { autoResumeSupported: true }).lines[1],
		buildStagePrompt(view, undefined, null, { autoResumeSupported: true }),
	]) {
		expect(text).toContain("请 /clear 后自动接续和执行");
		expect(text).not.toContain("当前聊天宿主不能自动");
	}
	for (const text of [
		buildStageWidget(view, undefined).lines[1],
		buildStagePrompt(view, undefined, null),
	]) {
		expect(text).toContain("请执行 /feat-flow-clear 自动接续和执行");
		expect(text).not.toContain("请 /clear");
		expect(text).not.toContain("发送“继续”");
	}
	const uncheckpointed = baseView({
		contextWrapUp: { mode: "wrap_up", atPct: 60, thresholdPct: 55, latchedAtRevision: 3, checkpointed: false, sourceSessionId: "s1" },
	});
	expect(buildStageWidget(uncheckpointed, undefined).lines[1]).toContain("先勿 /feat-flow-clear");
	expect(buildStageWidget(uncheckpointed, undefined, { autoResumeSupported: true }).lines[1]).toContain("先勿 /clear");
	view.contextWrapUp = { mode: "wrap_up", atPct: 60, thresholdPct: 55, latchedAtRevision: 3, checkpointed: true };
	for (const text of [
		buildStageWidget(view, undefined).lines[1],
		buildStagePrompt(view, undefined, null),
	]) {
		expect(text).toContain("退出/停止持有 owner 的 Chat");
		expect(text).toContain(`${view.worktree} 终端运行 omp 并 /clear`);
		expect(text).toContain("不要在 Orca Chat 反复 /clear");
	}
});

test("recovery explicitly surfaces incomplete checkpoint artifacts without dropping checkpoint text", () => {
	const view = baseView();
	view.handoff!.artifactWarnings = ["UNSAVED local artifact notes.md: source file missing"];
	const brief = buildRecoveryBrief(view, { head: "a".repeat(40), logOneline: [], dirtyFiles: [] }, null);
	expect(brief).toContain("Starting retry backoff");
	expect(brief).toContain("1 artifact reference(s) UNSAVED");
	expect(brief).toContain("Recover required materials before continuing");
	expect(brief).toContain("notes.md: source file missing");
});

test("alignment recovery and stage prompts use the revised requirement, never an implementation slice as the goal", () => {
	const revised = baseView({
		phase: "alignment",
		approvedScope: null,
		initialTask: "Only implement the old CLI",
		currentTask: "Explore the whole workbench and UI",
	});
	const snapshot = { head: "1".repeat(40), logOneline: [], dirtyFiles: [] };
	for (const text of [
		buildRecoveryBrief(revised, snapshot, null),
		buildParentContextBrief(revised),
		buildStagePrompt(revised, undefined, null),
	]) {
		expect(text).toContain("Explore the whole workbench and UI");
		expect(text).not.toContain("Only implement the old CLI");
	}
	const implementation = baseView({
		initialTask: "Deliver the approved workbench",
		currentTask: "s2",
	});
	for (const text of [
		buildRecoveryBrief(implementation, snapshot, null),
		buildParentContextBrief(implementation),
	]) {
		expect(text).toContain("Deliver the approved workbench");
		expect(text).not.toContain("Requirement: s2");
	}
});

test("buildStageWidget renders 2-line above-editor guidance across all stages without duplicate bottom status", () => {
	const implWidget = buildStageWidget(baseView(), { tokens: 34000, contextWindow: 100000, percent: 34 });
	expect(implWidget.lines).toHaveLength(2);
	expect(implWidget.lines[0]).toContain("DESK-805");
	expect(implWidget.lines[0]).toContain("中型");
	expect(implWidget.lines[1]).toContain("当前：");
	expect(implWidget.lines[1]).not.toContain("第 2/2 步");
	expect(displayWidth(implWidget.lines[1])).toBeLessThanOrEqual(78);

	const idWidget = buildStageWidget(baseView({ githubIdentity: { host: "github.com", login: "darian-deng" } }), undefined);
	expect(idWidget.lines[0]).toContain("gh:darian-deng");

	const pushUnknownWidget = buildStageWidget(baseView({
		readiness: "blocked",
		waitingReason: "operation-result-unknown",
		pendingPush: {
			operationId: "push-1",
			remote: "origin",
			branch: "feat/desk-805",
			targetHead: "1".repeat(40),
			expectedRemoteTip: null,
			repository: "acme/app",
		},
	}), undefined);
	expect(pushUnknownWidget.lines[1]).toContain("推送结果未知");
	const partialWidget = buildStageWidget(baseView({
		plan: {
			activities: [],
			slices: [
				{ id: "s1", behavior: "step 1", test: "bun test", dependsOn: [], status: "done", commitSha: "aaa" },
				{
					id: "s2",
					behavior: "精确 Builder 26.18.1＋Updater 6.8.12，保留 NSIS、更新协议及发布边界与验证门禁 🚀",
					test: "bun test",
					dependsOn: ["s1"],
					status: "partial",
					commitSha: null,
				},
			],
			invariant: "one slice at a time",
		},
	}), undefined);
	expect(partialWidget.lines[0]).toContain("[2/2]");
	expect(partialWidget.lines[1]).toContain("待收尾：");
	expect(partialWidget.lines[1]).not.toContain("2/2");
	expect(displayWidth(partialWidget.lines[1])).toBeLessThanOrEqual(78);
	expect("statusText" in implWidget).toBe(false);

	const alignUnbound = buildStageWidget(baseView({
		phase: "alignment", issue: null, profile: null, plan: null, approvedScope: null,
	}), { tokens: 10000, contextWindow: 100000, percent: 10 });
	expect(alignUnbound.lines[0]).not.toContain("未绑单");
	expect(alignUnbound.lines[0]).not.toContain("align");
	expect(alignUnbound.lines[1]).toContain("核对需求目标与边界");

	const gateView = baseView({
		phase: "alignment",
		approvedScope: null,
		gateToken: { id: "g1", kind: "plan-approval", ownerEpoch: 1, contextEpoch: 0, gateRevision: 2, candidateDigest: "c".repeat(64) },
	});
	const gateWidget = buildStageWidget(gateView, undefined);
	expect(gateWidget.lines[1]).toContain("/feat-flow-approve");
	expect(gateWidget.lines[1]).not.toContain("弹出框");

	const knowledgeWidget = buildStageWidget(baseView({
		knowledgeCandidate: { path: "GLOSSARY.md", reason: "fix term", proposed: "# G" },
	}), undefined);
	expect(knowledgeWidget.lines[1]).toContain("/feat-flow-approve 写入并继续");

	const checkpointWidget = buildStageWidget(baseView({
		pendingGate: { kind: "checkpoint-review", candidateDigest: "c".repeat(64), afterSliceId: "s1", summary: null },
	}), undefined);
	expect(checkpointWidget.lines[1]).toContain("/feat-flow-approve 继续开发");

	const amendWidget = buildStageWidget(baseView({
		pendingGate: { kind: "amendment-approval", candidateDigest: "c".repeat(64), afterSliceId: null, summary: null },
	}), undefined);
	expect(amendWidget.lines[1]).toContain("/feat-flow-approve 按新方案继续");

	const deliveryGateWidget = buildStageWidget(baseView({
		pendingGate: { kind: "delivery", candidateDigest: "c".repeat(64), afterSliceId: null, summary: null },
	}), undefined);
	expect(deliveryGateWidget.lines[1]).toContain("/feat-flow-finish");

	const blockedWidget = buildStageWidget(baseView({ readiness: "blocked", waitingReason: "owner-recovery" }), undefined);
	expect(blockedWidget.lines[1]).toContain("需重新接管权限");
	expect(blockedWidget.lines[1]).toContain("/feat-flow-start");

	const syncBlockedWidget = buildStageWidget(baseView({ readiness: "blocked", waitingReason: "operation-result-unknown" }), undefined);
	expect(syncBlockedWidget.lines[1]).toContain("/feat-flow-sync");
	const conflictWidget = buildStageWidget(baseView({
		syncConflict: {
			targetBase: "b".repeat(40),
			preSyncHead: "a".repeat(40),
			attemptToken: "tok-1",
			provenanceVerified: true,
			conflictedFiles: ["pnpm-lock.yaml"],
			detail: "conflict",
			detectedAtRevision: 4,
		},
	}), undefined);
	expect(conflictWidget.lines[1]).toContain("同步冲突待解");
	expect(conflictWidget.lines[1]).toContain("/feat-flow-sync abort");

	expect(gateWidget.lines[1].length).toBeLessThanOrEqual(52);

	const wrapSaving = buildStageWidget(baseView({
		contextWrapUp: { mode: "finalizing_slice", atPct: 56, thresholdPct: 55, latchedAtRevision: 3, checkpointed: false },
	}), undefined);
	expect(wrapSaving.lines[1]).toContain("≥55%");
	expect(wrapSaving.lines[1]).toContain("先勿 /feat-flow-clear");
	expect(buildStageWidget(baseView({
		contextWrapUp: { mode: "finalizing_slice", atPct: 56, thresholdPct: 55, latchedAtRevision: 3, checkpointed: false },
	}), undefined, { autoResumeSupported: true }).lines[1]).toContain("先勿 /clear");

	const wrapSaved = buildStageWidget(baseView({
		contextWrapUp: { mode: "finalizing_slice", atPct: 58, thresholdPct: 55, latchedAtRevision: 3, checkpointed: true, sourceSessionId: "s1" },
	}), undefined);
	expect(wrapSaved.lines[1]).toContain("/feat-flow-clear");
	expect(wrapSaved.lines[1]).not.toContain("自动续跑");

	const autoResumeWidget = buildStageWidget(baseView(), undefined, { autoResuming: true });
	expect(autoResumeWidget.lines[1]).toContain("正在从断点自动接续");

	const manualClearWidget = buildStageWidget(baseView(), undefined, { awaitingManualContinue: true });
	expect(manualClearWidget.lines[1]).toContain("发送「继续」");

	const runningApproveWidget = buildStageWidget(baseView(), undefined, { runningCommand: "approve" });
	expect(runningApproveWidget.lines[1]).toContain("正在执行 /feat-flow-approve");
	const runningFinishReopenWidget = buildStageWidget(baseView(), undefined, { runningCommand: "finishReopen" });
	expect(runningFinishReopenWidget.lines[1]).toContain("/feat-flow-finish reopen");
	const wakingWidget = buildStageWidget(baseView(), undefined, { wakingStage: "✓ 已批准，正在自动启动 AI 开始下一步…" });
	expect(wakingWidget.lines[1]).toContain("正在自动启动 AI");
});
test("buildRecoveryBrief includes decided boundaries, approved scope, slice progress, git state, and discoveries", () => {
	const brief = buildRecoveryBrief(
		baseView({ midCheckpointAfterSliceId: "s1", pendingGate: null }),
		{ head: "1111111", logOneline: ["1111111 feat(s1): queue"], dirtyFiles: [] },
		"/packs/m",
	);
	expect(brief).toContain("Offline sync queue");
	expect(brief).toContain("No server schema rewrite");
	expect(brief).toContain("src/sync/*");
	expect(brief).toContain("[x] s1");
	expect(brief).toContain("[>] s2");
	expect(brief).toContain("Use exponential jitter capped at 30s");
	expect(brief).toContain("/packs/m/tdd/SKILL.md");
	expect(brief).not.toContain("Mid-Checkpoint:");

	const idBrief = buildRecoveryBrief(
		baseView({
			githubIdentity: { host: "github.com", login: "darian-deng" },
			pendingPush: {
				operationId: "push-1",
				remote: "origin",
				branch: "feat/desk-805",
				targetHead: "1".repeat(40),
				expectedRemoteTip: null,
				repository: "acme/app",
			},
		}),
		{ head: "1111111", logOneline: [], dirtyFiles: [] },
		null,
	);
	expect(idBrief).toContain("GitHub Identity: darian-deng@github.com");
	expect(idBrief).toContain("Pending Push: feat/desk-805 -> 111111111111");
	const activeCkBrief = buildRecoveryBrief(
		baseView({
			midCheckpointAfterSliceId: "s1",
			pendingGate: { kind: "checkpoint-review", candidateDigest: "c".repeat(64), afterSliceId: "s1", summary: null },
		}),
		{ head: "1111111", logOneline: [], dirtyFiles: [] },
		null,
	);
	expect(activeCkBrief).toContain("Mid-Checkpoint: after s1 (pending)");
});

test("buildStagePrompt enforces non-gate autonomous flow vs gate stop rules and private pack path", () => {
	const alignPrompt = buildStagePrompt(baseView({
		phase: "alignment",
		approvedScope: null,
		grilling: { decided: [], open: ["goals", "acceptance"] },
	}), undefined, "/packs/m");
	expect(alignPrompt).toContain("/packs/m/grilling/SKILL.md");
	expect(alignPrompt).toContain("goals, acceptance");
	expect(alignPrompt).toContain("/feat-flow-sync");
	expect(alignPrompt).toContain("/feat-flow-start reopen stash");
	expect(alignPrompt).toContain("/packs/m/codebase-design/SKILL.md");
	expect(alignPrompt).toContain("/packs/m/simplify/SKILL.md");
	expect(alignPrompt).toContain("deletion test");
	expect(alignPrompt).not.toContain("/skill:");
	const optionalAlignPrompt = buildStagePrompt(baseView({
		phase: "alignment",
		issue: null,
		approvedScope: null,
		project: {
			revision: 1,
			policyDigest: "0".repeat(64),
			legacyV1: false,
			config: {
				schemaVersion: 2,
				revision: 1,
				git: { prBase: "staging", remote: "origin" },
				github: { repository: "acme/app" },
				linear: { mode: "optional" },
			},
		},
		grilling: { decided: [], open: [] },
	}), undefined, "/packs/m");
	expect(optionalAlignPrompt).toContain("mode: optional");
	expect(optionalAlignPrompt).toContain("skips issue creation in optional mode");
	expect(optionalAlignPrompt).not.toContain("create a new one on `/feat-flow-approve`");
	const requiredAlignPrompt = buildStagePrompt(baseView({
		phase: "alignment",
		issue: null,
		approvedScope: null,
		grilling: { decided: [], open: [] },
	}), undefined, "/packs/m");
	expect(requiredAlignPrompt).toContain("mode: required");
	expect(requiredAlignPrompt).toContain("create a new one on `/feat-flow-approve`");
	const wrapUpPrompt = buildStagePrompt(baseView({
		contextWrapUp: { mode: "finalizing_slice", atPct: 61, thresholdPct: 60, latchedAtRevision: 3, checkpointed: false },
	}), { tokens: 61000, contextWindow: 100000, percent: 61 }, "/packs/m");
	expect(wrapUpPrompt).toContain("FINALIZING_SLICE");
	expect(wrapUpPrompt).toContain("checkpoint");
	expect(wrapUpPrompt).toContain(">=60%");
	expect(wrapUpPrompt).toContain("68%");

	const deliveredPrompt = buildStagePrompt(baseView({
		phase: "delivered",
		issue: "DESK-1328",
		project: {
			revision: 1,
			policyDigest: "0".repeat(64),
			legacyV1: false,
			config: {
				schemaVersion: 2,
				revision: 1,
				git: { prBase: "staging", remote: "origin" },
				github: { repository: "acme/app" },
				linear: { mode: "required" },
				knowledge: { entryPaths: ["CLAUDE.md", "docs/adr/"] },
			},
		},
		deliveryReceipt: {
			repository: "acme/app",
			branch: "feat/desk-1328",
			prBase: "staging",
			targetHead: "abc",
			expectedRemoteTip: null,
			pr: { number: 88, url: "https://github.com/acme/app/pull/88" },
			steps: { push: "settled", pr: "settled", linearState: "not-started", linearComment: "not-started" },
		},
	}), undefined, "/packs/m");

	const implPrompt = buildStagePrompt(baseView(), undefined, "/packs/m");
	expect(implPrompt).toContain("need NO `amendPlan` or approval command");
	expect(implPrompt).toContain("feat_flow_request({ push: true })");
	const allDoneImplPrompt = buildStagePrompt(baseView({
		plan: {
			activities: [],
			slices: [
				{ id: "s1", behavior: "Queue store", test: "queue.test.ts", dependsOn: [], status: "done", commitSha: "1111111" },
			],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
		project: {
			revision: 1,
			policyDigest: "0".repeat(64),
			legacyV1: false,
			config: {
				schemaVersion: 2,
				revision: 1,
				git: { prBase: "staging", remote: "origin" },
				github: { repository: "acme/app" },
				linear: { mode: "required" },
				knowledge: { entryPaths: ["CLAUDE.md", "docs/adr/"] },
			},
		},
	}), undefined, "/packs/m");
	expect(allDoneImplPrompt).toContain("readyForDelivery");
	expect(allDoneImplPrompt).toContain("Simplify pass");
	expect(implPrompt).toContain("/packs/m/simplify/SKILL.md");
	expect(allDoneImplPrompt).toContain("independent CR");
	expect(allDoneImplPrompt).toContain("self-test");

	const deliveryPendingPrompt = buildStagePrompt(baseView({
		pendingGate: { kind: "delivery", candidateDigest: "c".repeat(64), afterSliceId: null, summary: "done" },
	}), undefined, "/packs/m");
	expect(deliveryPendingPrompt).toContain("cancelDelivery");
	expect(deliveryPendingPrompt).toContain("/feat-flow-finish reopen");

	const planCandidate = {
		digest: "c".repeat(64),
		revision: 1,
		scope: "src/sync/*",
		contentPath: "/tmp/c.json",
		configDigest: "d".repeat(64),
		inputRevision: 1,
	};
	const planAdvisoryPrompt = buildStagePrompt(baseView({
		phase: "alignment",
		approvedScope: null,
		candidate: planCandidate,
		pendingGate: { kind: "plan-approval", candidateDigest: "c".repeat(64), afterSliceId: null, summary: "plan" },
		coldReadProof: {
			kind: "alignment-doc",
			candidateDigest: "c".repeat(64),
			readModelDigest: "r".repeat(64),
			verdict: "FAIL_MISSING",
			summary: "reported-by-operator unlock rule unclear",
		},
	}), undefined, "/packs/m");
	expect(planAdvisoryPrompt).toContain("Advisory cold-read (FAIL_MISSING, non-blocking)");
	expect(planAdvisoryPrompt).toContain("reported-by-operator unlock rule unclear");
	expect(planAdvisoryPrompt).toContain("never blocked");
	const staleAdvisoryPrompt = buildStagePrompt(baseView({
		phase: "alignment",
		approvedScope: null,
		candidate: planCandidate,
		pendingGate: { kind: "plan-approval", candidateDigest: "c".repeat(64), afterSliceId: null, summary: "plan" },
		coldReadProof: {
			kind: "alignment-doc",
			candidateDigest: "e".repeat(64),
			readModelDigest: "r".repeat(64),
			verdict: "FAIL_MISSING",
			summary: "stale finding from older candidate",
		},
	}), undefined, "/packs/m");
	expect(staleAdvisoryPrompt).not.toContain("stale finding from older candidate");

	const knowledgePendingPrompt = buildStagePrompt(baseView({
		phase: "alignment",
		approvedScope: null,
		knowledgeCandidate: { path: "GLOSSARY.md", reason: "fix", proposed: "# G" },
		pendingGate: { kind: "knowledge-approval", candidateDigest: "k".repeat(64), afterSliceId: null, summary: "GLOSSARY.md" },
	}), undefined, "/packs/m");
	expect(knowledgePendingPrompt).toContain("cancelKnowledge");
	const conflictPrompt = buildStagePrompt(baseView({
		syncConflict: {
			targetBase: "b".repeat(40),
			preSyncHead: "a".repeat(40),
			attemptToken: "tok-1",
			provenanceVerified: true,
			conflictedFiles: ["pnpm-lock.yaml"],
			detail: "conflict in pnpm-lock.yaml",
			detectedAtRevision: 4,
		},
	}), undefined, "/packs/m");
	expect(conflictPrompt).toContain("GIT_EDITOR=true git rebase --continue");
	expect(conflictPrompt).toContain("UNTRUSTED_CONFLICT_DATA");
	expect(conflictPrompt).toContain("/feat-flow-sync abort");
	const autoResumeDeliveryPrompt = buildStagePrompt(baseView({
		pendingGate: { kind: "delivery", candidateDigest: "d".repeat(64), afterSliceId: null, summary: "ready" },
		finishContinuation: { requestedAtRevision: 2, remainingAutoRetries: 3 },
	}), undefined, "/packs/m");
	expect(autoResumeDeliveryPrompt).toContain("armed for auto-resume");
	expect(buildStageWidget(baseView(), undefined, { runningCommand: "finish", helperProgress: "⏳ [2/3] 独立 CR 进行中（已用 45s · 第 3 轮）" }).lines[1]).toContain("第 3 轮");
	const hardCutoffPrompt = buildStagePrompt(baseView(), { tokens: 68_000, contextWindow: 100_000, percent: 68 }, "/packs/m");
	expect(hardCutoffPrompt).toContain("HARD CONTEXT CUTOFF");
	expect(hardCutoffPrompt).toContain("Do NOT attempt tests or git commits");
	expect(deliveredPrompt).toContain("mcp__linear_save_comment");
	expect(deliveredPrompt).toContain("mcp__linear_get_issue");
	expect(deliveredPrompt).toContain("Dev Branch:");
	expect(deliveredPrompt).toContain("Feature PR:");
	expect(deliveredPrompt).toContain("Integration PRs:");
	expect(deliveredPrompt).toContain("DESK-1328");
	expect(deliveredPrompt).not.toContain("Architecture maintenance");
	expect(deliveredPrompt).not.toContain("/feat-flow-finish close");
	expect(deliveredPrompt).toContain("MERGED");
	expect(deliveredPrompt).toContain("feat_flow_request({ push: true })");
	expect(buildStageWidget(baseView({ phase: "delivered" }), undefined).lines[1]).not.toContain("/feat-flow-finish close");
	const deliveredHighCtxPrompt = buildStagePrompt(baseView({ phase: "delivered", issue: "DESK-1328" }), { tokens: 80_000, contextWindow: 100_000, percent: 80 }, "/packs/m");
	expect(deliveredHighCtxPrompt).toContain("[feat-flow · Delivered ·");
	expect(deliveredHighCtxPrompt).not.toContain("HARD CONTEXT CUTOFF");
	const followUpDeliveredPrompt = buildStagePrompt(baseView({
		phase: "delivered",
		issue: "DESK-1328",
		branch: "feat/desk-1328-followup-1",
		deliveryReceipt: {
			expectedRemoteTip: null,
			targetHead: "b".repeat(40),
			repository: "acme/app",
			branch: "feat/desk-1328-followup-1",
			prBase: "staging",
			steps: { push: "settled", pr: "settled", linearState: "not-started", linearComment: "not-started", prNumber: 20, prUrl: "https://github.com/acme/app/pull/20" },
			pr: { number: 20, url: "https://github.com/acme/app/pull/20" },
			isFollowUp: true,
			originalBranch: "feat/desk-1328",
			originalPrUrl: "https://github.com/acme/app/pull/10",
		},
	}), undefined, "/packs/m");
	expect(followUpDeliveredPrompt).not.toContain("Dev Branch: feat/desk-1328-followup-1");
	expect(followUpDeliveredPrompt).not.toContain("Feature PR: https://github.com/acme/app/pull/20");
	expect(followUpDeliveredPrompt).toContain("feat/desk-1328");
	expect(followUpDeliveredPrompt).toContain("https://github.com/acme/app/pull/10");
	expect(followUpDeliveredPrompt).toContain("https://github.com/acme/app/pull/20");
	expect(followUpDeliveredPrompt).toContain("Integration PRs:");
	expect(followUpDeliveredPrompt).toContain("still pending");
	expect(followUpDeliveredPrompt).toContain("if missing");
	expect(followUpDeliveredPrompt).toContain("linearAck");
});

test("steering guards input-maturity by pack presence, shows prototype blocking, and adapts post-delivery prompts by mode and routingMetadata", async () => {
	const packRoot = mkdtempSync(join(tmpdir(), "omp-ff-pack-"));
	try {
		const oldPack = join(packRoot, "old");
		mkdirSync(join(oldPack, "grilling"), { recursive: true });
		writeFileSync(join(oldPack, "grilling", "SKILL.md"), "# grilling");
		const oldAlign = buildStagePrompt(baseView({ phase: "alignment", approvedScope: null, grilling: { decided: [], open: ["goals"] } }), undefined, oldPack);
		expect(oldAlign).not.toContain("input-maturity");

		const newPack = join(packRoot, "new");
		mkdirSync(join(newPack, "input-maturity"), { recursive: true });
		writeFileSync(join(newPack, "input-maturity", "SKILL.md"), "# input-maturity");
		const newAlign = buildStagePrompt(baseView({ phase: "alignment", approvedScope: null, grilling: { decided: [], open: ["goals"] } }), undefined, newPack);
		expect(newAlign).toContain("input-maturity/SKILL.md");
	} finally {
		rmSync(packRoot, { recursive: true, force: true });
	}

	const protoBlockedGatePrompt = buildStagePrompt(baseView({
		phase: "alignment",
		approvedScope: null,
		pendingGate: { kind: "plan-approval", candidateDigest: "c".repeat(64), afterSliceId: null, summary: "p" },
		prototype: { status: "active", hasProcess: false, pid: null, command: null, snapshotDigest: null, selectionDigest: null, selectedId: null, summary: null },
	}), undefined, null);
	expect(protoBlockedGatePrompt).toContain("Blocked by Prototype (active)");
	expect(protoBlockedGatePrompt).toContain("complete");
	const idleAlignPrompt = buildStagePrompt(baseView({ phase: "alignment", approvedScope: null }), undefined, null);
	expect(idleAlignPrompt).toContain("status");
	expect(idleAlignPrompt).not.toContain("once per activity");
	expect(idleAlignPrompt).not.toContain("not an OS sandbox");
	const authorizationPrompt = buildStagePrompt(baseView({
		phase: "alignment",
		approvedScope: null,
		prototype: { status: "active", hasProcess: false, pid: null, command: null, snapshotDigest: null, selectionDigest: null, selectedId: null, summary: null },
	}), undefined, null);
	expect(authorizationPrompt).toContain("once per activity");
	expect(authorizationPrompt).toContain("arbitrary");
	expect(authorizationPrompt).toContain("stop");
	expect(authorizationPrompt).toContain("not an OS sandbox");
	expect(authorizationPrompt).toContain("do not isolate");

	// Implementation prompt avoids internal D7/D2 audit jargon; review-rejected recovery prompts local check/repro.
	const implPrompt = buildStagePrompt(baseView({ phase: "implementation" }), undefined, null);
	expect(implPrompt).toContain("host check receipts");
	expect(implPrompt).not.toContain("D7/D2");
	const reviewRejectedPrompt = buildStagePrompt(baseView({
		phase: "implementation",
		lastRecoveryNotice: { kind: "review-rejected", reason: "Claimed runtime throw on empty input", revision: 4, deliveryGateEpoch: 1 },
	}), undefined, null);
	expect(reviewRejectedPrompt).toContain("runtime-falsifiable CR blockers");
	expect(reviewRejectedPrompt).toContain("minimal local check/repro");
	expect(buildStageWidget(baseView({
		phase: "alignment",
		approvedScope: null,
		prototype: { status: "unknown", hasProcess: false, pid: 123, command: "node dev", snapshotDigest: null, selectionDigest: null, selectedId: null, summary: null },
	}), undefined).lines[1]).toContain("未知");

	// GitHub-only (disabled with stale issue + settled steps): no Linear/bug-controller instructions.
	const ghOnlyView = baseView({
		phase: "delivered",
		issue: "DESK-999",
		project: {
			revision: 1,
			policyDigest: "0".repeat(64),
			legacyV1: false,
			config: { schemaVersion: 2, revision: 1, git: { prBase: "main", remote: "origin" }, github: { repository: "me/repo" }, linear: { mode: "disabled" } },
		},
		deliveryReceipt: {
			expectedRemoteTip: null,
			targetHead: "a".repeat(40),
			repository: "me/repo",
			branch: "feat/x",
			prBase: "main",
			pr: { number: 7, url: "https://github.com/me/repo/pull/7" },
			steps: { push: "settled", pr: "settled", linearState: "settled", linearComment: "settled" },
		},
	});
	const ghOnlyWake = buildPostDeliveryWakePrompt(ghOnlyView);
	expect(ghOnlyWake.needsLinear).toBe(false);
	expect(ghOnlyWake.prompt).not.toContain("linearAck");
	expect(ghOnlyWake.prompt).not.toContain("Dev Branch:");
	expect(ghOnlyWake.prompt).not.toContain("Feature PR:");
	const ghOnlyDeliveredPrompt = buildStagePrompt(ghOnlyView, undefined, null);
	expect(ghOnlyDeliveredPrompt).toContain("Linear: disabled (GitHub-only).");
	expect(ghOnlyDeliveredPrompt).not.toContain("Integration PRs:");

	// Genuine unsettled Linear work in disabled mode IS preserved (never fake settled).
	const genuineUnsettledDisabled = baseView({
		...ghOnlyView,
		deliveryReceipt: {
			...ghOnlyView.deliveryReceipt!,
			steps: { push: "settled", pr: "settled", linearState: "not-started", linearComment: "not-started" },
		},
	});
	const unsettledWake = buildPostDeliveryWakePrompt(genuineUnsettledDisabled);
	expect(unsettledWake.needsLinear).toBe(true);
	expect(unsettledWake.prompt).toContain("linearAck");

	// routingMetadata: false emits Linear status/comment + linearAck WITHOUT bug-controller metadata lines.
	const noRoutingView = baseView({
		phase: "delivered",
		issue: "DESK-500",
		project: {
			revision: 1,
			policyDigest: "0".repeat(64),
			legacyV1: false,
			config: {
				schemaVersion: 2,
				revision: 1,
				git: { prBase: "main", remote: "origin" },
				github: { repository: "acme/app" },
				linear: { mode: "required", routingMetadata: false },
			},
		},
		deliveryReceipt: {
			expectedRemoteTip: null,
			targetHead: "a".repeat(40),
			repository: "acme/app",
			branch: "feat/x",
			prBase: "main",
			pr: { number: 12, url: "https://github.com/acme/app/pull/12" },
			steps: { push: "settled", pr: "settled", linearState: "not-started", linearComment: "not-started" },
		},
	});
	const noRoutingWake = buildPostDeliveryWakePrompt(noRoutingView);
	expect(noRoutingWake.needsLinear).toBe(true);
	expect(noRoutingWake.prompt).toContain("linearAck");
	expect(noRoutingWake.prompt).not.toContain("Dev Branch:");
	expect(noRoutingWake.prompt).not.toContain("Feature PR:");
	expect(noRoutingWake.prompt).not.toContain("Integration PRs:");
	expect(noRoutingWake.prompt).not.toContain("bug-controller");
	const noRoutingStagePrompt = buildStagePrompt(noRoutingView, undefined, null);
	expect(noRoutingStagePrompt).not.toContain("Dev Branch:");
	expect(noRoutingStagePrompt).not.toContain("Integration PRs:");
	expect(noRoutingStagePrompt).toContain("linearAck");

	const optionalMissingCredView = baseView({
		phase: "delivered",
		issue: "DESK-600",
		project: {
			revision: 1,
			policyDigest: "0".repeat(64),
			legacyV1: false,
			config: {
				schemaVersion: 2,
				revision: 1,
				git: { prBase: "main", remote: "origin" },
				github: { repository: "acme/app" },
				linear: { mode: "optional", routingMetadata: false },
			},
		},
		deliveryReceipt: {
			expectedRemoteTip: null,
			targetHead: "a".repeat(40),
			repository: "acme/app",
			branch: "feat/x",
			prBase: "main",
			pr: { number: 15, url: "https://github.com/acme/app/pull/15" },
			steps: { push: "settled", pr: "settled", linearState: "not-started", linearComment: "not-started" },
		},
	});
	const optionalWake = buildPostDeliveryWakePrompt(optionalMissingCredView);
	expect(optionalWake.prompt).toContain("若已连接 Linear MCP");
	expect(optionalWake.prompt).toContain("请勿伪造成功或调用 linearAck");
	const optionalPrompt = buildStagePrompt(optionalMissingCredView, undefined, null);
	expect(optionalPrompt).toContain("If Linear MCP is connected");
	expect(optionalPrompt).toContain("instead of calling `linearAck`");
});

test("implementation stage prompt includes anti-premature-stop rule while slices remain and omits it once all slices are done", () => {
	const activeView = baseView({
		phase: "implementation",
		plan: {
			invariant: "single writer",
			activities: [],
			slices: [
				{ id: "S01", behavior: "a", test: "ta", dependsOn: [], status: "partial" },
				{ id: "S02", behavior: "b", test: "tb", dependsOn: ["S01"], status: "pending" },
			],
		},
	});
	const activePrompt = buildStagePrompt(activeView, undefined, null);
	expect(activePrompt).toContain("Anti-premature-stop rule:");
	expect(activePrompt).toContain("voluntary `checkpoint`");

	const allDoneView = baseView({
		phase: "implementation",
		plan: {
			invariant: "single writer",
			activities: [],
			slices: [
				{ id: "S01", behavior: "a", test: "ta", dependsOn: [], status: "done" },
			],
		},
	});
	const allDonePrompt = buildStagePrompt(allDoneView, undefined, null);
	expect(allDonePrompt).not.toContain("Anti-premature-stop rule:");
});

test("progressive implementation recovery folds >=3 done slices (preserving remaining + read-only state pointer), shows omission counts, keeps boundaries/requirement intact, and stays strict outside ungated implementation", () => {
	const root = mkdtempSync(join(tmpdir(), "steering-progressive-"));
	try {
		const canonical = join(root, "canonical.json");
		const contracts = Array.from({ length: 12 }, (_, i) => `C-${i + 1}: invariant ${i + 1}`);
		const failureModes = Array.from({ length: 10 }, (_, i) => `F-${i + 1}: failure ${i + 1}`);
		const changeSurface = Array.from({ length: 14 }, (_, i) => ({ path: `src/f${i + 1}.ts`, action: "modify", summary: `change ${i + 1}` }));
		const body = JSON.stringify({
			scope: "safe scope", configDigest: "d".repeat(64), inputRevision: 1,
			content: JSON.stringify({
				alignmentDoc: {
					tldr: "Progressive nav", problem: "p", goals: ["g"], nonGoals: ["ng"],
					placement: { summary: "place" },
					mechanism: { overview: "mech", contracts, failureModes, persistenceOrMigration: "none" },
					changeSurface, verification: "verify",
				},
			}),
		}) + "\n";
		writeFileSync(canonical, body);
		const approved = { digest: sha256Hex(body), contentPath: canonical, scope: "safe scope", configDigest: "d".repeat(64), inputRevision: 1, revision: 1 };
		const longBoundaryTail = "CRITICAL_TAIL_RULE_NEVER_CLIP";
		const longReqTail = "REQ_TAIL_CONSTRAINT_NEVER_CLIP";
		const view = baseView({
			phase: "implementation",
			pendingGate: null,
			initialTask: `${"x".repeat(450)} ${longReqTail}`,
			grilling: {
				decided: [
					{ category: "goals", answer: `${"g".repeat(500)} ${longBoundaryTail}` },
				],
				open: [],
			},
			approvedScope: approved,
			candidate: approved,
			plan: {
				invariant: "single writer",
				activities: [],
				slices: [
					{ id: "S01", behavior: `${"a".repeat(120)} tail-done`, test: "bun test s1", dependsOn: [], status: "done", commitSha: "1111111222222" },
					{ id: "S02", behavior: "step 2 done", test: "bun test s2", dependsOn: ["S01"], status: "done", commitSha: "2222222333333", remaining: "followup note preserved" },
					{ id: "S03", behavior: "step 3 done", test: "bun test s3", dependsOn: ["S02"], status: "done", commitSha: "3333333444444" },
					{ id: "S04", behavior: "active step 4 full text", test: "bun test s4", dependsOn: ["S03"], status: "partial", remaining: "wire UI" },
				],
			},
		});
		const snap = { head: "a".repeat(40), logOneline: [], dirtyFiles: [] };
		const brief = buildRecoveryBrief(view, snap, "/packs/m");

		// Progressive L1/L2 instructions active for ungated approved implementation
		expect(brief).toContain("Progressive loading (approved implementation)");
		expect(brief).not.toContain("MUST read the complete canonical material");
		// Boundaries and Requirement are NEVER clipped
		expect(brief).toContain(longBoundaryTail);
		expect(brief).toContain(longReqTail);
		// Omission counts emitted for capped lists
		expect(brief).toContain("(+2 more contract(s) in canonical JSON — read on demand)");
		expect(brief).toContain("(+2 more failure mode(s) in canonical JSON — read on demand)");
		expect(brief).toContain("(+2 more in canonical JSON — read on demand)");
		// Done slices folded (>=3), preserving remaining on S02 and providing read-only state.json pointer; active S04 stays full
		expect(brief).toContain("[x] S01 (1111111)");
		expect(brief).not.toContain("bun test s1");
		expect(brief).toContain("[x] S02 (2222222) (remaining: followup note preserved)");
		expect(brief).toContain("READ-ONLY — never edit state.json; run `jq '.plan.slices'");
		expect(brief).toContain("[~] S04 (remaining: wire UI) — active step 4 full text | test: bun test s4");
		expect(brief).toContain("Private MethodPack (tdd, read on demand): /packs/m/tdd/SKILL.md");

		// Strict instructions retained when gated, in syncConflict, in lastRecoveryNotice, or in parent context brief
		const gatedBrief = buildRecoveryBrief({
			...view,
			pendingGate: { kind: "amendment-approval", candidateDigest: approved.digest, afterSliceId: null, summary: null },
		}, snap, null);
		expect(gatedBrief).toContain("MUST read the complete canonical material");
		const parentBrief = buildParentContextBrief(view);
		expect(parentBrief).toContain("MUST read the complete canonical material");

		// Implementation stage prompt marks MethodPack on demand + anti-redundant external workflow skills; wrap-up includes checkpoint hygiene
		const implPrompt = buildStagePrompt(view, undefined, "/packs/m");
		expect(implPrompt).toContain("MethodPack on demand:");
		expect(implPrompt).toContain("using-superpowers");
		const wrapPrompt = buildStagePrompt({
			...view,
			contextWrapUp: { mode: "finalizing_slice", atPct: 58, thresholdPct: 55, latchedAtRevision: 4, checkpointed: false },
		}, { tokens: 58000, contextWindow: 100000, percent: 58 }, "/packs/m");
		expect(wrapPrompt).toContain("link at most one latest active handoff note");

		// JIT guidance aligns with v0.12 deferred deviation ledger (no stale inline confirmation claim)
		expect(implPrompt).not.toContain("asks the user once via inline confirmation");
		expect(implPrompt).toContain("confirm in one screen at delivery");
		expect(implPrompt).toContain("clean-tree verification command on the committed HEAD");

		// Unresolved deviations appear in recovery brief and flip recovery fingerprint; done-slice remaining is bounded
		const withDeviation: RunView = {
			...view,
			plan: {
				...view.plan!,
				slices: view.plan!.slices.map(s => s.id === "S01" ? { ...s, remaining: "q".repeat(260) } : s),
			},
			deviations: [{
				id: "dev-r5-0",
				source: "author",
				category: "goals",
				summary: "Added retry backoff fallback",
				before: "no retry",
				after: "3x retry",
				rationale: "flaky upstream",
				recordedAtRevision: 5,
				status: "rework",
			}],
		};
		const devBrief = buildRecoveryBrief(withDeviation, snap, null);
		expect(devBrief).toContain("Unresolved Deviations (1");
		expect(devBrief).toContain("[rework][author][goals] Added retry backoff fallback");
		expect(devBrief).toContain(`(remaining: ${"q".repeat(119)}…)`);
		expect(devBrief).not.toContain("q".repeat(130));

		// Blocked readiness prompts explicitly direct /feat-flow-start (not /feat-flow-status) and handle unsettled ops
		const ownerBlockedPrompt = buildStagePrompt({
			...view,
			readiness: "blocked",
			waitingReason: "owner-authorization-required",
		}, undefined, "/packs/m");
		expect(ownerBlockedPrompt).toContain("[feat-flow · Recovery Blocked (owner-authorization-required)");
		expect(ownerBlockedPrompt).toContain("`/feat-flow-start`");
		expect(ownerBlockedPrompt).toContain("do NOT direct them to `/feat-flow-status`");
		const opBlockedPrompt = buildStagePrompt({
			...view,
			readiness: "blocked",
			waitingReason: "operation-result-unknown",
		}, undefined, "/packs/m");
		expect(opBlockedPrompt).toContain("`/feat-flow-approve` or `/feat-flow-sync`");
		expect(implPrompt).toContain("all 5 complete `boundaries` categories (`open: []`)");

		// Semantic recovery fingerprint ignores volatile revision/ownerEpoch, but flips on observer/handoff/readiness/deviations changes
		const fpBase = computeRecoveryFingerprint(view, false);
		const fpVolatile = computeRecoveryFingerprint({ ...view, revision: view.revision + 9, ownerEpoch: view.ownerEpoch + 5 }, false);
		expect(fpVolatile).toBe(fpBase);
		expect(computeRecoveryFingerprint(view, true)).not.toBe(fpBase);
		expect(computeRecoveryFingerprint({ ...view, readiness: "blocked", waitingReason: "owner-recovery" }, false)).not.toBe(fpBase);
		expect(computeRecoveryFingerprint({ ...view, handoff: { ...view.handoff!, currentState: "updated state" } }, false)).not.toBe(fpBase);
		expect(computeRecoveryFingerprint(withDeviation, false)).not.toBe(fpBase);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
