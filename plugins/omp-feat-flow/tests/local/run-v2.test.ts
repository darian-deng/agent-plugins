import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepare, type PreparedWorktree } from "../../src/git";
import {
	openRun,
	provisionRun,
	readRunState,
	RunKernel,
	RunStateSchemaError,
	type RunContext,
} from "../../src/run";
import { gitFixture, type GitFixture } from "../support/git-fixture";
import type { BoundaryCategory } from "../../src/grilling";
import type { BoundaryRevision, RequestIntent } from "../../src/run";
import { deriveRequirementProfile } from "../../src/profile";
import { createFlowRuntime } from "../../src/flow-context";
import { decideGate } from "../../src/gates";

const kernels: RunKernel[] = [];
const fixtures: GitFixture[] = [];

afterEach(async () => {
	for (const kernel of kernels.splice(0)) await kernel.dispose();
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

const answers = ["goals", "non-goals", "business-boundary", "error-path", "acceptance"].map(category => ({
	category: category as BoundaryCategory, answer: category,
}));
const repairPlan = { activities: [], slices: [{ id: "s1", behavior: "export", test: "export succeeds", dependsOn: [] }],
	invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers" };

async function repairFixture(id: string) {
	const fixture = await gitFixture(); fixtures.push(fixture);
	const repo = await prepare({ repo: fixture.source, remote: "origin", startRef: "main", prBase: "main",
		runId: id, branch: `feat/${id}`, worktree: join(fixture.root, id) });
	await provisionRun({ repo, runId: id, buildId: "v2-build", methodDigest: "m".repeat(64), initialTask: "Original requirement",
		workspace: { host: "orca", orca: { workspaceId: "repair-ws", launchState: "started" },
			workspaceId: "repair-ws", ownedByRun: true, verified: true, continuation: "cd w && omp", handoff: "switched" } });
	const ctx = ctxFor(repo, id, "owner");
	const kernel = await openRun(ctx); kernels.push(kernel);
	const submit = (intent: RequestIntent, requestId: string) =>
		kernel.apply({ kind: "request.submit", intent, requestId, expectedRevision: kernel.inspect().revision }, ctx.binding);
	return { repo, ctx, kernel, submit };
}

for (const mode of ["grant", "continuation"] as const) {
	test(`silentAuto ${mode} cannot follow an owner change during status checks`, async () => {
		const { kernel, submit, ctx, repo } = await repairFixture(`stale-auto-${mode}`);
		await submit({ kind: "boundaries", decided: answers, open: [] }, "b1");
		await submit({ kind: "plan", plan: repairPlan, summary: "Plan", scope: "a.txt" }, "p1");
		const candidate = kernel.inspect().candidate!;
		await kernel.apply({ kind: "approve", source: "native-ui", approved: true, runId: ctx.runId,
			digest: candidate.digest, candidateRevision: candidate.revision, ownerEpoch: kernel.inspect().ownerEpoch }, ctx.binding);
		await submit({ kind: "slice.update", sliceId: "s1", status: "done", commitSha: repo.startSha }, "s1");
		if (mode === "grant") {
			await kernel.apply({
				kind: "profile.override",
				profile: deriveRequirementProfile({ signals: {
					expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1,
				} }),
				autoDeliverGrant: { candidateDigest: candidate.digest, declaredFiles: ["a.txt"], grantedByHuman: true, revoked: false },
			}, ctx.binding);
		} else {
			await kernel.apply({ kind: "finishContinuation.arm", remainingAutoRetries: 2 }, ctx.binding);
		}
		await submit({ kind: "ready_for_delivery" }, "delivery");
		const rt = createFlowRuntime({
			cwd: () => repo.worktree, sessionId: () => ctx.binding.sessionId,
			processInstanceId: ctx.binding.processInstanceId, buildId: "v2-build",
			notify: () => {}, confirm: async () => { throw new Error("Stale delivery must not prompt."); },
			modelStatus: async () => ({ ready: true, reason: "ready", provider: "p", model: "m", guidance: null }),
			workspace: { kind: "none" }, installedRelease: async () => null, activeTools: () => [],
			helperSdk: () => { throw new Error("Stale delivery must not dispatch a helper."); },
			modelRegistry: () => undefined, model: () => undefined,
		});
		rt.live = { kernel, binding: { ...ctx.binding }, runId: ctx.runId };
		const statusStarted = Promise.withResolvers<void>();
		const status = Promise.withResolvers<string>();
		rt.gitHead = () => repo.startSha;
		rt.gitText = async (_worktree, command) => {
			if (command[0] !== "status") throw new Error("Unexpected external operation.");
			statusStarted.resolve();
			return status.promise;
		};
		const result = decideGate(rt, { silentAuto: true }).then(() => null, error => error);
		try {
			await statusStarted.promise;
			await kernel.apply({ kind: "context.handoff", contextEpoch: 1, sessionId: "replacement-owner" }, ctx.binding);
			rt.live.binding = { ...ctx.binding, contextEpoch: 1, sessionId: "replacement-owner" };
			rt.lifecycleEpoch += 1;
			const before = kernel.inspect();
			status.resolve(mode === "grant" ? " M unapproved.txt\n" : "");
			const error = await result;
			expect(error).toBeInstanceOf(Error);
			expect(error.message).toContain("Approval context changed");
			expect(kernel.inspect()).toEqual(before);
			expect(kernel.inspect().phase).toBe("implementation");
		} finally {
			status.resolve("");
		}
	});
}

test("cold-read proof from a different candidate is refused without mutating the active gate", async () => {
	const { kernel, submit, ctx } = await repairFixture("foreign-cold-proof");
	await submit({ kind: "boundaries", decided: answers, open: [] }, "b1");
	await submit({ kind: "plan", plan: repairPlan, summary: "Plan", scope: "a.txt" }, "p1");
	const before = kernel.inspect();
	const proof = { kind: "packet" as const, candidateDigest: "f".repeat(64),
		readModelDigest: "e".repeat(64), verdict: "PASS" as const, summary: "All clear." };
	await expect(kernel.apply({ kind: "coldRead.record", proof }, ctx.binding)).rejects.toThrow(/candidate mismatch/);
	expect(kernel.inspect()).toEqual(before);
	await kernel.apply({ kind: "coldRead.record", proof: { ...proof, candidateDigest: before.candidate!.digest } }, ctx.binding);
	expect(kernel.inspect().coldReadProof?.candidateDigest).toBe(before.candidate!.digest);
	expect(kernel.inspect().approvedScope).toBeNull();
});

test("task change invalidates old approval and records pre-candidate alignment history atomically", async () => {
	const { kernel, submit, ctx } = await repairFixture("task-repair");
	await submit({ kind: "boundaries", decided: answers, open: [] }, "b1");
	await submit({ kind: "task", task: "New requirement" }, "t1");
	expect(kernel.inspect().boundaryRevisions[0]).toMatchObject({ origin: "alignment", candidateRevision: 0,
		changes: answers.map(x => ({ category: x.category, before: x.answer, after: "" })) });
	await submit({ kind: "boundaries", decided: answers, open: [] }, "b2");
	await submit({ kind: "plan", plan: repairPlan, summary: "Old plan", scope: "a.txt" }, "p1");
	const old = kernel.inspect().candidate!;
	await kernel.apply({ kind: "task", task: "Newest requirement" }, ctx.binding);
	expect(kernel.inspect()).toMatchObject({ currentTask: "Newest requirement", candidate: null, plan: null, profile: null,
		pendingGate: null, gateToken: null, coldReadProof: null, alignmentDocPath: null, techDesignHtmlPath: null, grilling: { decided: [] } });
	await expect(kernel.apply({ kind: "approve", source: "native-ui", approved: true, runId: ctx.runId,
		digest: old.digest, candidateRevision: old.revision, ownerEpoch: kernel.inspect().ownerEpoch }, ctx.binding)).rejects.toThrow();
	await submit({ kind: "boundaries", decided: answers, open: [] }, "b3");
	const before = kernel.inspect();
	await expect(submit({ kind: "task", task: "Newest requirement" }, "t2")).rejects.toThrow();
	await expect(kernel.apply({ kind: "task", task: "Newest requirement" }, ctx.binding)).rejects.toThrow();
	expect(kernel.inspect()).toEqual(before);
});

test("explicit open retracts pending candidate, rejects conflicts atomically and permits refill", async () => {
	const { kernel, submit } = await repairFixture("boundary-repair");
	await submit({ kind: "boundaries", decided: answers, open: [] }, "b1");
	await submit({ kind: "plan", plan: repairPlan, summary: "Plan", scope: "a.txt" }, "p1");
	const before = kernel.inspect();
	await expect(submit({ kind: "boundaries", decided: [answers[0]!], open: ["goals"] }, "conflict")).rejects.toThrow();
	expect(kernel.inspect()).toEqual(before);
	await submit({ kind: "boundaries", decided: [], open: ["goals"] }, "open");
	expect(kernel.inspect()).toMatchObject({ candidate: null, pendingGate: null, grilling: { open: ["goals"] } });
	expect(kernel.inspect().boundaryRevisions.at(-1)?.changes).toEqual([{ category: "goals", before: "goals", after: "" }]);
	await submit({ kind: "boundaries", decided: answers, open: [] }, "b2");
	const refilled = kernel.inspect();
	await expect(submit({ kind: "boundaries", decided: [], open: ["goals"] }, "open")).rejects.toThrow(/consumed/);
	expect(kernel.inspect()).toEqual(refilled);
	await submit({ kind: "boundaries", decided: [{ category: "acceptance", answer: "New acceptance" }], open: [] }, "changed");
	expect(kernel.inspect().boundaryRevisions.at(-1)).toMatchObject({ origin: "alignment",
		changes: [{ category: "acceptance", before: "acceptance", after: "New acceptance" }] });
});

test("task entries reject knowledge gates and approved implementation without mutation", async () => {
	const { kernel, submit, ctx } = await repairFixture("task-guards");
	await submit({ kind: "knowledge", path: "README.md", reason: "reason", proposed: "text" }, "k1");
	const knowledge = kernel.inspect();
	await expect(submit({ kind: "task", task: "changed" }, "t1")).rejects.toThrow();
	await expect(kernel.apply({ kind: "task", task: "changed" }, ctx.binding)).rejects.toThrow();
	await expect(submit({ kind: "boundaries", decided: answers, open: [] }, "b0")).rejects.toThrow();
	expect(kernel.inspect()).toEqual(knowledge);
	await submit({ kind: "knowledge.cancel" }, "kc");
	await submit({ kind: "propose", content: "Plan", scope: "a.txt" }, "p1");
	const c = kernel.inspect().candidate!;
	await kernel.apply({ kind: "approve", source: "native-ui", approved: true, runId: ctx.runId,
		digest: c.digest, candidateRevision: c.revision, ownerEpoch: kernel.inspect().ownerEpoch }, ctx.binding);
	const approved = kernel.inspect();
	await expect(submit({ kind: "task", task: "changed" }, "t2")).rejects.toThrow();
	await expect(kernel.apply({ kind: "task", task: "changed" }, ctx.binding)).rejects.toThrow();
	expect(kernel.inspect()).toEqual(approved);
});

test("alignment reopen preserves idle prototype and task, rejects live state and replay", async () => {
	const { kernel, submit, ctx } = await repairFixture("reopen-repair");
	await submit({ kind: "task", task: "Current requirement" }, "t1");
	await submit({ kind: "boundaries", decided: answers, open: [] }, "b1");
	await kernel.apply({ kind: "prototype.prepare", action: "write", status: "active", hasProcess: false, invalidateCandidate: false }, ctx.binding);
	const prototype = kernel.inspect().prototype;
	await submit({ kind: "propose", content: "Plan", scope: "a.txt" }, "p1");
	await kernel.apply({ kind: "reopenAlignment" }, ctx.binding);
	expect(kernel.inspect()).toMatchObject({ currentTask: "Current requirement", prototype, candidate: null, grilling: { decided: [] } });
	await submit({ kind: "boundaries", decided: answers, open: [] }, "b2");
	const refilled = kernel.inspect();
	await expect(kernel.apply({ kind: "reopenAlignment" }, ctx.binding)).rejects.toThrow();
	expect(kernel.inspect()).toEqual(refilled);
	for (const status of ["active", "preparing", "stopping"] as const) {
		await kernel.apply({ kind: "prototype.prepare", action: "run", status, hasProcess: status === "active", invalidateCandidate: false }, ctx.binding);
		await submit({ kind: "propose", content: `Plan ${status}`, scope: "a.txt" }, `p-${status}`);
		const live = kernel.inspect();
		await expect(kernel.apply({ kind: "reopenAlignment" }, ctx.binding)).rejects.toThrow(/prototype|process/i);
		expect(kernel.inspect()).toEqual(live);
	}
});

test("alignment history accepts zero candidate revision without weakening legacy implementation validation", async () => {
	const { repo } = await repairFixture("history-schema");
	const state = readRunState(join(repo.commonDir, "omp-feat-flow", "runs", "history-schema", "state.json"))!;
	const path = join(repo.commonDir, "omp-feat-flow", "runs", "history-schema", "history-test.json");
	const history: BoundaryRevision = { revision: 1, candidateRevision: 0, origin: "alignment", changes: [{ category: "goals", before: "old", after: "" }],
		scopeBefore: "", scopeAfter: "" };
	await writeFile(path, JSON.stringify({ ...state, boundaryRevisions: [history] }));
	expect(readRunState(path)?.boundaryRevisions).toEqual([history]);
	for (const origin of [undefined, "implementation"]) {
		await writeFile(path, JSON.stringify({ ...state, boundaryRevisions: [{ ...history, origin }] }));
		expect(() => readRunState(path)).toThrow();
		await writeFile(path, JSON.stringify({ ...state, boundaryRevisions: [{ ...history, origin, candidateRevision: 1 }] }));
		expect(readRunState(path)?.boundaryRevisions[0]?.candidateRevision).toBe(1);
	}
});

test("task changes preserve prototype and initialTask; unknown prototype prevents alignment reopen", async () => {
	const { kernel, submit, ctx } = await repairFixture("task-prototype");
	await kernel.apply({ kind: "prototype.settle", action: "write", status: "unknown", hasProcess: false }, ctx.binding);
	const prototype = kernel.inspect().prototype;
	const initialTask = kernel.inspect().initialTask;
	await submit({ kind: "task", task: "Changed goal" }, "t1");
	expect(kernel.inspect()).toMatchObject({ prototype, initialTask, currentTask: "Changed goal" });
	await submit({ kind: "propose", content: "Plan", scope: "a.txt" }, "p1");
	const before = kernel.inspect();
	await expect(kernel.apply({ kind: "reopenAlignment" }, ctx.binding)).rejects.toThrow(/prototype|process/i);
	expect(kernel.inspect()).toEqual(before);
});

test("small plan cannot silently resolve explicitly open boundaries", async () => {
	const { kernel, submit } = await repairFixture("small-open");
	const profile = deriveRequirementProfile({
		signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		declaredFiles: ["a.txt"],
	});
	await submit({ kind: "plan", plan: repairPlan, profile, summary: "Plan", scope: "a.txt" }, "p1");
	await submit({ kind: "boundaries", decided: [], open: ["goals"] }, "b1");
	const before = kernel.inspect();
	await expect(submit({ kind: "plan", plan: repairPlan, profile, summary: "Plan", scope: "a.txt" }, "p2")).rejects.toThrow(/boundary/);
	expect(kernel.inspect()).toEqual(before);
});

function ctxFor(repo: PreparedWorktree, runId: string, procId: string, sessionId = procId): RunContext {
	return { repo, runId, buildId: "v2-build", mode: "owner", binding: { processInstanceId: procId, sessionId, contextEpoch: 0 } };
}

test("provisionRun leaves run awaiting_claim with no owner lock so child main session claims cleanly", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	const repo = await prepare({
		repo: fixture.source, remote: "origin", startRef: "main", prBase: "main",
		runId: "prov-1", branch: "feat/prov-1", worktree: join(fixture.root, "prov-1"),
	});

	const provisioned = await provisionRun({
		repo,
		runId: "prov-1",
		buildId: "v2-build",
		methodDigest: "m".repeat(64),
		workspace: { host: "orca", orca: { workspaceId: "ws-1", launchState: "started" },
			workspaceId: "ws-1", ownedByRun: true, verified: true, continuation: "cd w && omp", handoff: "switched" },
	});
	expect(provisioned.owner).toBeNull();
	expect(provisioned.readiness).toBe("ready");

	// Child top-level session opens and claims ownership immediately with readiness=ready.
	const child = await openRun(ctxFor(repo, "prov-1", "child-proc", "child-sess"));
	kernels.push(child);
	expect(child.inspect()).toMatchObject({
		runId: "prov-1",
		ownerStatus: "self",
		readiness: "ready",
		waitingReason: null,
		ownerEpoch: 1,
		methodDigest: "m".repeat(64),
	});
});

test("clean shutdown auto-restores approved writes across local sessions while unclean shutdown stays blocked", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	const repo = await prepare({
		repo: fixture.source, remote: "origin", startRef: "main", prBase: "main",
		runId: "resume-1", branch: "feat/resume-1", worktree: join(fixture.root, "resume-1"),
	});

	const first = await openRun(ctxFor(repo, "resume-1", "proc-1", "same-session"));
	await first.apply({ kind: "propose", content: "Plan", scope: "src/a.ts" }, { processInstanceId: "proc-1", sessionId: "same-session", contextEpoch: 0 });
	const cand = first.inspect().candidate!;
	await first.apply({
		kind: "approve", source: "native-ui", approved: true, runId: "resume-1",
		digest: cand.digest, candidateRevision: cand.revision, ownerEpoch: first.inspect().ownerEpoch,
	}, { processInstanceId: "proc-1", sessionId: "same-session", contextEpoch: 0 });
	expect(first.admit({ toolCallId: "w1", effect: "write" }, { processInstanceId: "proc-1", sessionId: "same-session", contextEpoch: 0 }).allow).toBe(true);

	// Clean shutdown marks cleanRelease=true.
	await first.dispose({ clean: true });

	// Decision B: fresh local session entering the dedicated worktree after clean shutdown auto-inherits implementation authority.
	const resumed = await openRun(ctxFor(repo, "resume-1", "proc-2", "fresh-local-session"));
	kernels.push(resumed);
	expect(resumed.inspect()).toMatchObject({ readiness: "ready", waitingReason: null, phase: "implementation" });
	expect(resumed.admit({ toolCallId: "w2", effect: "write" }, { processInstanceId: "proc-2", sessionId: "fresh-local-session", contextEpoch: 0 }).allow).toBe(true);

	// Unclean shutdown (crash without { clean: true }) MUST stay fail-closed behind owner-authorization-required.
	await resumed.dispose();
	kernels.pop();
	const crashedResume = await openRun(ctxFor(repo, "resume-1", "proc-3", "after-crash"));
	kernels.push(crashedResume);
	expect(crashedResume.inspect()).toMatchObject({ readiness: "blocked", waitingReason: "owner-authorization-required" });
	expect(crashedResume.admit({ toolCallId: "w3", effect: "write" }, { processInstanceId: "proc-3", sessionId: "after-crash", contextEpoch: 0 }).allow).toBe(false);
});

test("same-process context.handoff clears wrap-up latch and keeps writes authorized without re-lockout", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	const repo = await prepare({
		repo: fixture.source, remote: "origin", startRef: "main", prBase: "main",
		runId: "clear-1", branch: "feat/clear-1", worktree: join(fixture.root, "clear-1"),
	});
	const b0 = { processInstanceId: "proc", sessionId: "sess", contextEpoch: 0 };
	const kernel = await openRun({ repo, runId: "clear-1", buildId: "v2-build", mode: "owner", binding: b0 });
	kernels.push(kernel);
	await kernel.apply({ kind: "propose", content: "Plan", scope: "src/a.ts" }, b0);
	const cand = kernel.inspect().candidate!;
	await kernel.apply({
		kind: "approve", source: "native-ui", approved: true, runId: "clear-1",
		digest: cand.digest, candidateRevision: cand.revision, ownerEpoch: kernel.inspect().ownerEpoch,
	}, b0);
	await kernel.apply({ kind: "context.wrapUp", mode: "finalizing_slice", atPct: 61, thresholdPct: 60 }, b0);
	expect(kernel.inspect().contextWrapUp).toMatchObject({ mode: "finalizing_slice", atPct: 61, checkpointed: false });

	const b1 = (await kernel.apply({ kind: "context.handoff", contextEpoch: 1 }, b0)).view;
	expect(b1.readiness).toBe("ready");
	expect(b1.contextWrapUp).toBeNull();
	expect(kernel.admit({ toolCallId: "w-after-clear", effect: "write" }, { ...b0, contextEpoch: 1 }).allow).toBe(true);
});

test("migrates v1 state.json to v2 with backup while preserving approvedScope", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	const repo = await prepare({
		repo: fixture.source, remote: "origin", startRef: "main", prBase: "main",
		runId: "mig-1", branch: "feat/mig-1", worktree: join(fixture.root, "mig-1"),
	});
	const runDir = join(repo.commonDir, "omp-feat-flow", "runs", "mig-1");
	const statePath = join(runDir, "state.json");
	const kernel = await openRun(ctxFor(repo, "mig-1", "p1"));
	await kernel.apply({ kind: "propose", content: "Legacy Plan", scope: "src/legacy.ts" }, { processInstanceId: "p1", sessionId: "p1", contextEpoch: 0 });
	const cand = kernel.inspect().candidate!;
	await kernel.apply({
		kind: "approve", source: "native-ui", approved: true, runId: "mig-1",
		digest: cand.digest, candidateRevision: cand.revision, ownerEpoch: kernel.inspect().ownerEpoch,
	}, { processInstanceId: "p1", sessionId: "p1", contextEpoch: 0 });
	await kernel.dispose();

	// Overwrite state.json with a v1 schema snapshot.
	const v2State = readRunState(statePath)!;
	const v1Raw = {
		schemaVersion: 1,
		runId: v2State.runId,
		repoIdentity: v2State.repoIdentity,
		commonDir: v2State.commonDir,
		worktree: v2State.worktree,
		branch: v2State.branch,
		git: v2State.git,
		startSha: v2State.startSha,
		currentIntegrationSha: v2State.currentIntegrationSha,
		loadedBuildId: "v1-build",
		ownerEpoch: v2State.ownerEpoch,
		owner: { processInstanceId: "p1", sessionId: "p1", contextEpoch: 0, epoch: 1 },
		revision: v2State.revision,
		phase: "implementation",
		issue: "DESK-99",
		workspace: { workspaceId: null, verified: false, continuation: "cd w && omp", handoff: "not-switched" },
		currentTask: null,
		knowledgeCandidate: null,
		candidateRevision: v2State.candidateRevision,
		candidate: {
			digest: cand.digest, revision: cand.revision, scope: cand.scope, contentPath: cand.contentPath,
			configDigest: v2State.scopePolicyDigest, inputRevision: v2State.inputRevision,
		},
		approvedScope: {
			digest: cand.digest, revision: cand.revision, scope: cand.scope, contentPath: cand.contentPath,
			configDigest: v2State.scopePolicyDigest, inputRevision: v2State.inputRevision,
		},
		project: null,
		operations: [],
		lastIntentDigest: v2State.lastIntentDigest,
		consumedIntents: v2State.consumedIntents,
		outbox: v2State.outbox,
		grilling: null,
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "b", test: "t", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
		proofs: [],
		readiness: "ready",
		waitingReason: null,
		configDigest: v2State.scopePolicyDigest,
		inputRevision: v2State.inputRevision,
	};
	await writeFile(statePath, JSON.stringify(v1Raw) + "\n");

	const reopened = await openRun(ctxFor(repo, "mig-1", "p2"));
	kernels.push(reopened);
	expect(existsSync(join(runDir, "state.v1.bak.json"))).toBe(true);
	const view = reopened.inspect();
	expect(view.schemaVersion).toBe(2);
	expect(view.issue).toBe("DESK-99");
	expect(view.approvedScope?.digest).toBe(cand.digest);
	expect(view.plan?.slices[0]?.status).toBe("pending");
	expect(view.consumedRequestIds).toEqual([]);
	expect(view.deliveryGateEpoch).toBe(0);
	expect(view.knowledgeGateEpoch).toBe(0);

	// Unknown schemaVersion still throws RunStateSchemaError.
	await writeFile(statePath, JSON.stringify({ ...v1Raw, schemaVersion: 99 }));
	expect(() => readRunState(statePath)).toThrow(RunStateSchemaError);
});

test("linear-issue operation.settle binds issue and issueId atomically inside one transaction", async () => {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	const repo = await prepare({
		repo: fixture.source, remote: "origin", startRef: "main", prBase: "main",
		runId: "lin-1", branch: "feat/lin-1", worktree: join(fixture.root, "lin-1"),
	});
	const b = { processInstanceId: "p", sessionId: "p", contextEpoch: 0 };
	const kernel = await openRun(ctxFor(repo, "lin-1", "p"));
	kernels.push(kernel);
	const op = { id: "linear-issue-lin-1", type: "linear-issue" as const, target: "team-1", intentDigest: "a".repeat(64) };
	await kernel.apply({ kind: "operation.prepare", operation: op }, b);
	await kernel.apply({ kind: "operation.dispatch", operationId: op.id }, b);
	await kernel.apply({
		kind: "operation.settle",
		operationId: op.id,
		outcome: "applied",
		receipt: { target: op.target, intentDigest: op.intentDigest, reference: "DESK-42" },
		boundIssue: { identifier: "DESK-42", id: "uuid-42" },
	}, b);
	expect(kernel.inspect()).toMatchObject({ issue: "DESK-42", issueId: "uuid-42", readiness: "ready" });
});
