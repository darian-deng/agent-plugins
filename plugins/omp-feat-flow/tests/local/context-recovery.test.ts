import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFlow, type FlowController, type NativeHost } from "../../src/flow";
import { prepare } from "../../src/git";
import { openRun, provisionRun, readRunState, UnsupportedWorkspaceHostError, type HostBinding, type RequestIntent, type RunKernel } from "../../src/run";
import { buildRecoveryBrief } from "../../src/steering";
import { gitFixture, type GitFixture } from "../support/git-fixture";

const fixtures: GitFixture[] = [];
const kernels: RunKernel[] = [];
const flows: FlowController[] = [];
afterEach(async () => {
	for (const flow of flows.splice(0)) await flow.dispose();
	for (const kernel of kernels.splice(0)) await kernel.dispose();
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});
const sessionA = "11111111-1111-4111-8111-111111111111";
const sessionB = "22222222-2222-4222-8222-222222222222";
const plan = { activities: [], slices: [{ id: "s1", behavior: "retain rules", test: "all rules survive", dependsOn: [] }], invariant: "single writer" };
const answers = (["goals", "non-goals", "business-boundary", "error-path", "acceptance"] as const).map(category => ({ category, answer: category }));

function binding(kernel: RunKernel): HostBinding {
	const owner = kernel.inspect().owner!;
	return { processInstanceId: owner.processInstanceId, sessionId: owner.sessionId, contextEpoch: owner.contextEpoch };
}
function submit(kernel: RunKernel, intent: RequestIntent, requestId: string) {
	return kernel.apply({ kind: "request.submit", requestId, expectedRevision: kernel.inspect().revision, intent }, binding(kernel));
}
async function fixtureFor(id: string) {
	const fixture = await gitFixture(); fixtures.push(fixture);
	const repo = await prepare({ repo: fixture.source, remote: "origin", startRef: "main", prBase: "main", runId: id,
		branch: `feat/${id}`, worktree: join(fixture.root, id) });
	await provisionRun({ repo, runId: id, buildId: "clear-test", initialTask: "retain original product rules" });
	const runDir = join(repo.commonDir, "omp-feat-flow", "runs", id);
	const sourceRoot = join(fixture.root, "session-a");
	await mkdir(join(sourceRoot, "local"), { recursive: true });
	const kernel = await openRun({ repo, runId: id, buildId: "clear-test", mode: "owner",
		binding: { processInstanceId: "process-a", sessionId: sessionA, contextEpoch: 0 }, artifactsDir: () => sourceRoot });
	kernels.push(kernel);
	return { fixture, repo, runDir, sourceRoot, kernel, statePath: join(runDir, "state.json") };
}
function recoveredFlow(cwd: string, sessionId: string, sourceRoot: string) {
	const host: NativeHost = {
		cwd: () => cwd, sessionId: () => sessionId, processInstanceId: `process-${sessionId}`, buildId: "clear-test",
		notify: () => {}, confirm: async () => { throw new Error("recovery must not approve anything"); },
		modelStatus: async () => ({ ready: true, reason: "ready", provider: "test", model: "test", guidance: null }),
		workspace: { kind: "none" }, installedRelease: async () => null, activeTools: () => [],
		helperSdk: () => { throw new Error("not a review or implementation"); }, modelRegistry: () => undefined, model: () => undefined,
		contextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
		artifactsDir: sourceId => sourceId === sessionA ? sourceRoot : null,
	};
	const flow = createFlow(host); flows.push(flow); return flow;
}
async function checkpoint(kernel: RunKernel, currentState = "ready to resume") {
	await kernel.apply({ kind: "context.wrapUp", mode: "wrap_up", atPct: 56, thresholdPct: 55 }, binding(kernel));
	await submit(kernel, { kind: "checkpoint", reason: "context-wrap-up", activeSliceId: null, currentState,
		remainingInSlice: "finish the fidelity audit, not implementation" }, "checkpoint");
}

test("ACP new-session takeover repairs legacy reclaimed checkpoint and persists full local and agent sources", async () => {
	const f = await fixtureFor("legacy-clear");
	await writeFile(join(f.sourceRoot, "local", "notes.md"), "# Original rules\nDo not lose the final business exception.\nagent://Audit");
	await writeFile(join(f.sourceRoot, "Audit.md"), "# Audit\nFull audit verdict: REVISE, not approval.\nlocal://notes.md");
	await submit(f.kernel, { kind: "boundaries", decided: answers, open: [] }, "boundaries");
	await submit(f.kernel, { kind: "plan", plan, scope: "original specification", summary: "unapproved plan" }, "plan");
	const candidate = f.kernel.inspect().candidate!;
	await checkpoint(f.kernel, "local://notes.md");
	await f.kernel.dispose({ clean: true });
	const old = readRunState(f.statePath)!;
	delete old.contextWrapUp!.sourceSessionId;
	old.handoff!.currentState = "local://notes.md";
	old.handoff!.remainingInSlice = "agent://Audit";
	old.ownerEpoch += 1;
	old.owner = { processInstanceId: "already-reclaimed", sessionId: sessionB, contextEpoch: 0, epoch: old.ownerEpoch, cleanRelease: true };
	old.revision += 1;
	await writeFile(f.statePath, JSON.stringify(old));
	const flow = recoveredFlow(f.repo.worktree, sessionB, f.sourceRoot);
	await flow.lifecycle({ type: "session_start" });
	const view = flow.context().view!;
	expect(view.contextWrapUp).toBeNull();
	expect(view.owner?.contextEpoch).toBeGreaterThan(0);
	expect(view.approvedScope).toBeNull();
	expect(view.candidate?.digest).toBe(candidate.digest);
	expect(view.pendingGate).toMatchObject({ kind: "plan-approval", candidateDigest: candidate.digest });
	expect(view.gateToken?.contextEpoch).toBe(view.owner?.contextEpoch);
	expect(flow.consumeContextResume()).toBe(true);
	expect(flow.consumeContextResume()).toBe(false);
	expect(flow.beforeTool({ toolCallId: "after-clear", toolName: "write", input: { path: "local://continue.md", content: "audit" } }).allow).toBe(true);
	expect(view.handoff?.artifactWarnings).toEqual([]);
	await rm(f.sourceRoot, { recursive: true });
	expect(await readFile(view.handoff!.currentState, "utf8")).toContain("final business exception");
	expect(await readFile(view.handoff!.remainingInSlice!, "utf8")).toContain("Full audit verdict: REVISE");
	const brief = buildRecoveryBrief(view, { head: view.startSha, logOneline: [], dirtyFiles: [] }, null);
	expect(brief).not.toContain("local://notes.md");
	expect(brief).not.toContain("agent://Audit");
	expect(brief).toContain(candidate.contentPath);
	await flow.request({ kind: "checkpoint", reason: "manual", activeSliceId: null, currentState: "recovered fidelity audit" }, "resumed-checkpoint");
	expect(flow.context().view?.handoff?.currentState).toBe("recovered fidelity audit");
});

test("same-session restart and low usage cannot escape a saved context latch; real clear advances it", async () => {
	const f = await fixtureFor("same-session-clear");
	await checkpoint(f.kernel);
	await f.kernel.dispose({ clean: true });
	const flow = recoveredFlow(f.repo.worktree, sessionA, f.sourceRoot);
	await flow.lifecycle({ type: "session_start" });
	expect(flow.context().view?.contextWrapUp).toMatchObject({ checkpointed: true, sourceSessionId: sessionA });
	expect(flow.consumeContextResume()).toBe(false);
	expect(flow.beforeTool({ toolCallId: "still-old", toolName: "write", input: { path: "local://continue.md", content: "audit" } }))
		.toMatchObject({ allow: false, reason: "checkpoint-saved-awaiting-clear" });
	await flow.lifecycle({ type: "session_clear" });
	expect(flow.context().view?.contextWrapUp).toBeNull();
	expect(flow.context().view?.owner?.contextEpoch).toBe(1);
	expect(flow.consumeContextResume()).toBe(true);
});

for (const unknownOperation of [false, true]) test(`fresh context does not authorize an unclean owner or settle external effects (${unknownOperation})`, async () => {
	const f = await fixtureFor(`blocked-clear-${unknownOperation}`);
	await checkpoint(f.kernel);
	if (unknownOperation) {
		await f.kernel.apply({ kind: "operation.prepare", operation: { id: "external", type: "linear-state", target: "fixture", intentDigest: "d".repeat(64) } }, binding(f.kernel));
		await f.kernel.apply({ kind: "operation.dispatch", operationId: "external" }, binding(f.kernel));
	}
	await f.kernel.dispose();
	const flow = recoveredFlow(f.repo.worktree, sessionB, f.sourceRoot);
	await flow.lifecycle({ type: "session_start" });
	expect(flow.context().view?.contextWrapUp).toBeNull();
	expect(flow.context().readiness).toBe("blocked");
	expect(flow.context().waitingReason).toBe(unknownOperation ? "operation-result-unknown" : "owner-recovery");
	expect(flow.consumeContextResume()).toBe(false);
	expect(flow.beforeTool({ toolCallId: "not-authorized", toolName: "write", input: { path: "src/main.ts", content: "not authorized" } }).allow).toBe(false);
	if (unknownOperation) expect(flow.context().view?.operations[0]?.status).toBe("unknown");
});

test("legacy A to B to A provenance cannot be inferred from a later checkpoint or the overwritten owner", async () => {
	const f = await fixtureFor("ambiguous-clear");
	await checkpoint(f.kernel);
	await f.kernel.dispose({ clean: true });
	const old = readRunState(f.statePath)!;
	delete old.contextWrapUp!.sourceSessionId;
	old.outbox!.revision += 3;
	old.outbox!.actor.sessionId = sessionB;
	old.handoff!.updatedAtRevision = old.outbox!.revision + 1;
	old.revision = old.handoff!.updatedAtRevision;
	old.owner!.sessionId = sessionB;
	await writeFile(f.statePath, JSON.stringify(old));
	const flow = recoveredFlow(f.repo.worktree, sessionA, f.sourceRoot);
	await flow.lifecycle({ type: "session_start" });
	expect(flow.context().view?.contextWrapUp?.checkpointed).toBe(true);
	expect(flow.consumeContextResume()).toBe(false);
	expect(flow.stagePrompt()).toContain("Chat");
	expect(flow.stagePrompt()).toContain("owner");
});

test("owner-open source failure stays recoverable and explicitly records UNSAVED references", async () => {
	const f = await fixtureFor("failed-source-clear");
	await checkpoint(f.kernel);
	await f.kernel.dispose({ clean: true });
	const old = readRunState(f.statePath)!;
	old.handoff!.currentState = "local://secret.md";
	await writeFile(join(f.fixture.root, "outside.md"), "outside secret must not be copied");
	await symlink(join(f.fixture.root, "outside.md"), join(f.sourceRoot, "local", "secret.md"));
	await writeFile(f.statePath, JSON.stringify(old));
	const flow = recoveredFlow(f.repo.worktree, sessionB, f.sourceRoot);
	await flow.lifecycle({ type: "session_start" });
	expect(flow.context().readiness).toBe("ready");
	expect(flow.context().view?.contextWrapUp).toBeNull();
	expect(flow.context().view?.handoff?.currentState).toContain("UNSAVED");
	expect(flow.context().view?.handoff?.currentState).not.toContain("local://");
	expect(flow.context().view?.handoff?.artifactWarnings?.length).toBeGreaterThan(0);
	expect(buildRecoveryBrief(flow.context().view!, { head: f.repo.startSha, logOneline: [], dirtyFiles: [] }, null)).not.toContain("outside secret must not be copied");
});

test("future checkpoint security failure is atomic while missing references save explicit partial progress", async () => {
	const f = await fixtureFor("checkpoint-failure");
	await f.kernel.apply({ kind: "context.wrapUp", mode: "wrap_up", atPct: 56, thresholdPct: 55 }, binding(f.kernel));
	await writeFile(join(f.fixture.root, "outside.md"), "private");
	await symlink(join(f.fixture.root, "outside.md"), join(f.sourceRoot, "local", "secret.md"));
	const before = f.kernel.inspect();
	await expect(submit(f.kernel, { kind: "checkpoint", reason: "context-wrap-up", activeSliceId: null, currentState: "local://secret.md" }, "bad")).rejects.toThrow();
	expect(f.kernel.inspect()).toEqual(before);
	await submit(f.kernel, { kind: "checkpoint", reason: "context-wrap-up", activeSliceId: null, currentState: "Work remains: local://missing.md" }, "partial");
	expect(f.kernel.inspect().handoff?.currentState).toContain("UNSAVED");
	expect(f.kernel.inspect().handoff?.artifactWarnings).toHaveLength(1);
	expect(f.kernel.inspect().contextWrapUp?.checkpointed).toBe(true);
});

for (const schemaVersion of [1, 2]) test(`unsupported workspace v${schemaVersion} refusal leaves state and directory unchanged`, async () => {
	const f = await fixtureFor(`unsupported-${schemaVersion}`);
	await f.kernel.dispose({ clean: true });
	const state = readRunState(f.statePath)!;
	const raw = { ...state, schemaVersion, workspace: { workspaceId: "retired-workspace", verified: true, continuation: "omp", handoff: "old" } };
	await writeFile(f.statePath, JSON.stringify(raw));
	const before = await readFile(f.statePath, "utf8");
	const files = (await readdir(f.runDir)).sort();
	expect(() => readRunState(f.statePath)).toThrow(UnsupportedWorkspaceHostError);
	await expect(openRun({ repo: f.repo, runId: f.repo.runId, buildId: "clear-test", mode: "owner",
		binding: { processInstanceId: "new", sessionId: sessionB, contextEpoch: 0 } })).rejects.toThrow(f.statePath);
	expect(await readFile(f.statePath, "utf8")).toBe(before);
	expect((await readdir(f.runDir)).sort()).toEqual(files);
});
