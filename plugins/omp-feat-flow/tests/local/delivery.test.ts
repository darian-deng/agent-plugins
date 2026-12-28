import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliver, deliveryMarker, hasDeliveryMarker, type DeliveryPorts, type PullRequestHandle } from "../../src/delivery";
import { buildSpecContextForReview } from "../../src/delivery-saga";
import type { RunView } from "../../src/run";
import { upsertBugControllerMetadata } from "../../src/linear";
import type { Proof, ProofCurrent } from "../../src/evidence";
import { git as realGit } from "../support/git-fixture";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function localRemote(): Promise<{ root: string; remote: string; worktree: string; head: string }> {
	const root = await mkdtemp(join(tmpdir(), "omp-feat-delivery-"));
	roots.push(root);
	const remote = join(root, "origin.git");
	const worktree = join(root, "wt");
	await realGit(root, ["init", "--bare", "--initial-branch=main", remote]);
	await realGit(root, ["init", "--initial-branch=main", worktree]);
	await writeFile(join(worktree, "a.txt"), "one\n");
	await realGit(worktree, ["add", "a.txt"]);
	await realGit(worktree, ["-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit", "-m", "base"]);
	await realGit(worktree, ["remote", "add", "origin", remote]);
	const head = (await realGit(worktree, ["rev-parse", "HEAD"])).trim();
	return { root, remote, worktree, head };
}

function gitPort(): DeliveryPorts["git"] {
	return async (args, cwd) => {
		const child = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		return { code, stdout, stderr };
	};
}

const current: ProofCurrent = {
	worktree: "/wt", base: "a".repeat(40), head: "b".repeat(40),
	candidateDigest: "c".repeat(64), configDigest: "d".repeat(64), inputRevision: 1,
};
const proof: Proof = { ...current, kind: "check", name: "unit", detail: "exit 0" };

test("stale evidence blocks delivery before any remote write", async () => {
	let gitCalls = 0;
	const ports: DeliveryPorts = {
		git: async () => { gitCalls += 1; return { code: 0, stdout: "", stderr: "" }; },
		github: { findPullRequests: async () => [], createPullRequest: async () => { throw new Error("must not create"); } },
		linear: { getIssue: async () => null, updateIssue: async () => { throw new Error("must not write"); } },
	};
	const receipt = await deliver({
		runId: "r", worktree: "/wt", remote: "origin", prBase: "staging", branch: "feat/r",
		head: "b".repeat(40), integrationBase: "a".repeat(40), issue: "DESK-1", title: "t", reviewState: "In Review",
		proofs: [proof], current: { ...current, base: "e".repeat(40) },
	}, ports);
	expect(receipt.outcome).toBe("blocked");
	expect(receipt.blockers[0]).toContain("review base");
	expect(gitCalls).toBe(0);
});

test("a lost create response reconciles the existing PR instead of creating a duplicate", async () => {
	const { worktree, head } = await localRemote();
	let creates = 0;
	const created: PullRequestHandle = { number: 7, url: "https://example.invalid/pr/7", headRefOid: head, body: deliveryMarker("r1") };
	const ports: DeliveryPorts = {
		git: gitPort(),
		github: {
			findPullRequests: async () => (creates > 0 ? [created] : []),
			createPullRequest: async () => { creates += 1; throw new Error("connection dropped after the server created the PR"); },
		},
		linear: { getIssue: async () => ({ identifier: "DESK-1", state: "Todo", hasMarker: false }), updateIssue: async () => {} },
	};
	const receipt = await deliver({
		runId: "r1", worktree, remote: "origin", prBase: "staging", branch: "feat/r1",
		head, integrationBase: head, issue: "DESK-1", title: "t", reviewState: "In Review",
		proofs: [{ ...proof, head, base: head, worktree }], current: { ...current, head, base: head, worktree },
	}, ports);
	expect(creates).toBe(1);
	expect(receipt.outcome).toBe("delivered");
	expect(receipt.pr?.number).toBe(7);
});

test("an already-applied Linear backwrite is settled by reading the issue, not by writing twice", async () => {
	const { worktree, head } = await localRemote();
	let updates = 0;
	const ports: DeliveryPorts = {
		git: gitPort(),
		github: {
			findPullRequests: async () => [{ number: 9, url: "u", headRefOid: head, body: deliveryMarker("r2") }],
			createPullRequest: async () => { throw new Error("must not create"); },
		},
		linear: {
			getIssue: async (_identifier: string, marker: string) => ({ identifier: "DESK-2", state: "In Review", hasMarker: marker === deliveryMarker("r2") }),
			updateIssue: async () => { updates += 1; },
		},
	};
	const receipt = await deliver({
		runId: "r2", worktree, remote: "origin", prBase: "staging", branch: "feat/r2",
		head, integrationBase: head, issue: "DESK-2", title: "t", reviewState: "In Review",
		proofs: [{ ...proof, head, base: head, worktree }], current: { ...current, head, base: head, worktree },
	}, ports);
	expect(receipt.outcome).toBe("delivered");
	expect(receipt.linear).toMatchObject({ identifier: "DESK-2", updated: false });
	expect(updates).toBe(0);
});

test("a marker is a whole token, so a longer run id cannot settle a shorter one", () => {
	expect(hasDeliveryMarker("body feat-flow-delivery:desk-1234 tail", deliveryMarker("desk-123"))).toBe(false);
	expect(hasDeliveryMarker("body feat-flow-delivery:desk-123 tail", deliveryMarker("desk-123"))).toBe(true);
	expect(hasDeliveryMarker("feat-flow-delivery:desk-1234", deliveryMarker("desk-1234"))).toBe(true);
});

test("a closed PR with the same head is not adopted; a new one is opened", async () => {
	const { worktree, head } = await localRemote();
	let creates = 0;
	const closed: PullRequestHandle = { number: 3, url: "https://example.invalid/pr/3", headRefOid: head, body: "", base: "staging", state: "CLOSED" };
	const opened: PullRequestHandle = { number: 4, url: "https://example.invalid/pr/4", headRefOid: head, body: "", base: "staging", state: "OPEN" };
	const ports: DeliveryPorts = {
		git: gitPort(),
		github: {
			findPullRequests: async () => (creates > 0 ? [opened] : [closed]),
			createPullRequest: async () => { creates += 1; return opened; },
		},
		linear: { getIssue: async () => ({ identifier: "DESK-9", state: "Todo", hasMarker: false }), updateIssue: async () => {} },
	};
	const proofFor = { ...proof, worktree, head, base: head };
	const receipt = await deliver({
		runId: "r9", worktree, remote: "origin", prBase: "staging", branch: "feat/r9",
		head, integrationBase: head, issue: "DESK-9", title: "t", reviewState: "In Review",
		proofs: [proofFor], current: { ...current, worktree, head, base: head },
	}, ports);
	expect(creates).toBe(1);
	expect(receipt.outcome).toBe("delivered");
	expect(receipt.pr?.number).toBe(4);
});

test("GitHub-only mode (issue null) opens PR and delivers cleanly without touching Linear", async () => {
	const { worktree, head } = await localRemote();
	let linearCalls = 0;
	const opened: PullRequestHandle = { number: 12, url: "https://example.invalid/pr/12", headRefOid: head, body: "", base: "staging", state: "OPEN" };
	const ports: DeliveryPorts = {
		git: gitPort(),
		github: { findPullRequests: async () => [], createPullRequest: async () => opened },
		linear: {
			getIssue: async () => { linearCalls += 1; return null; },
			updateIssue: async () => { linearCalls += 1; },
		},
	};
	const receipt = await deliver({
		runId: "r-gh", worktree, remote: "origin", prBase: "staging", branch: "feat/r-gh",
		head, integrationBase: head, issue: null, title: "t", reviewState: "In Review",
		proofs: [{ ...proof, worktree, head, base: head }], current: { ...current, worktree, head, base: head },
	}, ports);
	expect(receipt.outcome).toBe("delivered");
	expect(receipt.pr?.number).toBe(12);
	expect(receipt.linear).toBeNull();
	expect(linearCalls).toBe(0);
});

test("pinned expectedRemoteTip prevents blindly overwriting a concurrent remote push", async () => {
	const { worktree, head } = await localRemote();
	const gitOps: string[][] = [];
	const ports: DeliveryPorts = {
		git: async (args, cwd) => {
			gitOps.push(args);
			if (args[0] === "ls-remote") return { code: 0, stdout: `${"9".repeat(40)}\trefs/heads/feat/r-pin\n`, stderr: "" };
			return gitPort()(args, cwd);
		},
		github: { findPullRequests: async () => [], createPullRequest: async () => { throw new Error("must not create"); } },
		linear: { getIssue: async () => null, updateIssue: async () => {} },
	};
	const receipt = await deliver({
		runId: "r-pin", worktree, remote: "origin", prBase: "staging", branch: "feat/r-pin",
		head, integrationBase: head, issue: null, title: "t", reviewState: "In Review",
		expectedRemoteTip: "1".repeat(40),
		proofs: [{ ...proof, worktree, head, base: head }], current: { ...current, worktree, head, base: head },
	}, ports);
	expect(receipt.outcome).toBe("unknown");
	expect(receipt.detail).toContain("remote tip moved");
	expect(gitOps.some(op => op[0] === "push")).toBe(false);
});

test("upsertBugControllerMetadata preserves human description, enforces single Dev Branch / Feature PR, and appends Integration PRs on follow-up", () => {
	const baseDesc = "## 背景\n支持桌面端导出。\n\n## 验收标准\n- 导出正常";
	const first = upsertBugControllerMetadata(baseDesc, {
		devBranch: "feat/desk-1523",
		prUrl: "https://github.com/Plaud-AI/plaud-web/pull/7876",
	});
	expect(first).toBe(
		"## 背景\n支持桌面端导出。\n\n## 验收标准\n- 导出正常\n\nDev Branch: feat/desk-1523\nFeature PR: https://github.com/Plaud-AI/plaud-web/pull/7876\n",
	);
	// Idempotent when re-run with identical values
	expect(upsertBugControllerMetadata(first, {
		devBranch: "feat/desk-1523",
		prUrl: "https://github.com/Plaud-AI/plaud-web/pull/7876",
	})).toBe(first);
	// Follow-up PR on a followup branch keeps original Dev Branch & Feature PR intact and appends Integration PRs
	const second = upsertBugControllerMetadata(first, {
		devBranch: "feat/desk-1523-followup-1",
		prUrl: "https://github.com/Plaud-AI/plaud-web/pull/7890",
		isFollowUp: true,
	});
	expect(second).toContain("Dev Branch: feat/desk-1523\n");
	expect(second).not.toContain("feat/desk-1523-followup-1");
	expect(second).toContain("Feature PR: https://github.com/Plaud-AI/plaud-web/pull/7876\n");
	expect(second).toContain("Integration PRs: https://github.com/Plaud-AI/plaud-web/pull/7890\n");
	// Second follow-up PR appends to the same Integration PRs line without duplicating
	const third = upsertBugControllerMetadata(second, {
		devBranch: "feat/desk-1523-followup-2",
		prUrl: "https://github.com/Plaud-AI/plaud-web/pull/7901",
		isFollowUp: true,
	});
	expect(third).toContain("Integration PRs: https://github.com/Plaud-AI/plaud-web/pull/7890 https://github.com/Plaud-AI/plaud-web/pull/7901\n");
	// B3: follow-up on an issue with NO Dev Branch line yet must NOT write the followup branch as Dev Branch!
	const noBranchYet = upsertBugControllerMetadata("human description", {
		devBranch: "feat/desk-1523-followup-1",
		prUrl: "https://github.com/Plaud-AI/plaud-web/pull/7890",
		isFollowUp: true,
	});
	expect(noBranchYet).not.toContain("Dev Branch:");
	expect(noBranchYet).not.toContain("Feature PR:");
	expect(noBranchYet).toContain("Integration PRs: https://github.com/Plaud-AI/plaud-web/pull/7890\n");
	// Kimi B1: preserve Markdown link/note on Integration PRs:, non-URL Requirement PR:, CRLF, trailing spaces, and duplicate Integration lines
	const annotated = "Intro  \r\nRequirement PR: awaiting product link\r\nIntegration PRs: [PR 10](https://github.com/acme/app/pull/10) — keep QA note\r\nIntegration PRs: https://github.com/acme/app/pull/11\r\n";
	const annotatedDedup = upsertBugControllerMetadata(annotated, {
		devBranch: "feat/x",
		prUrl: "https://github.com/acme/app/pull/11",
		isFollowUp: true,
	});
	expect(annotatedDedup).toBe(annotated);
	const annotatedAdded = upsertBugControllerMetadata(annotated, {
		devBranch: "feat/x",
		prUrl: "https://github.com/acme/app/pull/12",
		isFollowUp: false,
	});
	expect(annotatedAdded).toBe(
		"Intro  \r\nRequirement PR: awaiting product link\r\nIntegration PRs: [PR 10](https://github.com/acme/app/pull/10) — keep QA note\r\nIntegration PRs: https://github.com/acme/app/pull/11\r\n\r\nDev Branch: feat/x\r\nFeature PR: https://github.com/acme/app/pull/12\r\n",
	);
	const integrationAdded = upsertBugControllerMetadata(annotated, {
		devBranch: "feat/x-followup",
		prUrl: "https://github.com/acme/app/pull/12",
		isFollowUp: true,
		originalBranch: "feat/x",
		originalPrUrl: "https://github.com/acme/app/pull/10",
	});
	expect(integrationAdded).toBe(
		"Intro  \r\nRequirement PR: awaiting product link\r\nIntegration PRs: [PR 10](https://github.com/acme/app/pull/10) — keep QA note https://github.com/acme/app/pull/12\r\nIntegration PRs: https://github.com/acme/app/pull/11\r\n\r\nDev Branch: feat/x\r\nFeature PR: https://github.com/acme/app/pull/10\r\n",
	);
	// Already satisfied CRLF + trailing blank line stays byte-for-byte unchanged
	const crlfSatisfied = "Body  \r\n\r\nDev Branch: feat/x\r\nFeature PR: https://github.com/acme/app/pull/10\r\n\r\n";
	expect(upsertBugControllerMetadata(crlfSatisfied, { devBranch: "feat/x", prUrl: "https://github.com/acme/app/pull/10" })).toBe(crlfSatisfied);
});

test("deliver forwards branch to linear.updateIssue for bug-controller metadata write", async () => {
	const { worktree, head } = await localRemote();
	const calls: Array<{ state: string; marker: string; prUrl?: string; branch?: string }> = [];
	const ports: DeliveryPorts = {
		git: gitPort(),
		github: {
			findPullRequests: async () => [{ number: 15, url: "https://github.com/acme/app/pull/15", headRefOid: head, body: "", base: "staging", state: "OPEN" }],
			createPullRequest: async () => { throw new Error("must not create"); },
		},
		linear: {
			getIssue: async () => ({ identifier: "DESK-15", state: "In Dev", hasMarker: false }),
			updateIssue: async (_id, input) => { calls.push(input); },
		},
	};
	const receipt = await deliver({
		runId: "r15", worktree, remote: "origin", prBase: "staging", branch: "feat/desk-15",
		head, integrationBase: head, issue: "DESK-15", title: "t", reviewState: "In QA",
		proofs: [{ ...proof, worktree, head, base: head }], current: { ...current, worktree, head, base: head },
	}, ports);
	expect(receipt.outcome).toBe("delivered");
	expect(calls).toEqual([{
		state: "In QA",
		marker: deliveryMarker("r15"),
		prUrl: "https://github.com/acme/app/pull/15",
		branch: "feat/desk-15",
	}]);
});

test("deliver with skipLinearBackwrite=true leaves linearState/linearComment not-started so MCP wrap-up runs", async () => {
	const { worktree, head } = await localRemote();
	const stepSnapshots: Array<{ linearState: string; linearComment: string }> = [];
	const ports: DeliveryPorts = {
		git: gitPort(),
		github: {
			findPullRequests: async () => [{ number: 16, url: "https://github.com/acme/app/pull/16", headRefOid: head, body: "", base: "staging", state: "OPEN" }],
			createPullRequest: async () => { throw new Error("must not create"); },
		},
		linear: {
			getIssue: async () => { throw new Error("must not call API"); },
			updateIssue: async () => { throw new Error("must not call API"); },
		},
	};
	const receipt = await deliver({
		runId: "r16", worktree, remote: "origin", prBase: "staging", branch: "feat/desk-16",
		head, integrationBase: head, issue: "DESK-16", title: "t", reviewState: "In QA",
		skipLinearBackwrite: true,
		proofs: [{ ...proof, worktree, head, base: head }], current: { ...current, worktree, head, base: head },
		onStepUpdate: s => { stepSnapshots.push({ linearState: s.linearState, linearComment: s.linearComment }); },
	}, ports);
	expect(receipt.outcome).toBe("delivered");
	expect(stepSnapshots.at(-1)).toEqual({ linearState: "not-started", linearComment: "not-started" });
});

test("deliver when hasMarker=true invokes reconcileMetadata to backfill v0.4.0 description without calling updateIssue", async () => {
	const { worktree, head } = await localRemote();
	let updateCalls = 0;
	const backfillCalls: Array<{ prUrl?: string; branch?: string }> = [];
	const ports: DeliveryPorts = {
		git: gitPort(),
		github: {
			findPullRequests: async () => [{ number: 17, url: "https://github.com/acme/app/pull/17", headRefOid: head, body: "", base: "staging", state: "OPEN" }],
			createPullRequest: async () => { throw new Error("must not create"); },
		},
		linear: {
			getIssue: async () => ({ identifier: "DESK-17", state: "In Review", hasMarker: true }),
			updateIssue: async () => { updateCalls += 1; },
			reconcileMetadata: async (_id, input) => { backfillCalls.push(input); },
		},
	};
	const receipt = await deliver({
		runId: "r17", worktree, remote: "origin", prBase: "staging", branch: "feat/desk-17",
		head, integrationBase: head, issue: "DESK-17", title: "t", reviewState: "In Review",
		proofs: [{ ...proof, worktree, head, base: head }], current: { ...current, worktree, head, base: head },
	}, ports);
	expect(receipt.outcome).toBe("delivered");
	expect(updateCalls).toBe(0);
	expect(backfillCalls).toEqual([{ prUrl: "https://github.com/acme/app/pull/17", branch: "feat/desk-17" }]);
});

test("deliver with skipLinearBackwrite=true and skipLinearReason=optional-no-credentials reports pending without claiming Linear MCP", async () => {
	const { worktree, head } = await localRemote();
	const ports: DeliveryPorts = {
		git: gitPort(),
		github: {
			findPullRequests: async () => [{ number: 18, url: "https://github.com/acme/app/pull/18", headRefOid: head, body: "", base: "staging", state: "OPEN" }],
			createPullRequest: async () => { throw new Error("must not create"); },
		},
		linear: {
			getIssue: async () => { throw new Error("must not call API"); },
			updateIssue: async () => { throw new Error("must not call API"); },
		},
	};
	const receipt = await deliver({
		runId: "r18", worktree, remote: "origin", prBase: "staging", branch: "feat/desk-18",
		head, integrationBase: head, issue: "DESK-18", title: "t", reviewState: "",
		skipLinearBackwrite: true,
		skipLinearReason: "optional-no-credentials",
		proofs: [{ ...proof, worktree, head, base: head }], current: { ...current, worktree, head, base: head },
	}, ports);
	expect(receipt.outcome).toBe("delivered");
	expect(receipt.detail).toContain("backwrite pending: no credentials");
	expect(receipt.detail).not.toContain("via Linear MCP");
});

test("buildSpecContextForReview includes canonical pointers and full AlignmentDocument summary fields", async () => {
	const dir = await mkdtemp(join(tmpdir(), "omp-feat-spec-ctx-"));
	roots.push(dir);
	const alignmentDocPath = join(dir, "alignment-doc.json");
	const approvedScopePath = join(dir, "approved-scope.json");
	await writeFile(alignmentDocPath, JSON.stringify({
		doc: {
			tldr: "Add bounded retry queue for outbound webhooks",
			problem: "Transient 503s drop webhook deliveries",
			goals: ["Retry transient 5xx up to 3 times"],
			nonGoals: ["No billing or payment changes"],
			placement: { summary: "Inside webhook dispatcher" },
			mechanism: {
				overview: "Enqueue failed deliveries into an in-memory bounded ring buffer with exponential backoff.",
				contracts: ["At-most-3 attempts per delivery ID"],
				failureModes: ["Queue full drops oldest expired entry"],
				persistenceOrMigration: "Add retry_count column with default 0.",
			},
			changeSurface: [
				{ path: "src/webhook/retry.ts", action: "add", summary: "Bounded ring buffer & backoff timer" },
			],
			decisions: [
				{ decision: "Storage backend", choice: "In-memory ring buffer", rejected: "Redis queue", rationale: "Zero extra infra", impact: "Retries reset on restart" },
			],
			risksAndAssumptions: ["Assumes webhook handlers are idempotent"],
			verification: "bun test tests/webhook-retry.test.ts",
		},
	}));
	const view = {
		alignmentDocPath,
		approvedScope: { scope: "src/webhook/retry.ts", contentPath: approvedScopePath, digest: "a".repeat(64) },
		initialTask: "Retry failed webhooks",
		boundaryRevisions: [],
		grilling: { decided: [{ category: "goals", answer: "Retry transient 5xx" }], open: [] },
		plan: { slices: [{ id: "s1", behavior: "Retry 503", test: "retry.test.ts", dependsOn: [], status: "done" }], invariant: "single writer" },
	} as unknown as RunView;

	const ctx = buildSpecContextForReview(view);
	expect(ctx).toContain(`Canonical Alignment Doc JSON: ${alignmentDocPath}`);
	expect(ctx).toContain(`Sealed Approved Scope: ${approvedScopePath}`);
	expect(ctx).toContain("Mechanism Overview: Enqueue failed deliveries");
	expect(ctx).toContain("Persistence / Migration: Add retry_count column");
	expect(ctx).toContain("Change Surface:");
	expect(ctx).toContain("[add] src/webhook/retry.ts");
	expect(ctx).toContain("Decisions:");
	expect(ctx).toContain("Storage backend => In-memory ring buffer");
	expect(ctx).toContain("Risks & Assumptions:");
	expect(ctx).toContain("Assumes webhook handlers are idempotent");
});

test("deliver with requiredReviews succeeds despite stale historical slice/host proofs and puts only current proofs in PR body", async () => {
	const h1 = "1".repeat(40);
	const h2 = "2".repeat(40);
	const baseSha = "a".repeat(40);
	const current = {
		worktree: "/w/repo",
		base: baseSha,
		head: h2,
		candidateDigest: "c".repeat(64),
		configDigest: "d".repeat(64),
		inputRevision: 2,
	};
	let createdBody = "";
	const ports: DeliveryPorts = {
		async git(args) {
			if (args[0] === "ls-remote") return { code: 0, stdout: "", stderr: "" };
			if (args[0] === "push") return { code: 0, stdout: "", stderr: "" };
			return { code: 1, stdout: "", stderr: "unexpected" };
		},
		github: {
			async findPullRequests() { return []; },
			async createPullRequest(input) {
				createdBody = input.body;
				return { number: 42, url: "https://github.com/o/r/pull/42", headRefOid: h2, body: input.body };
			},
		},
		linear: {
			async getIssue() { return null; },
			async updateIssue() {},
		},
	};

	const receipt = await deliver({
		runId: "run-multi-slice",
		worktree: "/w/repo",
		remote: "origin",
		prBase: "main",
		branch: "feat/multi-slice",
		head: h2,
		integrationBase: baseSha,
		issue: null,
		reviewState: "",
		title: "Multi-slice delivery",
		proofs: [
			{ ...current, head: h1, kind: "check", name: "slice:s1", detail: "s1 at h1" },
			{ ...current, head: h1, kind: "check", name: "host:test", detail: "test at h1" },
			{ ...current, head: h1, kind: "check", name: "host:typecheck", detail: "tsc at h1" },
			{ ...current, head: h2, kind: "check", name: "host:test", detail: "test at h2" },
			{ ...current, head: h2, kind: "review", name: "independent", detail: "ACCEPT h2" },
			{ ...current, head: h2, kind: "review", name: "sec-perf", detail: "ACCEPT h2" },
		],
		requiredReviews: ["independent", "sec-perf"],
		current,
	}, ports);

	expect(receipt.outcome).toBe("delivered");
	expect(createdBody).toContain("test at h2");
	expect(createdBody).toContain("review independent: ACCEPT h2");
	expect(createdBody).not.toContain("s1 at h1");
	expect(createdBody).not.toContain("tsc at h1");

	// Missing required review blocks and reports specific blockers.
	const blocked = await deliver({
		runId: "run-missing-review",
		worktree: "/w/repo",
		remote: "origin",
		prBase: "main",
		branch: "feat/multi-slice",
		head: h2,
		integrationBase: baseSha,
		issue: null,
		reviewState: "",
		title: "Missing review",
		proofs: [
			{ ...current, head: h2, kind: "review", name: "independent", detail: "ACCEPT h2" },
		],
		requiredReviews: ["independent", "sec-perf"],
		current,
	}, ports);
	expect(blocked.outcome).toBe("blocked");
	expect(blocked.blockers).toEqual(["review sec-perf is missing for current head"]);
});
