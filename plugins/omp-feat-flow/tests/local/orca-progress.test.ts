import { expect, test } from "bun:test";
import { OrcaProgress } from "../../src/orca-progress";
import type { RunView } from "../../src/run";
import type { Run } from "../../src/workspace";

const root = "/fixture/progress/tree";
const commonDir = "/fixture/progress/source/.git";
const workspaceId = `repo-progress::${root}`;
const address = { environment: "local" as const, worktree: `id:${workspaceId}` };
const issueUrl = "https://linear.app/acme/issue/DESK-42/fix-progress";
const prUrl = "https://github.com/acme/desktop/pull/42";
const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });

function view(): RunView {
	return {
		schemaVersion: 2, runId: "progress-one", repoIdentity: commonDir, commonDir, worktree: root,
		branch: "feat/progress", git: { remote: "origin", prBase: "main", privateStartRef: "refs/omp/progress", worktreeGitDir: `${commonDir}/worktrees/progress` },
		startSha: "a".repeat(40), currentIntegrationSha: "a".repeat(40), loadedBuildId: "progress-test", methodDigest: null,
		ownerEpoch: 1, owner: null, ownerStatus: "self", revision: 1, phase: "implementation", issue: null, issueId: null,
		workspace: { host: "orca", orca: { workspaceId, address, identity: "identity-progress", launchState: "started" }, workspaceId,
			ownedByRun: true, verified: true, continuation: "omp", handoff: "started" },
		initialTask: "Progress", currentTask: "Progress", knowledgeCandidate: null, candidateRevision: 0, candidate: null, approvedScope: null,
		project: { config: { schemaVersion: 2, revision: 1, git: { prBase: "main" }, github: { repository: "acme/desktop" }, linear: null }, revision: 1, policyDigest: "p", legacyV1: false },
		operations: [], lastIntentDigest: null, consumedIntents: [], consumedRequestIds: [], deliveryGateEpoch: 0, knowledgeGateEpoch: 0,
		outbox: null, grilling: null, boundaryRevisions: [], plan: null, profile: null, alignmentDocPath: null, techDesignHtmlPath: null,
		gateToken: null, pendingGate: null, midCheckpointAfterSliceId: null, midCheckpointCompleted: false, pendingAmendment: null,
		coldReadProof: null, autoDeliverGrant: null, deliveryReceipt: null, syncContext: null, syncConflict: null, lastRecoveryNotice: null,
		contextWrapUp: null, handoff: null, proofs: [], historyProofs: [], deliveredAt: null, readiness: "ready", waitingReason: null,
		scopePolicyDigest: "p", configDigest: "p", inputRevision: 1,
	};
}

const commands = [
	["status", []], ["agent-context", []], ["agent installed", []],
	["worktree show", ["worktree"]], ["worktree ps", ["limit"]],
	["worktree create", ["repo", "branch", "base-branch", "name", "comment", "no-parent", "setup", "activate", "retry-request"]],
	["worktree set", ["worktree", "comment", "workspace-status"]],
	["repo list", []], ["repo add", ["path", "kind"]], ["repo set", ["repo", "external-worktree-visibility"]],
	["agent list", ["worktree"]], ["agent show", ["id"]],
	["agent launch", ["worktree", "agent", "prompt", "focus", "retry-launch"]],
	["agent send", ["retry-request"]],
	["terminal list", ["worktree", "limit"]], ["terminal show", ["terminal"]], ["terminal close", ["terminal"]],
	["reference add", ["worktree", "url"]],
] satisfies Array<[string, string[]]>;

function harness(options: { wrongRepo?: boolean; wrongIdentity?: boolean; status?: string; comment?: string; root?: string; commonDir?: string; identity?: string } = {}) {
	const targetRoot = options.root ?? root;
	const targetCommonDir = options.commonDir ?? commonDir;
	const targetId = `repo-progress::${targetRoot}`;
	const targetAddress = { environment: "local" as const, worktree: `id:${targetId}` };
	const calls: string[][] = [];
	const references = new Set<string>();
	let comment = options.comment ?? "My notes";
	let status = options.status ?? "in-progress";
	let failComment = 0;
	let failReference = 0;
	let failShow = false;
	const run: Run = async (command, args) => {
		calls.push([command, ...args]);
		if (command === "git") {
			expect(args).toEqual(["-C", targetRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
			return { code: 0, stdout: `${options.wrongRepo ? "/fixture/foreign/.git" : targetCommonDir}\n`, stderr: "" };
		}
		if (args[0] === "agent-context") expect(args).toEqual(["agent-context", "--json"]);
		else expect(args.slice(-3)).toEqual(["--environment", "local", "--json"]);
		const action = args.slice(0, 2).join(" ");
		if (args[0] === "status") return ok({ target: { kind: "local" }, runtime: { state: "ready", reachable: true, runtimeId: "progress-runtime",
			capabilities: ["agent.launch.v2", "agent.launch.replay.v1", "agent.launch.prompt-carry.v1", "worktree.create-idempotency.v1", "worktree.create-replay-only.v1"] }, graph: { state: "ready" } });
		if (args[0] === "agent-context") return { code: 0, stdout: JSON.stringify({ schemaVersion: 1, commands: commands.map(([name, flags]) => ({
			command: name, path: name.split(" "), flags: [...flags, ...(name === "agent-context" ? [] : ["environment"]), "json"],
			positionalArgs: name === "reference add" ? ["url"] : [],
		})) }), stderr: "" };
		if (action === "agent installed") return ok({ agents: [{ id: "omp", name: "OMP", default: true }] });
		if (action === "worktree show") {
			expect(args[args.indexOf("--worktree") + 1]).toBe(targetAddress.worktree);
			if (failShow) throw new Error("x".repeat(2000));
			return ok({ worktree: { id: targetId, path: targetRoot, address: targetAddress, identity: options.wrongIdentity ? "foreign-identity" : options.identity ?? "identity-progress", hostId: "local", comment, workspaceStatus: status } });
		}
		if (action === "worktree set") {
			expect(args[args.indexOf("--worktree") + 1]).toBe(targetAddress.worktree);
			if (args.includes("--comment")) {
				if (failComment-- > 0) throw new Error("metadata unavailable");
				comment = args[args.indexOf("--comment") + 1]!;
			}
			if (args.includes("--workspace-status")) status = args[args.indexOf("--workspace-status") + 1]!;
			return ok({});
		}
		if (action === "reference add") {
			if (failReference-- > 0) throw new Error("reference unavailable");
			expect(args[args.indexOf("--worktree") + 1]).toBe(targetAddress.worktree);
			const url = args[2]!;
			expect(url.startsWith("https://")).toBe(true);
			references.add(url);
			return ok({});
		}
		throw new Error(`Forbidden host action ${args.join(" ")}`);
	};
	return { run, calls, references, comment: () => comment, status: () => status,
		editComment: (text: string) => { comment = text; }, failComment: () => { failComment = 1; },
		failReference: (count = 1) => { failReference = count; }, failShow: () => { failShow = true; },
		writes: () => calls.filter(c => (c[1] === "worktree" && c[2] === "set") || (c[1] === "reference" && c[2] === "add")),
	};
}

function delivered(v: RunView, url = prUrl) {
	v.deliveryReceipt = { expectedRemoteTip: null, targetHead: "a".repeat(40), repository: "acme/desktop", branch: v.branch, prBase: "main",
		steps: { push: "settled", pr: "settled", linearState: "not-started", linearComment: "not-started" }, pr: { number: 42, url } };
}

test("phase, gates, readiness and slice progress update the native projection without revision chatter", async () => {
	const h = harness({ status: "todo" }); const v = view(); const progress = new OrcaProgress(h.run);
	expect(await progress.sync(v, true)).toEqual([]);
	expect(h.status()).toBe("in-progress");
	expect(h.comment()).toContain("implementation");
	const initialCalls = h.calls.length;
	v.revision++; v.inputRevision++; v.waitingReason = "unrelated bookkeeping";
	expect(await progress.sync(v, true)).toEqual([]);
	expect(h.calls).toHaveLength(initialCalls);
	v.pendingGate = { kind: "checkpoint-review", candidateDigest: "approved" };
	await progress.sync(v, true);
	expect(h.status()).toBe("in-review");
	expect(h.comment()).toContain("checkpoint-review");
	v.pendingGate = null; v.readiness = "blocked";
	v.plan = { activities: [], slices: [{ id: "s1", behavior: "behavior", test: "works", dependsOn: [], status: "partial" }], invariant: "serial slices" };
	await progress.sync(v, true);
	expect(h.status()).toBe("in-progress");
	expect(h.comment()).toContain("blocked"); expect(h.comment()).toContain("s1:partial");
	v.phase = "delivered"; await progress.sync(v, true);
	expect(h.status()).toBe("completed");
});

test("custom board status remains user-owned while only this run's marker lines are replaced", async () => {
	const notes = "My notes\n[omp-feat-flow-intent:progress-one:unique]\n[omp-feat-flow:progress-two] other run\n[omp-feat-flow:progress-one] old\n[omp-feat-flow:progress-one] duplicate\nTail";
	const h = harness({ status: "customer-follow-up", comment: notes }); const v = view();
	const progress = new OrcaProgress(h.run);
	await progress.sync(v, true);
	expect(h.status()).toBe("customer-follow-up");
	expect(h.writes().every(c => !c.includes("--workspace-status"))).toBe(true);
	expect(h.comment()).toContain("My notes\n[omp-feat-flow-intent:progress-one:unique]\n[omp-feat-flow:progress-two] other run\n");
	expect(h.comment()).toContain("\nTail");
	expect(h.comment().split("\n").filter(line => line.startsWith("[omp-feat-flow:progress-one]"))).toHaveLength(1);
	h.editComment(`${h.comment()}\nA later user note`); v.phase = "delivery";
	await progress.sync(v, true);
	expect(h.comment()).toContain("A later user note");
});

test("a second run preserves the first run projection and the provisioning intent", async () => {
	const h = harness({ comment: "[omp-feat-flow-intent:private]\nUser text" });
	const progress = new OrcaProgress(h.run); const first = view();
	await progress.sync(first, true);
	const second = { ...first, runId: "progress-two", phase: "delivery" as const };
	await progress.sync(second, true);
	expect(h.comment()).toContain("[omp-feat-flow:progress-one]");
	expect(h.comment()).toContain("[omp-feat-flow:progress-two]");
	expect(h.comment()).toContain("[omp-feat-flow-intent:private]");
});

test("resolved exact issue and settled project PR references are each added once across phases", async () => {
	const h = harness(); const v = view(); v.issue = "DESK-42"; delivered(v);
	let resolutions = 0;
	const progress = new OrcaProgress(h.run, async () => { resolutions++; return issueUrl; });
	expect(await progress.sync(v, true)).toEqual([]);
	expect([...h.references]).toEqual([issueUrl, prUrl]);
	const initialCalls = h.calls.length;
	v.revision++;
	expect(await progress.sync(v, true)).toEqual([]);
	expect(h.calls).toHaveLength(initialCalls);
	expect(resolutions).toBe(1);
	v.phase = "delivery"; await progress.sync(v, true); v.phase = "delivered"; await progress.sync(v, true);
	expect(h.calls.filter(c => c[1] === "reference" && c[2] === "add")).toHaveLength(2);
	expect(resolutions).toBe(1);
});

test("issue URL cache is scoped to the current run and Git common directory", async () => {
	const rootB = "/fixture/second/tree";
	const commonB = "/fixture/second/source/.git";
	const idB = `repo-progress::${rootB}`;
	const addressB = { environment: "local" as const, worktree: `id:${idB}` };
	const a = harness();
	const b = harness({ root: rootB, commonDir: commonB, identity: "identity-second" });
	const first = view(); first.issue = "DESK-42";
	const second = view();
	second.runId = "progress-two"; second.commonDir = commonB; second.repoIdentity = commonB; second.worktree = rootB; second.issue = "DESK-42";
	second.workspace = { ...second.workspace!, workspaceId: idB, orca: { ...second.workspace!.orca, workspaceId: idB, address: addressB, identity: "identity-second" } };
	const run: Run = (command, args) => command === "git"
		? (args[1] === rootB ? b.run(command, args) : a.run(command, args))
		: (args.includes(addressB.worktree) ? b.run(command, args) : a.run(command, args));
	const secondUrl = "https://linear.app/second-workspace/issue/DESK-42/another-project";
	let lookups = 0;
	const progress = new OrcaProgress(run, async () => ++lookups === 1 ? issueUrl : secondUrl);
	expect(await progress.sync(first, true)).toEqual([]);
	expect(await progress.sync(second, true)).toEqual([]);
	expect(lookups).toBe(2);
	expect(a.references).toEqual(new Set([issueUrl]));
	expect(b.references).toEqual(new Set([secondUrl]));
	second.phase = "delivery";
	await progress.sync(second, true);
	expect(lookups).toBe(2);
});

test("issue keys alone never guess URLs, but an applied settled Linear URL receipt is usable", async () => {
	const h = harness(); const v = view(); v.issue = "DESK-42";
	const progress = new OrcaProgress(h.run);
	const warnings = await progress.sync(v, true);
	expect(warnings.length).toBeGreaterThan(0);
	expect(warnings.every(w => w.length <= 400)).toBe(true);
	expect(h.references.size).toBe(0);
	v.operations = [{ id: "linear-one", type: "linear-issue", target: "team", intentDigest: "intent", status: "settled", ownerEpoch: 1,
		configDigest: "p", inputRevision: 1, approvalDigest: null, failureReason: null, outcome: "applied",
		receipt: { target: "team", intentDigest: "intent", reference: issueUrl } }];
	await progress.sync(v, true); expect([...h.references]).toEqual([issueUrl]);
	const h2 = harness(); const second = view(); second.issue = "DESK-42";
	second.operations = v.operations.map(operation => ({ ...operation, type: "linear-state", status: "dispatched" }));
	const other = new OrcaProgress(h2.run);
	await other.sync(second, true); expect(h2.references.size).toBe(0);
	second.operations = second.operations.map(operation => ({ ...operation, status: "settled" }));
	await other.sync(second, true); expect([...h2.references]).toEqual([issueUrl]);
});

test("foreign, unproved and malformed links are never attached", async () => {
	for (const [linear, pr] of [
		["https://linear.app/acme/issue/DESK-420/wrong", "https://github.com/foreign/desktop/pull/42"],
		["https://linear.app.evil/acme/issue/DESK-42", "https://github.com.evil/acme/desktop/pull/42"],
		["https://user@linear.app/acme/issue/DESK-42", "https://github.com/acme/desktop/pull/420"],
		["http://linear.app/acme/issue/DESK-42", "http://github.com/acme/desktop/pull/42"],
	]) {
		const h = harness(); const v = view(); v.issue = "DESK-42"; delivered(v, pr);
		await new OrcaProgress(h.run, async () => linear ?? null).sync(v, true);
		expect(h.references.size).toBe(0);
	}
	const h = harness(); const v = view(); delivered(v); v.deliveryReceipt!.steps.pr = "in-flight";
	await new OrcaProgress(h.run).sync(v, true); expect(h.references.size).toBe(0);
});

test("enterprise PR links require the configured exact host and repository", async () => {
	const h = harness(); const v = view();
	v.project!.config.github = { host: "github.acme.test", repository: "acme/desktop" };
	delivered(v, "https://github.acme.test/acme/desktop/pull/42");
	await new OrcaProgress(h.run).sync(v, true);
	expect([...h.references]).toEqual(["https://github.acme.test/acme/desktop/pull/42"]);
});

test("metadata failures stay bounded and retry without duplicating successful references", async () => {
	const h = harness(); const v = view(); v.issue = "DESK-42"; delivered(v);
	const progress = new OrcaProgress(h.run, async () => issueUrl);
	h.failComment(); h.failReference();
	const warnings = await progress.sync(v, true);
	expect(warnings.length).toBeGreaterThan(0); expect(warnings.length).toBeLessThanOrEqual(3);
	expect(warnings.every(w => w.length <= 400)).toBe(true);
	expect(h.references.has(prUrl)).toBe(true);
	expect(await progress.sync(v, true)).toEqual([]);
	expect(h.comment()).toContain("[omp-feat-flow:progress-one]");
	expect([...h.references].sort()).toEqual([issueUrl, prUrl].sort());
	expect(h.calls.filter(c => c[1] === "reference" && c[2] === "add" && c.includes(prUrl))).toHaveLength(1);
	const count = h.calls.length; await progress.sync(v, true); expect(h.calls).toHaveLength(count);
});

test("only verified follow-up receipts attach exact project links", async () => {
	const h = harness(); const v = view(); delivered(v);
	v.deliveryReceipt!.pendingLinearFollowUps = [
		{ number: 43, url: "https://github.com/acme/desktop/pull/43", branch: "feat/follow-up" },
		{ number: 44, url: "https://github.com/foreign/desktop/pull/44", branch: "feat/foreign" },
	];
	const progress = new OrcaProgress(h.run);
	await progress.sync(v, true);
	expect([...h.references]).toEqual([prUrl]);
	v.deliveryReceipt!.metadataVerified = true;
	await progress.sync(v, true);
	expect([...h.references]).toEqual([prUrl, "https://github.com/acme/desktop/pull/43"]);
	const absent = view(); delivered(absent); absent.project = null;
	const other = harness(); await new OrcaProgress(other.run).sync(absent, true);
	expect(other.references.size).toBe(0);
});

test("many independent metadata failures return at most three warnings and remain retryable", async () => {
	const h = harness(); const v = view(); delivered(v);
	v.deliveryReceipt!.metadataVerified = true;
	v.deliveryReceipt!.pendingLinearFollowUps = [43, 44, 45].map(number => ({
		number, url: `https://github.com/acme/desktop/pull/${number}`, branch: `feat/follow-up-${number}`,
	}));
	const progress = new OrcaProgress(h.run); h.failComment(); h.failReference(4);
	const warnings = await progress.sync(v, true);
	expect(warnings).toHaveLength(3);
	expect(warnings.every(w => w.length <= 400)).toBe(true);
	expect(h.references.size).toBe(0);
	expect(await progress.sync(v, true)).toEqual([]);
	expect([...h.references]).toEqual([prUrl, "https://github.com/acme/desktop/pull/43", "https://github.com/acme/desktop/pull/44", "https://github.com/acme/desktop/pull/45"]);
	expect(h.comment()).toContain("[omp-feat-flow:progress-one]");
});

test("an unresolved issue URL warns and retries resolution on the unchanged source projection", async () => {
	const h = harness(); const v = view(); v.issue = "DESK-42";
	let resolutions = 0;
	const progress = new OrcaProgress(h.run, async () => ++resolutions === 1 ? null : issueUrl);
	const warnings = await progress.sync(v, true);
	expect(warnings.length).toBeGreaterThan(0);
	expect(h.references.size).toBe(0);
	expect(await progress.sync(v, true)).toEqual([]);
	expect([...h.references]).toEqual([issueUrl]);
	expect(resolutions).toBe(2);
	const count = h.calls.length;
	expect(await progress.sync(v, true)).toEqual([]);
	expect(h.calls).toHaveLength(count);
	expect(resolutions).toBe(2);
});

test("a newly settled invalid PR warns without hiding later exact URL repair behind the cache", async () => {
	const h = harness(); const v = view(); const progress = new OrcaProgress(h.run);
	expect(await progress.sync(v, true)).toEqual([]);
	delivered(v, "https://github.com/foreign/desktop/pull/42");
	const warnings = await progress.sync(v, true);
	expect(warnings.length).toBeGreaterThan(0);
	expect(h.references.size).toBe(0);
	const count = h.calls.length;
	expect((await progress.sync(v, true)).length).toBeGreaterThan(0);
	expect(h.calls.length).toBeGreaterThan(count);
	v.deliveryReceipt!.pr = { number: 42, url: prUrl };
	expect(await progress.sync(v, true)).toEqual([]);
	expect([...h.references]).toEqual([prUrl]);
	const repairedCount = h.calls.length;
	expect(await progress.sync(v, true)).toEqual([]);
	expect(h.calls).toHaveLength(repairedCount);
});

test("a changed saved route identity cannot reuse a successful projection cache", async () => {
	const h = harness(); const v = view(); const progress = new OrcaProgress(h.run);
	expect(await progress.sync(v, true)).toEqual([]);
	const count = h.calls.length;
	v.workspace!.orca.identity = "changed-native-identity";
	expect((await progress.sync(v, true)).length).toBeGreaterThan(0);
	expect(h.calls.length).toBeGreaterThan(count);
	v.workspace!.orca.identity = "identity-progress";
	expect(await progress.sync(v, true)).toEqual([]);
	expect(h.calls.length).toBeGreaterThan(count + 1);
});

test("wrong Git repository or saved identity fails closed before metadata writes", async () => {
	for (const options of [{ wrongRepo: true }, { wrongIdentity: true }]) {
		const h = harness(options);
		const warnings = await new OrcaProgress(h.run).sync(view(), true);
		expect(warnings.length).toBeGreaterThan(0); expect(h.writes()).toEqual([]);
	}
});

test("observer and non-Orca runs perform zero I/O and transport failures never escape", async () => {
	const h = harness(); const progress = new OrcaProgress(h.run); const v = view();
	expect(await progress.sync(v, false)).toEqual([]);
	v.workspace = null; expect(await progress.sync(v, true)).toEqual([]); expect(h.calls).toEqual([]);
	const broken = harness(); broken.failShow();
	const warnings = await new OrcaProgress(broken.run).sync(view(), true);
	expect(warnings).toHaveLength(1); expect(warnings[0]!.length).toBeLessThanOrEqual(400); expect(broken.writes()).toEqual([]);
});
