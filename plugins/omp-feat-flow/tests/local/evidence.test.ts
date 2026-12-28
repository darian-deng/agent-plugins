import { expect, test } from "bun:test";
import { deliveryBlockers, requiredReviewBlockers, selectCurrentProofs, staleReasons, type Proof, type ProofIdentity } from "../../src/evidence";

const base: ProofIdentity = { worktree: "/w/a", base: "a".repeat(40), head: "b".repeat(40),
	candidateDigest: "c".repeat(64), configDigest: "d".repeat(64), inputRevision: 3 };
const proof = (overrides: Partial<Proof> = {}): Proof => ({ ...base, kind: "check", name: "unit", detail: "exit 0", ...overrides });

test("a proof only speaks for the exact worktree revision it ran on", () => {
	expect(staleReasons(proof(), base)).toEqual([]);
	expect(staleReasons(proof(), { ...base, base: "e".repeat(40) })).toEqual(["review base"]);
	expect(staleReasons(proof(), { ...base, head: "f".repeat(40) })).toEqual(["head"]);
	expect(staleReasons(proof(), { ...base, inputRevision: 4 })).toEqual(["input revision"]);
});

test("delivery stays closed while any proof is stale, and sync alone makes it stale", () => {
	const check = proof();
	const review = proof({ kind: "review", name: "spec" });
	expect(deliveryBlockers([check, review], base)).toEqual([]);
	// A sync moves only the review base; both proofs stop attesting the current code.
	const afterSync = { ...base, base: "1".repeat(40) };
	const blockers = deliveryBlockers([check, review], afterSync);
	expect(blockers).toHaveLength(2);
	expect(blockers[0]).toContain("review base");
	expect(blockers[1]).toContain("spec");
});

test("selectCurrentProofs and requiredReviewBlockers ignore historical slice/host checks and enforce fresh required reviews", () => {
	const h1 = "1".repeat(40);
	const h2 = "2".repeat(40);
	const current: ProofIdentity = { ...base, head: h2 };
	const proofs: Proof[] = [
		proof({ kind: "check", name: "slice:s1", head: h1, detail: "s1 ok" }),
		proof({ kind: "check", name: "host:test", head: h1, detail: "old test" }),
		proof({ kind: "check", name: "host:typecheck", head: h1, detail: "old tsc" }),
		proof({ kind: "check", name: "host:test", head: h2, detail: "new test" }),
		proof({ kind: "review", name: "independent", head: h2, detail: "ACCEPT" }),
		proof({ kind: "review", name: "sec-perf", head: h2, detail: "ACCEPT" }),
	];

	const fresh = selectCurrentProofs(proofs, current);
	expect(fresh.map(p => `${p.kind}:${p.name}`)).toEqual(["check:host:test", "review:independent", "review:sec-perf"]);
	expect(requiredReviewBlockers(proofs, current, ["independent", "sec-perf"])).toEqual([]);

	const missing = requiredReviewBlockers(proofs, current, ["independent", "sec-perf", "test-verify"]);
	expect(missing).toEqual(["review test-verify is missing for current head"]);

	const staleOnly = requiredReviewBlockers(
		[proof({ kind: "review", name: "independent", head: h1, detail: "old" })],
		current,
		["independent"],
	);
	expect(staleOnly).toEqual(["review independent is stale (head)"]);
});
