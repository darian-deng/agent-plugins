import { sha256Hex } from "./config";
import type { PlanSlice } from "./plan";
import type { AlignmentDocument, RequirementProfile } from "./profile";

export interface AlignmentMeta {
	runId: string;
	candidateRevision: number;
	baseSha: string;
	linearMode: "required" | "optional" | "disabled";
	issue: string | null;
	slices: PlanSlice[];
	midCheckpointAfterSliceId?: string | null;
	hasArchDocs?: boolean;
	isAmendment?: boolean;
	projectionVersion?: 1 | 2 | 3 | undefined;
	proposalContent?: string;
}
export interface ReadModelSection {
	sectionId: string;
	title: string;
	disclosure: "core" | "appendix";
	text: string;
}

export interface AlignmentReadModel {
	digest: string;
	coreSections: ReadModelSection[];
	appendixSections: ReadModelSection[];
	coreText: string;
	fullText: string;
	workflowSteps: Array<{
		id: string;
		label: string;
		kind: "auto" | "gate" | "review";
		detail: string;
		reviewOn?: boolean;
		tag?: string;
	}>;
}

function escapeHtml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function buildWorkflowSteps(profile: RequirementProfile, meta: AlignmentMeta): AlignmentReadModel["workflowSteps"] {
	const linearDesc = meta.linearMode === "disabled"
		? "GitHub PR only (Linear disabled)"
		: meta.issue
			? `Bound to ${meta.issue}`
			: meta.linearMode === "required"
				? "Create/Bind Linear issue required at Plan Gate"
				: "Optional Linear issue at Plan Gate";
	const steps: AlignmentReadModel["workflowSteps"] = [
		{ id: "align", label: meta.isAmendment ? "Amend Remaining Plan" : "Align Boundaries", kind: "auto", detail: `Tier ${profile.tier.toUpperCase()} (${profile.tierSource}) · ${meta.slices.length} slice(s)` },
		{
			id: "plan-gate",
			label: meta.isAmendment ? "Gate: Amendment Approve" : (profile.autoDeliver ? "Gate 1: Plan Approve (+ Auto-Deliver)" : "Gate 1: Plan Approve"),
			kind: "gate",
			detail: linearDesc,
		},
		{ id: "implement", label: `Implement (${meta.slices.length} serial slices)`, kind: "auto", detail: "TDD red -> green -> host-verified slice commit" },
	];
	if (meta.midCheckpointAfterSliceId) {
		steps.push({
			id: "mid-checkpoint",
			label: `Mid-Checkpoint (after ${meta.midCheckpointAfterSliceId})`,
			kind: "gate",
			detail: "Human progress review before continuing remaining slices",
		});
	}
	const isLegacyV1 = meta.projectionVersion === 1;
	if (profile.reviews.security.enabled) {
		steps.push({ id: "sec-review", label: "Security Review: ON", kind: "review", detail: profile.reviews.security.reason, reviewOn: true });
	} else if (isLegacyV1) {
		steps.push({ id: "sec-review", label: "Security Review: OFF", kind: "review", detail: profile.reviews.security.reason, reviewOn: false });
	}
	if (profile.reviews.performance.enabled) {
		steps.push({ id: "perf-review", label: "Performance Review: ON", kind: "review", detail: profile.reviews.performance.reason, reviewOn: true });
	} else if (isLegacyV1) {
		steps.push({ id: "perf-review", label: "Performance Review: OFF", kind: "review", detail: profile.reviews.performance.reason, reviewOn: false });
	}
	if (!isLegacyV1 && meta.hasArchDocs) {
		steps.push({
			id: "arch-check",
			label: "Architecture Maintenance Check",
			kind: "auto",
			detail: "Auto-checks repo & directory docs/ADRs post-CR; pauses only if materially stale",
		});
	}
	steps.push({
		id: "delivery-gate",
		label: profile.autoDeliver
			? (isLegacyV1 ? "Delivery (Pre-Authorized if Scope Unchanged)" : "Auto-Deliver (Unchanged Scope)")
			: "Gate 2: Delivery Approve",
		kind: profile.autoDeliver ? "auto" : "gate",
		detail: meta.linearMode === "disabled" && (meta.projectionVersion ?? 1) >= 3
			? "Sync base -> Code review -> Push -> 1 PR"
			: "Sync base -> Code review -> Push -> 1 PR -> Linear update",
	});
	if (isLegacyV1) {
		steps.push({ id: "retro", label: "Optional Retro & Workspace Close", kind: "auto", tag: "OPTIONAL", detail: "Optional rule distillation after delivery receipt" });
	}
	return steps;
}

export function buildAlignmentReadModel(doc: AlignmentDocument, profile: RequirementProfile, meta: AlignmentMeta): AlignmentReadModel {
	const workflowSteps = buildWorkflowSteps(profile, meta);
	const workflowText = [
		`Tier: ${profile.tier.toUpperCase()} (${profile.tierSource}); Auto-deliver: ${profile.autoDeliver ? "ON" : "OFF"}; Linear: ${meta.linearMode}${meta.issue && ((meta.projectionVersion ?? 1) < 3 || meta.linearMode !== "disabled") ? ` (${meta.issue})` : ""}`,
		`Security review: ${profile.reviews.security.enabled ? "ON" : "OFF"} (${profile.reviews.security.reason})`,
		`Performance review: ${profile.reviews.performance.enabled ? "ON" : "OFF"} (${profile.reviews.performance.reason})`,
		...workflowSteps.map(s => `- [${s.tag ?? s.kind.toUpperCase()}] ${s.label}: ${s.detail}`),
	].join("\n");

	const placementEdges = doc.placement.edges.map(e => `${e.from} -> ${e.to}${e.label ? ` (${e.label})` : ""}`);
	const placementNodes = doc.placement.nodes.map(n => `${n.id} [${n.kind}]: ${n.label}`);

	const coreSections: ReadModelSection[] = [
		{ sectionId: "tldr", title: "30-Second Alignment", disclosure: "core", text: `${doc.tldr}\nProblem: ${doc.problem}` },
		{ sectionId: "workflow", title: "This Run's Workflow Map", disclosure: "core", text: workflowText },
		{
			sectionId: "goals",
			title: "Goals & Non-Goals",
			disclosure: "core",
			text: `Goals:\n${doc.goals.map(g => `- ${g}`).join("\n")}\nNon-Goals:\n${doc.nonGoals.map(n => `- ${n}`).join("\n")}`,
		},
		{
			sectionId: "placement",
			title: "Current Placement & Constraints",
			disclosure: "core",
			text: [
				doc.placement.summary,
				...doc.placement.upstreamDownstream.map(s => `Flow: ${s}`),
				...doc.placement.constraints.map(c => `Constraint: ${c}`),
				...placementNodes,
				...placementEdges,
			].join("\n"),
		},
		{
			sectionId: "mechanism",
			title: "Mechanism & Failure Contracts",
			disclosure: "core",
			text: [
				doc.mechanism.overview,
				...doc.mechanism.contracts.map(c => `Contract: ${c}`),
				...doc.mechanism.failureModes.map(f => `Failure: ${f}`),
				`Persistence/Migration: ${doc.mechanism.persistenceOrMigration}`,
			].join("\n"),
		},
		{
			sectionId: "change-surface",
			title: "Codebase Change Surface",
			disclosure: "core",
			text: doc.changeSurface.map(r => `- [${r.action}] ${r.path}: ${r.summary}`).join("\n"),
		},
		{
			sectionId: "verification",
			title: "Verification & Slices",
			disclosure: "core",
			text: `Verification: ${doc.verification}\nSlices:\n${meta.slices.map((s, i) => `${i + 1}. ${s.id}: ${s.behavior} (test: ${s.test})`).join("\n")}`,
		},
	];

	const appendixSections: ReadModelSection[] = [
		{
			sectionId: "decisions",
			title: "Consequential Decision Ledger",
			disclosure: "appendix",
			text: doc.decisions.length > 0
				? doc.decisions.map(d => `- ${d.decision}: chose "${d.choice}" over "${d.rejected}" (${d.rationale}) [impact: ${d.impact}]`).join("\n")
				: "No separate decision ledger entries.",
		},
		{
			sectionId: "risks",
			title: "Risks & Assumptions",
			disclosure: "appendix",
			text: doc.risksAndAssumptions.length > 0 ? doc.risksAndAssumptions.map(r => `- ${r}`).join("\n") : "No extra assumptions recorded.",
		},
	];
	if (doc.productDesign) {
		const pd = doc.productDesign;
		const pdLines = [
			`Route: ${pd.route}`,
			...(pd.existingComponents.length > 0 ? [`Existing components: ${pd.existingComponents.join(", ")}`] : []),
			...(pd.userTasks.length > 0 ? pd.userTasks.map(t => `User task: ${t}`) : []),
			...(pd.states.length > 0 ? pd.states.map(s => `UI state: ${s}`) : []),
			...(pd.evidence.length > 0 ? pd.evidence.map(e => `Evidence [${e.basis}] (${e.reference}): ${e.claim}`) : []),
			...(pd.handoff.length > 0 ? pd.handoff.map(h => `Handoff: ${h}`) : []),
			...(pd.prototype
				? [
					`Prototype selected: ${pd.prototype.selectedId}`,
					`Prototype snapshot: ${pd.prototype.digest}`,
					`Prototype selection certificate: ${pd.prototype.selectionDigest}`,
					`Prototype summary: ${pd.prototype.summary}`,
					"Prototype provenance: real-component isolated prototype from base HEAD (not merged into production branch).",
				]
				: []),
		];
		appendixSections.push({
			sectionId: "product-design",
			title: "Product & UI Design Alignment",
			disclosure: "appendix",
			text: pdLines.join("\n"),
		});
	}

	if (meta.proposalContent !== undefined) {
		appendixSections.push({
			sectionId: "proposal-content",
			title: "Complete Proposal Original",
			disclosure: "appendix",
			text: meta.proposalContent,
		});
	}

	const coreText = coreSections.map(s => `## [${s.sectionId}] ${s.title}\n${s.text}`).join("\n\n");
	const fullText = [...coreSections, ...appendixSections].map(s => `## [${s.sectionId}] ${s.title}\n${s.text}`).join("\n\n");
	return {
		digest: sha256Hex(fullText),
		coreSections,
		appendixSections,
		coreText,
		fullText,
		workflowSteps,
	};
}

function displayWidthUnit(ch: string): number {
	const cp = ch.codePointAt(0) ?? 0;
	return (
		(cp >= 0x1100 && cp <= 0x115f)
		|| (cp >= 0x2e80 && cp <= 0x9fff)
		|| (cp >= 0xac00 && cp <= 0xd7af)
		|| (cp >= 0xf900 && cp <= 0xfaff)
		|| (cp >= 0xfe10 && cp <= 0xfe6f)
		|| (cp >= 0xff01 && cp <= 0xff60)
		|| (cp >= 0xffe0 && cp <= 0xffe6)
		|| cp >= 0x1f300
	) ? 2 : 1;
}

export function displayWidth(text: string): number {
	let total = 0;
	for (const ch of text) total += displayWidthUnit(ch);
	return total;
}

export function clipSvgLabel(text: string, maxUnits: number): string {
	const chars = [...text];
	let width = 0;
	let out = "";
	for (const ch of chars) {
		const w = displayWidthUnit(ch);
		if (width + w > maxUnits) break;
		width += w;
		out += ch;
	}
	if (out.length === text.length) return text;
	const ellipsisBudget = Math.max(1, maxUnits - 1);
	let clipped = "";
	let cWidth = 0;
	for (const ch of chars) {
		const w = displayWidthUnit(ch);
		if (cWidth + w > ellipsisBudget) break;
		cWidth += w;
		clipped += ch;
	}
	return `${clipped.trimEnd()}…`;
}

export function wrapSvgLabel(text: string, maxUnits: number): [string, string | null] {
	const chars = [...text];
	const widths = chars.map(displayWidthUnit);
	const total = widths.reduce((sum, w) => sum + w, 0);
	if (total <= maxUnits) return [text, null];

	let cum = 0;
	let fitIdx = 0;
	let lastSpaceIdx = -1;
	let lastSpaceWidth = 0;
	for (let i = 0; i < chars.length; i += 1) {
		const next = cum + widths[i]!;
		if (next > maxUnits) break;
		cum = next;
		fitIdx = i + 1;
		if (chars[i] === " ") {
			lastSpaceIdx = i;
			lastSpaceWidth = cum;
		}
	}
	const splitIdx = lastSpaceIdx >= 0 && lastSpaceWidth >= Math.floor(maxUnits * 0.45)
		? lastSpaceIdx
		: Math.max(1, fitIdx);
	const line1 = chars.slice(0, splitIdx).join("").trim();
	const rest = chars.slice(splitIdx).join("").trim();
	if (!rest) return [line1, null];
	return [line1, clipSvgLabel(rest, maxUnits)];
}

function isChineseAlignmentDoc(doc: AlignmentDocument): boolean {
	const sample = [doc.tldr, doc.problem, doc.goals[0] ?? "", doc.mechanism.overview].join(" ");
	const hanCount = (sample.match(/[\u4e00-\u9fff]/g) ?? []).length;
	return hanCount >= 4;
}

function localizeWorkflowStep(
	step: AlignmentReadModel["workflowSteps"][number],
	profile: RequirementProfile,
	meta: AlignmentMeta,
	isZh: boolean,
): { label: string; detail: string; badge: string } {
	if (!isZh) {
		const badge = step.kind === "gate" ? "HUMAN GATE" : step.kind === "review" ? "INDEPENDENT" : "AUTO";
		return { label: step.label, detail: step.detail, badge };
	}
	const badge = step.kind === "gate" ? "人工卡点" : step.kind === "review" ? "独立审计" : "自动";
	const tierZh = profile.tier === "small" ? "小型" : profile.tier === "medium" ? "中型" : "大型";
	switch (step.id) {
		case "align":
			return {
				label: meta.isAmendment ? "调整后续方案" : "需求边界对齐",
				detail: `${tierZh}分级 · 共 ${meta.slices.length} 个串行切片`,
				badge,
			};
		case "plan-gate":
			return {
				label: meta.isAmendment ? "审批：调整计划" : (profile.autoDeliver ? "关卡 1：审批方案（+自动交付）" : "关卡 1：审批方案"),
				detail: meta.linearMode === "disabled"
					? "仅 GitHub PR（未启用 Linear）"
					: meta.issue
						? `已绑单 ${meta.issue}`
						: meta.linearMode === "required"
							? "待绑定/新建 Linear 单"
							: "Linear 可选/未绑单",
				badge,
			};
		case "implement":
			return {
				label: `串行开发（${meta.slices.length} 步）`,
				detail: "按 TDD 红绿循环推进，每步经宿主校验后提交",
				badge,
			};
		case "mid-checkpoint":
			return {
				label: `中段检查（${meta.midCheckpointAfterSliceId ?? ""} 后）`,
				detail: "完成前半程后人工核查，确认无偏差再继续后续切片",
				badge,
			};
		case "sec-review":
			return {
				label: step.reviewOn ? "安全审计：开启" : "安全审计：关闭",
				detail: profile.reviews.security.reason,
				badge,
			};
		case "perf-review":
			return {
				label: step.reviewOn ? "性能审计：开启" : "性能审计：关闭",
				detail: profile.reviews.performance.reason,
				badge,
			};
		case "arch-check":
			return {
				label: "架构保养（自动检查）",
				detail: "同步基线与 CR 后自动核对仓库及关联目录规范/ADR；仅实质过时时暂停确认",
				badge,
			};
		case "delivery-gate":
			return {
				label: profile.autoDeliver ? "自动交付（范围未变免卡点）" : "关卡 2：确认交付",
				detail: "同步基线 -> 独立 CR -> 推送分支 -> 创建单个 PR",
				badge,
			};
		default:
			return {
				label: step.label,
				detail: step.detail,
				badge,
			};
	}
}

function renderWorkflowSvg(
	steps: AlignmentReadModel["workflowSteps"],
	profile: RequirementProfile,
	meta: AlignmentMeta,
	isZh: boolean,
): string {
	const boxW = 212;
	const boxH = 72;
	const gap = 22;
	const pad = 12;
	const width = steps.length * boxW + Math.max(0, steps.length - 1) * gap + pad * 2;
	const height = boxH + pad * 2 + 12;
	const parts: string[] = [
		`<svg viewBox="0 0 ${width} ${height}" width="100%" style="min-width:${Math.min(width, 720)}px" role="img" aria-label="${isZh ? "需求交付流程图" : "Requirement Workflow Map"}">`,
	];
	steps.forEach((step, idx) => {
		const x = pad + idx * (boxW + gap);
		const y = pad;
		const display = localizeWorkflowStep(step, profile, meta, isZh);
		const stroke = step.kind === "gate" ? "#d97706" : step.kind === "review" && step.reviewOn ? "#2563eb" : "#64748b";
		const fill = step.kind === "gate" ? "rgba(217,119,6,0.12)" : step.kind === "review" && step.reviewOn ? "rgba(37,99,235,0.10)" : "rgba(100,116,139,0.08)";
		const [line1, line2] = wrapSvgLabel(display.label, 24);
		parts.push(`<rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`);
		parts.push(`<text x="${x + 10}" y="${y + 18}" font-size="10" font-weight="700" fill="${stroke}">${escapeHtml(display.badge)}</text>`);
		parts.push(`<text x="${x + 10}" y="${y + 38}" font-size="12" font-weight="600" fill="currentColor">${escapeHtml(line1)}</text>`);
		if (line2) {
			parts.push(`<text x="${x + 10}" y="${y + 54}" font-size="12" font-weight="600" fill="currentColor">${escapeHtml(line2)}</text>`);
		}
		if (idx < steps.length - 1) {
			const x1 = x + boxW;
			const x2 = x1 + gap;
			const cy = y + boxH / 2;
			parts.push(`<line x1="${x1}" y1="${cy}" x2="${x2 - 4}" y2="${cy}" stroke="#94a3b8" stroke-width="1.5"/>`);
			parts.push(`<polygon points="${x2 - 5},${cy - 4} ${x2},${cy} ${x2 - 5},${cy + 4}" fill="#94a3b8"/>`);
		}
	});
	parts.push("</svg>");
	return parts.join("");
}

function renderPlacementSvg(doc: AlignmentDocument): string {
	const nodes = doc.placement.nodes;
	if (nodes.length === 0) return "";
	const boxW = 168;
	const boxH = 52;
	const gap = 42;
	const pad = 16;
	const topArcSpace = 34;
	const bottomArcSpace = 34;
	const width = nodes.length * boxW + Math.max(0, nodes.length - 1) * gap + pad * 2;
	const height = boxH + pad * 2 + topArcSpace + bottomArcSpace;
	const baseY = pad + topArcSpace;
	const parts: string[] = [
		`<svg viewBox="0 0 ${width} ${height}" width="100%" style="min-width:${Math.min(width, 640)}px" role="img" aria-label="Architecture Placement">`,
		`<defs><marker id="ff-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#94a3b8"/></marker></defs>`,
	];
	const positions = new Map<string, { idx: number; x: number; y: number }>();
	nodes.forEach((node, idx) => {
		const x = pad + idx * (boxW + gap);
		const y = baseY;
		positions.set(node.id, { idx, x, y });
		const isFocal = node.kind === "focal";
		const stroke = isFocal ? "#ea580c" : "#64748b";
		const fill = isFocal ? "rgba(234,88,12,0.12)" : "rgba(100,116,139,0.08)";
		const [line1, line2] = wrapSvgLabel(node.label, 19);
		parts.push(`<rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="6" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`);
		if (line2) {
			parts.push(`<text x="${x + boxW / 2}" y="${y + 22}" text-anchor="middle" font-size="11" font-weight="600" fill="currentColor">${escapeHtml(line1)}</text>`);
			parts.push(`<text x="${x + boxW / 2}" y="${y + 38}" text-anchor="middle" font-size="11" font-weight="600" fill="currentColor">${escapeHtml(line2)}</text>`);
		} else {
			parts.push(`<text x="${x + boxW / 2}" y="${y + 30}" text-anchor="middle" font-size="12" font-weight="600" fill="currentColor">${escapeHtml(line1)}</text>`);
		}
	});
	for (const edge of doc.placement.edges) {
		const a = positions.get(edge.from);
		const b = positions.get(edge.to);
		if (!a || !b) continue;
		const delta = b.idx - a.idx;
		if (delta === 1) {
			const x1 = a.x + boxW;
			const x2 = b.x;
			const cy = a.y + boxH / 2;
			parts.push(`<line x1="${x1}" y1="${cy}" x2="${x2 - 2}" y2="${cy}" stroke="#94a3b8" stroke-width="1.4" marker-end="url(#ff-arrow)"/>`);
			if (edge.label) {
				parts.push(`<text x="${(x1 + x2) / 2}" y="${cy - 7}" text-anchor="middle" font-size="10" fill="#64748b">${escapeHtml(clipSvgLabel(edge.label, 18))}</text>`);
			}
		} else {
			// Route non-adjacent or backward edges cleanly above/below boxes to avoid crossing through intermediate nodes.
			const above = delta > 1;
			const x1 = a.x + boxW / 2;
			const x2 = b.x + boxW / 2;
			const yEdge = above ? a.y : a.y + boxH;
			const arcY = above ? a.y - 24 : a.y + boxH + 24;
			const midX = (x1 + x2) / 2;
			parts.push(`<path d="M ${x1} ${yEdge} Q ${midX} ${arcY} ${x2} ${yEdge}" fill="none" stroke="#94a3b8" stroke-width="1.4" marker-end="url(#ff-arrow)"/>`);
			if (edge.label) {
				parts.push(`<text x="${midX}" y="${above ? arcY + 10 : arcY + 4}" text-anchor="middle" font-size="10" fill="#64748b">${escapeHtml(clipSvgLabel(edge.label, 22))}</text>`);
			}
		}
	}
	parts.push("</svg>");
	return parts.join("");
}

export function renderTechDesignHtml(doc: AlignmentDocument, profile: RequirementProfile, meta: AlignmentMeta): string {
	const isZh = isChineseAlignmentDoc(doc);
	const readModel = buildAlignmentReadModel(doc, profile, meta);
	const workflowSvg = renderWorkflowSvg(readModel.workflowSteps, profile, meta, isZh);
	const placementSvg = renderPlacementSvg(doc);
	const actionsPresent = new Set(doc.changeSurface.map(r => r.action));
	const missingActions = (["add", "modify", "delete"] as const).filter(a => !actionsPresent.has(a));
	const tierLabel = isZh
		? (profile.tier === "small" ? "小型" : profile.tier === "medium" ? "中型" : "大型")
		: `${profile.tier.toUpperCase()} (${profile.tierSource})`;
	const actionLabel = (action: "add" | "modify" | "delete") => {
		if (!isZh) return action;
		return action === "add" ? "新增" : action === "modify" ? "修改" : "删除";
	};

	return `<!doctype html>
<html lang="${isZh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(meta.runId)} · ${isZh ? "技术方案对齐" : "Technical Alignment"} (r${meta.candidateRevision})</title>
<style>
:root { --bg: #f8fafc; --card: #ffffff; --fg: #0f172a; --muted: #475569; --border: #e2e8f0; --accent: #2563eb; --warn: #d97706; }
@media (prefers-color-scheme: dark) { :root { --bg: #0b1120; --card: #111827; --fg: #e2e8f0; --muted: #94a3b8; --border: #1e293b; --accent: #60a5fa; --warn: #fbbf24; } }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--fg); margin: 0; padding: 24px; line-height: 1.6; }
main { max-width: 102ch; margin: 0 auto; }
section { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 18px 22px; margin-bottom: 16px; }
h1 { margin: 0 0 8px; font-size: 1.5rem; }
h2 { margin: 0 0 10px; font-size: 1.15rem; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
.badges { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.badge { font-size: 12px; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--border); background: rgba(100,116,139,0.1); }
.badge.on { border-color: var(--accent); color: var(--accent); font-weight: 600; }
.badge.gate { border-color: var(--warn); color: var(--warn); font-weight: 600; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
.muted { color: var(--muted); font-size: 13px; }
.diagram-scroll { overflow-x: auto; padding-bottom: 6px; }
</style>
</head>
<body>
<main>
  <section>
    <h1>${escapeHtml(meta.runId)} · ${isZh ? "技术方案对齐视图" : "Technical Design Alignment"} (r${meta.candidateRevision})</h1>
    <div class="badges">
      <span class="badge">${isZh ? `分级：${escapeHtml(tierLabel)}` : `Tier: ${escapeHtml(tierLabel)}`}</span>
      <span class="badge ${profile.reviews.security.enabled ? "on" : ""}" title="${escapeHtml(profile.reviews.security.reason)}">${isZh ? `安全审计：${profile.reviews.security.enabled ? "开启" : "关闭"}` : `Security Review: ${profile.reviews.security.enabled ? "ON" : "OFF"}`}</span>
      <span class="badge ${profile.reviews.performance.enabled ? "on" : ""}" title="${escapeHtml(profile.reviews.performance.reason)}">${isZh ? `性能审计：${profile.reviews.performance.enabled ? "开启" : "关闭"}` : `Performance Review: ${profile.reviews.performance.enabled ? "ON" : "OFF"}`}</span>
      <span class="badge ${profile.autoDeliver ? "gate" : ""}">${isZh ? `交付模式：${profile.autoDeliver ? "自动交付（小改动免二次卡点）" : "需关卡 2 确认"}` : `Auto-Deliver: ${profile.autoDeliver ? "ON (bounded small)" : "OFF (Gate 2 required)"}`}</span>
      <span class="badge">${isZh
      	? `Linear：${meta.linearMode === "disabled" ? "未启用" : meta.issue ? escapeHtml(meta.issue) : meta.linearMode === "required" ? "必选（待绑定）" : "可选"}`
      	: `Linear: ${escapeHtml(meta.linearMode)}${meta.linearMode !== "disabled" && meta.issue ? ` (${escapeHtml(meta.issue)})` : ""}`}</span>
      <span class="badge">${isZh ? "基线" : "Base"}: <code>${escapeHtml(meta.baseSha.slice(0, 12))}</code></span>
    </div>
    <p><b>${isZh ? "一句话概览：" : "TL;DR:"}</b> ${escapeHtml(doc.tldr)}</p>
    <p class="muted"><b>${isZh ? "问题背景：" : "Problem:"}</b> ${escapeHtml(doc.problem)}</p>
  </section>

  <section>
    <h2>${isZh ? "1. 本需求交付流程图" : "1. Workflow Map For This Requirement"}</h2>
    <div class="diagram-scroll">${workflowSvg}</div>
    <ul>
      ${readModel.workflowSteps.map(s => {
      	const display = localizeWorkflowStep(s, profile, meta, isZh);
      	return `<li><b>${escapeHtml(display.label)}</b> <span class="muted">[${escapeHtml(display.badge)}]</span> — ${escapeHtml(display.detail)}</li>`;
      }).join("\n      ")}
    </ul>
  </section>

  <section>
    <h2>${isZh ? "2. 目标与非目标" : "2. Goals &amp; Non-Goals"}</h2>
    <p><b>${isZh ? "目标" : "Goals"}</b></p>
    <ul>${doc.goals.map(g => `<li>${escapeHtml(g)}</li>`).join("")}</ul>
    <p><b>${isZh ? "非目标（不做）" : "Non-Goals"}</b></p>
    <ul>${doc.nonGoals.map(n => `<li>${escapeHtml(n)}</li>`).join("")}</ul>
  </section>

  <section>
    <h2>${isZh ? "3. 架构落点与约束" : "3. Current Architecture Placement &amp; Constraints"}</h2>
    <p>${escapeHtml(doc.placement.summary)}</p>
    ${placementSvg ? `<div class="diagram-scroll">${placementSvg}</div>` : ""}
    ${doc.placement.constraints.length > 0 ? `<ul>${doc.placement.constraints.map(c => `<li>${escapeHtml(c)}</li>`).join("")}</ul>` : ""}
  </section>

  <section>
    <h2>${isZh ? "4. 核心机制与异常契约" : "4. Mechanism &amp; Failure Contracts"}</h2>
    <p>${escapeHtml(doc.mechanism.overview)}</p>
    ${doc.mechanism.contracts.length > 0 ? `<p><b>${isZh ? "核心契约" : "Contracts"}</b></p><ul>${doc.mechanism.contracts.map(c => `<li><code>${escapeHtml(c)}</code></li>`).join("")}</ul>` : ""}
    ${doc.mechanism.failureModes.length > 0 ? `<p><b>${isZh ? "异常与降级" : "Failure Modes"}</b></p><ul>${doc.mechanism.failureModes.map(f => `<li>${escapeHtml(f)}</li>`).join("")}</ul>` : ""}
    <p class="muted"><b>${isZh ? "持久化与迁移：" : "Persistence / Migration:"}</b> ${escapeHtml(doc.mechanism.persistenceOrMigration)}</p>
  </section>

  <section>
    <h2>${isZh ? "5. 代码改动范围清单" : "5. Codebase Change Surface"}</h2>
    <table>
      <tr><th>${isZh ? "操作" : "Action"}</th><th>${isZh ? "路径" : "Path"}</th><th>${isZh ? "改动说明" : "Change"}</th></tr>
      ${doc.changeSurface.map(r => `<tr><td><code>${escapeHtml(actionLabel(r.action))}</code></td><td><code>${escapeHtml(r.path)}</code></td><td>${escapeHtml(r.summary)}</td></tr>`).join("\n      ")}
      ${missingActions.map(a => `<tr><td><code>${escapeHtml(actionLabel(a))}</code></td><td class="muted">${isZh ? "（无）" : "(none)"}</td><td class="muted">${isZh ? `本需求不涉及${actionLabel(a)}文件` : `No ${a} changes planned`}</td></tr>`).join("\n      ")}
    </table>
  </section>

  <section>
    <h2>${isZh ? `6. 验证方式与串行切片（${meta.slices.length} 步）` : `6. Verification &amp; Serial Slices (${meta.slices.length})`}</h2>
    <p><b>${isZh ? "整体验证：" : "Verification:"}</b> <code>${escapeHtml(doc.verification)}</code></p>
    <table>
      <tr><th>#</th><th>${isZh ? "切片" : "Slice"}</th><th>${isZh ? "目标行为" : "Behavior"}</th><th>${isZh ? "验证方式" : "Test"}</th></tr>
      ${meta.slices.map((s, i) => `<tr><td>${i + 1}</td><td><code>${escapeHtml(s.id)}</code>${s.status === "done" ? ` <span class="badge on">${isZh ? "已完成" : "DONE"}</span>` : ""}</td><td>${escapeHtml(s.behavior)}</td><td><code>${escapeHtml(s.test)}</code></td></tr>`).join("\n      ")}
    </table>
  </section>

${doc.productDesign ? `  <section>
    <h2>${isZh ? "产品与交互对齐（Product &amp; UI Design）" : "Product &amp; UI Design Alignment"}</h2>
    <div class="badges">
      <span class="badge on">${isZh ? `路线：${escapeHtml(doc.productDesign.route)}` : `Route: ${escapeHtml(doc.productDesign.route)}`}</span>
      ${doc.productDesign.prototype ? `<span class="badge on">${isZh ? `已选原型方案：${escapeHtml(doc.productDesign.prototype.selectedId)}` : `Selected Prototype: ${escapeHtml(doc.productDesign.prototype.selectedId)}`}</span>` : ""}
    </div>
    ${doc.productDesign.existingComponents.length > 0 ? `<p><b>${isZh ? "复用现有组件" : "Existing Components"}:</b> ${doc.productDesign.existingComponents.map(c => `<code>${escapeHtml(c)}</code>`).join(", ")}</p>` : ""}
    ${doc.productDesign.userTasks.length > 0 ? `<p><b>${isZh ? "核心用户任务" : "User Tasks"}</b></p><ul>${doc.productDesign.userTasks.map(t => `<li>${escapeHtml(t)}</li>`).join("")}</ul>` : ""}
    ${doc.productDesign.states.length > 0 ? `<p><b>${isZh ? "关键状态覆盖" : "UI States"}</b></p><ul>${doc.productDesign.states.map(s => `<li>${escapeHtml(s)}</li>`).join("")}</ul>` : ""}
    ${doc.productDesign.evidence.length > 0 ? `<p><b>${isZh ? "依据与假设分类" : "Evidence &amp; Assumptions"}</b></p><table><tr><th>${isZh ? "来源" : "Basis"}</th><th>${isZh ? "引用" : "Reference"}</th><th>${isZh ? "结论" : "Claim"}</th></tr>${doc.productDesign.evidence.map(e => `<tr><td><code>${escapeHtml(e.basis)}</code></td><td><code>${escapeHtml(e.reference)}</code></td><td>${escapeHtml(e.claim)}</td></tr>`).join("")}</table>` : ""}
    ${doc.productDesign.handoff.length > 0 ? `<p><b>${isZh ? "工程交付要点" : "Handoff Notes"}</b></p><ul>${doc.productDesign.handoff.map(h => `<li>${escapeHtml(h)}</li>`).join("")}</ul>` : ""}
    ${doc.productDesign.prototype ? `<p><b>${isZh ? "原生验证原型凭证" : "Native Verified Prototype Record"}</b> <span class="muted">(${isZh ? "基于基线 HEAD 的独立真实组件原型，未合入生产分支" : "real-component isolated prototype from base HEAD, not merged"})</span></p><ul><li><b>${isZh ? "选定方案" : "Selected Variant"}:</b> <code>${escapeHtml(doc.productDesign.prototype.selectedId)}</code></li><li><b>${isZh ? "摘要" : "Summary"}:</b> ${escapeHtml(doc.productDesign.prototype.summary)}</li><li><b>${isZh ? "快照指纹" : "Snapshot"}:</b> <code>${escapeHtml(doc.productDesign.prototype.digest)}</code></li><li><b>${isZh ? "选型证书" : "Selection Certificate"}:</b> <code>${escapeHtml(doc.productDesign.prototype.selectionDigest)}</code></li></ul>` : ""}
  </section>
` : ""}
  <section>
    <h2>${isZh ? "7. 关键决策与风险假设（附录）" : "7. Decision Ledger &amp; Risks (Appendix)"}</h2>
    <details>
      <summary>${isZh ? `关键决策（${doc.decisions.length} 项）与风险假设（${doc.risksAndAssumptions.length} 项）` : `Consequential Decisions (${doc.decisions.length}) &amp; Risks (${doc.risksAndAssumptions.length})`}</summary>
      ${doc.decisions.length > 0 ? `<table><tr><th>${isZh ? "决策点" : "Decision"}</th><th>${isZh ? "采用方案" : "Choice"}</th><th>${isZh ? "放弃方案" : "Rejected"}</th><th>${isZh ? "理由" : "Rationale"}</th><th>${isZh ? "影响" : "Impact"}</th></tr>${doc.decisions.map(d => `<tr><td>${escapeHtml(d.decision)}</td><td>${escapeHtml(d.choice)}</td><td>${escapeHtml(d.rejected)}</td><td>${escapeHtml(d.rationale)}</td><td><code>${escapeHtml(d.impact)}</code></td></tr>`).join("")}</table>` : `<p class="muted">${isZh ? "无单独决策台账记录。" : "No separate decision ledger entries."}</p>`}
      ${doc.risksAndAssumptions.length > 0 ? `<ul>${doc.risksAndAssumptions.map(r => `<li>${escapeHtml(r)}</li>`).join("")}</ul>` : ""}
    </details>
  </section>
${meta.proposalContent !== undefined ? `  <section>
    <h2>${isZh ? "方案完整原文（附录）" : "Complete Proposal Original (Appendix)"}</h2>
    <div style="white-space: pre-wrap; overflow-wrap: anywhere;">${escapeHtml(meta.proposalContent)}</div>
  </section>
` : ""}</main>
</body>
</html>
`;
}
