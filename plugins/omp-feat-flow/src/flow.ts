import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { admitToolCall, reconcileAsyncWriteJobs, recordToolOutcome as recordOutcome, verifySliceDone } from "./admission";
import { sha256Hex } from "./config";
import { abortSync, classifyLocalSyncState, detectArchCandidateDocs, executeFinish, executeFinishClose, executeFinishReopen, inspectDeliveredPrState, runPreDeliveryReviews, syncRun } from "./delivery-saga";
import { deliveryBlockers } from "./evidence";
import {
	activeKernel,
	createFlowRuntime,
	defaultUiFromHost,
	effectOf,
	effectiveLinearMode,
	FeatFlowRecoveryError,
	flowCommandDescription,
	READ_ONLY_SUBAGENTS,
	recoveryReceipt,
	withDeliveryOrSyncLock,
	type FlowCommand,
	type FlowController,
	type RecoveryWakeKind,
	type ModelStatus,
	type NativeHost,
	type NativeLifecycleEvent,
	type NativeToolAttempt,
	type OnboardingHostPort,
	type RecoveryProjection,
	type ToolEffect,
} from "./flow-context";
import { decideGate, executeApprove, runColdReadForCandidate } from "./gates";
import { verifyBundledMethods } from "./methods";
import { alignmentDocumentSchema, deriveRequirementProfile, preserveAmendedReviewOverrides, type AlignmentDocument } from "./profile";
import { openRun, RunBusyError, type RequestIntent, type RunKernel, type RunOutcome } from "./run";
import { executeStart } from "./start";
import { buildParentContextBrief, buildParentContextPrompt, buildRecoveryBrief, buildStagePrompt, buildStageWidget, type GitRecoverySnapshot } from "./steering";
import { buildAlignmentReadModel, renderTechDesignHtml } from "./tech-design";
import { inspectUpdate } from "./update";
export {
	effectOf,
	FeatFlowRecoveryError,
	flowCommandDescription,
	READ_ONLY_SUBAGENTS,
	recoveryReceipt,
	type FlowCommand,
	type RecoveryWakeKind,
	type FlowController,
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

export function createFlow(host: NativeHost): FlowController {
	const rt = createFlowRuntime(host);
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
		const startEpoch = rt.lifecycleEpoch;
		let releaseGate!: () => void;
		const gatePromise = new Promise<void>(resolve => { releaseGate = resolve; });
		rt.deliveryOrSyncInFlight = gatePromise;
		let installedActionKernel: RunKernel | null = null;
		let promotedOwner = false;
		try {
			if (obsView.ownerStatus === "unclaimed") {
				let promoted: RunKernel | null = null;
				try {
					promoted = await openRun({
						repo: obs.repo, runId: obs.runId, buildId: host.buildId, mode: "owner", binding: obs.binding,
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
					rt.live = { kernel: promoted, binding: obs.binding, runId: obs.runId };
					rt.observed = null;
					rt.unavailable = null;
					return await withDeliveryOrSyncLock(rt, { holdWriteLock: true, skipInFlightGuard: true }, fn);
				}
			}
			const actionKernel = await openRun({
				repo: obs.repo, runId: obs.runId, buildId: host.buildId, mode: "delivered-action", binding: obs.binding,
			});
			if (rt.disposed || rt.lifecycleEpoch !== startEpoch) {
				await actionKernel.dispose();
				throw new Error("Session switched or closed while opening delivered action.");
			}
			installedActionKernel = actionKernel;
			rt.live = { kernel: actionKernel, binding: obs.binding, runId: obs.runId };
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

	return {
		async lifecycle(event) {
			if (!rt.isMainAgent()) {
				rt.unavailable = "subagent-context";
				await rt.checkSubagentWorkspace();
				return;
			}
			if (event.type === "session_start") {
				await rt.ensureLoaded();
			} else if (event.type === "session_clear") {
				if (!rt.live || rt.observed) return;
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
					rt.activeWriteToolsInFlight.clear();
					rt.activeAsyncWriteJobs.clear();
					rt.needsRecoveryBrief = true;
					host.notify(`${rt.live.runId}: 上下文已清空，运行断点已就绪。`);
				}
			} else if (event.type === "session_compact") {
				if (rt.live) rt.needsRecoveryBrief = true;
			} else if (event.type === "session_switch") {
				rt.lifecycleEpoch += 1;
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
			const effectiveThreshold = usage.percent >= 75 ? Math.min(wrapUpPct, 75) : wrapUpPct;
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
			const hardHit = usage.percent >= 75;
			return {
				latched: true,
				mode,
				advisory: hardHit
					? `Context reached ${Math.round(usage.percent)}% (>=75% hard cutoff): repo writes and bash are paused to prevent context rot. Immediately call feat_flow_request({ checkpoint }) with your current state (even if the worktree is dirty) and tell the user: Context usage 超过 ${Math.round(effectiveThreshold)}% 了，feat-flow 为了防止 context rot，已做好进度接续，请 /clear 后自动接续和执行`
					: mode === "finalizing_slice"
						? `Context reached ${Math.round(usage.percent)}% (>=${Math.round(effectiveThreshold)}%, FINALIZING_SLICE): prepare handoff cleanly. Finish any remaining wrap-up/tests/commit for the active step (writes remain allowed below 75% until checkpoint is saved), then call feat_flow_request({ checkpoint }) and tell the user: Context usage 超过 ${Math.round(effectiveThreshold)}% 了，feat-flow 为了防止 context rot，已做好进度接续，请 /clear 后自动接续和执行`
						: `Context reached ${Math.round(usage.percent)}% (>=${Math.round(effectiveThreshold)}%, WRAP_UP): prepare handoff cleanly. Finish any wrap-up needed, then call feat_flow_request({ checkpoint }) and tell the user: Context usage 超过 ${Math.round(effectiveThreshold)}% 了，feat-flow 为了防止 context rot，已做好进度接续，请 /clear 后自动接续和执行`,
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

			await rt.ensureLoaded();
			const view = this.context();
			const kernel = activeKernel(rt);
			if (view.located && kernel) {
				const run = kernel.inspect();
				const head = (() => { try { return rt.gitHead(run.worktree); } catch { return run.currentIntegrationSha; } })();
				const stale = deliveryBlockers(run.proofs, {
					worktree: run.worktree, base: run.currentIntegrationSha, head,
					candidateDigest: run.approvedScope?.digest ?? "", configDigest: run.scopePolicyDigest, inputRevision: run.inputRevision,
				});
				const installed = await host.installedRelease();
				const build = inspectUpdate({ loadedBuildId: host.buildId, installed, unresolvedEffects: 0 });
				host.notify(`baseline ${run.currentIntegrationSha.slice(0, 12)} (start ${run.startSha.slice(0, 12)}), head ${head.slice(0, 12)}, `
					+ `issue ${run.issue ?? "unbound"}, proofs ${run.proofs.length}${stale.length ? ` (${stale.length} stale)` : ""}, build ${build.relation}`);
				host.notify(`next: ${run.knowledgeCandidate ? `approve knowledge diff for ${run.knowledgeCandidate.path}`
					: !run.approvedScope ? "align & approve plan" : run.phase === "delivered" ? "delivered (unlocked; run /feat-flow-finish after follow-up commits to push/open PR)" : "implement slices, then finish"}`);
			}
			host.notify(view.located
				? `run ${view.runId} r${view.revision} ${view.phase} ${view.readiness}${view.waitingReason ? ` (${view.waitingReason})` : ""}, owner ${view.ownerStatus}, approved ${view.approvedScopeDigest ? "yes" : "no"}`
				: `no run: ${view.reason}`);
		},

		async request(intent, requestId): Promise<RunOutcome & { advisory?: string | null }> {
			if (!rt.isMainAgent()) throw new Error("Subagents cannot submit feat_flow_request.");
			await rt.ensureLoaded();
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
					throw new Error("当前会话为只读观察者（run 由另一会话持有），不能修改方案或切片状态。");
				}
				throw new Error(`No run is available: ${rt.unavailable ?? "run-loading"}.`);
			}
			if (rt.wrapUpPersist) {
				try { await rt.wrapUpPersist; } finally { rt.wrapUpPersist = null; }
			}

			let normalizedIntent = intent;
			if (intent.kind === "slice.update" && intent.status === "done") {
				const resolvedSha = await verifySliceDone(rt, intent);
				normalizedIntent = { ...intent, commitSha: resolvedSha };
			}
			if (intent.kind === "checkpoint") {
				const currentView = rt.live.kernel.inspect();
				const dirty = (await rt.gitText(currentView.worktree, ["status", "--porcelain=v1", "-uall"]).catch(() => "")).trim().length > 0;
				const head = (() => { try { return rt.gitHead(currentView.worktree); } catch { return null; } })();
				const usage = host.contextUsage?.();
				const hasValidUsage = Boolean(usage && usage.contextWindow > 0 && Number.isFinite(usage.percent));
				const wrapUpPct = currentView.project?.config.context?.wrapUpPct ?? 55;
				const hardCutoffHit = !currentView.contextWrapUp && hasValidUsage && usage!.percent >= 75;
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
								thresholdPct: Math.min(wrapUpPct, 75),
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

			if (intent.kind === "plan.amend") {
				const currentView = rt.live.kernel.inspect();
				expectedRevision = currentView.revision;
				if (intent.profile) {
					const adjusted = preserveAmendedReviewOverrides(currentView.profile, intent.profile);
					normalizedIntent = { ...intent, profile: adjusted };
				}
				if (currentView.alignmentDocPath && existsSync(currentView.alignmentDocPath)) {
					try {
						const parsed = JSON.parse(readFileSync(currentView.alignmentDocPath, "utf8")) as { doc?: unknown };
						const checked = alignmentDocumentSchema.safeParse(parsed.doc);
						if (checked.success) {
							gate1FixedBoundaries = { goals: checked.data.goals, nonGoals: checked.data.nonGoals };
						}
					} catch { /* fallback to grilling boundaries in delivery review */ }
				}
			} else if (intent.kind === "boundaries.amend") {
				const snapView = rt.live.kernel.inspect();
				expectedRevision = snapView.revision;
				if (snapView.phase !== "implementation" || !snapView.approvedScope || !snapView.plan) {
					throw new Error("Mid-implementation boundary updates are only permitted during approved implementation.");
				}
				if (snapView.readiness !== "ready") {
					throw new Error(`Recovery is blocked (${snapView.waitingReason ?? snapView.readiness}); restore readiness before updating boundaries.`);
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
				if (snapView.alignmentDocPath && existsSync(snapView.alignmentDocPath)) {
					try {
						const parsed = JSON.parse(readFileSync(snapView.alignmentDocPath, "utf8")) as { doc?: unknown };
						const checked = alignmentDocumentSchema.safeParse(parsed.doc);
						if (checked.success) existingValidDoc = checked.data;
					} catch { /* fall back cleanly */ }
				}
				const adjustedProfile = intent.profile
					? preserveAmendedReviewOverrides(snapView.profile, intent.profile)
					: undefined;
				const confirmedIntent: Extract<RequestIntent, { kind: "boundaries.amend" }> = {
					...intent,
					...(adjustedProfile ? { profile: adjustedProfile } : {}),
					humanConfirmed: true,
				};
				kernelIntent = confirmedIntent;
				boundaryPrevAnswers = new Map((snapView.grilling?.decided ?? []).map(d => [d.category, d.answer]));
				boundaryPrevScope = snapView.approvedScope.scope;
				for (const item of intent.decided) {
					if (boundaryPrevAnswers.get(item.category) !== item.answer) {
						boundaryChangedCats.add(item.category);
					}
				}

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
					const ui = defaultUiFromHost(host);
					if (!ui.hasUI) {
						throw new Error("Mid-implementation boundary updates require interactive confirmation.");
					}
					const scopeAfter = intent.scope ?? boundaryPrevScope;
					if (boundaryChangedCats.size === 0 && scopeAfter === boundaryPrevScope && !intent.plan) {
						throw new Error("No boundary, scope, or plan changes detected.");
					}
					const diffLines: string[] = [];
					for (const cat of boundaryChangedCats) {
						const nextVal = intent.decided.find(d => d.category === cat)?.answer ?? "";
						diffLines.push(`• [${cat}] ${boundaryPrevAnswers.get(cat) ?? "(unset)"}  →  ${nextVal}`);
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
				}
			}

			let outcome: RunOutcome;
			if (intent.kind === "ready_for_delivery") {
				const preResult = await withDeliveryOrSyncLock(rt, { holdWriteLock: false }, async (): Promise<{ outcome?: RunOutcome; earlyAdvisory?: { view: ReturnType<typeof rt.live.kernel.inspect>; advisory: string } }> => {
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
						return {
							earlyAdvisory: {
								view: postCrView,
								advisory: "独立 CR（及审计）已通过并记录 proof。请立即使用 `ask` 工具询问开发者是否已完成自测（选项：「自测通过」「忽略自测，准备交付」「还要继续修改」）；得到确认后再带 `readyForDelivery: { selfTest: \"passed\" | \"skipped\" }` 重新提交（若开发者选择继续修改，直接修改即可）。",
							},
						};
					}
					if (intent.archMaintenance) {
						await rt.live!.kernel.apply({
							kind: "archMaintenance.record",
							base: postCrView.currentIntegrationSha,
							head,
							status: intent.archMaintenance,
						}, rt.live!.binding);
					}
					const postReconcileRev = rt.live!.kernel.inspect().revision;
					return {
						outcome: await rt.live!.kernel.apply({
							kind: "request.submit",
							requestId,
							expectedRevision: postReconcileRev,
							intent: normalizedIntent as RequestIntent,
						}, rt.live!.binding),
					};
				});
				if (preResult.earlyAdvisory) return preResult.earlyAdvisory;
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
				const rawDoc = intent.alignmentDoc
					?? (isBoundaryAmend ? existingValidDoc : null)
					?? fallbackAlignmentDoc(
						cand.scope,
						intent.summary ?? cand.scope,
						v.grilling?.decided ?? [],
						activePlan?.slices ?? [],
					);
				const doc = isBoundaryAmend
					? syncAlignmentDocWithDecisions(
						rawDoc,
						v.grilling?.decided ?? [],
						boundaryChangedCats,
						boundaryPrevAnswers,
						boundaryPrevScope,
						cand.scope,
						intent.summary ?? cand.scope,
					)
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
					projectionVersion: 2 as const,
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
						rt.openedDesignDigests.add(cand.digest);
						const opened = await host.openExternal(htmlPath).catch(() => false);
						host.notify(opened ? `已自动打开设计视图: ${htmlPath}` : `设计视图已生成: ${htmlPath}`);
					}

					// Start background cold-read strictly on Medium/Large plans (Small tier uses instant host check).
					if (profile.tier !== "small") {
						const bgPromise = runColdReadForCandidate(rt, updated.view, readModel);
						bgPromise.catch(() => {
							if (rt.backgroundColdRead?.promise === bgPromise) rt.backgroundColdRead = null;
						});
						rt.backgroundColdRead = { digest: cand.digest, promise: bgPromise };
					}
				}
				return updated;
			}

			if (intent.kind === "checkpoint" && outcome.view.contextWrapUp?.checkpointed) {
				const threshold = Math.round(outcome.view.contextWrapUp.thresholdPct);
				const notice = `Context usage 超过 ${threshold}% 了，feat-flow 为了防止 context rot，已做好进度接续，请 /clear 后自动接续和执行`;
				host.notify(notice, "warning");
				return { ...outcome, advisory: notice };
			}
			return outcome;
		},
		async decideGate(options) {
			return decideGate(rt, options);
		},

		stagePrompt() {
			if (!rt.isMainAgent()) return null;
			const kernel = activeKernel(rt);
			if (!kernel) {
				return rt.parentContext ? buildParentContextPrompt(rt.parentContext.kernel.inspect()) : null;
			}
			return buildStagePrompt(kernel.inspect(), host.contextUsage?.(), rt.cachedPack?.packDir ?? null, { isObserver: !rt.live });
		},

		async recoveryBrief(consumeTurnFlag = false) {
			if (!rt.isMainAgent()) return null;
			const kernel = activeKernel(rt);
			if (!kernel) {
				if (!rt.parentContext) return null;
				if (consumeTurnFlag && !rt.needsRecoveryBrief) return null;
				if (consumeTurnFlag) rt.needsRecoveryBrief = false;
				return buildParentContextBrief(rt.parentContext.kernel.inspect());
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
			return buildRecoveryBrief(view, snap, rt.cachedPack?.packDir ?? null, { isObserver: !rt.live });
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
			return buildStageWidget(kernel.inspect(), host.contextUsage?.(), { ...status, isObserver: !rt.live });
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

		async rebindSession() {
			rt.lifecycleEpoch += 1;
			await rt.loading;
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
			rt.lifecycleEpoch += 1;
			await rt.loading;
			await drainInFlightAction();
			await rt.live?.kernel.dispose(options);
			rt.live = null;
			rt.observed = null;
			rt.parentContext = null;
		},
	};
}
