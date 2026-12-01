import type { ContextUsage } from "@oh-my-pi/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveLinearMode } from "./flow-context";
import { STEERING_INTENT_HINTS } from "./intents";
import type { AlignmentDocument } from "./profile";
import type { RunView } from "./run";
export interface GitRecoverySnapshot {
	head: string;
	logOneline: string[];
	dirtyFiles: string[];
}

export interface StageWidgetStatus {
	awaitingManualContinue?: boolean;
	autoResuming?: boolean;
}

export interface StageWidgetView {
	lines: [string, string];
}

function activeSlice(view: RunView) {
	if (!view.plan) return null;
	return view.plan.slices.find(s => s.status !== "done") ?? null;
}

function waitingReasonLabel(reason: string | null): string {
	switch (reason) {
		case "owner-recovery":
			return "需重新接管权限";
		case "context-rebind":
			return "会话已切换，需确认接管";
		case "operation-result-unknown":
			return "上次外部操作结果未确认";
		case "operation-in-flight":
			return "上次外部操作尚未结束";
		case "bound-material-unavailable":
			return "方案文件校验异常";
		default:
			return reason || "等待恢复";
	}
}

export function buildStageWidget(view: RunView, _usage: ContextUsage | undefined, status?: StageWidgetStatus): StageWidgetView {
	const totalSlices = view.plan?.slices.length ?? 0;
	const doneSlices = view.plan?.slices.filter(s => s.status === "done").length ?? 0;
	const nextSlice = activeSlice(view);
	const curStep = totalSlices > 0 ? Math.min(doneSlices + (nextSlice ? 1 : 0), totalSlices) : 0;
	const sliceTag = totalSlices > 0 ? ` [${curStep}/${totalSlices}]` : "";
	const gateKind = view.pendingGate?.kind ?? view.gateToken?.kind;

	let chain = "";
	if (view.phase === "alignment") {
		chain = gateKind === "plan-approval"
			? "✓ 需求确认 ── ◉ 待审方案 ── ○ 开发 ── ○ 提PR"
			: "◉ 需求确认 ── ○ 方案 ── ○ 开发 ── ○ 提PR";
	} else if (view.phase === "implementation") {
		chain = gateKind === "delivery"
			? `✓ 需求确认 ── ✓ 方案 ── ✓ 开发${sliceTag} ── ◉ 待提PR`
			: gateKind === "checkpoint-review"
				? `✓ 需求确认 ── ✓ 方案 ── ⏸ 中段检查${sliceTag} ── ○ 提PR`
				: gateKind === "amendment-approval"
					? `✓ 需求确认 ── ◉ 调整待批 ── ○ 开发${sliceTag} ── ○ 提PR`
					: `✓ 需求确认 ── ✓ 方案 ── ◉ 开发${sliceTag} ── ○ 提PR`;
	} else if (view.phase === "delivery") {
		chain = "✓ 需求确认 ── ✓ 方案 ── ✓ 开发 ── ◉ 交付中";
	} else {
		chain = "✓ 需求确认 ── ✓ 方案 ── ✓ 开发 ── ✓ 已提PR";
	}

	const issueSuffix = view.issue ? ` │ ${view.issue}` : "";
	const tierText = view.profile
		? view.profile.tier === "small" ? "小型" : view.profile.tier === "medium" ? "中型" : "大型"
		: "";
	const tierSuffix = tierText ? ` · ${tierText}` : "";
	const line1 = `${chain}${issueSuffix}${tierSuffix}`;

	let line2 = "";
	if (view.readiness === "blocked") {
		line2 = `⛔ 已暂停（${waitingReasonLabel(view.waitingReason)}），运行 /feat-flow-start 恢复`;
	} else if (view.contextWrapUp) {
		if (view.contextWrapUp.checkpointed) {
			line2 = `⏸ 接续断点已保存（${Math.round(view.contextWrapUp.atPct)}%）：输入 /clear 清空对话后将自动继续`;
		} else {
			line2 = `⏳ 上下文已达 ${Math.round(view.contextWrapUp.atPct)}%（≥55%）：AI 正在收尾并保存断点，请先勿 /clear`;
		}
	} else if (status?.autoResuming) {
		line2 = totalSlices > 0
			? `⏳ 上下文已清空，正在从断点自动接续第 ${curStep}/${totalSlices} 步…`
			: "⏳ 上下文已清空，正在从断点自动接续刚才的任务…";
	} else if (status?.awaitingManualContinue) {
		line2 = totalSlices > 0
			? `✓ 上下文已清空，断点已就绪：发送「继续」或新要求即可续跑第 ${curStep}/${totalSlices} 步`
			: "✓ 上下文已清空，运行状态已就绪：发送「继续」或新要求即可续跑";
	} else if (view.knowledgeCandidate) {
		line2 = `⏸ 提议更新文档 ${view.knowledgeCandidate.path}：可先讨论，觉得 OK 后输入 /feat-flow-approve 写入并继续`;
	} else if (gateKind === "plan-approval") {
		line2 = "⏸ 方案已就绪：可先看设计图或在对话讨论，觉得 OK 后输入 /feat-flow-approve 进入开发";
	} else if (gateKind === "checkpoint-review") {
		line2 = `⏸ 已完成前 ${doneSlices} 步：可先核查或讨论调整，觉得 OK 后输入 /feat-flow-approve 继续开发`;
	} else if (gateKind === "amendment-approval") {
		line2 = "⏸ 已调整后续计划：可先确认变更细节，觉得 OK 后输入 /feat-flow-approve 按新方案继续";
	} else if (gateKind === "delivery") {
		line2 = "⏸ 代码与测试已就绪：可先审阅改动，觉得 OK 后输入 /feat-flow-approve 完成提 PR（或 /feat-flow-finish）";
	} else if (view.phase === "alignment") {
		line2 = "正在与你核对需求目标与边界（确认清后会先出方案给你把关）";
	} else if (view.phase === "implementation") {
		if (nextSlice) {
			const behavior = nextSlice.behavior.replace(/\s+/g, " ").slice(0, 60);
			line2 = `正在推进第 ${curStep}/${totalSlices} 步：${behavior}（无需操作，随时可发消息纠偏）`;
		} else {
			line2 = `全部 ${totalSlices} 步已完成，准备进入交付前检查`;
		}
	} else if (view.phase === "delivery") {
		line2 = "⏳ 正在同步主分支、独立代码审查（CR）并创建 GitHub PR…";
	} else {
		line2 = "✅ PR 已创建，本需求交付完成（收尾后可运行 /feat-flow-finish close 关闭工作区）";
	}

	return { lines: [line1, line2] };
}

function readAlignmentSummaryForBrief(view: RunView): string[] {
	const docPath = view.alignmentDocPath;
	if (!docPath || !existsSync(docPath)) return [];
	try {
		const parsed = JSON.parse(readFileSync(docPath, "utf8")) as { doc?: AlignmentDocument };
		const doc = parsed.doc;
		if (!doc) return [];
		const lines = [
			"",
			"Approved Architecture & Contracts:",
			`- TL;DR: ${doc.tldr.slice(0, 240)}`,
			`- Mechanism: ${doc.mechanism.overview.slice(0, 320)}`,
			...doc.mechanism.contracts.slice(0, 10).map(c => `- Contract: ${c.slice(0, 200)}`),
			...doc.mechanism.failureModes.slice(0, 8).map(f => `- Failure mode: ${f.slice(0, 200)}`),
			`- Persistence/Migration: ${doc.mechanism.persistenceOrMigration.slice(0, 200)}`,
			`- Change Surface: ${doc.changeSurface.slice(0, 12).map(r => `[${r.action}] ${r.path}`).join(", ")}`,
		];
		if (view.profile) {
			lines.push(
				`- Reviews: Security=${view.profile.reviews.security.enabled ? "ON" : "OFF"}, Performance=${view.profile.reviews.performance.enabled ? "ON" : "OFF"}`,
			);
		}
		return lines;
	} catch {
		return [];
	}
}

export function buildRecoveryBrief(view: RunView, gitSnap: GitRecoverySnapshot, packDir: string | null): string {
	const decided = view.grilling?.decided.map(d => `- ${d.category}: ${d.answer}`).join("\n") || "- (none)";
	const open = view.grilling?.open ?? [];
	const slices = view.plan?.slices.map(s => {
		const mark = s.status === "done" ? "[x]" : s.status === "in_progress" ? "[>]" : s.status === "partial" ? "[~]" : "[ ]";
		const extra = s.commitSha ? ` (${s.commitSha.slice(0, 7)})` : s.remaining ? ` (remaining: ${s.remaining})` : "";
		return `${mark} ${s.id}${extra} — ${s.behavior} | test: ${s.test}`;
	}).join("\n") || "(no plan yet)";

	const lines = [
		`=== feat-flow Recovery Brief (${view.runId} r${view.revision}) ===`,
		`Phase: ${view.phase} | Readiness: ${view.readiness}${view.waitingReason ? ` (${view.waitingReason})` : ""}`,
		`Issue: ${view.issue ?? "unbound"} | Branch: ${view.branch} -> ${view.git.prBase} | HEAD: ${gitSnap.head.slice(0, 12)}`,
		...(view.initialTask ? [`Initial Requirement: ${view.initialTask}`] : []),
		`Approved Scope: ${view.approvedScope?.scope ?? "(not yet approved)"}`,
		...(view.midCheckpointAfterSliceId ? [`Mid-Checkpoint: after ${view.midCheckpointAfterSliceId} (${view.midCheckpointCompleted ? "completed" : "pending"})`] : []),
		"",
		"Decided Boundaries:",
		decided,
	];
	if (open.length > 0) lines.push(`Open Boundaries: ${open.join(", ")}`);
	lines.push(...readAlignmentSummaryForBrief(view));
	lines.push("", "Slices:", slices);
	if (gitSnap.logOneline.length > 0) lines.push("", "Commits on branch:", ...gitSnap.logOneline.slice(0, 15));
	if (gitSnap.dirtyFiles.length > 0) lines.push("", "Uncommitted changes:", ...gitSnap.dirtyFiles.slice(0, 20));
	if (view.handoff) {
		lines.push(
			"",
			`Handoff (${view.handoff.reason}): ${view.handoff.currentState}`,
			...(view.handoff.remainingInSlice ? [`Remaining in slice: ${view.handoff.remainingInSlice}`] : []),
			...(view.handoff.discoveries.length > 0 ? ["Discoveries:", ...view.handoff.discoveries.map(d => `- ${d}`)] : []),
			...(view.handoff.pendingQuestions.length > 0 ? ["Pending questions:", ...view.handoff.pendingQuestions.map(q => `- ${q}`)] : []),
			...(view.handoff.lastVerification ? [`Last verification: ${view.handoff.lastVerification}`] : []),
		);
	}
	if (packDir) {
		const activeMethod = view.phase === "alignment" ? "grilling" : view.phase === "implementation" ? "tdd" : "code-review";
		lines.push("", `Private MethodPack (${activeMethod}): ${join(packDir, activeMethod, "SKILL.md")}`);
	}
	return lines.join("\n");
}

export function buildStagePrompt(view: RunView, usage: ContextUsage | undefined, packDir: string | null): string {
	const pct = usage ? `${Math.round(usage.percent)}%` : "unknown";
	const methodFile = (name: string, file = "SKILL.md") => (packDir ? join(packDir, name, file) : `resources/skills/${name}/${file}`);
	const gateKind = view.pendingGate?.kind ?? view.gateToken?.kind;

	if (view.contextWrapUp) {
		if (view.contextWrapUp.checkpointed) {
			return [
				`[feat-flow · Checkpoint Saved · ctx ${pct}]`,
				"Checkpoint is already saved. Do not start new edits; tell the user: 接续断点已保存，直接输入 /clear 清空对话后会自动继续当前任务。",
			].join("\n");
		}
		return [
			`[feat-flow · ${view.contextWrapUp.mode === "finalizing_slice" ? "FINALIZING_SLICE" : "WRAP_UP"} · ctx ${pct}]`,
			"Context soft-wrap threshold (>=55%) reached. Do not start new unrelated slices; complete any wrap-up, tests, or git commit needed for the active step (writes remain open below 75% until checkpoint is saved),",
			`then MUST call ${STEERING_INTENT_HINTS.checkpoint} with your exact current state and discoveries.`,
			"End your reply by telling the user: 接续断点已保存，直接输入 /clear 清空对话后会自动继续当前任务。",
		].join("\n");
	}

	if (gateKind === "knowledge-approval") {
		return [
			`[feat-flow · Knowledge Gate Pending · ${view.runId}]`,
			`Knowledge update (${view.knowledgeCandidate?.path ?? "unknown"}) awaits human approval; code writes remain paused until resolved (/feat-flow-approve).`,
		].join("\n");
	}

	if (view.phase === "alignment") {
		if (gateKind === "plan-approval") {
			return [
				`[feat-flow · Plan Gate Pending · ${view.runId}]`,
				"Plan candidate is submitted and awaiting human review. Repo code writes stay CLOSED, while read-only tools, allowed review/vision subagents (`scout`, `adversarial-review-*`, `reviewer`, `security-reviewer`, `vision-describer`), and `write` to `local://<name>.md` scratch docs remain OPEN.",
				"Summarize scope, tier, Security/Performance review flags, and slices in <=6 lines, share the HTML alignment doc path if present, then invite the user to review/discuss and run /feat-flow-approve when ready.",
				`If the user asks to revise or translate the design/HTML or requests deeper exploration, keep researching directly and re-submit ${STEERING_INTENT_HINTS.alignFastOrFull} with updated plan + signals + alignmentDoc (do NOT re-submit boundaries or edit .html via write/eval).`,
				...(view.techDesignHtmlPath ? [`HTML alignment doc generated at: ${view.techDesignHtmlPath}`] : []),
			].join("\n");
		}
		const open = view.grilling?.open ?? ["goals", "non-goals", "business-boundary", "error-path", "acceptance"];
		const linearMode = effectiveLinearMode(view.project?.config);
		const issueHint = view.issue
			? `Linear issue: ${view.issue}.`
			: linearMode === "disabled"
				? "Linear issue: disabled."
				: `Linear issue: unbound (mode: ${linearMode}). Let the user align direction first; once boundaries are clear and right before submitting the plan, ask once via \`ask\` whether to bind an existing Linear issue, create one now via your \`linear\` MCP tools${linearMode === "optional" ? ", or skip" : ""}, then record it with ${STEERING_INTENT_HINTS.issue}.`;
		return [
			`[feat-flow · Align Stage · ${view.runId} · ctx ${pct}]`,
			...(view.initialTask ? [`Requirement goal: ${view.initialTask}`] : []),
			issueHint,
			"Repo writes and `bash`/`eval` are CLOSED in alignment. Read-only tools (`read`/`grep`/`glob`/read-only MCP), read-only/review/vision subagents (`scout`, `adversarial-review-*`, `reviewer`, `security-reviewer`, `vision-describer`) + `wait`, and `write` to `local://<name>.md` standalone scratch docs are OPEN.",
			`Method reference (read on demand, private pack): ${methodFile("grilling")} and ${methodFile("domain-modeling")}.`,
			`Open boundaries (${open.length}): ${open.join(", ") || "none"}.`,
			`Ask focused \`ask\` rounds with recommendations without re-asking decided items. Record settled GLOSSARY/ADR updates via ${STEERING_INTENT_HINTS.knowledge}.`,
			`Once boundaries resolve (for small fixes, you can also submit concisely in one step), call ${STEERING_INTENT_HINTS.alignFastOrFull} with unused fields set to null (do NOT pass \`task\` or \`prdPath\` alongside \`boundaries\`/\`plan\`, write alignmentDoc prose and diagram node/edge labels in the user's conversation language, and never write temp JSON files).`,
		].join("\n");
	}

	if (view.phase === "implementation") {
		if (gateKind === "checkpoint-review") {
			return [
				`[feat-flow · Mid-Checkpoint Pending · ${view.runId}]`,
				`Paused after slice ${view.pendingGate?.afterSliceId ?? ""}. Repo code writes stay CLOSED until the user approves continuing (/feat-flow-approve) or requests amending remaining slices; read-only research, allowed review subagents, and \`local://<name>.md\` scratch docs remain OPEN.`,
				`If amending remaining slices, preserve all completed slices verbatim and submit ${STEERING_INTENT_HINTS.amendPlan}.`,
			].join("\n");
		}
		if (gateKind === "amendment-approval") {
			return [
				`[feat-flow · Plan Amendment Pending · ${view.runId}]`,
				`Amended plan is awaiting human approval (/feat-flow-approve). Repo code writes stay CLOSED, while read-only research, allowed review/vision subagents, and \`write\` to \`local://<name>.md\` standalone decision docs remain OPEN.`,
				`If the user pivots direction or asks for broader exploration, start researching immediately and overwrite with updated ${STEERING_INTENT_HINTS.amendPlan} (or tell the user they can run \`/feat-flow-start reopen\` when 0 slices are done to reset to alignment); if they reject this amendment and want the original plan, call ${STEERING_INTENT_HINTS.cancelAmendment}.`,
			].join("\n");
		}
		if (gateKind === "delivery") {
			return [
				`[feat-flow · Delivery Gate Pending · ${view.runId}]`,
				"All slices are complete. Summarize changes + verified test output and STOP so the user can review/discuss and run /feat-flow-approve (or /feat-flow-finish) when ready.",
			].join("\n");
		}
		const nextSlice = activeSlice(view);
		return [
			`[feat-flow · Implement Stage · ${view.runId} · ctx ${pct}]`,
			`Autonomous serial TDD loop (read ${methodFile("tdd")} and ${methodFile("tdd", "tests.md")}). Read-only/review subagents (\`scout\`, \`adversarial-review-*\`, \`reviewer\`, \`security-reviewer\`, \`vision-describer\`) and \`local://<name>.md\` scratch docs remain allowed to keep main context lean.`,
			nextSlice
				? `Active slice ${nextSlice.id}: ${nextSlice.behavior} | Required test: ${nextSlice.test}`
				: `All slices appear done — verify clean tree + run final checks, then call ${STEERING_INTENT_HINTS.readyForDelivery}.`,
			`After each slice passes tests and is committed cleanly (\`git commit\`), call ${STEERING_INTENT_HINTS.sliceUpdate} and immediately advance to the next slice without stopping to ask.`,
			`If a mid-flight discovery forces re-slicing remaining work, submit ${STEERING_INTENT_HINTS.amendPlan} (preserving completed slices verbatim).`,
			"Workflow guard: do NOT run `git push` or `gh pr` in bash — delivery runs exclusively via Delivery Gate (/feat-flow-finish).",
		].join("\n");
	}

	if (view.phase === "delivered") {
		const entryPaths = view.project?.config.knowledge?.entryPaths ?? [];
		const linearDone = view.deliveryReceipt?.steps.linearState === "settled" && view.deliveryReceipt?.steps.linearComment === "settled";
		const prHint = view.deliveryReceipt?.pr ? `PR #${view.deliveryReceipt.pr.number} (${view.deliveryReceipt.pr.url})` : "PR opened";
		return [
			`[feat-flow · Delivered Wrap-Up · ${view.runId} · ctx ${pct}]`,
			`Delivery finished (${prHint}). Run this concise post-delivery wrap-up once:`,
			view.issue
				? (linearDone
					? `1. Linear (${view.issue}): already updated by host during delivery — do not duplicate.`
					: `1. Linear (${view.issue}): host skipped API backwrite. Call \`mcp__linear_save_comment\` (with \`issueId: "${view.issue}"\` + PR link & brief change/verification summary) and \`mcp__linear_save_issue\` (with \`id: "${view.issue}"\` + \`state\` e.g. "In Review" and/or \`links\` attaching the PR URL).`)
				: "1. Linear: unbound — skip Linear closeout.",
			entryPaths.length > 0
				? `2. Architecture maintenance: check configured knowledge paths (${entryPaths.join(", ")}) and touched module docs/ADRs/skills for genuinely stale contracts or reusable pitfalls. If none, skip cleanly without doc noise; if warranted, propose a minimal diff via ${STEERING_INTENT_HINTS.knowledge} for human approval (/feat-flow-approve).`
				: `2. Architecture maintenance: check touched module docs/ADRs/CLAUDE.md for genuinely stale contracts or reusable pitfalls; if none, skip cleanly without doc noise, else propose via ${STEERING_INTENT_HINTS.knowledge}.`,
			"3. Finish by summarizing the PR, Linear status, and architecture check in <=5 lines, and remind the user they can run `/feat-flow-finish close` when ready to close the cmux workspace.",
		].join("\n");
	}

	return `[feat-flow · ${view.phase} · ${view.runId} · ctx ${pct}] Follow host workflow prompts.`;
}
