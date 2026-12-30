import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { admitToolCall, reconcileAsyncWriteJobs, recordToolOutcome as recordOutcome, verifySliceDone } from "./admission";
import { CONTEXT_HARD_CUTOFF_PCT, readProject, sha256Hex } from "./config";
import { abortSync, classifyLocalSyncState, detectArchCandidateDocs, executeFinish, executeFinishClose, executeFinishReopen, inspectDeliveredPrState, runPreDeliveryReviews, syncRun } from "./delivery-saga";
import { deliveryBlockers } from "./evidence";
import {
	activeKernel,
	createFlowRuntime,
	defaultUiFromHost,
	effectOf,
	effectiveLinearMode,
	ensureGithubIdentity,
	FeatFlowRecoveryError,
	flowCommandDescription,
	READ_ONLY_SUBAGENTS,
	recoveryReceipt,
	withDeliveryOrSyncLock,
	type FlowCommand,
	type FlowRuntime,
	type FlowController,
	type RecoveryBriefPayload,
	type RecoveryWakeKind,
	type ModelStatus,
	type NativeHost,
	type NativeLifecycleEvent,
	type NativeToolAttempt,
	type OnboardingHostPort,
	type RecoveryProjection,
	type ToolEffect,
} from "./flow-context";
import { decideGate, executeApprove, runAdvisoryColdReadForCandidate } from "./gates";
import { probeAncestry } from "./git";
import { inspectGitRemoteTarget, runGitCommand } from "./github-auth";
import { verifyBundledMethods } from "./methods";
import { isIrreversibleRiskFlag, scanIrreversibleRiskText } from "./security-scan";
import { buildCheckProofDetail, type CheckReceipt } from "./verification-receipts";
import {
	executePrototypeAction,
	inspectPrototype,
	revokePrototypeExecutionConsent,
	stopPrototype,
	type PrototypeLifecycleEvent,
	type PrototypeReference,
} from "./prototype";
import { alignmentDocumentSchema, deriveRequirementProfile, parseSealedAlignmentDoc, preserveAmendedReviewOverrides, type AlignmentDocument } from "./profile";
import { openRun, RunBusyError, type HostBinding, type RequestIntent, type RunKernel, type RunOutcome } from "./run";
import { executeStart } from "./start";
import { canAutoClearAfterCheckpoint, isAutoClearViewEligible } from "./orca-auto-clear";
import { AUTO_CLEAR_FALLBACK_NOTICE, buildParentContextBrief, buildParentContextPrompt, buildRecoveryBrief, buildStagePrompt, buildStageWidget, clearCommandLabel, computeRecoveryFingerprint, contextClearInstruction, type GitRecoverySnapshot } from "./steering";
import { buildAlignmentReadModel, renderTechDesignHtml } from "./tech-design";
import { inspectUpdate } from "./update";
import { OrcaProgress } from "./orca-progress";
import { linearClient, resolveLinearKey } from "./linear";
import { defaultRun } from "./workspace";
export {
	effectOf,
	FeatFlowRecoveryError,
	flowCommandDescription,
	READ_ONLY_SUBAGENTS,
	recoveryReceipt,
	type FlowCommand,
	type RecoveryWakeKind,
	type FlowController,
	type RecoveryBriefPayload,
	type ModelStatus,
	type NativeHost,
	type NativeLifecycleEvent,
	type NativeToolAttempt,
	type OnboardingHostPort,
	type RecoveryProjection,
	type ToolEffect,
};

function fallbackAlignmentDoc(
	scope: string,
	summary: string,
	decided: Array<{ category: string; answer: string }>,
	slices: Array<{ id: string; behavior: string; test: string }>,
): AlignmentDocument {
	const findAns = (cat: string, fallback: string) => decided.find(d => d.category === cat)?.answer ?? fallback;
	return {
		tldr: summary,
		problem: findAns("goals", summary),
		goals: [findAns("goals", summary)],
		nonGoals: [findAns("non-goals", "Stay strictly within approved scope.")],
		placement: {
			summary: `Target scope: ${scope}`,
			upstreamDownstream: [],
			constraints: [findAns("business-boundary", "Follow repository conventions.")],
			nodes: [{ id: "scope", label: scope.slice(0, 20), kind: "focal" }],
			edges: [],
		},
		mechanism: {
			overview: summary,
			contracts: [],
			failureModes: [findAns("error-path", "Fail closed on invalid input.")],
			persistenceOrMigration: "No persistence or migration change unless stated in slices.",
		},
		changeSurface: [{ path: scope, action: "modify", summary }],
		decisions: [],
		risksAndAssumptions: [],
		verification: slices.map(s => s.test).join("; ") || findAns("acceptance", "Unit tests pass."),
	};
}

function syncAlignmentDocWithDecisions(
	rawDoc: AlignmentDocument,
	decided: ReadonlyArray<{ category: string; answer: string }>,
	changedCategories: Set<string>,
	previousAnswers: Map<string, string>,
	scopeBefore: string | null,
	scopeAfter: string,
	summaryFallback: string,
): AlignmentDocument {
	const answerOf = (cat: string): string | undefined => decided.find(d => d.category === cat)?.answer;
	const goalsAns = answerOf("goals");
	const nonGoalsAns = answerOf("non-goals");
	const bizAns = answerOf("business-boundary");
	const errAns = answerOf("error-path");
	const accAns = answerOf("acceptance");

	const replaceOrPrepend = (items: string[], prev: string | undefined, next: string | undefined, forceSync: boolean): string[] => {
		if (!next) return items;
		if (!forceSync && items.length > 0) return items;
		const filtered = items.filter(x => x !== prev && x !== next);
		return [next, ...filtered];
	};

	const goals = replaceOrPrepend(rawDoc.goals, previousAnswers.get("goals"), goalsAns, changedCategories.has("goals"));
	const nonGoals = replaceOrPrepend(rawDoc.nonGoals, previousAnswers.get("non-goals"), nonGoalsAns, changedCategories.has("non-goals"));
	const constraints = replaceOrPrepend(rawDoc.placement.constraints, previousAnswers.get("business-boundary"), bizAns, changedCategories.has("business-boundary"));
	const failureModes = replaceOrPrepend(rawDoc.mechanism.failureModes, previousAnswers.get("error-path"), errAns, changedCategories.has("error-path"));
	const verification = (changedCategories.has("acceptance") && accAns) ? accAns : rawDoc.verification;
	const placementSummary = (scopeBefore && scopeAfter !== scopeBefore && rawDoc.placement.summary.includes(scopeBefore))
		? `Target scope: ${scopeAfter}`
		: rawDoc.placement.summary;

	const changeNotes = [...changedCategories].map(cat => `${cat}: ${previousAnswers.get(cat) ?? "(unset)"} -> ${answerOf(cat) ?? ""}`);
	const decisions = changeNotes.length > 0 || (scopeBefore && scopeAfter !== scopeBefore)
		? [
			...rawDoc.decisions,
			{
				decision: "Mid-implementation human-confirmed boundary update",
				choice: [...changeNotes, ...(scopeBefore && scopeAfter !== scopeBefore ? [`scope: ${scopeAfter}`] : [])].join("; ") || summaryFallback,
				rejected: "Keep stale Gate 1 boundary wording",
				rationale: "Developer explicitly confirmed updating decision/scope during implementation.",
				impact: "Updated approved scope/boundaries and preserved completed slices.",
			},
		]
		: rawDoc.decisions;

	return {
		...rawDoc,
		goals,
		nonGoals,
		placement: {
			...rawDoc.placement,
			summary: placementSummary,
			constraints,
		},
		mechanism: {
			...rawDoc.mechanism,
			failureModes,
		},
		decisions,
		verification,
	};
}

function readApprovedSealedDoc(view: {
	approvedScope: { contentPath: string; digest: string } | null;
	alignmentDocPath: string | null;
}): AlignmentDocument | null {
	if (view.approvedScope?.contentPath && existsSync(view.approvedScope.contentPath)) {
		const raw = readFileSync(view.approvedScope.contentPath, "utf8");
		if (sha256Hex(raw) !== view.approvedScope.digest) {
			throw new Error("Approved scope material digest mismatch; refusing unverified sealed alignmentDoc.");
		}
		const parsedDoc = parseSealedAlignmentDoc(raw);
		if (parsedDoc) return parsedDoc;
	}
	if (view.alignmentDocPath && existsSync(view.alignmentDocPath)) {
		try {
			const parsed = JSON.parse(readFileSync(view.alignmentDocPath, "utf8")) as { doc?: unknown };
			const checked = alignmentDocumentSchema.safeParse(parsed.doc);
			if (checked.success) return checked.data;
		} catch { /* ignore unreadable legacy sidecar */ }
	}
	return null;
}

function preserveProductDesignOnAmend(
	approvedDoc: AlignmentDocument | null,
	incomingDoc: AlignmentDocument | undefined,
	summaryFallback?: string,
): AlignmentDocument | undefined {
	if (incomingDoc) {
		if (!incomingDoc.productDesign && approvedDoc?.productDesign) {
			return { ...incomingDoc, productDesign: approvedDoc.productDesign };
		}
		if (incomingDoc.productDesign && !incomingDoc.productDesign.prototype && approvedDoc?.productDesign?.prototype) {
			return {
				...incomingDoc,
				productDesign: { ...incomingDoc.productDesign, prototype: approvedDoc.productDesign.prototype },
			};
		}
		return incomingDoc;
	}
	if (approvedDoc) {
		return summaryFallback ? { ...approvedDoc, tldr: summaryFallback } : approvedDoc;
	}
	return undefined;
}

function prototypeExecutionAuthority(binding: HostBinding, ownerEpoch: number): string {
	return JSON.stringify([binding.processInstanceId, binding.sessionId, binding.contextEpoch, ownerEpoch]);
}

async function stopLivePrototypeOnLifecycle(rt: FlowRuntime): Promise<void> {
	rt.prototypeEpoch += 1;
	if (!rt.live || rt.observed) return;
	const view = rt.live.kernel.inspect();
	revokePrototypeExecutionConsent(
		{ commonDir: view.commonDir, runId: view.runId },
		prototypeExecutionAuthority(rt.live.binding, view.ownerEpoch),
	);
	const liveSummary = inspectPrototype({ commonDir: view.commonDir, runId: view.runId });
	if (!view.prototype?.hasProcess && !liveSummary?.hasLiveProcess) return;
	try {
		await stopPrototype({
			commonDir: view.commonDir,
			runId: view.runId,
			onLifecycle: async event => {
				if (!rt.live) return;
				if (event.stage === "prepare") {
					await rt.live.kernel.apply({
						kind: "prototype.prepare",
						action: event.action,
						status: event.state as "preparing" | "active" | "stopping",
						hasProcess: event.hasProcess ?? true,
						...(event.pid !== undefined ? { pid: event.pid } : {}),
					}, rt.live.binding).catch(() => {});
				} else {
					await rt.live.kernel.apply({
						kind: "prototype.settle",
						action: event.action,
						status: event.state as "active" | "completed" | "abandoned" | "unknown",
						hasProcess: event.hasProcess ?? false,
						...(event.pid !== undefined ? { pid: event.pid } : {}),
					}, rt.live.binding).catch(() => {});
				}
			},
		});
	} catch {
		const latest = rt.live?.kernel.inspect();
		if (rt.live && latest?.prototype && (latest.prototype.hasProcess || latest.prototype.status === "stopping")) {
			await rt.live.kernel.apply({
				kind: "prototype.settle",
				action: "stop-teardown",
				status: "unknown",
				hasProcess: true,
				pid: latest.prototype.pid,
			}, rt.live.binding).catch(() => {});
		}
	}
}

export function createFlow(host: NativeHost): FlowController {
	const rt = createFlowRuntime(host);
	const progress = new OrcaProgress(host.workspace.run ?? defaultRun, async identifier => {
		const config = rt.live?.kernel.inspect().project?.config;
		if (effectiveLinearMode(config) === "disabled" || process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE === "1") return null;
		const key = await resolveLinearKey();
		if (!key) return null;
		const issue = await linearClient(key).describe(identifier);
		return issue && (!config?.linear?.teamId || config.linear.teamId === issue.teamId) ? issue.url ?? null : null;
	});
	let progressTail: Promise<void> = Promise.resolve();
	const syncProgress = async (): Promise<void> => {
		if (host.workspace.kind !== "orca" || !rt.isMainAgent() || rt.disposed) return;
		const epoch = rt.lifecycleEpoch;
		const task = progressTail.then(async () => {
			if (rt.disposed || epoch !== rt.lifecycleEpoch || !rt.live || rt.observed) return;
			const warnings = await progress.sync(rt.live.kernel.inspect(), true);
			if (warnings.length) {
				const message = warnings.join("\n");
				try {
					if (host.reportOrca) host.reportOrca(message, "warning");
					else host.notify(message, "warning");
				} catch {
					// A closed notice surface cannot invalidate a persisted workflow transition or its cleanup.
				}
			}
		});
		progressTail = task;
		await task;
	};
	const withProgress = async <T>(action: () => Promise<T>): Promise<T> => {
		try { return await action(); } finally { await syncProgress(); }
	};
	const drainInFlightAction = async (): Promise<void> => {
		while (rt.deliveryOrSyncInFlight) {
			await rt.deliveryOrSyncInFlight.catch(() => {});
		}
	};
	const withDeliveredObserverAction = async <T>(fn: () => Promise<T>): Promise<T> => {
		if (rt.live && !rt.observed) {
			return withDeliveryOrSyncLock(rt, { holdWriteLock: true }, fn);
		}
		if (rt.disposed) throw new Error("Session is disposed.");
		if (!rt.observed) {
			throw new Error(`No run is available: ${rt.unavailable ?? "run-loading"}.`);
		}
		if (rt.deliveryOrSyncInFlight) {
			throw new Error("Another sync, finish, or delivery readiness transition is already in flight; wait for it to finish.");
		}
		const obs = rt.observed;
		const obsView = obs.kernel.inspect();
		if (obsView.phase !== "delivered") {
			throw new Error("当前需求尚未交付完成（由另一会话持有主控制权），此旁路会话处于只读模式；请回到原会话操作，或关闭原会话后运行 /feat-flow-start 接管。");
		}
		if (obsView.readiness !== "ready" && obsView.waitingReason !== "operation-result-unknown") {
			throw new Error(`Cannot execute delivered action while recovery is blocked (${obsView.waitingReason ?? obsView.readiness}).`);
		}
		if (!obsView.githubIdentity) {
			const remoteTarget = await inspectGitRemoteTarget(obsView.worktree, obsView.git.remote);
			if (remoteTarget.kind === "remote") {
				throw new Error(
					`Legacy run ${obsView.runId} has no pinned GitHub identity; run /feat-flow-start in the owner session first to verify and bind a GitHub account.`,
				);
			}
		}
		const callerBinding: HostBinding = {
			processInstanceId: host.processInstanceId,
			sessionId: host.sessionId() || obs.binding.sessionId,
			contextEpoch: obs.binding.contextEpoch,
		};
		const startEpoch = rt.lifecycleEpoch;
		const { promise: gatePromise, resolve: releaseGate } = Promise.withResolvers<void>();
		rt.deliveryOrSyncInFlight = gatePromise;
		let installedActionKernel: RunKernel | null = null;
		let promotedOwner = false;
		try {
			if (obsView.ownerStatus === "unclaimed") {
				let promoted: RunKernel | null = null;
				try {
					promoted = await openRun({
						repo: obs.repo, runId: obs.runId, buildId: host.buildId, mode: "owner", binding: callerBinding,
					});
				} catch (err) {
					if (!(err instanceof RunBusyError)) throw err;
				}
				if (promoted) {
					if (rt.disposed || rt.lifecycleEpoch !== startEpoch) {
						await promoted.dispose();
						throw new Error("Session switched or closed while opening delivered action.");
					}
					promotedOwner = true;
					rt.live = { kernel: promoted, binding: callerBinding, runId: obs.runId };
					rt.observed = null;
					rt.unavailable = null;
					return await withDeliveryOrSyncLock(rt, { holdWriteLock: true, skipInFlightGuard: true }, fn);
				}
			}
			const actionKernel = await openRun({
				repo: obs.repo, runId: obs.runId, buildId: host.buildId, mode: "delivered-action", binding: callerBinding,
			});
			if (rt.disposed || rt.lifecycleEpoch !== startEpoch) {
				await actionKernel.dispose();
				throw new Error("Session switched or closed while opening delivered action.");
			}
			installedActionKernel = actionKernel;
			rt.live = { kernel: actionKernel, binding: callerBinding, runId: obs.runId };
			return await withDeliveryOrSyncLock(rt, { holdWriteLock: true, skipFileActionLock: true, skipInFlightGuard: true }, fn);
		} finally {
			if (!promotedOwner && installedActionKernel && rt.live?.kernel === installedActionKernel) {
				rt.live = null;
			}
			await installedActionKernel?.dispose();
			if (rt.deliveryOrSyncInFlight === gatePromise) rt.deliveryOrSyncInFlight = null;
			releaseGate();
		}
	};

	const controller: FlowController = {
		async lifecycle(event) {
			if (!rt.isMainAgent()) {
				rt.unavailable = "subagent-context";
				await rt.checkSubagentWorkspace();
				return;
			}
			if (event.type === "session_start") {
				await rt.ensureLoaded();
			} else if (event.type === "session_clear") {
				rt.prototypeEpoch += 1;
				if (!rt.live || rt.observed) return;
				await stopLivePrototypeOnLifecycle(rt);
				await drainInFlightAction();
				if (!rt.live || rt.observed) return;
				const current = rt.live.kernel.inspect();
				const hasUnsettled = current.operations.some(op => op.status === "dispatched" || op.status === "unknown");
				if (current.readiness === "ready" && !hasUnsettled) {
					if (rt.wrapUpPersist) {
						try { await rt.wrapUpPersist; } finally { rt.wrapUpPersist = null; }
					}
					await rt.live.kernel.apply({ kind: "context.handoff", contextEpoch: rt.live.binding.contextEpoch + 1 }, rt.live.binding);
					rt.live.binding = { ...rt.live.binding, contextEpoch: rt.live.binding.contextEpoch + 1 };
					rt.pendingWrapUpMode = null;
					rt.contextResumePending = Boolean(current.contextWrapUp);
					rt.activeWriteToolsInFlight.clear();
					rt.activeAsyncWriteJobs.clear();
					rt.needsRecoveryBrief = true;
					host.notify(`${rt.live.runId}: 上下文已清空，运行断点已就绪。`);
				}
			} else if (event.type === "session_compact") {
				if (rt.live) rt.needsRecoveryBrief = true;
			} else if (event.type === "session_switch") {
				rt.lifecycleEpoch += 1;
				rt.prototypeEpoch += 1;
				await stopLivePrototypeOnLifecycle(rt);
				await drainInFlightAction();
				if (event.reason === "new" && rt.live) {
					const current = rt.live.kernel.inspect();
					const hasUnsettled = current.operations.some(op => op.status === "dispatched" || op.status === "unknown");
					if (current.readiness === "ready" && !hasUnsettled) {
						try {
							if (rt.wrapUpPersist) {
								try { await rt.wrapUpPersist; } finally { rt.wrapUpPersist = null; }
							}
							const nextSessionId = host.sessionId() || rt.live.binding.sessionId;
							const nextEpoch = rt.live.binding.contextEpoch + 1;
							await rt.live.kernel.apply({ kind: "context.handoff", contextEpoch: nextEpoch, sessionId: nextSessionId }, rt.live.binding);
							rt.live.binding = { ...rt.live.binding, sessionId: nextSessionId, contextEpoch: nextEpoch };
							rt.pendingWrapUpMode = null;
							rt.contextResumePending = Boolean(current.contextWrapUp);
							rt.activeWriteToolsInFlight.clear();
							rt.activeAsyncWriteJobs.clear();
							rt.needsRecoveryBrief = true;
							return;
						} catch {
							// Fall through to clean dispose & reload if handoff fails.
						}
					}
				}
				rt.activeWriteToolsInFlight.clear();
				rt.activeAsyncWriteJobs.clear();
				await rt.live?.kernel.dispose({ clean: true });
				rt.live = null;
				rt.observed = null;
				rt.parentContext = null;
				rt.loading = null;
				rt.unavailable = null;
				await rt.ensureLoaded();
			} else if (event.type === "session_shutdown") {
				rt.lifecycleEpoch += 1;
				rt.prototypeEpoch += 1;
				await stopLivePrototypeOnLifecycle(rt);
				await drainInFlightAction();
				rt.activeWriteToolsInFlight.clear();
				rt.activeAsyncWriteJobs.clear();
				await rt.live?.kernel.dispose({ clean: true });
				rt.live = null;
				rt.observed = null;
				rt.parentContext = null;
				rt.loading = null;
			}
		},

		context(): RecoveryProjection {
			const kernel = activeKernel(rt);
			if (!rt.isMainAgent() || !kernel) {
				return {
					located: false, isOwner: false, reason: !rt.isMainAgent() ? "subagent-context" : (rt.unavailable ?? "run-loading"),
					runId: null, revision: null, phase: null, readiness: null, waitingReason: null,
					ownerStatus: null, initialTask: null, currentTask: null, approvedScopeDigest: null, issue: null, worktree: null,
					unresolvedOperations: 0, unknownOperations: 0, openBoundaries: [], planSlices: 0,
					gateToken: null, techDesignHtmlPath: null, view: null,
				};
			}
			const view = kernel.inspect();
			return {
				located: true, isOwner: Boolean(rt.live && !rt.observed), reason: rt.live ? null : (rt.unavailable ?? "run-owned-elsewhere"), runId: view.runId, revision: view.revision, phase: view.phase, issue: view.issue,
				worktree: view.worktree, readiness: view.readiness, waitingReason: view.waitingReason, ownerStatus: view.ownerStatus,
				initialTask: view.initialTask, currentTask: view.currentTask, approvedScopeDigest: view.approvedScope?.digest ?? null,
				unresolvedOperations: view.operations.filter(operation => operation.status === "dispatched").length,
				unknownOperations: view.operations.filter(operation => operation.status === "unknown").length,
				openBoundaries: view.grilling?.open ?? [], planSlices: view.plan?.slices.length ?? 0,
				gateToken: view.gateToken, techDesignHtmlPath: view.techDesignHtmlPath, view,
			};
		},

		beforeTool(call) {
			return admitToolCall(rt, call);
		},

		noteWriteToolStart(toolCallId, toolName, input, admission) {
			if (
				rt.isMainAgent()
				&& rt.live
				&& admission.allow
				&& toolCallId
				&& effectOf(toolName, input) === "write"
				&& admission.reason !== "allowed-local-scratch-doc"
				&& admission.reason !== "allowed-mcp-bash"
				&& admission.reason !== "allowed-readonly-mcp"
			) {
				rt.activeWriteToolsInFlight.add(toolCallId);
			}
		},

		clearForegroundWriteTools() {
			rt.activeWriteToolsInFlight.clear();
		},

		recordToolOutcome(toolCallId, toolName, input, isError, details) {
			recordOutcome(rt, toolCallId, toolName, input, isError, details);
		},
		async recordVerifiedCheck(receipt: CheckReceipt) {
			if (!rt.isMainAgent() || !rt.live) return;
			const view = rt.live.kernel.inspect();
			if (view.phase !== "implementation" || view.readiness !== "ready") return;
			const canonical = (p: string) => {
				try { return realpathSync(resolve(p)); } catch { return resolve(p); }
			};
			if (canonical(receipt.worktree) !== canonical(view.worktree)) return;
			const normalizedReceipt: CheckReceipt = { ...receipt, worktree: view.worktree };
			await rt.live.kernel.apply({ kind: "checkReceipt.record", receipt: normalizedReceipt }, rt.live.binding);
			if (receipt.exitCode === 0 && !receipt.dirty && view.approvedScope) {
				const latest = rt.live.kernel.inspect();
				const matching = (latest.verifiedChecks ?? []).filter(
					c => c.exitCode === 0 && !c.dirty && c.head === receipt.head && c.worktree === view.worktree,
				);
				await rt.live.kernel.apply({
					kind: "proof.record",
					proof: {
						kind: "check",
						name: `host:${receipt.kind}`,
						worktree: view.worktree,
						base: latest.currentIntegrationSha,
						head: receipt.head,
						candidateDigest: view.approvedScope.digest,
						configDigest: latest.scopePolicyDigest,
						inputRevision: latest.inputRevision,
						detail: buildCheckProofDetail(matching),
					},
				}, rt.live.binding);
			}
		},

		reconcileAsyncJobs(snapshot) {
			reconcileAsyncWriteJobs(rt, snapshot);
		},

		async onContextSample() {
			if (!rt.isMainAgent() || !rt.live) return { latched: false };
			const usage = host.contextUsage?.();
			if (!usage || usage.contextWindow <= 0 || !Number.isFinite(usage.percent)) return { latched: false };
			const view = rt.live.kernel.inspect();
			if (view.phase === "delivered") return { latched: false };
			const wrapUpPct = view.project?.config.context?.wrapUpPct ?? 55;
			const effectiveThreshold = usage.percent >= CONTEXT_HARD_CUTOFF_PCT ? Math.min(wrapUpPct, CONTEXT_HARD_CUTOFF_PCT) : wrapUpPct;
			if (view.contextWrapUp || rt.pendingWrapUpMode || usage.percent < effectiveThreshold) return { latched: false };
			const mode = view.phase === "implementation" && view.plan?.slices.some(s => s.status !== "done")
				? "finalizing_slice"
				: "wrap_up";
			rt.pendingWrapUpMode = mode;
			rt.wrapUpPersist = rt.live.kernel.apply({ kind: "context.wrapUp", mode, atPct: usage.percent, thresholdPct: effectiveThreshold }, rt.live.binding)
				.then(() => {});
			try {
				await rt.wrapUpPersist;
			} catch (error) {
				rt.pendingWrapUpMode = null;
				rt.wrapUpPersist = null;
				throw error;
			}
			const hardHit = usage.percent >= CONTEXT_HARD_CUTOFF_PCT;
			const willAutoClear = host.autoClearSupported?.() === true && canAutoClearAfterCheckpoint(view);
			const clearHint = willAutoClear
				? AUTO_CLEAR_FALLBACK_NOTICE
				: contextClearInstruction(host.autoResumeSupported?.() === true);
			return {
				latched: true,
				mode,
				advisory: hardHit
					? `Context reached ${Math.round(usage.percent)}% (>=${CONTEXT_HARD_CUTOFF_PCT}% hard cutoff): repo writes and bash are paused to prevent context rot. Immediately call feat_flow_request({ checkpoint }) with your current state (even if the worktree is dirty) and tell the user: Context usage 超过 ${Math.round(effectiveThreshold)}% 了，feat-flow 为了防止 context rot，已做好进度接续，${clearHint}`
					: mode === "finalizing_slice"
						? `Context reached ${Math.round(usage.percent)}% (>=${Math.round(effectiveThreshold)}%, FINALIZING_SLICE): prepare handoff cleanly. Finish any remaining wrap-up/tests/commit for the active step (writes remain allowed below ${CONTEXT_HARD_CUTOFF_PCT}% until checkpoint is saved), then call feat_flow_request({ checkpoint }) and tell the user: Context usage 超过 ${Math.round(effectiveThreshold)}% 了，feat-flow 为了防止 context rot，已做好进度接续，${clearHint}`
						: `Context reached ${Math.round(usage.percent)}% (>=${Math.round(effectiveThreshold)}%, WRAP_UP): prepare handoff cleanly. Finish any wrap-up needed, then call feat_flow_request({ checkpoint }) and tell the user: Context usage 超过 ${Math.round(effectiveThreshold)}% 了，feat-flow 为了防止 context rot，已做好进度接续，${clearHint}`,
			};
		},

		async command(name, arguments_) {
			if (!rt.isMainAgent()) throw new Error("Subagents cannot invoke feat-flow slash commands.");
			if (name === "start") {
				await executeStart(rt, arguments_);
				return;
			}
			if (name === "approve") {
				await executeApprove(rt);
				return;
			}
			if (name === "sync") {
				const inFlight = reconcileAsyncWriteJobs(rt);
				if (inFlight.blocked) throw new Error(inFlight.reason ?? "Write work is in flight.");
				const sub = arguments_.trim().toLowerCase();
				if (sub === "abort") {
					await withDeliveredObserverAction(() => abortSync(rt));
					return;
				}
				if (sub) {
					throw new Error("用法：/feat-flow-sync（同步最新基线）或 /feat-flow-sync abort（中止当前由本流发起的同步变基冲突）。");
				}
				await withDeliveredObserverAction(() => syncRun(rt));
				return;
			}
			if (name === "finish") {
				const sub = arguments_.trim().toLowerCase();
				if (sub === "close") {
					if (!rt.live && rt.observed) {
						throw new Error("当前为旁路协同会话；如需关闭整个 workspace，请在原主会话运行 /feat-flow-finish close。");
					}
					await executeFinishClose(rt);
					return;
				}
				if (sub === "reopen") {
					if (!rt.live && rt.observed) {
						throw new Error("当前为旁路协同会话；交付门或阶段重开请在原主会话操作。");
					}
					await withDeliveryOrSyncLock(rt, { holdWriteLock: false }, () => executeFinishReopen(rt));
					return;
				}
				const inFlight = reconcileAsyncWriteJobs(rt);
				if (inFlight.blocked) throw new Error(inFlight.reason ?? "Write work is in flight.");
				await withDeliveredObserverAction(() => executeFinish(rt));
				return;
			}
			if (name === "update") {
				const bundle = await verifyBundledMethods();
				const installed = await host.installedRelease();
				const unresolved = rt.live ? rt.live.kernel.inspect().operations.filter(operation => operation.status === "dispatched" || operation.status === "unknown").length : 0;
				const assessment = inspectUpdate({ loadedBuildId: host.buildId, installed, unresolvedEffects: unresolved });
				const overrides = rt.cachedPack?.overriddenMethods ?? [];
				host.notify(
					`Private skills bundle (${bundle.skills.length}): ${bundle.valid ? "verified" : "invalid"} @ ${bundle.ref.slice(0, 12)}`
					+ `${overrides.length > 0 ? ` (user overrides: ${overrides.join(", ")})` : " (zero overrides)"}. `
					+ `Build: ${assessment.relation} (${assessment.detail}).`,
				);
				return;
			}

			await rt.ensureLoaded({ retryTransient: true });
			const view = this.context();
			const kernel = activeKernel(rt);
			if (view.located && kernel) {
				const run = kernel.inspect();
				const proj = run.project?.config ?? readProject(run.commonDir)?.config;
				const head = (() => { try { return rt.gitHead(run.worktree); } catch { return run.currentIntegrationSha; } })();
				const stale = deliveryBlockers(run.proofs, {
					worktree: run.worktree, base: run.currentIntegrationSha, head,
					candidateDigest: run.approvedScope?.digest ?? "", configDigest: run.scopePolicyDigest, inputRevision: run.inputRevision,
				});
				const installed = await host.installedRelease();
				const build = inspectUpdate({ loadedBuildId: host.buildId, installed, unresolvedEffects: 0 });
				const githubSummary = run.githubIdentity
					? `${run.githubIdentity.login}@${run.githubIdentity.host}`
					: (proj?.github?.repository ? "unbound (UNKNOWN — run /feat-flow-start)" : "none");
				host.notify(`baseline ${run.currentIntegrationSha.slice(0, 12)} (start ${run.startSha.slice(0, 12)}), head ${head.slice(0, 12)}, `
					+ `issue ${run.issue ?? "unbound"}, github ${githubSummary}, proofs ${run.proofs.length}${stale.length ? ` (${stale.length} stale)` : ""}, build ${build.relation}`);
				const nextHint = run.readiness === "blocked"
					? ((run.waitingReason === "operation-result-unknown" || run.waitingReason === "operation-in-flight")
						? (run.pendingPush
							? `reconcile unsettled push (${run.waitingReason}) via /feat-flow-finish or feat_flow_request({ push: true })`
							: `reconcile unsettled external operation (${run.waitingReason}) via /feat-flow-approve or /feat-flow-sync`)
						: `run /feat-flow-start to confirm owner takeover and restore readiness (${run.waitingReason ?? "blocked"})`)
					: run.knowledgeCandidate ? `approve knowledge diff for ${run.knowledgeCandidate.path}`
						: !run.approvedScope ? "align & approve plan"
							: run.phase === "delivered" ? "delivered (unlocked; run /feat-flow-finish after follow-up commits to push/open PR)"
								: "implement slices, then finish";
				host.notify(`next: ${nextHint}`);
			}
			host.notify(view.located
				? `run ${view.runId} r${view.revision} ${view.phase} ${view.readiness}${view.waitingReason ? ` (${view.waitingReason})` : ""}, owner ${view.ownerStatus}, approved ${view.approvedScopeDigest ? "yes" : "no"}`
				: `no run: ${view.reason}`);
		},

		async request(intent, requestId): Promise<RunOutcome & { advisory?: string | null; prototypeReference?: PrototypeReference | null }> {
			if (!rt.isMainAgent()) throw new Error("Subagents cannot submit feat_flow_request.");
			const loadP = rt.ensureLoaded();
			if (loadP) await loadP;
			if (!rt.live) {
				if (rt.observed && intent.kind === "linear.ack") {
					return withDeliveredObserverAction(async () => {
						const ackView = rt.live!.kernel.inspect();
						return rt.live!.kernel.apply({
							kind: "request.submit",
							requestId,
							expectedRevision: ackView.revision,
							intent: intent as RequestIntent,
						}, rt.live!.binding);
					});
				}
				if (rt.observed) {
					throw new Error("当前会话为只读观察者（run 由另一会话持有），不能修改方案、推送分支或变更切片状态。");
				}
				throw new Error(`No run is available: ${rt.unavailable ?? "run-loading"}.`);
			}
			if (intent.kind === "push") {
				if (rt.live.kernel.mode !== "owner") {
					throw new Error("Controlled branch push is only permitted in owner mode.");
				}
				if (rt.gateInFlight) {
					throw new Error("Gate approval is currently in flight; wait for it to finish before pushing.");
				}
				if (rt.prototypeInFlight) {
					throw new Error("A prototype action is currently in flight; finish it before pushing.");
				}
				const asyncCheck = reconcileAsyncWriteJobs(rt);
				if (asyncCheck.blocked) {
					throw new Error(asyncCheck.reason ?? "Write work is in flight; wait before pushing.");
				}
				return withDeliveryOrSyncLock(rt, { holdWriteLock: true }, async () => {
					if (rt.wrapUpPersist) {
						try { await rt.wrapUpPersist; } finally { rt.wrapUpPersist = null; }
					}
					const startLifecycleEpoch = rt.lifecycleEpoch;
					const startView = rt.live!.kernel.inspect();
					const startOwnerEpoch = startView.ownerEpoch;
					const isCurrent = () =>
						!rt.disposed
						&& rt.lifecycleEpoch === startLifecycleEpoch
						&& rt.live !== null
						&& rt.live.kernel.mode === "owner"
						&& rt.live.kernel.inspect().ownerEpoch === startOwnerEpoch;

					const clearCmd = clearCommandLabel(host.autoResumeSupported?.() === true);
					if (startView.contextWrapUp?.checkpointed) {
						throw new Error(`Checkpoint is already saved; run ${clearCmd} before continuing.`);
					}
					const usage = host.contextUsage?.();
					if (usage && usage.contextWindow > 0 && Number.isFinite(usage.percent) && usage.percent >= CONTEXT_HARD_CUTOFF_PCT) {
						throw new Error(`Context usage >= ${CONTEXT_HARD_CUTOFF_PCT}% hard cutoff: save checkpoint and run ${clearCmd} before pushing.`);
					}
					if (startView.phase !== "implementation" && startView.phase !== "delivered") {
						throw new Error(`Controlled branch push is only permitted during implementation or delivered phase (current: ${startView.phase}).`);
					}
					if (startView.pendingGate && startView.pendingGate.kind !== "delivery") {
						throw new Error(`Cannot push while gate "${startView.pendingGate.kind}" is pending.`);
					}
					if (startView.syncConflict != null) {
						throw new Error("Resolve or clear the active sync conflict before pushing.");
					}

					const gitState = await classifyLocalSyncState(rt, startView);
					if (gitState.kind === "conflicted" || gitState.kind === "indeterminate") {
						throw new Error(`Worktree Git state is ${gitState.kind}; resolve before pushing.`);
					}
					if (gitState.snap.branch !== startView.branch) {
						throw new Error(`Worktree is on branch ${gitState.snap.branch ?? "none"}, expected ${startView.branch}.`);
					}

					const unsettled = startView.operations.filter(op => op.status === "dispatched" || op.status === "unknown");
					const pendingPush = startView.pendingPush ?? null;
					const onlyPendingPushUnsettled = Boolean(
						pendingPush
						&& unsettled.length > 0
						&& unsettled.every(op => op.type === "git-push" && op.id === pendingPush.operationId),
					);
					if (unsettled.length > 0 && !onlyPendingPushUnsettled) {
						throw new Error("Unsettled non-push external operations exist; reconcile them before pushing.");
					}
					if (startView.readiness !== "ready" && !(startView.waitingReason === "operation-result-unknown" && onlyPendingPushUnsettled)) {
						throw new Error(`Recovery is blocked (${startView.waitingReason ?? startView.readiness}); restore readiness before pushing.`);
					}

					const pinnedIdentity = await ensureGithubIdentity(rt, { access: "write" });
					if (!isCurrent()) {
						throw new Error("Session or owner changed while resolving GitHub identity.");
					}

					let viewNow = rt.live!.kernel.inspect();
					const proj = viewNow.project?.config ?? readProject(viewNow.commonDir)?.config;
					const repository = viewNow.deliveryReceipt?.repository ?? proj?.github?.repository;

					if (viewNow.pendingPush) {
						const pPush = viewNow.pendingPush;
						const op = viewNow.operations.find(item => item.id === pPush.operationId);
						if (!op || op.status === "settled") {
							await rt.live!.kernel.apply({ kind: "push.clear" }, rt.live!.binding);
						} else if (op.status === "prepared") {
							await rt.live!.kernel.apply({ kind: "operation.resume", operationId: op.id, intentDigest: op.intentDigest }, rt.live!.binding);
							await rt.live!.kernel.apply({ kind: "operation.dispatch", operationId: op.id }, rt.live!.binding);
							await rt.live!.kernel.apply({
								kind: "operation.settle",
								operationId: op.id,
								outcome: "not-applied",
								receipt: { target: op.target, intentDigest: op.intentDigest, reference: "cancelled-before-dispatch" },
							}, rt.live!.binding);
						} else {
							const lsRes = await runGitCommand(viewNow.worktree, ["ls-remote", "--heads", pPush.remote, pPush.branch], {
								identity: pinnedIdentity,
								repository: pPush.repository ?? repository,
								host: proj?.github?.host,
								remote: pPush.remote,
							});
							if (!isCurrent()) {
								throw new Error("Session or owner changed during push reconciliation.");
							}
							if (lsRes.code !== 0) {
								throw new Error(`Cannot reconcile unknown push for ${pPush.branch}: ls-remote failed (${lsRes.stderr.trim().slice(0, 200) || `exit ${lsRes.code}`}).`);
							}
							const remoteSha = /^([0-9a-f]{40,64})\s/m.exec(lsRes.stdout)?.[1]?.toLowerCase() ?? null;
							if (remoteSha === pPush.targetHead.toLowerCase()) {
								await rt.live!.kernel.apply({
									kind: "operation.settle",
									operationId: op.id,
									outcome: "applied",
									receipt: { target: op.target, intentDigest: op.intentDigest, reference: pPush.targetHead },
								}, rt.live!.binding);
								const reconciledView = rt.live!.kernel.inspect();
								const currentHead = rt.gitHead(reconciledView.worktree).toLowerCase();
								if (currentHead === pPush.targetHead.toLowerCase()) {
									return {
										view: reconciledView,
										advisory: `Reconciled interrupted push: remote ${pPush.branch} already points to ${pPush.targetHead.slice(0, 12)}.`,
									};
								}
							} else if (remoteSha === (pPush.expectedRemoteTip?.toLowerCase() ?? null)) {
								await rt.live!.kernel.apply({
									kind: "operation.settle",
									operationId: op.id,
									outcome: "not-applied",
									receipt: { target: op.target, intentDigest: op.intentDigest, reference: "reconciled-not-applied" },
								}, rt.live!.binding);
							} else {
								const reconcileRef = `refs/feat-flow/${viewNow.runId}/push-reconcile`;
								let outcome: "applied" | "not-applied";
								let fetchedSha: string | null = null;
								if (remoteSha === null) {
									await rt.live!.kernel.apply({
										kind: "operation.settle",
										operationId: op.id,
										outcome: "not-applied",
										receipt: { target: op.target, intentDigest: op.intentDigest, reference: "remote-branch-absent-head-not-contained" },
									}, rt.live!.binding);
									outcome = "not-applied";
								} else {
									try {
										const fetchRes = await runGitCommand(
											viewNow.worktree,
											["fetch", "--no-tags", "--no-write-fetch-head", pPush.remote, `+refs/heads/${pPush.branch}:${reconcileRef}`],
											{
												identity: pinnedIdentity,
												repository: pPush.repository ?? repository,
												host: proj?.github?.host,
												remote: pPush.remote,
											},
										);
										if (!isCurrent()) {
											throw new Error("Session or owner changed during push reconciliation.");
										}
										if (fetchRes.code !== 0) {
											throw new Error(
												`Cannot reconcile moved remote branch ${pPush.branch}: fetch failed (${fetchRes.stderr.trim().slice(0, 200) || `exit ${fetchRes.code}`}).`,
											);
										}
										fetchedSha = (await rt.gitText(viewNow.worktree, ["rev-parse", "--verify", `${reconcileRef}^{commit}`])).trim().toLowerCase();
										const targetLower = pPush.targetHead.toLowerCase();
										if (fetchedSha === targetLower) {
											await rt.live!.kernel.apply({
												kind: "operation.settle",
												operationId: op.id,
												outcome: "applied",
												receipt: { target: op.target, intentDigest: op.intentDigest, reference: targetLower },
											}, rt.live!.binding);
											outcome = "applied";
										} else {
											const ancestry = await probeAncestry(viewNow.worktree, targetLower, fetchedSha);
											if (ancestry === "yes") {
												await rt.live!.kernel.apply({
													kind: "operation.settle",
													operationId: op.id,
													outcome: "applied",
													receipt: {
														target: op.target,
														intentDigest: op.intentDigest,
														reference: `remote-contains-${targetLower.slice(0, 12)}-at-${fetchedSha.slice(0, 12)}`,
													},
												}, rt.live!.binding);
												outcome = "applied";
											} else if (ancestry === "no") {
												await rt.live!.kernel.apply({
													kind: "operation.settle",
													operationId: op.id,
													outcome: "not-applied",
													receipt: {
														target: op.target,
														intentDigest: op.intentDigest,
														reference: `remote-moved-head-not-contained:${fetchedSha.slice(0, 12)}`,
													},
												}, rt.live!.binding);
												outcome = "not-applied";
											} else {
												throw new Error(
													`Cannot verify ancestry of ${targetLower.slice(0, 12)} against remote ${pPush.branch} (${fetchedSha.slice(0, 12)}).`,
												);
											}
										}
									} finally {
										await rt.gitText(viewNow.worktree, ["update-ref", "-d", reconcileRef]).catch(() => {});
									}
								}
								const reconciledView = rt.live!.kernel.inspect();
								if (reconciledView.readiness !== "ready") {
									return {
										view: reconciledView,
										advisory: outcome === "applied"
											? `Reconciled interrupted push: remote ${pPush.branch} (${fetchedSha?.slice(0, 12) ?? pPush.targetHead.slice(0, 12)}) already contains ${pPush.targetHead.slice(0, 12)}. Run /feat-flow-start to complete recovery (${reconciledView.waitingReason ?? reconciledView.readiness}) and integrate remote feature branch.`
											: `Reconciled interrupted push as not-applied (remote ${pPush.branch} moved to ${fetchedSha?.slice(0, 12) ?? "absent"} without ${pPush.targetHead.slice(0, 12)}). Run /feat-flow-start to complete recovery (${reconciledView.waitingReason ?? reconciledView.readiness}), integrate remote feature branch then retry.`,
									};
								}
								return {
									view: reconciledView,
									advisory: outcome === "applied"
										? `Reconciled interrupted push: remote ${pPush.branch} (${fetchedSha?.slice(0, 12) ?? pPush.targetHead.slice(0, 12)}) already contains ${pPush.targetHead.slice(0, 12)}. Integrate remote feature branch (${pPush.remote}/${pPush.branch}) before pushing newer commits or running /feat-flow-finish.`
										: `Reconciled interrupted push as not-applied: remote ${pPush.branch} moved to ${fetchedSha?.slice(0, 12) ?? "absent"} and does not contain ${pPush.targetHead.slice(0, 12)}. Integrate remote feature branch then retry.`,
								};
							}
						}
					}
					const freshView = rt.live!.kernel.inspect();
					if (freshView.readiness !== "ready") {
						return {
							view: freshView,
							advisory: `Reconciled interrupted push; run /feat-flow-start to complete recovery (${freshView.waitingReason ?? freshView.readiness}) before pushing.`,
						};
					}
					const head = rt.gitHead(freshView.worktree).toLowerCase();
					const branch = freshView.branch;
					const remote = freshView.git.remote;
					if (!branch || branch === "main" || branch === "master" || branch === freshView.git.prBase || branch === "HEAD") {
						throw new Error(`Controlled push refuses protected or base branch "${branch}".`);
					}
					const actualBranch = (await rt.gitText(freshView.worktree, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
					if (actualBranch !== branch) {
						throw new Error(`Worktree is on branch ${actualBranch || "(detached)"}, expected ${branch}.`);
					}

					const lsRes = await runGitCommand(freshView.worktree, ["ls-remote", "--heads", remote, branch], {
						identity: pinnedIdentity,
						repository,
						host: proj?.github?.host,
						remote,
					});
					if (!isCurrent()) {
						throw new Error("Session or owner changed during remote check.");
					}
					if (lsRes.code !== 0) {
						throw new Error(`Failed to read remote branch ${branch}: ${lsRes.stderr.trim().slice(0, 300) || `exit ${lsRes.code}`}`);
					}
					const expectedRemoteTip = /^([0-9a-f]{40,64})\s/m.exec(lsRes.stdout)?.[1]?.toLowerCase() ?? null;
					if (expectedRemoteTip === head) {
						return {
							view: freshView,
							advisory: `Remote branch ${branch} is already up to date at ${head.slice(0, 12)}.`,
						};
					}

					const remoteUrl = (await rt.gitText(freshView.worktree, ["remote", "get-url", remote]).catch(() => remote)).trim();
					const ui = defaultUiFromHost(host);
					if (!ui.hasUI) {
						throw new Error("Controlled branch push requires interactive native confirmation (hasUI=true).");
					}
					const idDisplay = pinnedIdentity ? `${pinnedIdentity.login} @ ${pinnedIdentity.host}` : "(local repository)";
					const confirmed = await ui.confirm(
						`确认推送分支 ${branch} 到远端？`,
						`目标仓库：${repository ?? remoteUrl} (${remote})\n`
						+ `分支：${branch} (HEAD ${head.slice(0, 12)})\n`
						+ `执行身份：${idDisplay}\n`
						+ `模式：fast-forward only（不使用 force）`,
					);
					if (!confirmed) throw new Error("Cancelled: user cancelled branch push.");
					if (!isCurrent()) {
						throw new Error("Session or owner changed during push confirmation.");
					}
					const headAfterConfirm = rt.gitHead(freshView.worktree).toLowerCase();
					if (headAfterConfirm !== head) {
						throw new Error(`Worktree HEAD changed during confirmation (${head.slice(0, 12)} -> ${headAfterConfirm.slice(0, 12)}); retry push.`);
					}

					const targetLabel = repository ? `${repository}#${branch}` : `${remote}#${branch}`;
					const opId = `push-${freshView.revision + 1}-${head.slice(0, 8)}`;
					const intentDigest = sha256Hex(JSON.stringify({
						runId: freshView.runId,
						branch,
						head,
						expectedRemoteTip,
					}));
					await rt.live!.kernel.apply({
						kind: "push.prepare",
						operation: { id: opId, type: "git-push", target: targetLabel, intentDigest },
						pendingPush: {
							operationId: opId,
							remote,
							branch,
							targetHead: head,
							expectedRemoteTip,
							repository: repository ?? null,
						},
					}, rt.live!.binding);
					await rt.live!.kernel.apply({ kind: "operation.dispatch", operationId: opId }, rt.live!.binding);

					let pushRes: { code: number; stdout: string; stderr: string };
					try {
						pushRes = await runGitCommand(freshView.worktree, ["push", remote, `${head}:refs/heads/${branch}`], {
							identity: pinnedIdentity,
							repository,
							host: proj?.github?.host,
							remote,
						});
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						if (isCurrent()) {
							await rt.live!.kernel.apply({
								kind: "operation.unknown",
								operationId: opId,
								reason: msg.slice(0, 1000),
							}, rt.live!.binding).catch(() => {});
						}
						throw err;
					}
					if (!isCurrent()) {
						throw new Error("Session or owner changed while git push was running; run push again to reconcile.");
					}
					if (pushRes.code === 0) {
						await rt.live!.kernel.apply({
							kind: "operation.settle",
							operationId: opId,
							outcome: "applied",
							receipt: { target: targetLabel, intentDigest, reference: head },
						}, rt.live!.binding);
						return {
							view: rt.live!.kernel.inspect(),
							advisory: `Pushed ${branch} (${head.slice(0, 12)}) to ${remote}.`,
						};
					}
					const verifyRes = await runGitCommand(freshView.worktree, ["ls-remote", "--heads", remote, branch], {
						identity: pinnedIdentity,
						repository,
						host: proj?.github?.host,
						remote,
					}).catch(() => null);
					if (!isCurrent()) {
						throw new Error("Session or owner changed while verifying push outcome.");
					}
					const nowSha = verifyRes && verifyRes.code === 0
						? (/^([0-9a-f]{40,64})\s/m.exec(verifyRes.stdout)?.[1]?.toLowerCase() ?? null)
						: undefined;
					if (nowSha === head) {
						await rt.live!.kernel.apply({
							kind: "operation.settle",
							operationId: opId,
							outcome: "applied",
							receipt: { target: targetLabel, intentDigest, reference: head },
						}, rt.live!.binding);
						return {
							view: rt.live!.kernel.inspect(),
							advisory: `Pushed ${branch} (${head.slice(0, 12)}) to ${remote}.`,
						};
					}
					if (nowSha !== undefined && nowSha === expectedRemoteTip) {
						await rt.live!.kernel.apply({
							kind: "operation.settle",
							operationId: opId,
							outcome: "not-applied",
							receipt: { target: targetLabel, intentDigest, reference: "push-rejected-remote-unchanged" },
						}, rt.live!.binding);
						throw new Error(`Push rejected (remote unchanged): ${pushRes.stderr.trim().slice(0, 300) || `exit ${pushRes.code}`}`);
					}
					if (nowSha !== undefined) {
						if (nowSha === null) {
							await rt.live!.kernel.apply({
								kind: "operation.settle",
								operationId: opId,
								outcome: "not-applied",
								receipt: { target: targetLabel, intentDigest, reference: "remote-branch-absent-head-not-contained" },
							}, rt.live!.binding);
							throw new Error(
								`Push not applied: remote branch ${branch} was removed concurrently. Retry push or integrate remote feature branch then retry.`,
							);
						}
						const reconcileRef = `refs/feat-flow/${freshView.runId}/push-reconcile`;
						let liveReconcile: { outcome: "applied" | "not-applied"; fetchedSha: string } | null = null;
						try {
							const fetchRes = await runGitCommand(
								freshView.worktree,
								["fetch", "--no-tags", "--no-write-fetch-head", remote, `+refs/heads/${branch}:${reconcileRef}`],
								{
									identity: pinnedIdentity,
									...(repository ? { repository } : {}),
									...(proj?.github?.host ? { host: proj.github.host } : {}),
									remote,
								},
							);
							if (!isCurrent()) {
								throw new Error("Session or owner changed while verifying push outcome.");
							}
							if (fetchRes.code === 0) {
								const fetchedSha = (await rt.gitText(freshView.worktree, ["rev-parse", "--verify", `${reconcileRef}^{commit}`])).trim().toLowerCase();
								if (fetchedSha === head) {
									await rt.live!.kernel.apply({
										kind: "operation.settle",
										operationId: opId,
										outcome: "applied",
										receipt: { target: targetLabel, intentDigest, reference: head },
									}, rt.live!.binding);
									liveReconcile = { outcome: "applied", fetchedSha };
								} else {
									const ancestry = await probeAncestry(freshView.worktree, head, fetchedSha);
									if (ancestry === "yes") {
										await rt.live!.kernel.apply({
											kind: "operation.settle",
											operationId: opId,
											outcome: "applied",
											receipt: {
												target: targetLabel,
												intentDigest,
												reference: `remote-contains-${head.slice(0, 12)}-at-${fetchedSha.slice(0, 12)}`,
											},
										}, rt.live!.binding);
										liveReconcile = { outcome: "applied", fetchedSha };
									} else if (ancestry === "no") {
										await rt.live!.kernel.apply({
											kind: "operation.settle",
											operationId: opId,
											outcome: "not-applied",
											receipt: {
												target: targetLabel,
												intentDigest,
												reference: `remote-moved-head-not-contained:${fetchedSha.slice(0, 12)}`,
											},
										}, rt.live!.binding);
										liveReconcile = { outcome: "not-applied", fetchedSha };
									}
								}
							}
						} catch (err) {
							if (!isCurrent()) throw err;
							liveReconcile = null;
						} finally {
							await rt.gitText(freshView.worktree, ["update-ref", "-d", reconcileRef]).catch(() => {});
						}
						if (liveReconcile?.outcome === "applied") {
							return {
								view: rt.live!.kernel.inspect(),
								advisory: `Remote branch ${branch} (${liveReconcile.fetchedSha.slice(0, 12)}) already contains ${head.slice(0, 12)}; integrate remote feature branch before pushing newer commits.`,
							};
						}
						if (liveReconcile?.outcome === "not-applied") {
							throw new Error(
								`Push not applied: remote branch ${branch} moved concurrently to ${liveReconcile.fetchedSha.slice(0, 12)} and does not contain ${head.slice(0, 12)}. Integrate remote feature branch then retry.`,
							);
						}
					}
					await rt.live!.kernel.apply({
						kind: "operation.unknown",
						operationId: opId,
						reason: `push status ambiguous (${pushRes.stderr.trim().slice(0, 200) || `exit ${pushRes.code}`})`,
					}, rt.live!.binding);
					throw new Error(`Push outcome unknown for ${branch}; re-run feat_flow_request({ push: true }) to reconcile.`);
				});
			}
			if (intent.kind === "prototype") {
				if (rt.gateInFlight) {
					throw new Error("Gate approval is currently in flight; wait for it to finish before running prototype actions.");
				}
				if (rt.prototypeInFlight) {
					throw new Error("Another prototype action is already in flight.");
				}
				const runProtoPromise = (async (): Promise<RunOutcome & { advisory?: string | null; prototypeReference?: PrototypeReference | null }> => {
					if (rt.wrapUpPersist) {
						try { await rt.wrapUpPersist; } finally { rt.wrapUpPersist = null; }
					}
					const view = rt.live!.kernel.inspect();
					const clearCmd = clearCommandLabel(host.autoResumeSupported?.() === true);
					if (view.contextWrapUp?.checkpointed) {
						throw new Error(`Checkpoint is already saved; run ${clearCmd} before continuing.`);
					}
					if (intent.action.action !== "stop" && intent.action.action !== "status") {
						const usage = host.contextUsage?.();
						if (usage && usage.contextWindow > 0 && Number.isFinite(usage.percent) && usage.percent >= CONTEXT_HARD_CUTOFF_PCT) {
							throw new Error(`Context usage >= ${CONTEXT_HARD_CUTOFF_PCT}% hard cutoff: save checkpoint and run ${clearCmd} before running prototype actions.`);
						}
					}
					if (view.readiness !== "ready") {
						throw new Error(`Recovery is blocked (${view.waitingReason ?? view.readiness}); restore readiness before running prototype actions.`);
					}
					if (view.phase !== "alignment" || view.approvedScope) {
						throw new Error("Prototype exploration is only permitted during alignment before Gate 1 approval (reopen alignment first).");
					}
					if (view.pendingGate && view.pendingGate.kind !== "plan-approval") {
						throw new Error(`Cannot execute prototype action while gate "${view.pendingGate.kind}" is pending.`);
					}
					const ui = defaultUiFromHost(host);
					if (!ui.hasUI && intent.action.action !== "stop" && intent.action.action !== "status") {
						throw new Error(`Prototype action "${intent.action.action}" requires an interactive UI (hasUI=true).`);
					}
					const expectedEpoch = rt.lifecycleEpoch;
					const expectedProtoEpoch = rt.prototypeEpoch;
					const expectedOwner = rt.live!;
					const executionAuthority = prototypeExecutionAuthority(expectedOwner.binding, view.ownerEpoch);
					const isCurrent = () => {
						const current = !rt.disposed
							&& rt.lifecycleEpoch === expectedEpoch
							&& rt.prototypeEpoch === expectedProtoEpoch
							&& rt.live === expectedOwner
							&& prototypeExecutionAuthority(rt.live.binding, rt.live.kernel.inspect().ownerEpoch) === executionAuthority;
						if (!current) revokePrototypeExecutionConsent({ commonDir: view.commonDir, runId: view.runId }, executionAuthority);
						return current;
					};
					let sawPrepare = false;
					let sawTerminal = false;
					const onLifecycle = async (event: PrototypeLifecycleEvent): Promise<void> => {
						if (!isCurrent() || !rt.live) return;
						const shouldInvalidate =
							event.stage === "prepare"
							&& (
								event.action === "start"
								|| event.action === "write"
								|| event.action === "run"
								|| event.action === "complete"
								|| event.action === "discard"
							);
						if (event.stage === "prepare") {
							sawPrepare = true;
							await rt.live.kernel.apply({
								kind: "prototype.prepare",
								action: event.action,
								status: event.state as "preparing" | "active" | "stopping",
								hasProcess: event.hasProcess ?? false,
								...(event.pid !== undefined ? { pid: event.pid } : {}),
								...(event.command !== undefined ? { command: event.command } : {}),
								...(shouldInvalidate ? { invalidateCandidate: true } : {}),
							}, rt.live.binding);
							if (shouldInvalidate) rt.backgroundColdRead = null;
							return;
						}
						sawTerminal = true;
						let nextStatus = event.state as "active" | "completed" | "abandoned" | "unknown";
						let nextHasProcess = event.hasProcess ?? false;
						let nextPid = event.pid;
						if (event.stage === "fail" && event.state === "unknown") {
							const diskSummary = inspectPrototype({ commonDir: view.commonDir, runId: view.runId });
							if (event.action === "start" && (!diskSummary || (!diskSummary.hasLiveProcess && !diskSummary.liveProcessUnknown && !diskSummary.active))) {
								nextStatus = "abandoned";
								nextHasProcess = false;
								nextPid = undefined;
							} else if (event.action === "run" && diskSummary && !diskSummary.hasLiveProcess && !diskSummary.liveProcessUnknown && diskSummary.lifecycleState === "active") {
								nextStatus = "active";
								nextHasProcess = false;
								nextPid = null;
							}
						}
						await rt.live.kernel.apply({
							kind: "prototype.settle",
							action: event.action,
							status: nextStatus,
							hasProcess: nextHasProcess,
							...(nextPid !== undefined ? { pid: nextPid } : {}),
							...(event.command !== undefined ? { command: event.command } : {}),
							...(event.snapshotDigest !== undefined ? { snapshotDigest: event.snapshotDigest } : {}),
							...(event.selectionDigest !== undefined ? { selectionDigest: event.selectionDigest } : {}),
							...(event.selectedId !== undefined ? { selectedId: event.selectedId } : {}),
						}, rt.live.binding);
					};
					try {
						const result = await executePrototypeAction({
							commonDir: view.commonDir,
							runId: view.runId,
							worktree: view.worktree,
							executionAuthority,
							confirm: (title, message) => ui.confirm(title, message),
							select: (title, options) => ui.select(title, options),
							hasUI: ui.hasUI,
							isCurrent,
							onLifecycle,
						}, intent.action);
						if (!isCurrent()) {
							throw new Error("Session or run context changed while prototype action was executing.");
						}
						if (intent.action.action === "stop" && !sawTerminal && isCurrent() && rt.live) {
							const preRepairView = rt.live.kernel.inspect();
							const diskSummary = inspectPrototype({ commonDir: view.commonDir, runId: view.runId });
							const kernelStuck = Boolean(
								preRepairView.prototype
								&& (preRepairView.prototype.status === "unknown"
									|| preRepairView.prototype.status === "stopping"
									|| preRepairView.prototype.status === "preparing"),
							);
							const diskClean = !diskSummary
								|| (!diskSummary.hasLiveProcess
									&& !diskSummary.liveProcessUnknown
									&& diskSummary.lifecycleState !== "unknown"
									&& diskSummary.lifecycleState !== "stopping");
							if (kernelStuck && diskClean) {
								const sameCompletedRef = Boolean(
									diskSummary?.status === "completed"
									&& diskSummary.selectedRef
									&& preRepairView.prototype?.snapshotDigest === diskSummary.selectedRef.digest,
								);
								await rt.live.kernel.apply({
									kind: "prototype.settle",
									action: "stop",
									status: sameCompletedRef ? "completed" : diskSummary?.status === "active" ? "active" : "abandoned",
									hasProcess: false,
									pid: null,
									...(sameCompletedRef && diskSummary?.selectedRef ? {
										snapshotDigest: diskSummary.selectedRef.digest,
										selectionDigest: diskSummary.selectedRef.selectionDigest,
										selectedId: diskSummary.selectedRef.selectedId,
										summary: diskSummary.selectedRef.summary,
									} : {}),
								}, rt.live.binding);
							}
						}
						const latestView = rt.live!.kernel.inspect();
						const advisory = result.reference
							? `${result.message}\nPrototypeReference: ${JSON.stringify(result.reference)}`
							: result.message;
						return {
							view: latestView,
							advisory,
							prototypeReference: result.reference ?? null,
						};
					} catch (error) {
						if (sawPrepare && !sawTerminal && isCurrent() && rt.live) {
							const summary = inspectPrototype({ commonDir: view.commonDir, runId: view.runId });
							const settledStatus: "active" | "abandoned" | "unknown" = !summary || (!summary.hasLiveProcess && !summary.liveProcessUnknown && !summary.active)
								? "abandoned"
								: (summary.hasLiveProcess || summary.liveProcessUnknown || summary.lifecycleState === "unknown" || summary.lifecycleState === "stopping" || summary.lifecycleState === "preparing")
									? "unknown"
									: "active";
							await rt.live.kernel.apply({
								kind: "prototype.settle",
								action: intent.action.action,
								status: settledStatus,
								hasProcess: summary?.hasLiveProcess ?? false,
								...(summary?.previewPid !== undefined ? { pid: summary.previewPid } : {}),
							}, rt.live.binding).catch(() => {});
						}
						throw error;
					} finally {
						// Also fence rejected/late callbacks, including failures before a prepare event.
						isCurrent();
					}
				})();
				rt.prototypeInFlight = runProtoPromise;
				try {
					return await runProtoPromise;
				} finally {
					if (rt.prototypeInFlight === runProtoPromise) rt.prototypeInFlight = null;
				}
			}
			if (rt.wrapUpPersist) {
				try { await rt.wrapUpPersist; } finally { rt.wrapUpPersist = null; }
			}
			let normalizedIntent = intent;
			if (intent.kind === "slice.update" && intent.status === "done") {
				const existingSlice = rt.live.kernel.inspect().plan?.slices.find(s => s.id === intent.sliceId);
				const preserveExistingDoneSha = existingSlice?.status === "done" && intent.commitSha === undefined;
				if (!preserveExistingDoneSha) {
					const resolvedSha = await verifySliceDone(rt, intent);
					normalizedIntent = { ...intent, commitSha: resolvedSha };
				}
			}
			if (intent.kind === "checkpoint") {
				const currentView = rt.live.kernel.inspect();
				const dirty = (await rt.gitText(currentView.worktree, ["status", "--porcelain=v1", "-uall"]).catch(() => "")).trim().length > 0;
				const head = (() => { try { return rt.gitHead(currentView.worktree); } catch { return null; } })();
				const usage = host.contextUsage?.();
				const hasValidUsage = Boolean(usage && usage.contextWindow > 0 && Number.isFinite(usage.percent));
				const wrapUpPct = currentView.project?.config.context?.wrapUpPct ?? 55;
				const hardCutoffHit = !currentView.contextWrapUp && hasValidUsage && usage!.percent >= CONTEXT_HARD_CUTOFF_PCT;
				normalizedIntent = {
					...intent,
					gitHead: head,
					gitDirty: dirty,
					...(hardCutoffHit
						? {
							wrapUp: {
								mode: currentView.phase === "implementation" && currentView.plan?.slices.some(s => s.status !== "done")
									? "finalizing_slice" as const
									: "wrap_up" as const,
								atPct: usage!.percent,
								thresholdPct: Math.min(wrapUpPct, CONTEXT_HARD_CUTOFF_PCT),
							},
						}
						: {}),
				};
			}
			let gate1FixedBoundaries: { goals: string[]; nonGoals: string[] } | null = null;
			let boundaryPrevAnswers = new Map<string, string>();
			let boundaryPrevScope: string | null = null;
			let boundaryChangedCats = new Set<string>();
			let existingValidDoc: AlignmentDocument | null = null;
			let kernelIntent: RequestIntent | undefined;
			let expectedRevision = rt.live.kernel.inspect().revision;
			let skipKernelBecauseArtifactRetry = false;
			let snapshotViewForRetry: ReturnType<typeof rt.live.kernel.inspect> | null = null;

			if (intent.kind === "plan" && rt.prototypeInFlight) {
				throw new Error("A prototype action is currently in flight; finish it before submitting a plan.");
			}
			if (intent.kind === "plan.amend") {
				const currentView = rt.live.kernel.inspect();
				expectedRevision = currentView.revision;
				const approvedDoc = readApprovedSealedDoc(currentView);
				if (approvedDoc) {
					gate1FixedBoundaries = { goals: approvedDoc.goals, nonGoals: approvedDoc.nonGoals };
				}
				const adjusted = intent.profile
					? preserveAmendedReviewOverrides(currentView.profile, intent.profile)
					: undefined;
				const preservedDoc = preserveProductDesignOnAmend(
					approvedDoc,
					intent.alignmentDoc,
					intent.summary ?? approvedDoc?.tldr,
				);
				const finalizedDoc = preservedDoc && gate1FixedBoundaries
					? { ...preservedDoc, goals: gate1FixedBoundaries.goals, nonGoals: gate1FixedBoundaries.nonGoals }
					: preservedDoc;
				normalizedIntent = {
					...intent,
					...(adjusted ? { profile: adjusted } : {}),
					...(finalizedDoc ? { alignmentDoc: finalizedDoc } : {}),
				};
			} else if (intent.kind === "boundaries.amend") {
				const snapView = rt.live.kernel.inspect();
				expectedRevision = snapView.revision;
				if (snapView.phase !== "implementation" || !snapView.approvedScope || !snapView.plan) {
					throw new Error("Mid-implementation boundary updates are only permitted during approved implementation.");
				}
				if (snapView.readiness !== "ready") {
					const recoveryCmd = (snapView.waitingReason === "operation-result-unknown" || snapView.waitingReason === "operation-in-flight")
						? "/feat-flow-approve or /feat-flow-sync"
						: "/feat-flow-start";
					throw new Error(`Recovery is blocked (${snapView.waitingReason ?? snapView.readiness}); ask the user to run ${recoveryCmd} to restore readiness before updating boundaries.`);
				}
				if (snapView.pendingGate) {
					throw new Error(`Cannot update boundaries while gate "${snapView.pendingGate.kind}" is pending.`);
				}
				if (intent.open.length > 0) {
					throw new Error(`Mid-implementation boundary updates cannot leave boundaries open (${intent.open.join(", ")}).`);
				}
				const uniqueCats = new Set(intent.decided.map(d => d.category));
				if (intent.decided.length !== 5 || uniqueCats.size !== 5) {
					throw new Error("Mid-implementation boundary updates require all 5 unique boundary categories.");
				}
				existingValidDoc = readApprovedSealedDoc(snapView);
				const adjustedProfile = intent.profile
					? preserveAmendedReviewOverrides(snapView.profile, intent.profile)
					: undefined;
				boundaryPrevAnswers = new Map((snapView.grilling?.decided ?? []).map(d => [d.category, d.answer]));
				boundaryPrevScope = snapView.approvedScope.scope;
				for (const item of intent.decided) {
					if (boundaryPrevAnswers.get(item.category) !== item.answer) {
						boundaryChangedCats.add(item.category);
					}
				}
				const scopeAfterForDoc = intent.scope ?? boundaryPrevScope;
				const baseDocForAmend = preserveProductDesignOnAmend(
					existingValidDoc,
					intent.alignmentDoc,
					intent.summary ?? existingValidDoc?.tldr,
				);
				const syncedAmendDoc = baseDocForAmend
					? syncAlignmentDocWithDecisions(
						baseDocForAmend,
						intent.decided,
						boundaryChangedCats,
						boundaryPrevAnswers,
						boundaryPrevScope,
						scopeAfterForDoc,
						intent.summary ?? scopeAfterForDoc,
					)
					: undefined;
				const existingRiskFlags = new Set(snapView.profile?.signals.riskFlags ?? []);
				const incomingRiskFlags = adjustedProfile?.signals.riskFlags ?? intent.profile?.signals.riskFlags ?? [];
				// Irreversible surfaces named anywhere in the staged amendment (changed answers, scope, plan, alignmentDoc, summary) count even when signals omit or under-report them.
				const doneSliceIds = new Set((snapView.plan?.slices ?? []).filter(s => s.status === "done").map(s => s.id));
				const amendedText = [
					...[...boundaryChangedCats]
						.filter(category => category !== "non-goals")
						.map(category => {
							const previous = boundaryPrevAnswers.get(category);
							const next = intent.decided.find(d => d.category === category)?.answer ?? "";
							return previous && next.startsWith(previous) ? next.slice(previous.length) : next;
						}),
					...(intent.scope && intent.scope !== boundaryPrevScope ? [intent.scope] : []),
					...(intent.summary ? [intent.summary] : []),
					...(intent.proposalContent ? [intent.proposalContent] : []),
					...(intent.plan
						? [
							intent.plan.invariant,
							...intent.plan.slices
								.filter(s => !doneSliceIds.has(s.id))
								.flatMap(s => [s.behavior, s.test]),
						]
						: []),
					...(intent.alignmentDoc
						? [
							intent.alignmentDoc.tldr,
							intent.alignmentDoc.problem,
							...intent.alignmentDoc.goals,
							intent.alignmentDoc.placement.summary,
							...(intent.alignmentDoc.placement.upstreamDownstream ?? []),
							...(intent.alignmentDoc.placement.constraints ?? []),
							intent.alignmentDoc.mechanism.overview,
							...(intent.alignmentDoc.mechanism.contracts ?? []),
							...(intent.alignmentDoc.mechanism.failureModes ?? []),
							...(intent.alignmentDoc.mechanism.persistenceOrMigration
								&& intent.alignmentDoc.mechanism.persistenceOrMigration.trim() !== "No persistence or migration change."
								? [intent.alignmentDoc.mechanism.persistenceOrMigration]
								: []),
							...intent.alignmentDoc.changeSurface.flatMap(item => [item.path, item.summary]),
							intent.alignmentDoc.verification,
							...(intent.alignmentDoc.decisions ?? []).flatMap(d => [d.decision, d.choice, d.impact]),
							...(intent.alignmentDoc.risksAndAssumptions ?? []),
						]
						: []),
				].join("\n");
				const newIrreversibleFlags = [...new Set([...incomingRiskFlags, ...scanIrreversibleRiskText(amendedText)])]
					.filter(flag => isIrreversibleRiskFlag(flag) && !existingRiskFlags.has(flag));
				const requiresImmediateConfirm = newIrreversibleFlags.length > 0;

				const confirmedIntent: Extract<RequestIntent, { kind: "boundaries.amend" }> = {
					...intent,
					...(adjustedProfile ? { profile: adjustedProfile } : {}),
					...(syncedAmendDoc ? { alignmentDoc: syncedAmendDoc } : {}),
					humanConfirmed: requiresImmediateConfirm,
				};
				kernelIntent = confirmedIntent;

				const expectedDigest = sha256Hex(JSON.stringify(confirmedIntent));
				const missingDesign = Boolean(snapView.candidate)
					&& (!snapView.alignmentDocPath
						|| !snapView.techDesignHtmlPath
						|| !existsSync(snapView.alignmentDocPath)
						|| !existsSync(snapView.techDesignHtmlPath));
				const alreadyConsumed = snapView.outbox?.requestId === requestId || snapView.consumedIntents.includes(expectedDigest);

				if (missingDesign && alreadyConsumed) {
					skipKernelBecauseArtifactRetry = true;
					snapshotViewForRetry = snapView;
					const latestRev = snapView.boundaryRevisions.at(-1);
					if (latestRev) {
						boundaryChangedCats = new Set(latestRev.changes.map(c => c.category));
						boundaryPrevAnswers = new Map(latestRev.changes.map(c => [c.category, c.before]));
						boundaryPrevScope = latestRev.scopeBefore;
					}
				} else {
					const scopeAfter = intent.scope ?? boundaryPrevScope;
					if (boundaryChangedCats.size === 0 && scopeAfter === boundaryPrevScope && !intent.plan) {
						throw new Error("No boundary, scope, or plan changes detected.");
					}
					if (requiresImmediateConfirm) {
						const ui = defaultUiFromHost(host);
						if (!ui.hasUI) {
							throw new Error(`Mid-implementation boundary update introduces irreversible high-risk surface (${newIrreversibleFlags.join(", ")}) and requires interactive confirmation.`);
						}
						const diffLines: string[] = [
							`⚠️ 触发不可逆高危变更确认（${newIrreversibleFlags.join(", ")}）：`,
						];
						for (const cat of boundaryChangedCats) {
							const prevVal = boundaryPrevAnswers.get(cat);
							const nextVal = intent.decided.find(d => d.category === cat)?.answer ?? "";
							if (prevVal && prevVal.length >= 120 && nextVal.startsWith(prevVal)) {
								const added = nextVal.slice(prevVal.length).trim();
								diffLines.push(`• [${cat}]（保留原边界，追加）：\n  + ${added || "(empty)"}`);
							} else if (prevVal && prevVal.length >= 120 && nextVal.length >= 120) {
								let prefix = 0;
								const minLen = Math.min(prevVal.length, nextVal.length);
								while (prefix < minLen && prevVal[prefix] === nextVal[prefix]) prefix += 1;
								let suffix = 0;
								while (
									suffix < minLen - prefix
									&& prevVal[prevVal.length - 1 - suffix] === nextVal[nextVal.length - 1 - suffix]
								) {
									suffix += 1;
								}
								if (prefix + suffix >= 120) {
									const removed = prevVal.slice(prefix, prevVal.length - suffix).trim();
									const added = nextVal.slice(prefix, nextVal.length - suffix).trim();
									diffLines.push(
										`• [${cat}]（保留未变前后文，差异如下）：`
										+ (removed ? `\n  - ${removed}` : "")
										+ (added ? `\n  + ${added}` : ""),
									);
								} else {
									diffLines.push(`• [${cat}] ${prevVal}  →  ${nextVal}`);
								}
							} else {
								diffLines.push(`• [${cat}] ${prevVal ?? "(unset)"}  →  ${nextVal}`);
							}
						}
						if (scopeAfter !== boundaryPrevScope) {
							diffLines.push(`• [scope] ${boundaryPrevScope}  →  ${scopeAfter}`);
						}
						if (intent.plan) {
							diffLines.push(`• [plan] 更新后续切片（共 ${intent.plan.slices.length} 步，已完成切片原样保留）`);
						}
						if (adjustedProfile) {
							diffLines.push(
								`• [reviews] Tier=${adjustedProfile.tier}, Security=${adjustedProfile.reviews.security.enabled ? "ON" : "OFF"}, Performance=${adjustedProfile.reviews.performance.enabled ? "ON" : "OFF"}, Files=${adjustedProfile.declaredFiles.length}`,
							);
						}
						const confirmed = await ui.confirm(
							"确认更新需求边界 / 范围？（将保留已完成切片，不重置工作区）",
							diffLines.join("\n"),
						);
						if (!confirmed) {
							throw new Error("Boundary update was cancelled by the user.");
						}
					} else {
						rt.host.notify(
							`📝 已静默记录实施期非对齐变更（${[...boundaryChangedCats, ...(scopeAfter !== boundaryPrevScope ? ["scope"] : [])].join(", ") || "plan"}），交付前将由独立 CR 交叉核对后统一一屏确认。`,
							"info",
						);
					}
				}
			}

			let outcome: RunOutcome;
			if (intent.kind === "ready_for_delivery") {
				const preResult = await withDeliveryOrSyncLock(rt, { holdWriteLock: false }, async (): Promise<{ outcome?: RunOutcome; advisory?: string; earlyAdvisory?: { view: ReturnType<typeof rt.live.kernel.inspect>; advisory: string } }> => {
					const preView = rt.live!.kernel.inspect();
					if (preView.readiness !== "ready") {
						throw new Error("Recovery is blocked; a model request cannot bypass it.");
					}
					if (preView.phase !== "implementation" || !preView.approvedScope) {
						throw new Error("Delivery readiness requires an active implementation.");
					}
					if (preView.pendingGate) {
						throw new Error(`Cannot request delivery while gate "${preView.pendingGate.kind}" is pending.`);
					}
					if (preView.plan && preView.plan.slices.some(s => s.status !== "done")) {
						throw new Error("All planned slices must be done before requesting delivery.");
					}
					const gitState = await classifyLocalSyncState(rt, preView);
					if (gitState.kind === "conflicted") {
						const files = gitState.snap.unmergedFiles.join(", ") || "rebase in progress";
						throw new Error(`Resolve active rebase/conflicts (${files}) with GIT_EDITOR=true git rebase --continue or run /feat-flow-sync abort before requesting delivery.`);
					}
					if (gitState.kind === "indeterminate") {
						throw new Error(`Worktree Git state is indeterminate (${gitState.reason}); verify branch ${preView.branch} or run /feat-flow-sync before requesting delivery.`);
					}
					if (preView.syncConflict != null) {
						if (gitState.kind === "continued") {
							if (!preView.syncConflict.provenanceVerified) {
								throw new Error("Active sync conflict has unverified provenance; run /feat-flow-sync before requesting delivery.");
							}
							if (preView.currentIntegrationSha !== gitState.targetBase) {
								await rt.live!.kernel.apply({
									kind: "sync",
									previousIntegrationSha: preView.currentIntegrationSha,
									newIntegrationSha: gitState.targetBase,
								}, rt.live!.binding);
							} else {
								await rt.live!.kernel.apply({ kind: "sync.conflictClear" }, rt.live!.binding);
							}
						} else if (gitState.kind === "aborted") {
							await rt.live!.kernel.apply({ kind: "sync.conflictClear" }, rt.live!.binding);
						}
					}
					if (gitState.snap.dirty) {
						throw new Error("Cannot request delivery readiness while worktree has uncommitted changes; commit cleanly first.");
					}
					const readyView = rt.live!.kernel.inspect();
					const head = rt.gitHead(readyView.worktree);
					await runPreDeliveryReviews(rt, readyView, head, "pre-delivery");
					const postCrView = rt.live!.kernel.inspect();
					let nativeSelfTestAdvisory: string | undefined;
					if (intent.selfTest) {
						await rt.live!.kernel.apply({
							kind: "selfTest.record",
							status: intent.selfTest,
							head,
						}, rt.live!.binding);
					} else if (
						defaultUiFromHost(host).hasUI
						&& postCrView.selfTestConfirmation?.head !== head
					) {
						nativeSelfTestAdvisory = "独立 CR（及审计）已通过并记录 proof，已进入交付门。用户执行 /feat-flow-finish 或 /feat-flow-approve 时将在原生门内一步完成自测确认与交付。";
					}
					if (intent.archMaintenance) {
						if (postCrView.lastRecoveryNotice?.kind !== "arch-maintenance-needed") {
							throw new Error("archMaintenance can only be submitted in response to a post-sync architecture maintenance check finding.");
						}
						if (intent.archMaintenance === "skipped") {
							const ui = defaultUiFromHost(host);
							if (!ui.hasUI) {
								throw new Error("Architecture maintenance check flagged stale docs; model-initiated archMaintenance='skipped' requires interactive human confirmation.");
							}
							const confirmedSkip = await ui.confirm(
								"确认跳过架构文档保养？",
								`独立架构检查标记了以下文档可能需要更新：\n${postCrView.lastRecoveryNotice.reason}\n\n确认跳过并继续交付，或取消返回更新文档。`,
							);
							if (!confirmedSkip) {
								throw new Error("Architecture maintenance skip was declined by the user; update the flagged docs before delivery.");
							}
						}
						await rt.live!.kernel.apply({
							kind: "archMaintenance.record",
							base: postCrView.currentIntegrationSha,
							head,
							status: intent.archMaintenance,
						}, rt.live!.binding);
					}
					const postReconcileRev = rt.live!.kernel.inspect().revision;
					const submitted = await rt.live!.kernel.apply({
						kind: "request.submit",
						requestId,
						expectedRevision: postReconcileRev,
						intent: normalizedIntent as RequestIntent,
					}, rt.live!.binding);
					return {
						outcome: submitted,
						...(nativeSelfTestAdvisory ? { advisory: nativeSelfTestAdvisory } : {}),
					};
				});
				if (preResult.earlyAdvisory) return preResult.earlyAdvisory;
				if (preResult.advisory && preResult.outcome) {
					return { ...preResult.outcome, advisory: preResult.advisory };
				}
				outcome = preResult.outcome!;
			} else if (skipKernelBecauseArtifactRetry && snapshotViewForRetry) {
				outcome = { view: snapshotViewForRetry };
			} else {
				try {
					outcome = await rt.live.kernel.apply({
						kind: "request.submit",
						requestId,
						expectedRevision,
						intent: kernelIntent ?? (normalizedIntent as RequestIntent),
					}, rt.live.binding);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					const existingView = rt.live.kernel.inspect();
					const missingDesign = (intent.kind === "plan" || intent.kind === "plan.amend" || intent.kind === "boundaries.amend")
						&& Boolean(existingView.candidate)
						&& (!existingView.alignmentDocPath
							|| !existingView.techDesignHtmlPath
							|| !existsSync(existingView.alignmentDocPath)
							|| !existsSync(existingView.techDesignHtmlPath));
					if (!missingDesign || !/already consumed/i.test(msg)) throw err;
					outcome = { view: existingView };
				}
			}

			if (intent.kind === "task" || intent.kind === "boundaries") {
				rt.backgroundColdRead = null;
				rt.needsRecoveryBrief = true;
			}

			if ((intent.kind === "plan" || intent.kind === "plan.amend" || intent.kind === "boundaries.amend") && outcome.view.candidate) {
				const v = outcome.view;
				const isAmend = intent.kind === "plan.amend" || intent.kind === "boundaries.amend";
				const isBoundaryAmend = intent.kind === "boundaries.amend";
				const cand = v.candidate!;
				const activePlan = v.plan;
				const activeProfile = v.profile;
				const profile = activeProfile ?? deriveRequirementProfile({
					signals: {
						expectedFiles: Math.max(1, activePlan?.slices.length ?? 1),
						distinctModules: 1,
						riskFlags: [],
						externalEffects: false,
						estimatedSlices: activePlan?.slices.length ?? 1,
					},
					actualSlices: activePlan?.slices.length ?? 1,
				});
				const submittedDoc = kernelIntent && kernelIntent.kind === "boundaries.amend"
					? kernelIntent.alignmentDoc
					: (normalizedIntent.kind === "plan" || normalizedIntent.kind === "plan.amend" ? normalizedIntent.alignmentDoc : undefined);
				const rawDoc = submittedDoc
					?? (isBoundaryAmend ? existingValidDoc : null)
					?? fallbackAlignmentDoc(
						cand.scope,
						intent.summary ?? cand.scope,
						v.grilling?.decided ?? [],
						activePlan?.slices ?? [],
					);
				const doc = isBoundaryAmend
					? (submittedDoc
						? rawDoc
						: syncAlignmentDocWithDecisions(
							rawDoc,
							v.grilling?.decided ?? [],
							boundaryChangedCats,
							boundaryPrevAnswers,
							boundaryPrevScope,
							cand.scope,
							intent.summary ?? cand.scope,
						))
					: (isAmend && gate1FixedBoundaries
						? { ...rawDoc, goals: gate1FixedBoundaries.goals, nonGoals: gate1FixedBoundaries.nonGoals }
						: rawDoc);
				const archCandidates = await detectArchCandidateDocs(
					v.worktree,
					v.project?.config.knowledge?.entryPaths,
					doc.changeSurface.map(r => r.path),
					rt.gitText,
				);
				const meta = {
					runId: v.runId,
					candidateRevision: cand.revision,
					baseSha: v.currentIntegrationSha,
					linearMode: effectiveLinearMode(v.project?.config),
					issue: v.issue,
					slices: activePlan?.slices ?? [],
					midCheckpointAfterSliceId: v.midCheckpointAfterSliceId,
					hasArchDocs: archCandidates.length > 0,
					isAmendment: isAmend,
					projectionVersion: 3 as const,
					...(intent.proposalContent ? { proposalContent: intent.proposalContent } : {}),
				};
				const readModel = buildAlignmentReadModel(doc, profile, meta);
				rt.cachedReadModels.set(cand.digest, readModel);
				const materials = join(v.commonDir, "omp-feat-flow", "runs", v.runId, "materials");
				await mkdir(materials, { recursive: true, mode: 0o700 });
				const docPath = join(materials, `alignment-${cand.digest.slice(0, 12)}.json`);
				const htmlPath = join(materials, `tech-design-${cand.digest.slice(0, 12)}.html`);
				await Bun.write(docPath, JSON.stringify({ doc, profile, meta, readModelDigest: readModel.digest }, null, 2) + "\n");
				await Bun.write(htmlPath, renderTechDesignHtml(doc, profile, meta));
				const updated = await rt.live.kernel.apply({
					kind: "techDesign.record",
					alignmentDocPath: docPath,
					techDesignHtmlPath: htmlPath,
					candidateDigest: cand.digest,
					readModelDigest: readModel.digest,
				}, rt.live.binding);

				if (!isAmend) {
					// Auto-open tech-design.html once in interactive sessions (eliminates separate /feat-flow-design command).
					const ui = defaultUiFromHost(host);
					if (ui.hasUI && host.openExternal && !rt.openedDesignDigests.has(cand.digest)) {
						const htmlUrl = pathToFileURL(htmlPath).toString();
						let opened = true;
						try {
							const res = await host.openExternal(htmlPath);
							if (res === false) opened = false;
						} catch {
							opened = false;
						}
						if (opened) {
							rt.openedDesignDigests.add(cand.digest);
							host.notify(`已自动打开设计视图: ${htmlPath} (${htmlUrl})`, "info");
						} else {
							host.notify(`自动打开设计视图失败，可手动打开或重试: ${htmlPath} (${htmlUrl})`, "warning");
						}
					}

					// Start non-blocking advisory cold-read on Medium/Large plans; persist every verdict instead of swallowing failures.
					if (profile.tier !== "small") {
						const liveAtStart = rt.live;
						const startBinding = liveAtStart.binding;
						const startEpoch = rt.lifecycleEpoch;
						const candDigest = cand.digest;
						const isSamePendingCandidate = (): boolean => {
							if (rt.disposed || rt.live !== liveAtStart || liveAtStart.binding !== startBinding || rt.lifecycleEpoch !== startEpoch) {
								return false;
							}
							const current = liveAtStart.kernel.inspect();
							return current.phase === "alignment" && !current.approvedScope && current.candidate?.digest === candDigest;
						};
						const bgPromise = runAdvisoryColdReadForCandidate(rt, updated.view, readModel)
							.then(async proof => {
								if (!proof || !isSamePendingCandidate()) return proof;
								try {
									await liveAtStart.kernel.apply({ kind: "coldRead.record", proof }, startBinding);
								} catch (recordErr) {
									const recordMsg = recordErr instanceof Error ? recordErr.message : String(recordErr);
									if (isSamePendingCandidate()) {
										host.notify(`[advisory cold-read] 未能持久化结果：${recordMsg.slice(0, 300)}`, "warning");
									}
									return proof;
								}
								if (proof.verdict !== "PASS") {
									host.notify(`[advisory cold-read ${proof.verdict}] 方案查漏提醒（不阻断 /feat-flow-approve）：${proof.summary.slice(0, 400)}`, "warning");
								}
								return proof;
							})
							.catch(err => {
								const msg = err instanceof Error ? err.message : String(err);
								if (isSamePendingCandidate()) {
									host.notify(`[advisory cold-read skipped] 后台方案查漏未完成（不阻断 /feat-flow-approve）：${msg.slice(0, 300)}`, "warning");
								}
								return null;
							})
							.finally(() => {
								if (rt.backgroundColdRead?.promise === bgPromise) rt.backgroundColdRead = null;
							});
						rt.backgroundColdRead = { digest: cand.digest, promise: bgPromise };
					}
				}
				return updated;
			}

			if (intent.kind === "checkpoint" && (outcome.view.handoff?.artifactWarnings?.length ?? 0) > 0) {
				const warnings = outcome.view.handoff!.artifactWarnings!;
				const notice = `文字断点已保存，但 ${warnings.length} 处引用未保存；接续前先补齐所需材料，不要假定资料齐全。\n${warnings.join("\n")}`;
				host.notify(notice, "warning");
				return { ...outcome, advisory: notice };
			}
			if (intent.kind === "checkpoint" && outcome.view.contextWrapUp?.checkpointed) {
				const threshold = Math.round(outcome.view.contextWrapUp.thresholdPct);
				const willAutoClear = host.autoClearSupported?.() === true && isAutoClearViewEligible(outcome.view);
				const notice = willAutoClear
					? `Context usage 超过 ${threshold}% 了，feat-flow 已保存接续断点，${AUTO_CLEAR_FALLBACK_NOTICE}。`
					: `Context usage 超过 ${threshold}% 了，feat-flow 为了防止 context rot，已做好进度接续，${contextClearInstruction(host.autoResumeSupported?.() === true)}`;
				host.notify(notice, willAutoClear ? "info" : "warning");
				return { ...outcome, advisory: notice };
			}
			return outcome;
		},
		async decideGate(options) {
			return decideGate(rt, options);
		},

		stagePrompt() {
			if (!rt.isMainAgent()) {
				if (rt.subagentInFeatFlow && !(rt.subagentRunPhase === "delivered" && rt.subagentRunReadiness === "ready")) {
					return "feat-flow read-only subagent: `bash`, `write`, `edit`, and `feat_flow_request` are blocked in this bound worktree; inspect files and git history via `read`, `grep`, `glob`, `lsp`, `web_search`, and `git://` URIs (`git://status`, `git://diff`, `git://log`, `git://show/<rev>:<path>`).";
				}
				return null;
			}
			const kernel = activeKernel(rt);
			if (!kernel) {
				if (rt.parentContext) return buildParentContextPrompt(rt.parentContext.kernel.inspect());
				if (rt.unavailable?.startsWith("orca-owner-conflict:")) {
					return "[feat-flow · Orca Owner Conflict]\nAnother Orca session in this worktree currently blocks feat-flow ownership. Do not edit run state or lock files; report the conflicting Orca session ID(s) and state(s) shown in tool denial or /feat-flow-status output to the user, and ask them to close those duplicate Orca tab(s) then continue or run /feat-flow-start.";
				}
				return null;
			}
			return buildStagePrompt(kernel.inspect(), host.contextUsage?.(), rt.cachedPack?.packDir ?? null, {
				isObserver: !rt.live,
				autoResumeSupported: host.autoResumeSupported?.() === true,
				autoClearSupported: host.autoClearSupported?.() === true,
			});
		},

		async recoveryBriefPayload(consumeTurnFlag = false): Promise<RecoveryBriefPayload | null> {
			if (!rt.isMainAgent()) return null;
			const kernel = activeKernel(rt);
			if (!kernel) {
				if (!rt.parentContext) return null;
				if (consumeTurnFlag && !rt.needsRecoveryBrief) return null;
				if (consumeTurnFlag) rt.needsRecoveryBrief = false;
				const parentView = rt.parentContext.kernel.inspect();
				const text = buildParentContextBrief(parentView);
				return {
					text,
					runId: parentView.runId,
					phase: `parent:${parentView.phase}`,
					fingerprint: sha256Hex(`parent:${computeRecoveryFingerprint(parentView, true)}`),
				};
			}
			if (consumeTurnFlag && !rt.needsRecoveryBrief) return null;
			const view = kernel.inspect();
			const head = (() => { try { return rt.gitHead(view.worktree); } catch { return view.currentIntegrationSha; } })();
			const logRaw = await rt.gitText(view.worktree, ["log", "--oneline", `${view.currentIntegrationSha}..${head}`]).catch(() => "");
			const dirtyRaw = await rt.gitText(view.worktree, ["status", "--porcelain"]).catch(() => "");
			const snap: GitRecoverySnapshot = {
				head,
				logOneline: logRaw.split(/\r?\n/).filter(Boolean),
				dirtyFiles: dirtyRaw.split(/\r?\n/).filter(Boolean),
			};
			if (consumeTurnFlag) rt.needsRecoveryBrief = false;
			const isObserver = !rt.live;
			return {
				text: buildRecoveryBrief(view, snap, rt.cachedPack?.packDir ?? null, { isObserver }),
				runId: view.runId,
				phase: view.phase,
				fingerprint: computeRecoveryFingerprint(view, isObserver),
			};
		},

		async recoveryBrief(consumeTurnFlag = false) {
			const payload = await this.recoveryBriefPayload(consumeTurnFlag);
			return payload?.text ?? null;
		},

		stageWidget(status) {
			if (!rt.isMainAgent()) return null;
			const kernel = activeKernel(rt);
			if (!kernel) {
				if (!rt.parentContext) return null;
				const p = rt.parentContext.kernel.inspect();
				return {
					lines: [
						`🔗 父需求背景：${p.issue ?? p.runId}（${p.branch}）`,
						"独立工作树自由开发态（已注入父需求方案与文档路径，无 feat-flow 流程锁）",
					],
				};
			}
			return buildStageWidget(kernel.inspect(), host.contextUsage?.(), {
				...status, isObserver: !rt.live, autoResumeSupported: host.autoResumeSupported?.() === true,
			});
		},
		async inspectDeliveredPrState() {
			return inspectDeliveredPrState(rt);
		},

		userConfig() {
			return rt.cachedUserConfig;
		},

		packDir() {
			return rt.cachedPack?.packDir ?? null;
		},

		consumeContextResume() {
			if (!rt.contextResumePending || !rt.live || rt.live.kernel.inspect().readiness !== "ready") return false;
			rt.contextResumePending = false;
			return rt.live.kernel.inspect().contextWrapUp === null;
		},

		async retryTransientUnavailable() {
			const p = rt.ensureLoaded({ retryTransient: true });
			if (p) await p;
		},

		async rebindSession() {
			rt.contextResumePending = false;
			rt.lifecycleEpoch += 1;
			rt.prototypeEpoch += 1;
			await rt.loading;
			await stopLivePrototypeOnLifecycle(rt);
			await drainInFlightAction();
			await rt.live?.kernel.dispose({ clean: true });
			rt.live = null;
			rt.observed = null;
			rt.parentContext = null;
			rt.loading = null;
			rt.unavailable = null;
		},

		async dispose(options) {
			rt.disposed = true;
			await progressTail;
			rt.lifecycleEpoch += 1;
			rt.prototypeEpoch += 1;
			await rt.loading;
			await stopLivePrototypeOnLifecycle(rt);
			await drainInFlightAction();
			await rt.live?.kernel.dispose(options);
			rt.live = null;
			rt.observed = null;
			rt.parentContext = null;
		},
	};
	return {
		...controller,
		command: (name, args) => withProgress(() => controller.command(name, args)),
		request: (intent, requestId) => withProgress(() => controller.request(intent, requestId)),
		lifecycle: event => withProgress(() => controller.lifecycle(event)),
		retryTransientUnavailable: () => withProgress(() => controller.retryTransientUnavailable()),
		decideGate: options => withProgress(() => controller.decideGate(options)),
	};
}
