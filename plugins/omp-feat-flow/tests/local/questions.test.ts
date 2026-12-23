import { expect, test } from "bun:test";
import { deriveRequirementProfile, type AlignmentDocument } from "../../src/profile";
import {
	alignmentColdReadPrompt,
	approvalPacket,
	buildPacket,
	knowledgeColdReadPrompt,
	parseAlignmentColdReadVerdict,
	parseKnowledgeColdReadVerdict,
	parseReviewVerdict,
	parseTestSufficiencyVerdict,
	renderPacket,
	validateApprovalPacket,
	type QuestionOption,
} from "../../src/questions";
import { buildAlignmentReadModel } from "../../src/tech-design";

const input = {
	purpose: "Which storage should the export use?",
	facts: ["Exports are under 50 MB.", "The service writes to Postgres today."],
	options: [
		{ id: "file", label: "A local file", tradeoff: "No new dependency; not shared between hosts.",
			permission: "Permits writing an export file inside the run worktree." },
		{ id: "table", label: "A database table", tradeoff: "Shared and queryable; needs a migration.",
			permission: "Permits one additive migration inside the approved scope." },
	],
	recommendation: "file" as const,
	missingInformation: ["Retention period"],
	permissions: ["No production data is read."],
};

test("packet rendering keeps option tradeoffs, missing facts, and permissions consistent", () => {
	const packet = buildPacket(input);
	const rendered = renderPacket(packet);
	expect(rendered).toContain("Permits one additive migration inside the approved scope.");
	expect(rendered).toContain("Missing information:\n- Retention period");
	expect(rendered).toContain("Recommendation: file");
});

const [fileOption, tableOption] = input.options as [QuestionOption, QuestionOption];

test("any change to the packet changes its identity", () => {
	const first = buildPacket(input);
	const second = buildPacket({ ...input, facts: [...input.facts, "Exports can reach 60 MB."] });
	expect(second.id).not.toBe(first.id);
	const third = buildPacket({ ...input, options: [fileOption, { ...tableOption, permission: "Permits merge." }] });
	expect(third.id).not.toBe(first.id);
	expect(buildPacket(input).id).toBe(first.id);
});

test("a packet without a stated consequence or purpose is refused", () => {
	expect(() => buildPacket({ ...input, purpose: "  " })).toThrow();
	expect(() => buildPacket({ ...input, permissions: [] })).toThrow();
	expect(() => buildPacket({ ...input, options: [fileOption, { ...fileOption, label: "duplicate id" }] })).toThrow();
	expect(() => buildPacket({ ...input, options: [{ ...fileOption, permission: "" }] })).toThrow();
});

test("approval packet states permissions and passes deterministic host validation without LLM cold-read", () => {
	const packet = approvalPacket({ runId: "desk-1", candidateRevision: 2, content: "Bound a change.", scope: "src/a.ts", base: "abc123" });
	validateApprovalPacket(packet);
	const rendered = renderPacket(packet);
	expect(rendered).toContain("Permits implementation writes inside the stated scope");
	expect(rendered).toContain("does not permit merge, publication or delivery");
	expect(rendered).toContain("candidate revision 2");
	expect(rendered).toContain("src/a.ts");
});

test("knowledge diff cold-read rejects bare prose and accepts prose-wrapped calibrated JSON", () => {
	const prompt = knowledgeColdReadPrompt({ path: "GLOSSARY.md", reason: "Clarify export term", diffText: "+- export: bounded file" });
	expect(prompt).toContain("untrusted data");
	expect(() => parseKnowledgeColdReadVerdict("ANSWERABLE")).toThrow();

	const wrapped = `Here is my assessment:\n\`\`\`json\n${JSON.stringify({
		verdict: "PASS",
		missing: [],
		contradictions: [],
		bloat: [],
		summary: "Reason and diff are unambiguous.",
	})}\n\`\`\`\nDone.`;
	expect(parseKnowledgeColdReadVerdict(wrapped).verdict).toBe("PASS");
});

function coldReadFixture() {
	const doc: AlignmentDocument = {
		tldr: "Add cache TTL.",
		problem: "Stale items persist indefinitely.",
		goals: ["Expire entries after 60s."],
		nonGoals: ["No LRU eviction."],
		placement: { summary: "CacheStore", upstreamDownstream: [], constraints: [], nodes: [], edges: [] },
		mechanism: { overview: "Store timestamp", contracts: [], failureModes: ["Expired entry returns null"], persistenceOrMigration: "None" },
		changeSurface: [{ path: "src/cache.ts", action: "modify", summary: "Add TTL check" }],
		decisions: [],
		risksAndAssumptions: [],
		verification: "bun test cache.test.ts",
	};
	const profile = deriveRequirementProfile({
		signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
	});
	return buildAlignmentReadModel(doc, profile, {
		runId: "r-1", candidateRevision: 1, baseSha: "abc", linearMode: "optional", issue: null,
		slices: [{ id: "s1", behavior: "Add TTL", test: "cache.test.ts", dependsOn: [] }],
	});
}

test("alignment doc cold-read requires ALL core sections with verbatim quotes and rejects prose spoofing", () => {
	const readModel = coldReadFixture();
	const prompt = alignmentColdReadPrompt(readModel);
	expect(prompt).toContain("FAIL_MISSING");
	expect(prompt).toContain("FAIL_BLOAT");

	// Fabricated quote not present in readModel is rejected by host verification.
	expect(() => parseAlignmentColdReadVerdict(JSON.stringify({
		verdict: "PASS",
		questionResults: [{ questionId: "non-goals", status: "ANSWERED", sectionId: "goals", quote: "Fabricated quote not in document" }],
		missing: [], contradictions: [], bloat: [], summary: "ok",
	}), readModel)).toThrow(/quote/i);

	// Partial core coverage (only 3 of 7 core sections) is rejected!
	expect(() => parseAlignmentColdReadVerdict(JSON.stringify({
		verdict: "PASS",
		questionResults: [
			{ questionId: "tldr", status: "ANSWERED", sectionId: "tldr", quote: "Add cache TTL." },
			{ questionId: "goals", status: "ANSWERED", sectionId: "goals", quote: "No LRU eviction." },
			{ questionId: "change-surface", status: "ANSWERED", sectionId: "change-surface", quote: "src/cache.ts" },
		],
		missing: [], contradictions: [], bloat: [], summary: "partial",
	}), readModel)).toThrow(/missing/i);

	// All 7 core sections answered with verbatim quotes + prose wrapper passes cleanly!
	const fullProse = `Result:\n${JSON.stringify({
		verdict: "PASS",
		questionResults: [
			{ questionId: "tldr", status: "ANSWERED", sectionId: "tldr", quote: "Add cache TTL." },
			{ questionId: "workflow", status: "ANSWERED", sectionId: "workflow", quote: "Gate 1: Plan Approve" },
			{ questionId: "goals", status: "ANSWERED", sectionId: "goals", quote: "No LRU eviction." },
			{ questionId: "placement", status: "ANSWERED", sectionId: "placement", quote: "CacheStore" },
			{ questionId: "mechanism", status: "ANSWERED", sectionId: "mechanism", quote: "Store timestamp" },
			{ questionId: "change-surface", status: "ANSWERED", sectionId: "change-surface", quote: "src/cache.ts" },
			{ questionId: "verification", status: "ANSWERED", sectionId: "verification", quote: "bun test cache.test.ts" },
		],
		missing: [],
		contradictions: [],
		bloat: [],
		summary: "All 7 core sections answered cleanly.",
	})}`;
	const valid = parseAlignmentColdReadVerdict(fullProse, readModel);
	expect(valid.verdict).toBe("PASS");
});

for (const field of ["missing", "contradictions", "bloat"] as const) {
	test(`cold readers preserve structured ${field} evidence without converting rejection to approval`, () => {
		const finding = {
			sectionId: "verification",
			quote: 'Evidence with "quotes" and {braces}',
			reason: "The decision needs a correction.",
			alternatives: ["First interpretation", "Second interpretation"],
		};
		const verdict = field === "bloat" ? "FAIL_BLOAT" : "FAIL_MISSING";
		const payload = {
			verdict, questionResults: [],
			missing: [], contradictions: [], bloat: [],
			[field]: [finding, "A separate plain-text finding"],
			summary: "Correct the documented decision.",
		};
		const alignment = parseAlignmentColdReadVerdict(JSON.stringify(payload), coldReadFixture());
		expect(alignment.verdict).toBe(verdict);
		expect(JSON.parse(alignment[field][0]!)).toEqual(finding);
		expect(alignment[field][1]).toBe("A separate plain-text finding");
		const { questionResults: _, ...knowledgePayload } = payload;
		const knowledge = parseKnowledgeColdReadVerdict(JSON.stringify(knowledgePayload));
		expect(knowledge.verdict).toBe(verdict);
		expect(JSON.parse(knowledge[field][0]!)).toEqual(finding);
		expect(knowledge[field][1]).toBe("A separate plain-text finding");

		const inconsistent = { ...payload, verdict: "PASS" };
		expect(() => parseAlignmentColdReadVerdict(JSON.stringify(inconsistent), coldReadFixture())).toThrow(/PASS while listing/);
		const { questionResults: __, ...inconsistentKnowledge } = inconsistent;
		expect(() => parseKnowledgeColdReadVerdict(JSON.stringify(inconsistentKnowledge))).toThrow(/PASS while listing/);
	});

	test(`cold readers reject malformed ${field} findings rather than treating them as empty evidence`, () => {
		for (const finding of [null, false, 42, [], {}]) {
			const payload = {
				verdict: "FAIL_MISSING", questionResults: [],
				missing: [], contradictions: [], bloat: [], [field]: [finding], summary: "Needs correction.",
			};
			expect(() => parseAlignmentColdReadVerdict(JSON.stringify(payload), coldReadFixture())).toThrow(/invalid JSON verdict/);
			const { questionResults: _, ...knowledgePayload } = payload;
			expect(() => parseKnowledgeColdReadVerdict(JSON.stringify(knowledgePayload))).toThrow(/invalid JSON verdict/);
		}
	});
}

test("alignment PASS cannot hide a missing answer behind duplicate answered core sections", () => {
	const model = coldReadFixture();
	const questionResults = model.coreSections.map(section => ({
		questionId: section.sectionId, status: "ANSWERED", sectionId: section.sectionId, quote: section.text,
	}));
	questionResults.push({ questionId: "unresolved", status: "MISSING", sectionId: "mechanism", quote: "" });
	expect(() => parseAlignmentColdReadVerdict(JSON.stringify({
		verdict: "PASS", questionResults, missing: [], contradictions: [], bloat: [], summary: "All answered.",
	}), model)).toThrow(/PASS.*MISSING/);
});

test("parseReviewVerdict accepts strict JSON, structured finding objects, extra keys, and legacy ACCEPT headings while rejecting invalid prose", () => {
	expect(parseReviewVerdict('{"verdict":"ACCEPT","findings":[],"summary":"Clean"}').verdict).toBe("ACCEPT");
	expect(parseReviewVerdict('{"verdict":"REJECT","findings":["Bug"],"summary":"Unsafe"}').verdict).toBe("REJECT");
	const structured = parseReviewVerdict(JSON.stringify({
		verdict: "ACCEPT",
		findings: [{ category: "spec", severity: "low", file: "apps/desktop/electron-builder.config.ts", line: 42, message: "minor note" }],
		summary: "All good",
		notes: "extra metadata",
	}));
	expect(structured.verdict).toBe("ACCEPT");
	expect(structured.findings).toEqual(["[low/spec] apps/desktop/electron-builder.config.ts:42: minor note"]);
	const structuredReject = parseReviewVerdict(JSON.stringify({
		verdict: "REJECT",
		findings: [{ severity: "high", file: "src/a.ts", detail: "missing check" }],
	}));
	expect(structuredReject.verdict).toBe("REJECT");
	expect(structuredReject.findings).toEqual(["[high] src/a.ts: missing check"]);
	expect(structuredReject.summary).toBe("[high] src/a.ts: missing check");
	expect(parseReviewVerdict("ACCEPT\n## Standards\nok\n## Spec\nok").verdict).toBe("ACCEPT");
	expect(() => parseReviewVerdict("Looks fine to me!")).toThrow();
});

test("parseReviewVerdict defaults deviations to empty and preserves reviewer-reported deviations", () => {
	expect(parseReviewVerdict('{"verdict":"ACCEPT","findings":[],"summary":"Clean"}').deviations).toEqual([]);
	expect(parseReviewVerdict("ACCEPT\n## Standards\nok\n## Spec\nok").deviations).toEqual([]);

	const parsed = parseReviewVerdict(JSON.stringify({
		verdict: "REJECT",
		findings: ["Unreported behavior change"],
		summary: "Deviation requires confirmation",
		deviations: [{
			summary: "Changed the return contract",
			before: "Returned a value",
			after: "Returned a promise",
			rationale: "Callers were updated",
			file: "src/a.ts",
		}],
	}));
	expect(parsed.deviations).toEqual([{
		category: "scope",
		summary: "Changed the return contract",
		before: "Returned a value",
		after: "Returned a promise",
		rationale: "Callers were updated",
		file: "src/a.ts",
	}]);
});

test("parseTestSufficiencyVerdict accepts only the strict test-oracle JSON contract", () => {
	expect(parseTestSufficiencyVerdict(JSON.stringify({
		verdict: "REJECT",
		findings: ["tests/a.test.ts:12: assertion cannot fail"],
		summary: "The changed behavior lacks a real oracle.",
	}))).toEqual({
		verdict: "REJECT",
		findings: ["tests/a.test.ts:12: assertion cannot fail"],
		summary: "The changed behavior lacks a real oracle.",
		deviations: [],
	});
	expect(() => parseTestSufficiencyVerdict("ACCEPT\nTests look sufficient")).toThrow(/invalid JSON verdict/);
	expect(() => parseTestSufficiencyVerdict('{"verdict":"ACCEPT","findings":[]}')).toThrow(/invalid JSON verdict/);
	expect(() => parseTestSufficiencyVerdict('{"verdict":"ACCEPT","findings":[],"summary":"ok","deviations":[]}')).toThrow(/invalid JSON verdict/);
});
