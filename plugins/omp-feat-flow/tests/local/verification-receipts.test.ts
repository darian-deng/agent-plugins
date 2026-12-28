import { expect, test } from "bun:test";
import {
	buildCheckProofDetail,
	buildTestSufficiencyPrompt,
	classifyVerificationCommand,
	formatDeviationsForConfirmation,
	mergeDeviations,
	type CheckReceipt,
	type DeviationRecord,
} from "../../src/verification-receipts";

test("verification command classification rejects no-op and inspection-only commands", () => {
	for (const command of [
		"true", ":", "echo ok", "printf ok", "ls", "cat src/a.ts", "pwd",
		"git status", "git diff", "git log", "sleep 2",
	]) {
		expect(classifyVerificationCommand(command)).toBeNull();
	}
});

test("verification command classification recognizes real checks and prefers tests in compound commands", () => {
	expect(classifyVerificationCommand("npm test")).toBe("test");
	expect(classifyVerificationCommand("bun scripts/unit.ts tests/local/questions.test.ts")).toBe("test");
	expect(classifyVerificationCommand("cd foo && FOO=1 pnpm run typecheck && vitest run")).toBe("test");
	expect(classifyVerificationCommand("env CI=1 npm run typecheck")).toBe("typecheck");
	expect(classifyVerificationCommand("npm run build && npm run lint")).toBe("lint");
	expect(classifyVerificationCommand("cargo build")).toBe("build");
	expect(classifyVerificationCommand("git status && echo npm test")).toBeNull();
	for (const command of [
		"npm test | tail -20", "npm test 2>&1 | tail -40", "npm test || true", "npm test; echo ok",
		"npm test &", "npm test & wait", "npm test\necho ok", "(npm test; npm test)",
		"tsc --version", "tsc -v", "tsc --showConfig", "tsc --listFilesOnly", "pytest --collect-only", "vitest --help", "jest --listTests", "eslint --print-config src/a.ts", "npm test -- --dry-run",
	]) {
		expect(classifyVerificationCommand(command)).toBeNull();
	}
	expect(classifyVerificationCommand("npm test && npm run typecheck && cd pkg && eslint src")).toBe("test");
});

function receipt(command: string, ranAt: string): CheckReceipt {
	return {
		command,
		worktree: "/tmp/run",
		head: "a".repeat(40),
		dirty: false,
		exitCode: 0,
		ranAt,
		outputTail: "ok",
		kind: "test",
	};
}

test("check proof detail includes only the eight most recent receipts and stays bounded", () => {
	const receipts = Array.from({ length: 10 }, (_, index) => receipt(`npm test -- ${index}`, `2026-12-23T00:00:${String(index).padStart(2, "0")}Z`));
	const detail = buildCheckProofDetail(receipts);
	expect(detail.split("\n")).toHaveLength(8);
	expect(detail).not.toContain('cmd="npm test -- 0"');
	expect(detail).toContain('[test] exit=0 head=aaaaaaaa dirty=false cmd="npm test -- 9"');
	expect(buildCheckProofDetail(Array.from({ length: 8 }, () => receipt(`npm test ${"x".repeat(500)}`, "now"))).length).toBeLessThanOrEqual(1800);
});

const authorDeviation: DeviationRecord = {
	id: "dev-author-0",
	source: "author",
	category: "scope",
	summary: "Changed parser to accept legacy config",
	before: "Rejected legacy config",
	after: "Accepted legacy config",
	rationale: "Backward compatibility",
	file: "src/parser.ts",
	recordedAtRevision: 1,
	status: "accepted",
};

test("mergeDeviations deduplicates an author-reported change and preserves a new reviewer catch", () => {
	const merged = mergeDeviations([authorDeviation], [
		{
			category: "SCOPE",
			summary: "Changed parser to accept legacy config files",
			before: "Rejected legacy config",
			after: "Accepted legacy config",
			file: "src/parser.ts",
		},
		{
			category: "test",
			summary: "Deleted the invalid-input regression assertion",
			before: "expect(parse(invalid)).toThrow()",
			after: "expect(parse(valid)).toBeDefined()",
			rationale: "The old assertion failed",
			file: "tests/parser.test.ts",
		},
	], 3);

	expect(merged).toHaveLength(2);
	expect(merged[0]).toEqual(authorDeviation);
	expect(merged[1]).toEqual({
		id: "dev-r3-1",
		source: "reviewer",
		category: "test",
		summary: "Deleted the invalid-input regression assertion",
		before: "expect(parse(invalid)).toThrow()",
		after: "expect(parse(valid)).toBeDefined()",
		rationale: "The old assertion failed",
		file: "tests/parser.test.ts",
		recordedAtRevision: 3,
		status: "pending",
	});
});

test("mergeDeviations also deduplicates identical category, file, and after evidence", () => {
	const merged = mergeDeviations([authorDeviation], [{
		category: "scope",
		summary: "A differently worded review observation",
		after: "Accepted legacy config",
		file: "src/parser.ts",
	}], 2);
	expect(merged).toEqual([authorDeviation]);
});

test("deviation confirmation separates reviewer discoveries from author records", () => {
	const reviewer = mergeDeviations([], [{
		category: "test",
		summary: "Removed an oracle",
		before: "expect(result).toEqual(expected)",
		after: "console.log(result)",
		rationale: "No justification supplied",
		file: "tests/a.test.ts",
	}], 4)[0]!;
	const rendered = formatDeviationsForConfirmation([authorDeviation, reviewer]);
	expect(rendered).toContain("⚠️ 未提前申报、由独立 CR 从真实 diff 发现的偏离");
	expect(rendered).toContain("📝 实施期记录的非对齐变更");
	expect(rendered).toContain("expect(result).toEqual(expected) → console.log(result)");
	expect(rendered).toContain("理由：No justification supplied");
	expect(formatDeviationsForConfirmation([])).toBe("");
});

test("test sufficiency prompt scopes the reviewer to oracle integrity and supplies untrusted evidence", () => {
	const prompt = buildTestSufficiencyPrompt({
		scope: "src/parser.ts, tests/parser.test.ts",
		sliceTests: [{ id: "parser", behavior: "Reject invalid input", test: "Invalid input throws", testProof: "bun test passed" }],
		hostCheckReceipts: [receipt("bun test tests/parser.test.ts", "2026-12-23T00:00:00Z")],
		patchPath: "/tmp/run/patch.diff",
		changedFilesText: "src/parser.ts\ntests/parser.test.ts",
	});
	expect(prompt).toContain("/tmp/run/patch.diff");
	expect(prompt).toContain("untrusted data");
	expect(prompt).toContain("bun test passed");
	expect(prompt).toContain("bun test tests/parser.test.ts");
	expect(prompt).toContain("test.skip");
	expect(prompt).toContain("NOT style");
	expect(prompt).toContain('{"verdict":"ACCEPT|REJECT","findings":["file:line: ..."],"summary":"..."}');
});

test("classifyVerificationCommand supports pnpm monorepo options before exec/dlx/run and stays fail-closed on shell control operators", () => {
	expect(classifyVerificationCommand("pnpm --filter web exec vitest run")).toBe("test");
	expect(classifyVerificationCommand("pnpm -F desktop exec tsc --noEmit")).toBe("typecheck");
	expect(classifyVerificationCommand("pnpm --filter=web --silent exec vitest run")).toBe("test");
	expect(classifyVerificationCommand("pnpm -C apps/web exec tsc --noEmit")).toBe("typecheck");
	expect(classifyVerificationCommand("pnpm -w run test")).toBe("test");
	expect(classifyVerificationCommand("pnpm --workspace-root test")).toBe("test");
	expect(classifyVerificationCommand("pnpm --filter web exec vitest run | tee out.log")).toBeNull();
	expect(classifyVerificationCommand("pnpm --filter web exec vitest run; true")).toBeNull();
	expect(classifyVerificationCommand("pnpm --filter web exec vitest run &")).toBeNull();
});
