import { expect, test } from "bun:test";
import { deriveRequirementProfile, type AlignmentDocument } from "../../src/profile";
import { buildAlignmentReadModel, renderTechDesignHtml } from "../../src/tech-design";

const baseDoc: AlignmentDocument = {
	tldr: "Add token-bucket rate limiter to webhook handler with explicit 429 retry-after headers.",
	problem: "Burst traffic currently saturates downstream queue workers without backpressure.",
	goals: ["Reject requests exceeding 100 req/min per workspace with HTTP 429."],
	nonGoals: ["Do not add distributed Redis coordination in this change."],
	placement: {
		summary: "Sits inside webhook ingress middleware before queue enqueue.",
		upstreamDownstream: ["API Gateway -> WebhookMiddleware -> JobQueue"],
		constraints: ["Must remain single-process in-memory per worker."],
		nodes: [
			{ id: "gw", label: "Gateway", kind: "external" },
			{ id: "rl", label: "RateLimiter", kind: "focal" },
			{ id: "q", label: "JobQueue", kind: "module" },
		],
		edges: [
			{ from: "gw", to: "rl", label: "POST /webhook" },
			{ from: "rl", to: "q", label: "enqueue" },
		],
	},
	mechanism: {
		overview: "Fixed-window counter keyed by workspaceId.",
		contracts: ["checkLimit(workspaceId): { allowed: boolean; retryAfterSec: number }"],
		failureModes: ["Missing workspace header -> 400 Bad Request; never falls back to shared bucket."],
		persistenceOrMigration: "No persistence or migration change.",
	},
	changeSurface: [
		{ path: "src/webhook/limiter.ts", action: "add", summary: "Token bucket limiter class" },
		{ path: "src/webhook/handler.ts", action: "modify", summary: "Invoke checkLimit before enqueue" },
	],
	decisions: [
		{
			decision: "In-memory counter vs Redis",
			choice: "In-memory map per worker",
			rejected: "Redis sorted set",
			rationale: "Single-instance desktop/worker deployment needs zero new ops dependency.",
			impact: "src/webhook/limiter.ts",
		},
	],
	risksAndAssumptions: ["Assumes single-instance webhook receiver per tenant deployment."],
	verification: "bun test tests/webhook/limiter.test.ts",
};

test("deriveRequirementProfile classifies small, medium, and large tiers and security/performance triggers", () => {
	const small = deriveRequirementProfile({
		signals: { expectedFiles: 2, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		overrides: { autoDeliver: true },
	});
	expect(small.tier).toBe("small");
	expect(small.reviews.security.enabled).toBe(false);
	expect(small.reviews.performance.enabled).toBe(false);
	const smallWithDeclared = deriveRequirementProfile({
		signals: { expectedFiles: 2, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		declaredFiles: ["src/a.ts"],
		overrides: { autoDeliver: true },
	});
	expect(smallWithDeclared.tier).toBe("small");
	expect(smallWithDeclared.reviews.security.enabled).toBe(false);
	expect(smallWithDeclared.reviews.performance.enabled).toBe(false);
	expect(smallWithDeclared.autoDeliver).toBe(true);

	// Small tier without explicit declaredFiles must NOT autoDeliver.
	const smallNoDeclared = deriveRequirementProfile({
		signals: { expectedFiles: 2, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		overrides: { autoDeliver: true },
	});
	expect(smallNoDeclared.autoDeliver).toBe(false);

	const medium = deriveRequirementProfile({
		signals: { expectedFiles: 4, distinctModules: 2, riskFlags: ["untrusted-input"], externalEffects: false, estimatedSlices: 2 },
		declaredFiles: ["src/a.ts", "src/b.ts"],
		overrides: { autoDeliver: true },
	});
	expect(medium.tier).toBe("medium");
	expect(medium.reviews.security.enabled).toBe(true);
	expect(medium.reviews.security.triggers).toEqual(["untrusted-input"]);
	expect(medium.reviews.performance.enabled).toBe(false);
	expect(medium.autoDeliver).toBe(false);
	// Hot-path + ipc -> large with both security and performance reviews.
	const large = deriveRequirementProfile({
		signals: { expectedFiles: 6, distinctModules: 3, riskFlags: ["ipc", "hot-path"], externalEffects: true, estimatedSlices: 4 },
	});
	expect(large.tier).toBe("large");
	expect(large.reviews.security.enabled).toBe(true);
	expect(large.reviews.performance.enabled).toBe(true);
});

test("renderTechDesignHtml produces offline self-contained HTML with workflow map, review badges, and canonical read model", () => {
	const profile = deriveRequirementProfile({
		signals: { expectedFiles: 2, distinctModules: 1, riskFlags: ["untrusted-input"], externalEffects: false, estimatedSlices: 2 },
	});
	const meta = {
		runId: "desk-777",
		candidateRevision: 2,
		baseSha: "abc1234",
		linearMode: "required" as const,
		issue: null,
		slices: [
			{ id: "s1", behavior: "Add limiter", test: "limiter.test.ts", dependsOn: [] },
			{ id: "s2", behavior: "Wire handler", test: "handler.test.ts", dependsOn: ["s1"] },
		],
	};

	const readModel = buildAlignmentReadModel(baseDoc, profile, meta);
	expect(readModel.digest).toMatch(/^[a-f0-9]{64}$/);
	expect(readModel.coreSections.map(s => s.sectionId)).toEqual(
		expect.arrayContaining(["tldr", "workflow", "goals", "placement", "mechanism", "change-surface", "verification"]),
	);
	expect(readModel.coreText).toContain("Security review: ON");
	expect(readModel.coreText).toContain("Performance review: OFF");

	const html = renderTechDesignHtml(baseDoc, profile, meta);
	expect(html).toContain("<!doctype html>");
	expect(html).not.toMatch(/https?:\/\/cdn/i);
	expect(html).not.toContain("<script src=");
	expect(html).toContain("desk-777");
	expect(html).toContain("Security Review: ON");
	expect(html).toContain("Performance Review: OFF");
	expect(html).toContain("Gate 1: Plan Approve");
	expect(html).toContain("src/webhook/limiter.ts");
	expect(html).toContain("<svg");
	// Workflow map section omits disabled Performance Review & Optional Retro, and omits arch-check when hasArchDocs is false
	const enWorkflowSection = html.slice(html.indexOf("1. Workflow Map"), html.indexOf("2. Goals"));
	expect(readModel.workflowSteps.map(s => s.id)).toEqual(["align", "plan-gate", "implement", "sec-review", "delivery-gate"]);
	expect(enWorkflowSection).not.toContain("Performance Review: OFF");
	expect(html).not.toContain("Optional Retro");
	expect(html).not.toContain("Architecture Maintenance Check");
	// When hasArchDocs is true, Architecture Maintenance Check renders in both readModel and HTML
	const htmlWithArch = renderTechDesignHtml(baseDoc, profile, { ...meta, hasArchDocs: true });
	const rmWithArch = buildAlignmentReadModel(baseDoc, profile, { ...meta, hasArchDocs: true });
	expect(rmWithArch.workflowSteps.map(s => s.id)).toEqual(["align", "plan-gate", "implement", "sec-review", "arch-check", "delivery-gate"]);
	expect(htmlWithArch).toContain("Architecture Maintenance Check");
});

test("proposal original remains complete in the appendix and digest without expanding core summaries", () => {
	const profile = deriveRequirementProfile({
		signals: { expectedFiles: 2, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
	});
	const meta = {
		runId: "proposal-original",
		candidateRevision: 1,
		baseSha: "abc1234",
		linearMode: "disabled" as const,
		issue: null,
		slices: [],
	};
	const baseline = buildAlignmentReadModel(baseDoc, profile, meta);
	const proposalContent = `# Full proposal\n\n${"Detailed contract line.\n".repeat(1_000)}Final business clause: all existing accounts retain access.\n<script>alert("unsafe" & 'unsafe')</script>`;
	const withProposal = { ...meta, proposalContent };
	const readModel = buildAlignmentReadModel(baseDoc, profile, withProposal);
	expect(readModel.appendixSections.find(s => s.sectionId === "proposal-content")).toEqual({
		sectionId: "proposal-content",
		title: "Complete Proposal Original",
		disclosure: "appendix",
		text: proposalContent,
	});
	expect(readModel.fullText).toContain(proposalContent);
	expect(readModel.coreSections).toEqual(baseline.coreSections);
	expect(readModel.coreText).toBe(baseline.coreText);
	expect(readModel.digest).not.toBe(baseline.digest);
	expect(buildAlignmentReadModel(baseDoc, profile, {
		...meta, proposalContent: proposalContent.replace("retain access", "retain paid access"),
	}).digest).not.toBe(readModel.digest);

	const html = renderTechDesignHtml(baseDoc, profile, withProposal);
	expect(html).toContain("Complete Proposal Original (Appendix)");
	expect(html).toContain('style="white-space: pre-wrap; overflow-wrap: anywhere;"');
	expect(html).toContain("# Full proposal\n\nDetailed contract line.\n");
	expect(html).toContain("Final business clause: all existing accounts retain access.");
	expect(html).toContain("&lt;script&gt;alert(&quot;unsafe&quot; &amp; &#39;unsafe&#39;)&lt;/script&gt;");
	expect(html).not.toContain('<script>alert("unsafe"');

	expect(baseline.appendixSections.map(s => s.sectionId)).toEqual(["decisions", "risks"]);
	expect(renderTechDesignHtml(baseDoc, profile, meta)).not.toContain("Complete Proposal Original");
});

test("wrapSvgLabel and clipSvgLabel account for CJK double-width glyphs without box overflow", async () => {
	const { wrapSvgLabel, clipSvgLabel } = await import("../../src/tech-design");
	const [line1, line2] = wrapSvgLabel("本地开发维持宿主二十二版本与原生模块兼容验证节点", 19);
	expect(line1).toBe("本地开发维持宿主二");
	expect(line2).toBe("十二版本与原生模块…");
	expect(clipSvgLabel("双向实时状态同步链路", 12)).toBe("双向实时状…");
});

test("renderTechDesignHtml auto-localizes Chinese content while preserving reviewOn SVG highlight and English readModel", () => {
	const profile = deriveRequirementProfile({
		signals: { expectedFiles: 5, distinctModules: 2, riskFlags: ["ipc"], externalEffects: true, estimatedSlices: 2 },
		declaredFiles: ["apps/desktop/src/main.ts"],
	});
	const zhDoc = {
		...baseDoc,
		tldr: "升级桌面端内核到稳定版本并保留宿主开发体验",
		problem: "当前运行时版本已经停止维护且存在安全隐患",
		goals: ["精确锁定经过验证的运行基线版本"],
		nonGoals: ["不改动全仓宿主节点版本"],
		placement: { ...baseDoc.placement, summary: "桌面端主进程与预加载边界层" },
		mechanism: { ...baseDoc.mechanism, overview: "先验证原生模块编译再清理旧兼容逻辑" },
	};
	const meta = {
		runId: "desk-1328",
		candidateRevision: 1,
		baseSha: "def5678",
		linearMode: "required" as const,
		issue: "DESK-1328",
		slices: [{ id: "s1", behavior: "验证基础构建", test: "vitest run", dependsOn: [] }],
	};
	const rm = buildAlignmentReadModel(zhDoc, profile, meta);
	expect(rm.coreText).toContain("Security review: ON");
	const html = renderTechDesignHtml(zhDoc, profile, meta);
	expect(html).toContain('<html lang="zh-CN">');
	expect(html).toContain("1. 本需求交付流程图");
	expect(html).toContain("人工卡点");
	expect(html).toContain("安全审计：开启");
	expect(html).toContain('stroke="#2563eb"');
	expect(html).toContain("关卡 1：审批方案");
	expect(html).toContain("Linear：DESK-1328");
	const zhWorkflowSection = html.slice(html.indexOf("1. 本需求交付流程图"), html.indexOf("2. 目标与非目标"));
	expect(zhWorkflowSection).not.toContain("性能审计：关闭");
	expect(html).not.toContain("可选复盘");
	expect(html).not.toContain("架构保养（自动检查）");
	const zhWithArch = renderTechDesignHtml(zhDoc, { ...profile, autoDeliver: true }, { ...meta, hasArchDocs: true });
	expect(zhWithArch).toContain("架构保养（自动检查）");
	expect(zhWithArch).toContain("自动交付（范围未变免卡点）");
});

test("detectArchCandidateDocs returns empty on docless repo and finds root/subdir docs otherwise", async () => {
	const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { detectArchCandidateDocs } = await import("../../src/delivery-saga");
	const dir = await mkdtemp(join(tmpdir(), "omp-ff-archdocs-"));
	try {
		expect(await detectArchCandidateDocs(dir, undefined, ["src/index.ts"], async () => "")).toEqual([]);
		await mkdir(join(dir, "packages", "core"), { recursive: true });
		await writeFile(join(dir, "README.md"), "# Root\n");
		await writeFile(join(dir, "packages", "core", "CLAUDE.md"), "# Core\n");
		const found = await detectArchCandidateDocs(dir, ["docs/ADR.md"], ["packages/core/src/a.ts"], async () => "docs/adr/001.md\n");
		expect(found).toEqual(["docs/ADR.md", "README.md", "packages/core/CLAUDE.md", "docs/adr/001.md"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("productDesign renders in HTML and read-model only when present (keeping old digest stable) and disabled mode hides stale issue labels", () => {
	const profile = deriveRequirementProfile({
		signals: { expectedFiles: 2, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
	});
	const metaStaleDisabledV2 = {
		runId: "gh-only",
		candidateRevision: 1,
		baseSha: "abc1234",
		linearMode: "disabled" as const,
		issue: "DESK-999",
		slices: [{ id: "s1", behavior: "Ship button", test: "bun test", dependsOn: [] }],
		projectionVersion: 2 as const,
	};
	const rmV2 = buildAlignmentReadModel(baseDoc, profile, metaStaleDisabledV2);
	expect(rmV2.coreText).toContain("Linear: disabled (DESK-999)");
	expect(rmV2.workflowSteps.find(s => s.id === "delivery-gate")?.detail).toContain("-> Linear update");

	const metaStaleDisabled = {
		...metaStaleDisabledV2,
		projectionVersion: 3 as const,
	};

	const rmWithoutPd = buildAlignmentReadModel(baseDoc, profile, metaStaleDisabled);
	expect(rmWithoutPd.appendixSections.some(s => s.sectionId === "product-design")).toBe(false);
	expect(rmWithoutPd.coreText).toContain("Linear: disabled");
	expect(rmWithoutPd.coreText).not.toContain("DESK-999");
	expect(rmWithoutPd.workflowSteps.find(s => s.id === "delivery-gate")?.detail).not.toContain("Linear update");
	const htmlEnDisabled = renderTechDesignHtml(baseDoc, profile, metaStaleDisabled);
	expect(htmlEnDisabled).toContain("Linear: disabled");
	expect(htmlEnDisabled).not.toContain("DESK-999");
	expect(htmlEnDisabled).not.toContain("Product &amp; UI Design Alignment");

	const zhDocNoPd = {
		...baseDoc,
		tldr: "仅在禁用 Linear 模式下展示 GitHub 交付路径",
		problem: "旧单号残留时不应误显示已绑定 Linear 单",
		goals: ["严格保持 GitHub-only 标签"],
		mechanism: { ...baseDoc.mechanism, overview: "先判断模式再渲染标签" },
	};
	const htmlZhDisabled = renderTechDesignHtml(zhDocNoPd, profile, metaStaleDisabled);
	expect(htmlZhDisabled).toContain("Linear：未启用");
	expect(htmlZhDisabled).toContain("仅 GitHub PR（未启用 Linear）");
	expect(htmlZhDisabled).not.toContain("DESK-999");

	const docWithPd: AlignmentDocument = {
		...baseDoc,
		productDesign: {
			route: "design",
			evidence: [{ claim: "Existing button uses PrimaryButton", basis: "source", reference: "src/components/Button.tsx" }],
			existingComponents: ["PrimaryButton", "FilterDrawer"],
			userTasks: ["Filter backlog by status"],
			states: ["loading", "empty", "error"],
			handoff: ["Preserve keyboard escape focus trap"],
			prototype: {
				digest: "a".repeat(64),
				selectionDigest: "b".repeat(64),
				selectedId: "compact-drawer",
				summary: "Selected compact-drawer from 2 variants",
			},
		},
	};
	const rmWithPd = buildAlignmentReadModel(docWithPd, profile, metaStaleDisabled);
	expect(rmWithPd.digest).not.toBe(rmWithoutPd.digest);
	expect(rmWithPd.appendixSections.some(s => s.sectionId === "product-design")).toBe(true);
	expect(rmWithPd.fullText).toContain("compact-drawer");
	expect(rmWithPd.fullText).toContain("PrimaryButton");
	expect(rmWithPd.fullText).toContain("Filter backlog by status");

	const htmlWithPd = renderTechDesignHtml(docWithPd, profile, metaStaleDisabled);
	expect(htmlWithPd).toContain("Product &amp; UI Design Alignment");
	expect(htmlWithPd).toContain("PrimaryButton");
	expect(htmlWithPd).toContain("compact-drawer");
	expect(htmlWithPd).toContain("a".repeat(64));
	expect(htmlWithPd).toContain("b".repeat(64));
});
