import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { reconcileAsyncWriteJobs } from "./admission";
import { readProject, sha256Hex, type ProjectConfigV2 } from "./config";
import { executeFinish } from "./delivery-saga";
import { defaultUiFromHost, effectiveLinearMode, withDeliveryOrSyncLock, type FlowRuntime } from "./flow-context";
import { runHelper } from "./helpers";
import { proposeKnowledge } from "./knowledge";
import { linearClient, resolveLinearKey } from "./linear";
import {
	alignmentColdReadPrompt,
	approvalPacket,
	knowledgeColdReadPrompt,
	parseAlignmentColdReadVerdict,
	parseKnowledgeColdReadVerdict,
	validateApprovalPacket,
} from "./questions";
import { parseSealedAlignmentDoc } from "./profile";
import { inspectPrototype, verifyPrototypeReference } from "./prototype";
import type { ColdReadProof, RunCandidate, RunView } from "./run";
import type { AlignmentReadModel } from "./tech-design";

function captureApproval(rt: FlowRuntime) {
	const source = rt.live;
	if (!source) throw new Error("No run is available for approval.");
	const binding = source.binding;
	const lifecycleEpoch = rt.lifecycleEpoch;
	const live = { ...source, binding: { ...binding } };
	return () => {
		if (rt.disposed || rt.live !== source || source.binding !== binding || rt.lifecycleEpoch !== lifecycleEpoch) {
			throw new Error("Approval context changed while checking; approve again in the current session.");
		}
		return live;
	};
}

function escapeHtml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}


export async function validateCandidatePrototypeForApproval(view: RunView, candidate: RunCandidate): Promise<void> {
	if (view.prototype && (
		view.prototype.status === "preparing"
		|| view.prototype.status === "active"
		|| view.prototype.status === "stopping"
		|| view.prototype.status === "unknown"
	)) {
		throw new Error(`Cannot approve while prototype lifecycle is "${view.prototype.status}" (complete or discard it first).`);
	}
	const protoSummary = inspectPrototype({ commonDir: view.commonDir, runId: view.runId });
	if (protoSummary?.active) {
		throw new Error(`Cannot approve while prototype is active ("${protoSummary.lifecycleState}"). Complete or discard the prototype first.`);
	}
	if (candidate.contentPath !== join(dirname(join(view.commonDir, "omp-feat-flow", "runs", view.runId, "state.json")), "materials", `${candidate.digest}.json`)) {
		throw new Error("A bound candidate material path does not match its digest.");
	}
	const raw = readFileSync(candidate.contentPath, "utf8");
	if (sha256Hex(raw) !== candidate.digest) {
		throw new Error("A bound candidate material digest mismatch was detected.");
	}
	const sealedProtoRef = parseSealedAlignmentDoc(raw)?.productDesign?.prototype;
	if (view.phase === "alignment") {
		if (view.prototype?.status === "completed") {
			if (
				!sealedProtoRef
				|| sealedProtoRef.digest !== view.prototype.snapshotDigest
				|| sealedProtoRef.selectionDigest !== view.prototype.selectionDigest
				|| sealedProtoRef.selectedId !== view.prototype.selectedId
			) {
				throw new Error("Completed prototype record must be referenced accurately in sealed candidate alignmentDoc.productDesign.prototype.");
			}
		}
		if (view.prototype?.status !== "abandoned" && protoSummary?.status === "completed" && protoSummary.selectedRef) {
			if (
				!sealedProtoRef
				|| sealedProtoRef.digest !== protoSummary.selectedRef.digest
				|| sealedProtoRef.selectionDigest !== protoSummary.selectedRef.selectionDigest
				|| sealedProtoRef.selectedId !== protoSummary.selectedRef.selectedId
			) {
				throw new Error("Completed prototype receipt must match sealed candidate alignmentDoc.productDesign.prototype.");
			}
		}
		if (sealedProtoRef) {
			const matchesStateCompleted = Boolean(
				view.prototype?.status === "completed"
				&& sealedProtoRef.digest === view.prototype.snapshotDigest
				&& sealedProtoRef.selectionDigest === view.prototype.selectionDigest
				&& sealedProtoRef.selectedId === view.prototype.selectedId,
			);
			const matchesDirectDiskCompleted = Boolean(
				view.prototype === null
				&& protoSummary?.status === "completed"
				&& protoSummary.selectedRef
				&& sealedProtoRef.digest === protoSummary.selectedRef.digest
				&& sealedProtoRef.selectionDigest === protoSummary.selectedRef.selectionDigest
				&& sealedProtoRef.selectedId === protoSummary.selectedRef.selectedId,
			);
			if (!matchesStateCompleted && !matchesDirectDiskCompleted) {
				throw new Error("Cannot approve a discarded, superseded, or unverified prototype reference in alignment.");
			}
		}
	} else if (sealedProtoRef) {
		const approvedRef = view.approvedScope
			? parseSealedAlignmentDoc(readFileSync(view.approvedScope.contentPath, "utf8"))?.productDesign?.prototype
			: undefined;
		const matchesApproved = Boolean(
			approvedRef
			&& sealedProtoRef.digest === approvedRef.digest
			&& sealedProtoRef.selectionDigest === approvedRef.selectionDigest
			&& sealedProtoRef.selectedId === approvedRef.selectedId,
		);
		const matchesActiveCompleted = Boolean(
			view.prototype?.status === "completed"
			&& sealedProtoRef.digest === view.prototype.snapshotDigest
			&& sealedProtoRef.selectionDigest === view.prototype.selectionDigest
			&& sealedProtoRef.selectedId === view.prototype.selectedId,
		);
		if (!matchesApproved && !matchesActiveCompleted) {
			throw new Error("Amendment cannot cite an unapproved or invalidated prototype reference.");
		}
	}
	if (sealedProtoRef) {
		const granted = (view.prototypeCertificates ?? []).some(
			c => c.snapshotDigest === sealedProtoRef.digest
				&& c.selectionDigest === sealedProtoRef.selectionDigest
				&& c.selectedId === sealedProtoRef.selectedId,
		);
		if (!granted) {
			throw new Error("Prototype reference lacks a host-settled completion certificate on this run.");
		}
		await verifyPrototypeReference({ commonDir: view.commonDir, runId: view.runId }, sealedProtoRef);
	}
}
export async function runColdReadForCandidate(rt: FlowRuntime, view: RunView, readModel?: AlignmentReadModel): Promise<ColdReadProof> {
	const activeAmend = view.pendingAmendment;
	const candidate = activeAmend?.candidate ?? view.candidate!;
	const effectiveProfile = activeAmend?.profile ?? view.profile;
	const effectivePlan = activeAmend?.plan ?? view.plan;
	await validateCandidatePrototypeForApproval(view, candidate);
	const material = JSON.parse(readFileSync(candidate.contentPath, "utf8")) as { content?: unknown; scope?: unknown };
	const packet = approvalPacket({
		runId: view.runId,
		candidateRevision: candidate.revision,
		content: String(material.content),
		scope: String(material.scope),
		base: view.currentIntegrationSha,
	});
	// Decision D1: deterministic host check on the fixed approval packet template (no redundant LLM call).
	validateApprovalPacket(packet);

	// Small tier fast path (Decision A1): skip LLM cold-read and rely on crisp host-rendered Gate 1 summary.
	if (effectiveProfile?.tier === "small") {
		return {
			kind: "packet",
			candidateDigest: candidate.digest,
			readModelDigest: packet.id,
			verdict: "PASS",
			summary: `Small-tier host-validated gate (${effectivePlan?.slices.length ?? 1} slice, ${effectiveProfile.declaredFiles.length} declared files).`,
		};
	}

	const modelToRead = readModel ?? rt.loadAlignmentReadModel(view);
	if (!modelToRead) {
		if (view.profile) {
			throw new Error("Alignment document read-model is missing on disk; re-submit the plan before approving.");
		}
		return {
			kind: "packet",
			candidateDigest: candidate.digest,
			readModelDigest: packet.id,
			verdict: "PASS",
			summary: "Host-validated approval packet.",
		};
	}

	const helperCfg = rt.roleModelAndEffort("coldReader");
	const binding = rt.live?.binding;
	const setProgress = (text: string | null) => {
		if (rt.live?.binding === binding) rt.host.setProgress?.(text);
	};
	setProgress("⏳ cold-read：正在初始化方案冷读…");
	try {
		const docCold = await runHelper(rt.host.helperSdk(), {
			kind: "cold-read",
			cwd: view.worktree,
			prompt: alignmentColdReadPrompt(modelToRead),
			...helperCfg,
			binding: { taskId: view.runId, epoch: view.ownerEpoch, snapshotDigest: view.scopePolicyDigest },
			onProgress: progress => setProgress(`⏳ cold-read：方案冷读进行中（${Math.round(progress.elapsedMs / 1000)}s）`),
		});
		const docVerdict = parseAlignmentColdReadVerdict(docCold.text, modelToRead);
		if (docVerdict.verdict !== "PASS") {
			const details = [docVerdict.summary, ...docVerdict.missing, ...docVerdict.contradictions, ...docVerdict.bloat];
			throw new Error(`Alignment document cold-read failed (${docVerdict.verdict}): ${details.join("; ")}\n方案仍未批准；请核对上述证据并修订候选后重新审批。`);
		}
		return {
			kind: "alignment-doc",
			candidateDigest: candidate.digest,
			readModelDigest: modelToRead.digest,
			verdict: "PASS",
			summary: docVerdict.summary,
		};
	} finally {
		setProgress(null);
	}
}

export async function ensureLinearIssueForApproval(
	rt: FlowRuntime,
	view: RunView,
	proj: ProjectConfigV2 | undefined,
): Promise<void> {
	const linearMode = effectiveLinearMode(proj);
	const unsettledIssueOp = view.operations.find(op => op.type === "linear-issue" && (op.status === "dispatched" || op.status === "unknown"));
	if (linearMode === "disabled" && !unsettledIssueOp) return;
	const approval = captureApproval(rt);
	const teamId = proj?.linear?.teamId;
	if (!teamId && linearMode === "required" && !view.issue) {
		throw new Error("Linear issue required before implementation, but project.linear.teamId is not configured.");
	}
	const ui = defaultUiFromHost(rt.host);
	const key = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE === "1" ? null : await resolveLinearKey();
	if (!key || !teamId) {
		if (unsettledIssueOp) {
			throw new Error("A previous Linear issue creation is unsettled; supply Linear credentials to reconcile before continuing.");
		}
		if (linearMode === "required" && !view.issue) {
			if (ui.hasUI) {
				const rawId = await ui.input(
					"当前仓库要求关联 Linear 单（若已在对话里通过 Linear MCP 建单，请粘贴单号如 DESK-1234）：",
					"DESK-1234",
				);
				const id = rawId?.trim().toUpperCase();
				if (id && /^[A-Z][A-Z0-9]+-\d+$/.test(id)) {
					await approval().kernel.apply({ kind: "bindIssue", issue: id, issueId: null }, approval().binding);
					rt.host.notify(`已绑定 Linear 单 ${id}。`);
					return;
				}
				throw new Error("Linear issue required: 未输入有效单号，已取消解锁。");
			}
			throw new Error("Linear issue required before implementation; bind an existing ID via /feat-flow-start <ID>.");
		}
		return;
	}
	const client = linearClient(key);
	const originMarker = `feat-flow-origin:${view.runId}:${sha256Hex(view.repoIdentity).slice(0, 12)}`;

	// P0-9: reconcile any ambiguous linear-issue creation BEFORE interactive prompts or view.issue early return!
	if (unsettledIssueOp && client.findByOriginMarker) {
		const found = await client.findByOriginMarker(teamId, originMarker);
		if (found.length > 1) {
			throw new Error(`Multiple Linear issues match ${originMarker}; resolve manually.`);
		}
		if (found.length === 1) {
			if (view.issue && view.issue !== found[0]!.identifier) {
				throw new Error(`Reconciliation found ${found[0]!.identifier}, conflicting with bound issue ${view.issue}.`);
			}
			await approval().kernel.apply({
				kind: "operation.settle",
				operationId: unsettledIssueOp.id,
				outcome: "applied",
				receipt: { target: unsettledIssueOp.target, intentDigest: unsettledIssueOp.intentDigest, reference: found[0]!.identifier },
				boundIssue: { identifier: found[0]!.identifier, id: found[0]!.id },
			}, approval().binding);
			rt.host.notify(`已对账并绑定 ${found[0]!.identifier} (${found[0]!.url})`);
			return;
		}
		await approval().kernel.apply({
			kind: "operation.settle",
			operationId: unsettledIssueOp.id,
			outcome: "not-applied",
			receipt: { target: unsettledIssueOp.target, intentDigest: unsettledIssueOp.intentDigest, reference: "reconciled-absent" },
		}, approval().binding);
	}
	if (linearMode === "disabled" || view.issue) return;
	if (linearMode === "optional") {
		rt.host.notify("当前未绑定 Linear 单（optional 模式已跳过，后续仍可随时通过 /feat-flow-start <单号> 补绑）。");
		return;
	}
	if (!ui.hasUI) {
		throw new Error("Linear issue required before implementation; bind one with /feat-flow-start <LINEAR-ID> before approving.");
	}

	const action = await ui.select("此需求尚未绑定 Linear 单", [
		`立即在 ${proj?.linear?.teamKey ?? "团队"} 创建新 Linear 单`,
		"绑定已有 Linear 单号",
	]);
	if (!action) throw new Error("Linear issue required: cancelled issue creation/binding.");
	if (action.startsWith("绑定已有")) {
		const rawId = await ui.input("输入 Linear 单号 (例如 DESK-1234):");
		const id = rawId?.trim().toUpperCase();
		if (!id || !/^[A-Z][A-Z0-9]+-\d+$/.test(id)) {
			throw new Error("Invalid Linear issue identifier.");
		}
		const desc = await client.describe(id).catch(() => null);
		if (!desc) throw new Error(`${id} is not readable with the available Linear credential.`);
		if (desc.teamId !== teamId) throw new Error(`${desc.identifier} belongs to another Linear team.`);
		await approval().kernel.apply({ kind: "bindIssue", issue: desc.identifier, issueId: null }, approval().binding);
		return;
	}

	if (!client.fetchTeamMetadata || !client.findByOriginMarker || !client.createIssue) {
		throw new Error("Linear client does not support issue creation metadata queries.");
	}
	const meta = await client.fetchTeamMetadata(teamId);
	const defaultTitle = view.initialTask?.split(/\r?\n/)[0]?.slice(0, 120) || view.approvedScope?.scope || view.candidate?.scope || view.runId;
	const promptFields = proj?.linear?.promptFields ?? ["project", "labels", "priority"];

	let title = defaultTitle;
	let projectId: string | undefined;
	let projectMilestoneId: string | undefined;
	let labelIds: string[] = [];
	let priority: number | undefined;
	let cycleId: string | undefined;

	if (ui.formDialog) {
		const projectNames = ["(none)", ...meta.projects.map(p => p.name)];
		const allMilestones = meta.projects.flatMap(p => p.milestones.map(m => `${p.name} / ${m.name}`));
		const milestoneNames = ["(none)", ...allMilestones];
		const labelNames = meta.labels.map(l => l.name);
		const cycleOptions = meta.activeCycle
			? ["(none)", `Cycle #${meta.activeCycle.number}${meta.activeCycle.name ? ` (${meta.activeCycle.name})` : ""}`]
			: ["(none)"];
		const html = [
			"<form>",
			`<p><strong>创建 Linear 单 (${escapeHtml(meta.team.key)})</strong></p>`,
			`<label>标题 <input type="text" name="title" value="${escapeHtml(defaultTitle)}" required></label>`,
			...(promptFields.includes("project") && meta.projects.length > 0
				? [`<label>Project <select name="project">${projectNames.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("")}</select></label>`]
				: []),
			...(promptFields.includes("milestone") && allMilestones.length > 0
				? [`<label>Milestone <select name="milestone">${milestoneNames.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("")}</select></label>`]
				: []),
			...(promptFields.includes("priority")
				? [
					`<label>Priority <select name="priority">`
					+ `<option value="0" selected>0 — None</option>`
					+ `<option value="1">1 — Urgent</option>`
					+ `<option value="2">2 — High</option>`
					+ `<option value="3">3 — Normal</option>`
					+ `<option value="4">4 — Low</option></select></label>`,
				]
				: []),
			...(promptFields.includes("cycle") && meta.activeCycle
				? [`<label>Cycle <select name="cycle">${cycleOptions.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("")}</select></label>`]
				: []),
			...(promptFields.includes("labels") && labelNames.length > 0
				? [
					"<fieldset><legend>Labels</legend>",
					...meta.labels.map(l => `<label><input type="checkbox" name="labels" value="${escapeHtml(l.id)}"> ${escapeHtml(l.name)}</label>`),
					"</fieldset>",
				]
				: []),
			"</form>",
		].join("");
		const submitted = await ui.formDialog(html);
		if (!submitted) throw new Error("Cancelled Linear issue creation.");
		title = String(submitted.title ?? defaultTitle).trim() || defaultTitle;
		if (submitted.project && submitted.project !== "(none)") {
			const projObj = meta.projects.find(p => p.name === String(submitted.project));
			projectId = projObj?.id;
		}
		if (submitted.milestone && submitted.milestone !== "(none)") {
			const target = String(submitted.milestone);
			for (const p of meta.projects) {
				const m = p.milestones.find(ms => `${p.name} / ${ms.name}` === target);
				if (m) {
					projectId = projectId ?? p.id;
					projectMilestoneId = m.id;
					break;
				}
			}
		}
		if (submitted.priority !== undefined) {
			const pNum = Number(submitted.priority);
			if (Number.isInteger(pNum) && pNum >= 1 && pNum <= 4) priority = pNum;
		}
		if (submitted.cycle && submitted.cycle !== "(none)" && meta.activeCycle) {
			cycleId = meta.activeCycle.id;
		}
		if (Array.isArray(submitted.labels)) {
			labelIds = submitted.labels.map(String).filter(id => meta.labels.some(l => l.id === id));
		} else if (typeof submitted.labels === "string" && meta.labels.some(l => l.id === submitted.labels)) {
			labelIds = [submitted.labels];
		}
	} else {
		title = (await ui.input("Linear 单标题:", defaultTitle))?.trim() || defaultTitle;
		if (promptFields.includes("project") && meta.projects.length > 0) {
			const picked = await ui.select("关联 Project (可选)", ["(无)", ...meta.projects.map(p => p.name)]);
			projectId = meta.projects.find(p => p.name === picked)?.id;
		}
		if (promptFields.includes("labels") && meta.labels.length > 0) {
			const picked = await ui.select("选择 Label (可选)", ["(无)", ...meta.labels.map(l => l.name)]);
			const found = meta.labels.find(l => l.name === picked);
			if (found) labelIds.push(found.id);
		}
		if (promptFields.includes("priority")) {
			const picked = await ui.select("Priority (可选)", ["0 — None", "1 — Urgent", "2 — High", "3 — Normal", "4 — Low"]);
			const pNum = picked ? Number(picked[0]) : 0;
			if (pNum >= 1 && pNum <= 4) priority = pNum;
		}
	}

	const bodyLines = [
		view.grilling?.decided.map(d => `- **${d.category}**: ${d.answer}`).join("\n") ?? "",
		view.plan ? `\n### Slices\n${view.plan.slices.map(s => `- ${s.id}: ${s.behavior}`).join("\n")}` : "",
		`\n<!-- ${originMarker} -->`,
	].join("\n");

	const freshView = approval().kernel.inspect();
	const intentDigest = sha256Hex(JSON.stringify({ teamId, title, originMarker }));
	const preparedOp = freshView.operations.find(op => op.type === "linear-issue" && op.status === "prepared" && op.intentDigest === intentDigest);
	const opId = preparedOp?.id ?? `linear-issue-${freshView.runId}-r${freshView.revision + 1}`;
	if (preparedOp) {
		await approval().kernel.apply({ kind: "operation.resume", operationId: opId, intentDigest }, approval().binding);
	} else {
		await approval().kernel.apply({ kind: "operation.prepare", operation: { id: opId, type: "linear-issue", target: teamId, intentDigest } }, approval().binding);
	}
	await approval().kernel.apply({ kind: "operation.dispatch", operationId: opId }, approval().binding);

	let created: { id: string; identifier: string; url: string } | undefined;
	try {
		const prior = await client.findByOriginMarker(teamId, originMarker);
		approval();
		if (prior.length > 1) {
			await approval().kernel.apply({ kind: "operation.unknown", operationId: opId, reason: "Multiple issues match originMarker." }, approval().binding);
			throw new Error(`Multiple Linear issues match ${originMarker}; resolve manually.`);
		}
		created = prior[0] ?? (await client.createIssue({
			teamId,
			title: title.slice(0, 120),
			description: bodyLines,
			assigneeId: meta.viewerId || undefined,
			projectId,
			projectMilestoneId,
			labelIds: labelIds.length > 0 ? labelIds : undefined,
			priority,
			cycleId,
		}));
	} catch (error) {
		const reconciled = await client.findByOriginMarker(teamId, originMarker).catch(() => null);
		if (reconciled && reconciled.length === 1) {
			created = reconciled[0]!;
		} else {
			const activeOp = approval().kernel.inspect().operations.find(op => op.id === opId);
			if (activeOp?.status === "dispatched") {
				await approval().kernel.apply({ kind: "operation.unknown", operationId: opId, reason: error instanceof Error ? error.message : String(error) }, approval().binding);
			}
			throw error;
		}
	}
	await approval().kernel.apply({
		kind: "operation.settle",
		operationId: opId,
		outcome: "applied",
		receipt: { target: teamId, intentDigest, reference: created.identifier },
		boundIssue: { identifier: created.identifier, id: created.id },
	}, approval().binding);
	rt.host.notify(`已创建并绑定 ${created.identifier} (${created.url})`);
}

async function executeKnowledgeApprove(rt: FlowRuntime, before: RunView): Promise<void> {
	const approval = captureApproval(rt);
	const knowledge = before.knowledgeCandidate;
	if (!knowledge) throw new Error("No knowledge candidate is pending approval.");
	const root = resolve(before.worktree);
	const targetAbs = resolve(root, knowledge.path);
	const expectedKnowledgeHash = existsSync(targetAbs) ? sha256Hex(readFileSync(targetAbs, "utf8")) : null;
	const proposal = await proposeKnowledge({ root, candidates: [knowledge] });
	if (!proposal.change) {
		await approval().kernel.apply({ kind: "knowledge.cancel" }, approval().binding);
		rt.host.notify(`${knowledge.path} 已无需要合入的变更（${proposal.reason}），已关闭审批。`);
		return;
	}
	const diffText = proposal.changes.map(change => `## ${change.path} (${change.status})\n${change.diff.join("\n")}`).join("\n\n");
	let coldText: string;
	const binding = rt.live?.binding;
	const setProgress = (text: string | null) => {
		if (rt.live?.binding === binding) rt.host.setProgress?.(text);
	};
	setProgress("⏳ cold-read：正在初始化知识变更冷读…");
	try {
		const cold = await runHelper(rt.host.helperSdk(), {
			kind: "cold-read",
			cwd: before.worktree,
			prompt: knowledgeColdReadPrompt({ path: knowledge.path, reason: knowledge.reason, diffText }),
			...rt.roleModelAndEffort("coldReader"),
			binding: { taskId: approval().runId, epoch: before.ownerEpoch, snapshotDigest: before.configDigest },
			onProgress: progress => setProgress(`⏳ cold-read：知识变更冷读进行中（${Math.round(progress.elapsedMs / 1000)}s）`),
		});
		coldText = cold.text;
	} finally {
		setProgress(null);
	}
	const verdict = parseKnowledgeColdReadVerdict(coldText);
	if (verdict.verdict !== "PASS") {
		const details = [verdict.summary ?? verdict.rationale, ...verdict.missing, ...verdict.contradictions, ...verdict.bloat].filter(Boolean);
		throw new Error(`Knowledge cold-read failed (${verdict.verdict}): ${details.join("; ")}\n知识变更尚未写入；请核对证据并修订后重新审批。`);
	}
	const after = approval().kernel.inspect();
	if (after.knowledgeCandidate?.path !== knowledge.path) {
		throw new Error("The knowledge candidate changed while you were deciding; approve it again.");
	}
	await approval().kernel.apply({
		kind: "approve", source: "native-ui", approved: true, runId: approval().runId,
		digest: sha256Hex(JSON.stringify(knowledge)),
		candidateRevision: 0, ownerEpoch: after.ownerEpoch,
		expectedKnowledgeHash,
		...(after.gateToken ? { gateTokenId: after.gateToken.id } : {}),
	}, approval().binding);
	rt.host.notify(`applied the knowledge correction to ${knowledge.path}; nothing else was granted.`);
}

async function executeCheckpointReview(rt: FlowRuntime, before: RunView): Promise<void> {
	const approval = captureApproval(rt);
	const slices = before.plan?.slices ?? [];
	const remaining = slices.filter(s => s.status !== "done");
	await approval().kernel.apply({ kind: "checkpoint.continue" }, approval().binding);
	rt.host.notify(`Mid-Checkpoint 已通过，继续执行剩余 ${remaining.length} 个切片。`);
}

async function executeAmendmentApprove(rt: FlowRuntime, before: RunView): Promise<void> {
	const approval = captureApproval(rt);
	const amend = before.pendingAmendment;
	if (!amend) throw new Error("No pending plan amendment to approve.");
	const cand = amend.candidate;
	await validateCandidatePrototypeForApproval(before, cand);
	let coldProof = before.coldReadProof?.candidateDigest === cand.digest ? before.coldReadProof : null;
	let coldError: string | null = null;
	if (!coldProof) {
		try {
			if (rt.backgroundColdRead?.digest === cand.digest) {
				coldProof = await rt.backgroundColdRead.promise;
			} else {
				coldProof = await runColdReadForCandidate(rt, before, rt.loadAlignmentReadModel(before));
			}
			await approval().kernel.apply({ kind: "coldRead.record", proof: coldProof }, approval().binding);
		} catch (err) {
			coldError = err instanceof Error ? err.message : String(err);
		}
	}
	if (coldError) {
		await approval().kernel.apply({ kind: "amendment.cancel" }, approval().binding);
		throw new Error(coldError);
	}

	const after = approval().kernel.inspect();
	await approval().kernel.apply({
		kind: "approve", source: "native-ui", approved: true, runId: approval().runId,
		digest: cand.digest, candidateRevision: cand.revision, ownerEpoch: after.ownerEpoch,
		...(after.gateToken ? { gateTokenId: after.gateToken.id } : {}),
	}, approval().binding);
	rt.host.notify(`approved plan amendment r${cand.revision} for ${approval().runId}.`);
}

async function executeApproveInternal(rt: FlowRuntime): Promise<void> {
	const loadP = rt.ensureLoaded();
	if (loadP) await loadP;
	if (!rt.live) throw new Error(`No run is available: ${rt.unavailable ?? "run-loading"}.`);
	const approval = captureApproval(rt);
	const before = approval().kernel.inspect();
	const gateKind = before.pendingGate?.kind ?? before.gateToken?.kind
		?? (before.knowledgeCandidate ? "knowledge-approval" : "plan-approval");

	if (gateKind === "knowledge-approval") {
		await executeKnowledgeApprove(rt, before);
		return;
	}
	if (gateKind === "checkpoint-review") {
		await executeCheckpointReview(rt, before);
		return;
	}
	if (gateKind === "amendment-approval") {
		await executeAmendmentApprove(rt, before);
		return;
	}
	if (gateKind === "delivery") {
		const ok = await decideGate(rt, before.gateToken ? { tokenId: before.gateToken.id } : undefined);
		if (!ok) throw new Error("Delivery confirmation was cancelled.");
		return;
	}

	const candidate = before.candidate;
	if (!candidate) throw new Error("There is no candidate proposal to approve.");
	if (before.phase !== "alignment") {
		throw new Error(`Cannot approve design while run is in phase "${before.phase}".`);
	}

	const proj = before.project?.config ?? readProject(before.commonDir)?.config;
	const onlyLinearUnsettled = before.waitingReason === "operation-result-unknown"
		&& before.operations.filter(op => op.status === "dispatched" || op.status === "unknown").every(op => op.type === "linear-issue");
	if (onlyLinearUnsettled) {
		await ensureLinearIssueForApproval(rt, before, proj);
	}
	const readyBefore = approval().kernel.inspect();
	if (readyBefore.readiness !== "ready") {
		throw new Error(`Recovery is not ready (${readyBefore.waitingReason ?? readyBefore.readiness}); approve is refused.`);
	}

	await validateCandidatePrototypeForApproval(readyBefore, candidate);
	let coldProof = readyBefore.coldReadProof?.candidateDigest === candidate.digest ? readyBefore.coldReadProof : null;
	if (!coldProof) {
		if (rt.backgroundColdRead?.digest === candidate.digest) {
			coldProof = await rt.backgroundColdRead.promise;
		} else {
			coldProof = await runColdReadForCandidate(rt, readyBefore, rt.loadAlignmentReadModel(readyBefore));
		}
		await approval().kernel.apply({ kind: "coldRead.record", proof: coldProof }, approval().binding);
	}

	const profile = readyBefore.profile;
	if (readyBefore.midCheckpointAfterSliceId !== null) {
		await approval().kernel.apply({ kind: "cadence.set", midCheckpointAfterSliceId: null }, approval().binding);
	}

	if (profile && (Boolean(readyBefore.autoDeliverGrant) || Boolean(profile.autoDeliver))) {
		await approval().kernel.apply({ kind: "profile.override", profile: { ...profile, autoDeliver: false }, autoDeliverGrant: null }, approval().binding);
	}

	await ensureLinearIssueForApproval(rt, approval().kernel.inspect(), proj);

	if (rt.prototypeInFlight) {
		throw new Error("A prototype action is currently in flight; finish or cancel it before approving.");
	}
	const after = approval().kernel.inspect();
	if (after.readiness !== "ready" || after.candidate?.digest !== candidate.digest || after.candidate.revision !== candidate.revision) {
		throw new Error("The candidate changed while you were deciding; approve the current one again.");
	}
	await approval().kernel.apply({
		kind: "approve", source: "native-ui", approved: true, runId: approval().runId,
		digest: candidate.digest, candidateRevision: candidate.revision, ownerEpoch: after.ownerEpoch,
		clearAutoDeliverGrant: true,
		...(after.gateToken ? { gateTokenId: after.gateToken.id } : {}),
	}, approval().binding);
	const usage = rt.host.contextUsage?.();
	const scopeNotice = "写入仅限已批准范围，禁止 merge/push/deliver。";
	const highCtxSuffix = usage && usage.percent >= 55
		? `（当前上下文已达 ${Math.round(usage.percent)}%，稍后 AI 做好接续断点即可 /clear 续跑）`
		: "";
	rt.host.notify(`approved ${approval().runId} r${candidate.revision}（${scopeNotice}正在自动开始第 1 切片…）${highCtxSuffix}`);
}

export async function executeApprove(rt: FlowRuntime): Promise<void> {
	const priorApproval = rt.live ? captureApproval(rt) : null;
	const loadP = rt.ensureLoaded();
	if (loadP) await loadP;
	priorApproval?.();
	if (rt.gateInFlight) {
		await rt.gateInFlight.catch(() => {});
		priorApproval?.();
	}
	if (rt.prototypeInFlight) {
		throw new Error("A prototype action is currently in flight; finish or cancel it before approving.");
	}
	const approvePromise = executeApproveInternal(rt).then(() => true);
	rt.gateInFlight = approvePromise;
	try {
		await approvePromise;
	} finally {
		if (rt.gateInFlight === approvePromise) rt.gateInFlight = null;
	}
}

export async function decideGate(rt: FlowRuntime, options?: { tokenId?: string; silentAuto?: boolean }): Promise<boolean> {
	if (!rt.isMainAgent() || !rt.live) return false;
	const approval = captureApproval(rt);
	if (rt.gateInFlight) {
		if (options?.silentAuto) return false;
		await rt.gateInFlight.catch(() => {});
		approval();
	}
	if (rt.prototypeInFlight) {
		if (options?.silentAuto) return false;
		throw new Error("A prototype action is currently in flight; finish or cancel it before approving.");
	}
	const runGate = async (): Promise<boolean> => {
		if (!rt.isMainAgent()) return false;
		const view = approval().kernel.inspect();
		const token = view.gateToken;
		if (!token) return false;
		if (options?.tokenId && token.id !== options.tokenId) return false;

		if (
			token.kind === "plan-approval"
			|| token.kind === "knowledge-approval"
			|| token.kind === "checkpoint-review"
			|| token.kind === "amendment-approval"
		) {
			if (options?.silentAuto) return false;
			await executeApproveInternal(rt);
			return true;
		}
		if (token.kind === "delivery") {
			const grant = view.autoDeliverGrant;
			if (options?.silentAuto) {
				if (grant?.grantedByHuman === true && !grant.revoked && grant.candidateDigest === view.approvedScope?.digest) {
					const inFlightWrites = reconcileAsyncWriteJobs(rt);
					if (inFlightWrites.blocked || rt.deliveryOrSyncInFlight) {
						return false;
					}
					const head = rt.gitHead(view.worktree);
					const dirty = (await rt.gitText(view.worktree, ["status", "--porcelain=v1", "-uall"])).trim();
					const slicesDone = !view.plan || view.plan.slices.every(s => s.status === "done");
					const checkOk = Boolean(view.plan?.slices.some(s => s.status === "done" && s.commitSha === head));
					approval();
					const scopeCheck = await rt.checkChangedFilesWithinDeclared(view, head, grant.declaredFiles);
					approval();
					if (!dirty && slicesDone && checkOk && scopeCheck.ok) {
						await withDeliveryOrSyncLock(rt, { holdWriteLock: true }, () => {
							approval();
							return executeFinish(rt, { skipAutoDeliverConfirm: true });
						});
						return true;
					}
					await approval().kernel.apply({ kind: "autoDeliver.revoke" }, approval().binding);
					rt.host.notify(
						`Auto-deliver revoked before delivery (${dirty ? "dirty tree" : !slicesDone ? "pending slices" : !checkOk ? "uncommitted or post-slice HEAD" : `extra files: ${scopeCheck.extra.join(", ")}`}); run /feat-flow-finish to deliver.`,
						"warning",
					);
					return false;
				}
				const cont = view.finishContinuation;
				if (cont && cont.remainingAutoRetries > 0 && view.readiness === "ready") {
					const inFlightWrites = reconcileAsyncWriteJobs(rt);
					if (inFlightWrites.blocked || rt.deliveryOrSyncInFlight) {
						return false;
					}
					const dirty = (await rt.gitText(view.worktree, ["status", "--porcelain=v1", "-uall"])).trim();
					approval();
					const slicesDone = !view.plan || view.plan.slices.every(s => s.status === "done");
					if (!dirty && slicesDone) {
						await approval().kernel.apply({ kind: "finishContinuation.consume" }, approval().binding);
						rt.host.notify("⏳ 阻塞项已修复，自动继续执行 /feat-flow-finish 交付检查…", "info");
						await withDeliveryOrSyncLock(rt, { holdWriteLock: true }, () => {
							approval();
							return executeFinish(rt, { autoResumed: true });
						});
						return true;
					}
				}
				return false;
			}
			const inFlightWrites = reconcileAsyncWriteJobs(rt);
			if (inFlightWrites.blocked) throw new Error(inFlightWrites.reason ?? "Write work is in flight.");
			await withDeliveryOrSyncLock(rt, { holdWriteLock: true }, () => {
				approval();
				return executeFinish(rt);
			});
			return true;
		}
		return false;
	};
	const gatePromise = runGate();
	rt.gateInFlight = gatePromise;
	try {
		return await gatePromise;
	} finally {
		if (rt.gateInFlight === gatePromise) rt.gateInFlight = null;
	}
}
