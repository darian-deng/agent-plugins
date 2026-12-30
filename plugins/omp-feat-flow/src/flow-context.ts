import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { stat as statPath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { isFileLockHeld, tryAcquireFileLock, type FileLockHandle } from "@oh-my-pi/pi-utils/file-lock";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ContextUsage, ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import {
	readProject,
	readUserConfigSafe,
	type ProjectConfigV2,
	type RoleEffort,
	type UserConfigV1,
} from "./config";
import type { DeliveryPorts } from "./delivery";
import { inspectRepository, type PreparedWorktree, type RepositoryLocation } from "./git";
import {
	buildGitLocalEnv,
	formatNoWritableGithubAccountError,
	inspectGitRemoteTarget,
	orderPreferredGithubAccounts,
	probeWritableGithubAccounts,
	resolveGhHost,
	runGitCommand,
	type GithubIdentity,
	type RemoteTargetSummary,
} from "./github-auth";
import type { HelperSdk } from "./helpers";
import {
	materializeMethodPack,
	openPinnedMethodPack,
	type MaterializedMethodPack,
} from "./methods";
import type { AvailableModelChoice, OnboardingUI } from "./onboarding";
import { OrcaFailure } from "./orca-client";
import { assertOrcaOwnerAvailable, OrcaOwnerConflictError, type OrcaOwnerCheckResult } from "./workspace-orca";
import { defaultRun } from "./workspace";
import type { AlignmentDocument, RequirementProfile } from "./profile";
import type { PrototypeReference } from "./prototype";
import {
	locateParentContext,
	locateRun,
	openRun,
	readRunState,
	RunBusyError,
	UnsupportedWorkspaceHostError,
	type Admission,
	type ColdReadProof,
	type GateToken,
	type HostBinding,
	type FlowRequestIntent,
	type RunKernel,
	type RunOutcome,
	type RunView,
} from "./run";
import type { StageWidgetStatus, StageWidgetView } from "./steering";
import { buildAlignmentReadModel, type AlignmentReadModel } from "./tech-design";
import { ensureCrossFamilyModel } from "./model-family";
import type { CheckReceipt } from "./verification-receipts";
import type { Run } from "./workspace";

export type FlowCommand = "status" | "start" | "update" | "approve" | "finish" | "sync";
export type ToolEffect = "read" | "write" | "spawn";
export type RecoveryWakeKind = "sync-conflict" | "review-rejected" | "auto-deliver-reopened" | "arch-maintenance-needed";
export class FeatFlowRecoveryError extends Error {
	constructor(
		readonly kind: RecoveryWakeKind,
		message: string,
		readonly expectedConflictRev: number | null,
		readonly expectedDeliveryGateEpoch: number,
	) {
		super(message);
		this.name = "FeatFlowRecoveryError";
	}
}
export interface AsyncJobSnapshotLike {
	running: Array<{ id: string; type: string; status: string; endTime?: number | undefined }>;
	recent: Array<{ id: string; type: string; status: string; endTime?: number | undefined }>;
}

export interface NativeToolAttempt {
	toolCallId: string;
	toolName: string;
	input?: Record<string, unknown> | undefined;
}

export interface NativeLifecycleEvent {
	type: "session_start" | "session_stop" | "session_clear" | "session_compact" | "session_switch" | "session_shutdown";
	reason?: string | undefined;
}

export interface RecoveryProjection {
	located: boolean;
	isOwner: boolean;
	reason: string | null;
	runId: string | null;
	revision: number | null;
	phase: string | null;
	readiness: "ready" | "blocked" | null;
	waitingReason: string | null;
	ownerStatus: "self" | "other" | "unclaimed" | null;
	initialTask: string | null;
	currentTask: string | null;
	approvedScopeDigest: string | null;
	issue: string | null;
	worktree: string | null;
	unresolvedOperations: number;
	unknownOperations: number;
	openBoundaries: string[];
	planSlices: number;
	gateToken: GateToken | null;
	techDesignHtmlPath: string | null;
	view: Readonly<RunView> | null;
}
export interface ModelStatus {
	ready: boolean;
	reason: "ready" | "session-not-started" | "no-model-selected" | "credential-missing";
	provider: string | null;
	model: string | null;
	guidance: string | null;
}

export interface OnboardingHostPort {
	enabled: boolean;
	userConfigPath?: string;
	availableModels(): AvailableModelChoice[];
	resolveModel(spec: string): boolean;
	hasProviderKey(spec: string): Promise<boolean>;
}

export interface NativeHost {
	cwd(): string;
	sessionId(): string;
	readonly processInstanceId: string;
	readonly buildId: string;
	agentKind?: () => "main" | "sub";
	notify(text: string, type?: "info" | "warning" | "error"): void;
	reportOrca?: (text: string, type?: "info" | "warning") => void;
	setProgress?: (text: string | null) => void;
	modelStatus(): Promise<ModelStatus>;
	confirm(title: string, message: string): Promise<boolean>;
	ui?: OnboardingUI;
	workspace: { kind: "orca" | "none"; run?: Run };
	artifactsDir?: (sourceSessionId: string, ownerSessionId: string) => string | null;
	autoResumeSupported?: () => boolean;
	autoClearSupported?: () => boolean;
	installedRelease(): Promise<{ buildId: string; version: string } | null>;
	helperSdk(): HelperSdk;
	deliveryPorts?(input: { worktree: string; repository: string; linearKey: string | null }): DeliveryPorts | null;
	activeTools(): string[];
	hasLinearMcp?: () => boolean;
	isReadOnlyMcpTool?(toolName: string): boolean;
	resolveMcpBashReadonly?(head: string, argv: readonly string[]): boolean;
	modelRegistry(): ModelRegistry | undefined;
	model(): Model | undefined;
	contextUsage?: () => ContextUsage | undefined;
	asyncJobSnapshot?: () => AsyncJobSnapshotLike | null;
	onboarding?: OnboardingHostPort;
	resolveRoleModel?: (role: "scout" | "coldReader" | "reviewer", userConfig: UserConfigV1 | null) => { model?: Model; effort?: RoleEffort };
	availableRoleModels?: () => readonly Model[];
	openExternal?: (path: string) => Promise<boolean>;
}

export interface RecoveryBriefPayload {
	text: string;
	runId: string;
	phase: string;
	fingerprint: string;
}

export interface FlowController {
	command(name: FlowCommand, args: string): Promise<void>;
	lifecycle(event: NativeLifecycleEvent): Promise<void>;
	context(): RecoveryProjection;
	beforeTool(call: NativeToolAttempt): Admission;
	noteWriteToolStart(toolCallId: string, toolName: string, input: Record<string, unknown> | undefined, admission: Admission): void;
	clearForegroundWriteTools(): void;
	recordToolOutcome(toolCallId: string, toolName: string, input: Record<string, unknown> | undefined, isError: boolean, details?: unknown): void;
	recordVerifiedCheck(receipt: CheckReceipt): Promise<void>;
	reconcileAsyncJobs(snapshot?: AsyncJobSnapshotLike | null): void;
	onContextSample(): Promise<{ latched: boolean; mode?: "finalizing_slice" | "wrap_up"; advisory?: string }>;
	request(intent: FlowRequestIntent, requestId: string): Promise<RunOutcome & { advisory?: string | null; prototypeReference?: PrototypeReference | null }>;
	decideGate(options?: { tokenId?: string; silentAuto?: boolean }): Promise<boolean>;
	stagePrompt(): string | null;
	recoveryBrief(consumeTurnFlag?: boolean): Promise<string | null>;
	recoveryBriefPayload(consumeTurnFlag?: boolean): Promise<RecoveryBriefPayload | null>;
	stageWidget(status?: StageWidgetStatus): StageWidgetView | null;
	inspectDeliveredPrState?: () => Promise<{ number: number | null; url: string | null; state: "OPEN" | "MERGED" | "CLOSED" | "NOT_FOUND" | "UNKNOWN" }>;
	userConfig(): UserConfigV1 | null;
	packDir(): string | null;
	consumeContextResume(): boolean;
	retryTransientUnavailable(): Promise<void>;
	rebindSession(): Promise<void>;
	dispose(options?: { clean?: boolean }): Promise<void>;
}

const READ_ONLY_TOOLS: Record<string, true> = {
	read: true, grep: true, glob: true, ls: true, web_search: true, web_fetch: true, todo: true, ask: true, wait: true,
};
const LSP_READONLY_ACTIONS = new Set([
	"diagnostics", "definition", "type_definition", "implementation", "references", "hover", "symbols", "status", "capabilities",
]);
const REQUEST_TOOLS: Record<string, true> = { feat_flow_request: true };
const SPAWNING_TOOLS: Record<string, true> = { task: true };
export const READ_ONLY_SUBAGENTS: ReadonlySet<string> = new Set([
	"scout",
	"adversarial-review-glm",
	"adversarial-review-kimi",
	"adversarial-review-sol",
	"reviewer",
	"security-reviewer",
	"vision-describer",
]);
export function effectOf(toolName: string, input?: Record<string, unknown>): ToolEffect {
	if (SPAWNING_TOOLS[toolName]) return "spawn";
	if (toolName === "lsp") {
		if (input?.action === "code_actions") return input.apply === true ? "write" : "read";
		return typeof input?.action === "string" && LSP_READONLY_ACTIONS.has(input.action) ? "read" : "write";
	}
	return READ_ONLY_TOOLS[toolName] || REQUEST_TOOLS[toolName] ? "read" : "write";
}

export function recoveryReceipt(projection: RecoveryProjection): string {
	if (!projection.located) return `no run: ${projection.reason}`;
	const facts = [
		`run ${projection.runId} r${projection.revision}`,
		`phase ${projection.phase}`,
		`${projection.readiness}${projection.waitingReason ? ` (${projection.waitingReason})` : ""}`,
		`owner ${projection.ownerStatus}`,
		`approved ${projection.approvedScopeDigest ? "yes" : "no"}`,
		`task ${projection.currentTask ?? "none"}`,
	];
	if (projection.unresolvedOperations > 0) facts.push(`${projection.unresolvedOperations} dispatched effect(s) unsettled`);
	if (projection.unknownOperations > 0) facts.push(`${projection.unknownOperations} effect(s) of unknown outcome`);
	if (projection.openBoundaries.length > 0) facts.push(`open boundaries: ${projection.openBoundaries.join(", ")}`);
	if (projection.planSlices > 0) facts.push(`${projection.planSlices} planned slice(s)`);
	if (projection.view?.githubIdentity) {
		facts.push(`github ${projection.view.githubIdentity.login}@${projection.view.githubIdentity.host}`);
	} else if (projection.view?.project?.config.github?.repository) {
		facts.push("github unbound");
	}
	if (projection.view?.prototype) {
		const p = projection.view.prototype;
		const refPart = p.selectedId && p.snapshotDigest ? ` (${p.selectedId} @ ${p.snapshotDigest.slice(0, 12)})` : "";
		facts.push(`prototype ${p.status}${p.hasProcess ? " [process]" : ""}${refPart}`);
	}
	return facts.join("; ");
}

const COMMAND_DESCRIPTIONS: Record<FlowCommand, string> = {
	status: "Report the current run: phase, readiness, wait reason, owner, tier and approved scope.",
	start: "Start or resume a requirement from natural language or Linear ID/URL (pass `config` or `reopen [stash]`).",
	update: "Report bundled private MethodPack ref, local overrides, and running vs installed build.",
	sync: "Fetch the configured PR base, rebase owned work (handing conflicts cleanly to AI), or pass `abort` to cancel a flow-started rebase.",
	finish: "Delivery Gate: sync baseline, run architecture maintenance if needed, push, and open/update PR (`reopen` returns to implementation).",
	approve: "Plan/Checkpoint/Knowledge Gate: open design review & confirm approval (creates/binds Linear issue when required).",
};
export function flowCommandDescription(name: FlowCommand): string {
	return COMMAND_DESCRIPTIONS[name];
}

export function effectiveLinearMode(proj: ProjectConfigV2 | undefined): "required" | "optional" | "disabled" {
	if (!proj || proj.linear === undefined) return "required";
	if (proj.linear === null) return "disabled";
	return proj.linear.mode;
}

export function defaultUiFromHost(host: NativeHost): OnboardingUI {
	if (host.ui) return host.ui;
	return {
		hasUI: false,
		notify: (text, type) => host.notify(text, type),
		confirm: (title, message) => host.confirm(title, message),
		select: async () => undefined,
		input: async () => undefined,
	};
}

/** Canonical realpath containment check blocking `../` traversal and symlink escapes. */
export function resolveContainedWorktreePath(worktree: string, candidatePath: string, baseDir?: string): string | null {
	try {
		const root = realpathSync(resolve(worktree));
		const base = baseDir ? realpathSync(resolve(worktree, baseDir)) : root;
		if (base !== root && !base.startsWith(root + sep)) return null;
		const target = resolve(base, candidatePath);
		if (target !== root && !target.startsWith(root + sep)) return null;
		let probe = target;
		while (probe !== root && probe !== dirname(probe)) {
			try {
				lstatSync(probe);
				const real = realpathSync(probe);
				if (real !== root && !real.startsWith(root + sep)) return null;
				break;
			} catch (err) {
				if (err !== null && typeof err === "object" && "code" in err && err.code === "ENOENT") {
					probe = dirname(probe);
					continue;
				}
				return null;
			}
		}
		return target;
	} catch {
		return null;
	}
}

export interface FlowRuntime {
	readonly host: NativeHost;
	live: { kernel: RunKernel; binding: HostBinding; runId: string } | null;
	observed: { kernel: RunKernel; repo: PreparedWorktree; runId: string; binding: HostBinding } | null;
	parentContext: { kernel: RunKernel; repo: PreparedWorktree; runId: string } | null;
	known: { repo: PreparedWorktree; runId: string } | null;
	cachedUserConfig: UserConfigV1 | null;
	cachedPack: MaterializedMethodPack | null;
	subagentInFeatFlow: boolean | null;
	subagentRunDir: string | null;
	subagentRunPhase: string | null;
	subagentRunReadiness: "ready" | "blocked" | null;
	subagentCheckedCwd: string | null;
	cachedReadModels: Map<string, AlignmentReadModel>;
	openedDesignDigests: Set<string>;
	loading: Promise<void> | null;
	startInFlight: Promise<void> | null;
	unavailable: string | null;
	disposed: boolean;
	lifecycleEpoch: number;
	prototypeEpoch: number;
	needsRecoveryBrief: boolean;
	contextResumePending: boolean;
	activeWriteToolsInFlight: Set<string>;
	activeAsyncWriteJobs: Set<string>;
	deliveryOrSyncInFlight: Promise<unknown> | null;
	syncOrFinishHoldingLock: boolean;
	pendingWrapUpMode: "finalizing_slice" | "wrap_up" | null;
	wrapUpPersist: Promise<void> | null;
	backgroundColdRead: { digest: string; promise: Promise<ColdReadProof | null> } | null;
	gateInFlight: Promise<boolean> | null;
	prototypeInFlight: Promise<unknown> | null;
	isMainAgent(): boolean;
	deny(reason: string): Admission;
	roleModelAndEffort(role: "scout" | "coldReader" | "reviewer", options?: { enforceCrossFamily?: boolean }): { model?: Model; thinkingLevel?: RoleEffort; modelRegistry?: ModelRegistry };
	gitHead(worktree: string): string;
	gitText(
		worktree: string,
		command: string[],
		options?: { identity?: GithubIdentity | null; repository?: string; host?: string; remote?: string },
	): Promise<string>;
	ensurePack(commonDir: string, expectedMethodDigest?: string | null): Promise<MaterializedMethodPack | null>;
	ensureLoaded(options?: { retryTransient?: boolean }): Promise<void> | null;
	checkSubagentWorkspace(): Promise<void>;
	loadAlignmentReadModel(view: RunView): AlignmentReadModel | undefined;
	projectVocabulary(worktree: string, entryPaths?: string[]): Promise<string>;
	checkChangedFilesWithinDeclared(view: RunView, head: string, declaredFiles: readonly string[]): Promise<{ ok: boolean; extra: string[] }>;
}

export function createFlowRuntime(host: NativeHost): FlowRuntime {
	const safeCfg = readUserConfigSafe(host.onboarding?.userConfigPath);
	const rt: FlowRuntime = {
		host,
		live: null,
		parentContext: null,
		observed: null,
		known: null,
		cachedUserConfig: safeCfg.ok ? safeCfg.config : null,
		cachedPack: null,
		subagentInFeatFlow: null,
		subagentRunDir: null,
		subagentRunPhase: null,
		subagentRunReadiness: null,
		subagentCheckedCwd: null,
		cachedReadModels: new Map<string, AlignmentReadModel>(),
		openedDesignDigests: new Set<string>(),
		loading: null,
		startInFlight: null,
		unavailable: null,
		disposed: false,
		lifecycleEpoch: 0,
		prototypeEpoch: 0,
		needsRecoveryBrief: false,
		contextResumePending: false,
		activeWriteToolsInFlight: new Set<string>(),
		activeAsyncWriteJobs: new Set<string>(),
		deliveryOrSyncInFlight: null,
		syncOrFinishHoldingLock: false,
		pendingWrapUpMode: null,
		wrapUpPersist: null,
		backgroundColdRead: null,
		gateInFlight: null,
		prototypeInFlight: null,
		isMainAgent: () => (host.agentKind ? host.agentKind() === "main" : true),

		deny: (reason: string): Admission => ({
			allow: false,
			reason,
			runId: rt.live?.runId ?? "",
			revision: null,
			ownerEpoch: null,
		}),

		roleModelAndEffort: (role: "scout" | "coldReader" | "reviewer", options?: { enforceCrossFamily?: boolean }) => {
			const spec = rt.cachedUserConfig?.roles[role];
			const resolved = host.resolveRoleModel?.(role, rt.cachedUserConfig);
			if (spec && host.resolveRoleModel && !resolved?.model) {
				throw new Error(`配置的 ${role} 模型 (${spec.model}) 当前不可用或未认证；请运行 /feat-flow-start config user 修复。`);
			}
			let model: Model | undefined;
			if (options?.enforceCrossFamily) {
				if (!host.resolveRoleModel) {
					throw new Error(`Independent ${role} review requires a cross-family model resolver; cannot fall back to the author model.`);
				}
				const candidates = host.availableRoleModels?.();
				const selected = ensureCrossFamilyModel({
					role,
					author: host.model(),
					preferred: resolved?.model,
					...(candidates ? { candidates } : {}),
				});
				if (selected.switchedFrom && selected.model) {
					host.notify(
						`⚠️ ${role} 模型与作者同家族（${selected.switchedFrom}），已自动切换为跨家族模型 ${selected.model.provider}/${selected.model.id}。`,
						"info",
					);
				}
				model = selected.model;
			} else {
				model = resolved?.model ?? host.model();
			}
			const effort = resolved?.effort ?? spec?.effort;
			const registry = host.modelRegistry();
			return {
				...(model ? { model } : {}),
				...(effort ? { thinkingLevel: effort } : {}),
				...(registry ? { modelRegistry: registry } : {}),
			};
		},

		gitHead: (worktree: string): string => {
			const result = Bun.spawnSync(["git", "-C", worktree, "--no-optional-locks", "-c", "core.fsmonitor=false", "rev-parse", "HEAD"], {
				env: { ...buildGitLocalEnv(), GIT_OPTIONAL_LOCKS: "0" },
			});
			if (result.exitCode !== 0) throw new Error(`cannot read HEAD in ${worktree}: ${result.stderr.toString().slice(-300)}`);
			return result.stdout.toString().trim();
		},

		gitText: async (
			worktree: string,
			command: string[],
			options?: { identity?: GithubIdentity | null; repository?: string; host?: string; remote?: string },
		): Promise<string> => {
			const view = activeKernel(rt)?.inspect();
			const proj = view?.project?.config ?? (view ? readProject(view.commonDir)?.config : undefined);
			const isNetwork = command[0] === "fetch" || command[0] === "ls-remote" || command[0] === "push";
			const args = isNetwork ? command : ["--no-optional-locks", "-c", "core.fsmonitor=false", ...command];
			const res = await runGitCommand(worktree, args, {
				identity: options?.identity !== undefined ? options.identity : (view?.githubIdentity ?? null),
				repository: options?.repository ?? proj?.github?.repository,
				host: options?.host ?? proj?.github?.host,
				remote: options?.remote ?? view?.git.remote,
			});
			if (res.code !== 0) {
				throw new Error(res.stderr.trim() || `git ${command[0]} failed in ${worktree}`);
			}
			return res.stdout;
		},

		ensurePack: async (commonDir: string, expectedMethodDigest?: string | null): Promise<MaterializedMethodPack | null> => {
			if (expectedMethodDigest) {
				if (rt.cachedPack?.methodDigest === expectedMethodDigest) return rt.cachedPack;
				rt.cachedPack = await openPinnedMethodPack(commonDir, expectedMethodDigest);
				return rt.cachedPack;
			}
			if (rt.cachedPack) return rt.cachedPack;
			try {
				rt.cachedPack = await materializeMethodPack(commonDir, {
					allowUserOverrides: rt.cachedUserConfig?.methods?.allowUserOverrides ?? false,
				});
				return rt.cachedPack;
			} catch {
				return null;
			}
		},

		checkSubagentWorkspace: async (): Promise<void> => {
			const cwd = host.cwd();
			rt.subagentCheckedCwd = cwd;
			try {
				const loc = await inspectRepository(cwd);
				const located = locateRun(loc);
				rt.subagentInFeatFlow = located !== null;
				if (located) {
					rt.subagentRunDir = join(located.repo.commonDir, "omp-feat-flow", "runs", located.runId);
					const state = readRunState(join(rt.subagentRunDir, "state.json"));
					rt.subagentRunPhase = state?.phase ?? null;
					rt.subagentRunReadiness = state?.readiness ?? null;
				} else {
					rt.subagentRunDir = null;
					rt.subagentRunPhase = null;
					rt.subagentRunReadiness = null;
				}
			} catch {
				rt.subagentInFeatFlow = false;
				rt.subagentRunDir = null;
				rt.subagentRunPhase = null;
				rt.subagentRunReadiness = null;
			}
		},

		ensureLoaded: (options?: { retryTransient?: boolean }): Promise<void> | null => {
			if (!rt.isMainAgent()) {
				rt.unavailable = "subagent-context";
				return rt.checkSubagentWorkspace();
			}
			const startLoad = (): Promise<void> | null => {
				if (rt.live || rt.observed || rt.parentContext || rt.unavailable || rt.disposed || rt.startInFlight) return null;
				if (rt.loading) return rt.loading;
				const loadEpoch = rt.lifecycleEpoch;
				const isStale = () => rt.disposed || rt.lifecycleEpoch !== loadEpoch;
				let runLoad: Promise<void> | undefined;
				runLoad = (async () => {
					try {
						let location: RepositoryLocation;
						try {
							location = await inspectRepository(host.cwd());
						} catch {
							if (!isStale()) rt.unavailable = "not-in-git-repository";
							return;
						}
						if (isStale()) return;
						try {
							const sessionId = host.sessionId();
							if (!sessionId) {
								if (!isStale()) rt.unavailable = "session-identity-unavailable";
								return;
							}
							const direct = locateRun(location);
							const located = direct ?? (rt.known && rt.known.repo.worktree === location.repo ? rt.known : null);
							if (!located) {
								if (!isStale()) rt.unavailable = "run-not-initialized";
								const parent = locateParentContext(location, process.env.OMP_FEAT_FLOW_PARENT_RUN);
								if (parent) {
									try {
										const binding: HostBinding = { processInstanceId: host.processInstanceId, sessionId: host.sessionId(), contextEpoch: 0 };
										const parentKernel = await openRun({
											repo: parent.repo, runId: parent.runId, buildId: host.buildId, mode: "inspect", binding,
										});
										if (!isStale()) {
											rt.parentContext = { kernel: parentKernel, repo: parent.repo, runId: parent.runId };
											rt.needsRecoveryBrief = true;
										}
									} catch {
										if (!isStale()) rt.parentContext = null;
									}
								}
								return;
							}
							const saved = readRunState(join(located.repo.commonDir, "omp-feat-flow", "runs", located.runId, "state.json"));
							const savedOrca = saved?.workspace?.host === "orca" ? saved.workspace.orca : undefined;
							let orcaCheck: OrcaOwnerCheckResult | null = null;
							if (host.workspace.kind === "orca") {
								orcaCheck = await assertOrcaOwnerAvailable({
									worktree: located.repo.worktree,
									address: savedOrca?.address,
									savedSessionId: savedOrca?.sessionId,
									savedTerminalHandle: savedOrca?.handle,
									...(process.env.ORCA_AGENT_SESSION_ID ? { currentSessionId: process.env.ORCA_AGENT_SESSION_ID } : {}),
									...(process.env.ORCA_TERMINAL_HANDLE ? { currentTerminalHandle: process.env.ORCA_TERMINAL_HANDLE } : {}),
								}, host.workspace.run ?? defaultRun);
								if (isStale()) return;
							}
							const binding: HostBinding = {
								processInstanceId: host.processInstanceId, sessionId,
								contextEpoch: saved?.owner
									? saved.owner.contextEpoch + (saved.owner.sessionId === sessionId ? 0 : 1)
									: 0,
							};
							const kernel = await openRun({
								repo: located.repo, runId: located.runId, buildId: host.buildId, mode: "owner", binding,
								...(host.artifactsDir ? { artifactsDir: host.artifactsDir } : {}),
								isCurrent: () => !rt.disposed && rt.lifecycleEpoch === loadEpoch && host.sessionId() === sessionId,
							});
							if (isStale()) {
								await kernel.dispose();
								return;
							}
							const owner = kernel.inspect().owner!;
							rt.live = { kernel, binding: { processInstanceId: owner.processInstanceId,
								sessionId: owner.sessionId, contextEpoch: owner.contextEpoch }, runId: located.runId };
							rt.contextResumePending = kernel.recoveredContextHandoff;
							rt.observed = null;
							rt.parentContext = null;
							rt.known = { repo: located.repo, runId: located.runId };
							if (host.workspace.kind === "orca" && saved?.workspace?.host === "orca"
								&& (process.env.ORCA_AGENT_SESSION_ID || process.env.ORCA_TERMINAL_HANDLE)) {
								const nativeSessionId = process.env.ORCA_AGENT_SESSION_ID;
								const handle = process.env.ORCA_TERMINAL_HANDLE;
								const { identity: _oldIdentity, ...restOrca } = saved.workspace.orca;
								const refreshedOrca = orcaCheck
									? {
										...restOrca,
										workspaceId: orcaCheck.snapshot.id,
										address: orcaCheck.snapshot.address,
										...(orcaCheck.snapshot.identity ? { identity: orcaCheck.snapshot.identity } : {}),
									}
									: saved.workspace.orca;
								const workspace = {
									...saved.workspace,
									...(orcaCheck ? { workspaceId: orcaCheck.snapshot.id } : {}),
									verified: true,
									handoff: "located",
									orca: {
										...refreshedOrca,
										launchState: "started" as const,
										sessionId: nativeSessionId ?? (handle === saved.workspace.orca.handle ? saved.workspace.orca.sessionId : undefined),
										handle,
										kind: handle ? "terminal" as const : "chat" as const,
									},
								};
								if (JSON.stringify(workspace) !== JSON.stringify(saved.workspace)) {
									await kernel.apply({ kind: "workspace.record", workspace }, rt.live.binding);
								}
							}
							if (orcaCheck && !isStale()) {
								for (const warning of orcaCheck.warnings) host.notify(warning, "warning");
							}
							const view = kernel.inspect();
							await rt.ensurePack(located.repo.commonDir, view.methodDigest).catch(() => {
								if (!isStale()) rt.cachedPack = null;
							});
							if (!isStale()) rt.needsRecoveryBrief = true;
					} catch (error) {
						if (isStale()) return;
						if (error instanceof RunBusyError) {
							rt.unavailable = "run-owned-elsewhere";
							try {
								const located = locateRun(location) ?? (rt.known && rt.known.repo.worktree === location.repo ? rt.known : null);
								if (located) {
									const binding: HostBinding = { processInstanceId: host.processInstanceId, sessionId: host.sessionId(), contextEpoch: 0 };
									const obsKernel = await openRun({
										repo: located.repo, runId: located.runId, buildId: host.buildId, mode: "inspect", binding,
									});
									if (!isStale()) {
										rt.observed = { kernel: obsKernel, repo: located.repo, runId: located.runId, binding };
										rt.known = { repo: located.repo, runId: located.runId };
										await rt.ensurePack(located.repo.commonDir, obsKernel.inspect().methodDigest).catch(() => {
											if (!isStale()) rt.cachedPack = null;
										});
										if (!isStale()) rt.needsRecoveryBrief = true;
									}
								}
							} catch {
								if (!isStale()) rt.observed = null;
							}
						} else if (error instanceof UnsupportedWorkspaceHostError) {
							rt.unavailable = error.message;
						} else if (error instanceof OrcaOwnerConflictError) {
							const detail = error.message.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
							rt.unavailable = `orca-owner-conflict: ${detail}`;
						} else if (error instanceof OrcaFailure) {
							const safeCode = /^[a-z0-9_-]{1,64}$/i.test(error.code) ? error.code : "unknown";
							const detail = error.message.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
							rt.unavailable = `orca-error(${safeCode}): ${detail}`;
						} else {
							rt.unavailable = "run-state-unavailable";
						}
						}
					} finally {
						if (rt.loading === runLoad) rt.loading = null;
					}
				})();
				rt.loading = runLoad;
				return runLoad;
			};

			if (options?.retryTransient) {
				return (async () => {
					while (rt.loading || rt.startInFlight) {
						if (rt.loading) await rt.loading;
						if (rt.startInFlight) await rt.startInFlight;
					}
					if (rt.live || rt.observed || rt.parentContext || rt.disposed || !rt.isMainAgent()) return;
					if (rt.unavailable) {
						if (!rt.unavailable.startsWith("orca-owner-conflict:") && !rt.unavailable.startsWith("orca-error(")) return;
						rt.unavailable = null;
					}
					const next = startLoad();
					if (next) await next;
				})();
			}
			return startLoad();
		},

		loadAlignmentReadModel: (view: RunView): AlignmentReadModel | undefined => {
			const cand = view.pendingAmendment?.candidate ?? view.candidate;
			if (!cand) return undefined;
			const cached = rt.cachedReadModels.get(cand.digest);
			if (cached) return cached;
			const docPath = view.pendingAmendment?.candidate.digest === cand.digest
				? view.pendingAmendment.alignmentDocPath
				: view.alignmentDocPath;
			if (!docPath || !existsSync(docPath)) return undefined;
			try {
				const parsed = JSON.parse(readFileSync(docPath, "utf8")) as {
					doc?: AlignmentDocument;
					profile?: RequirementProfile;
					meta?: Parameters<typeof buildAlignmentReadModel>[2];
					readModelDigest?: string;
				};
				if (!parsed.doc || !parsed.profile || !parsed.meta) return undefined;
				const expectedPendingDigest = view.pendingAmendment?.candidate.digest === cand.digest
					? view.pendingAmendment.readModelDigest
					: undefined;
				const matchesExpected = (digest: string) =>
					(!parsed.readModelDigest || parsed.readModelDigest === digest)
					&& (!expectedPendingDigest || expectedPendingDigest === digest);
				const rebuilt = buildAlignmentReadModel(parsed.doc, parsed.profile, parsed.meta);
				if (matchesExpected(rebuilt.digest)) {
					rt.cachedReadModels.set(cand.digest, rebuilt);
					return rebuilt;
				}
				if (parsed.meta.projectionVersion === undefined) {
					for (const legacyVersion of [1, 2] as const) {
						const legacy = buildAlignmentReadModel(parsed.doc, parsed.profile, { ...parsed.meta, projectionVersion: legacyVersion });
						if (matchesExpected(legacy.digest)) {
							rt.cachedReadModels.set(cand.digest, legacy);
							return legacy;
						}
					}
				}
				return undefined;
			} catch {
				return undefined;
			}
		},
		projectVocabulary: async (worktree: string, entryPaths?: string[]): Promise<string> => {
			const readContained = async (relPath: string): Promise<string> => {
				const safePath = resolveContainedWorktreePath(worktree, relPath);
				if (!safePath) return "";
				try { return await Bun.file(safePath).text(); } catch { return ""; }
			};
			const listMarkdown = (directory: string): string[] =>
				existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith(".md")).sort().slice(0, 40) : [];
			const STANDARDS_FILES = ["CODING_STANDARDS.md", "CONTRIBUTING.md"] as const;
			const PER_STANDARDS_FILE_CAP = 6000;
			const TOTAL_STANDARDS_CAP = 10000;
			const standardSections: string[] = [];
			let standardsRemaining = TOTAL_STANDARDS_CAP;
			for (const rel of STANDARDS_FILES) {
				if (standardsRemaining <= 0) break;
				const text = (await readContained(rel)).trim();
				if (!text) continue;
				const section = `### ${rel}\n${text.slice(0, Math.min(PER_STANDARDS_FILE_CAP, standardsRemaining))}`;
				standardSections.push(section);
				standardsRemaining -= section.length;
			}
			const standardsText = standardSections.join("\n\n");
			const standardsBlock = standardsText ? `Standards:\n${standardsText}\n\n` : "";
			if (entryPaths && entryPaths.length > 0) {
				const blocks: string[] = [];
				for (const entry of entryPaths) {
					const safeTarget = resolveContainedWorktreePath(worktree, entry);
					if (!safeTarget || !existsSync(safeTarget)) continue;
					const entryStat = await statPath(safeTarget);
					if (entryStat.isDirectory()) {
						const names = listMarkdown(safeTarget);
						const readme = (await readContained(join(entry, "README.md"))).slice(0, 4000);
						if (names.length > 0) blocks.push(`Directory ${entry} — markdown files: ${names.join(", ")}${readme.trim() ? `\n${readme}` : ""}`);
					} else {
						const text = (await readContained(entry)).slice(0, 8000);
						if (text.trim()) blocks.push(`${entry}:\n${text}`);
					}
				}
				if (blocks.length > 0) {
					return `${standardsBlock}Project context:\n${blocks.join("\n\n")}\n`
						+ "For any directory listed above (or paths in GLOSSARY-MAP.md), use your read tool to inspect relevant rule or ADR files touching the changed paths. "
						+ "Flag any term that contradicts the vocabulary above, any decision this change contradicts, and any standards violation.\n\n";
				}
				return standardsBlock.trim() ? standardsBlock : "";
			}
			const glossary = (await readContained("GLOSSARY.md")).slice(0, 8000);
			const adrDir = resolveContainedWorktreePath(worktree, join("docs", "adr"));
			const adrs = adrDir && existsSync(adrDir) ? listMarkdown(adrDir) : [];
			if (!glossary && adrs.length === 0 && !standardsText) return "";
			return `Project vocabulary:\n${glossary || "(no GLOSSARY.md)"}\n`
				+ `Decisions on record (docs/adr): ${adrs.join(", ") || "none"}\n`
				+ (standardsText ? `Standards:\n${standardsText}\n` : "(no CODING_STANDARDS.md or CONTRIBUTING.md)\n")
				+ "Flag any term that contradicts the glossary, any decision this change contradicts, and any standards violation.\n\n";
		},

		checkChangedFilesWithinDeclared: async (view: RunView, head: string, declaredFiles: readonly string[]) => {
			if (declaredFiles.length === 0) return { ok: false, extra: ["(no declaredFiles specified)"] };
			const rawChanged = await rt.gitText(view.worktree, ["-c", "core.quotePath=false", "diff", "-z", "--name-only", `${view.currentIntegrationSha}..${head}`]);
			const changed = rawChanged.split("\0").map(s => s.trim()).filter(Boolean);
			const sub = view.workSubdir?.replace(/^\/+|\/+$/g, "") ?? "";
			const declared = new Set<string>();
			for (const f of declaredFiles) {
				const norm = f.replace(/^\.\//, "");
				declared.add(norm);
				if (sub && !norm.startsWith(`${sub}/`) && !existsSync(join(view.worktree, norm)) && existsSync(join(view.worktree, sub, norm))) {
					declared.add(`${sub}/${norm}`);
				}
			}
			const extra = changed.filter(f => !declared.has(f));
			return { ok: extra.length === 0, extra };
		},
	};
	return rt;
}

export function activeKernel(rt: FlowRuntime): RunKernel | null {
	return rt.live?.kernel ?? rt.observed?.kernel ?? null;
}

export function isActionLockHeld(view: Pick<RunView, "commonDir" | "runId">): boolean {
	return isFileLockHeld(join(view.commonDir, "omp-feat-flow", "runs", view.runId, "action"));
}

export async function withDeliveryOrSyncLock<T>(
	rt: FlowRuntime,
	options: { holdWriteLock: boolean; skipFileActionLock?: boolean; skipInFlightGuard?: boolean },
	fn: () => Promise<T>,
): Promise<T> {
	if (!options.skipInFlightGuard && rt.deliveryOrSyncInFlight) {
		throw new Error("Another sync, finish, or delivery readiness transition is already in flight; wait for it to finish.");
	}
	let actionLease: FileLockHandle | null = null;
	const lockView = options.holdWriteLock && !options.skipFileActionLock ? activeKernel(rt)?.inspect() ?? null : null;
	if (lockView) {
		actionLease = tryAcquireFileLock(join(lockView.commonDir, "omp-feat-flow", "runs", lockView.runId, "action"));
		if (!actionLease) {
			throw new Error("另一个会话正在执行 /feat-flow-sync 或 /feat-flow-finish，请稍后再试。");
		}
	}
	let releaseLock!: () => void;
	const lockPromise = options.skipInFlightGuard ? null : new Promise<void>(resolve => { releaseLock = resolve; });
	if (lockPromise) rt.deliveryOrSyncInFlight = lockPromise;
	const prevWriteLock = rt.syncOrFinishHoldingLock;
	if (options.holdWriteLock) rt.syncOrFinishHoldingLock = true;
	try {
		return await fn();
	} finally {
		actionLease?.release();
		if (options.holdWriteLock) rt.syncOrFinishHoldingLock = prevWriteLock;
		if (lockPromise && rt.deliveryOrSyncInFlight === lockPromise) rt.deliveryOrSyncInFlight = null;
		if (lockPromise) releaseLock();
	}
}

export async function ensureGithubIdentity(
	rt: FlowRuntime,
	options: { access: "read" | "write"; requireForGithubApi?: boolean },
): Promise<GithubIdentity | null> {
	if (!rt.live) throw new Error(`No run is available: ${rt.unavailable ?? "run-loading"}.`);
	const kernel = rt.live.kernel;
	const view = kernel.inspect();
	if (view.githubIdentity) {
		return { host: view.githubIdentity.host, login: view.githubIdentity.login };
	}

	const remoteSummary: RemoteTargetSummary = await inspectGitRemoteTarget(view.worktree, view.git.remote);
	if (remoteSummary.kind === "local" && (!options.requireForGithubApi || Boolean(rt.host.deliveryPorts))) {
		return null;
	}

	if (kernel.mode !== "owner") {
		throw new Error(
			`Legacy run ${view.runId} has no pinned GitHub identity; run /feat-flow-start in the owner session first to verify and bind a GitHub account.`,
		);
	}

	const proj = view.project?.config ?? readProject(view.commonDir)?.config;
	const repository = remoteSummary.kind === "remote"
		? remoteSummary.repository
		: (view.deliveryReceipt?.repository ?? proj?.github?.repository ?? "");
	if (
		remoteSummary.kind === "remote"
		&& proj?.github?.repository
		&& proj.github.repository.toLowerCase() !== remoteSummary.repository.toLowerCase()
	) {
		throw new Error(
			`Remote '${view.git.remote}' repository '${remoteSummary.repository}' does not match project repository '${proj.github.repository}'.`,
		);
	}
	if (!repository) {
		throw new Error("GitHub repository is not configured for this run; run /feat-flow-start config project.");
	}

	const canonicalHost = remoteSummary.kind === "remote"
		? remoteSummary.host
		: await resolveGhHost(proj?.github?.host);
	if (remoteSummary.kind === "remote" && proj?.github?.host) {
		const configuredHost = await resolveGhHost(proj.github.host);
		if (configuredHost !== remoteSummary.host) {
			throw new Error(
				`Remote '${view.git.remote}' host '${remoteSummary.host}' does not match configured host '${configuredHost}'.`,
			);
		}
	}

	const ui = defaultUiFromHost(rt.host);
	if (!ui.hasUI) {
		throw new Error(
			`Legacy run ${view.runId} has no pinned GitHub identity for ${repository} (${canonicalHost}); run /feat-flow-start interactively as owner to select and bind one.`,
		);
	}

	const probe = await probeWritableGithubAccounts(canonicalHost, repository);
	if (probe.writable.length === 0) {
		throw new Error(formatNoWritableGithubAccountError(probe));
	}

	let selectedLogin: string;
	let autoResolved = false;
	if (probe.writable.length === 1 && probe.indeterminate.length === 0) {
		selectedLogin = probe.writable[0]!.login;
		autoResolved = true;
	} else {
		if (probe.indeterminate.length > 0) {
			const failedLogins = probe.indeterminate.map(f => f.login).join(", ");
			rt.host.notify(
				`部分 GitHub 账号写入权限探测失败（${failedLogins}），无法自动绑定唯一可写账号；请显式确认已验证账号或取消重试。`,
				"warning",
			);
		}
		const gitUserRes = await runGitCommand(view.worktree, ["config", "user.name"]).catch(() => null);
		const gitUserName = gitUserRes && gitUserRes.code === 0 ? gitUserRes.stdout.trim() : "";
		const orderedWritable = orderPreferredGithubAccounts(probe.writable, [proj?.github?.account, gitUserName]);
		const selectTitle = probe.indeterminate.length > 0
			? `选择绑定到此 run (${view.runId} · ${repository} @ ${canonicalHost}) 的 GitHub 账号（部分账号探测失败，绑定后不可更改；不确定请取消重试）`
			: `选择绑定到此 run (${view.runId} · ${repository} @ ${canonicalHost}) 的 GitHub 账号（检测到多个可写账号，绑定后不可更改）`;
		const picked = await ui.select(
			selectTitle,
			orderedWritable.map(a => a.login),
		);
		if (!picked) throw new Error("Cancelled: GitHub identity selection was cancelled.");
		const matched = orderedWritable.find(a => a.login === picked)
			?? orderedWritable.find(a => a.login.toLowerCase() === picked.toLowerCase());
		if (!matched) {
			throw new Error(`Selected GitHub account '${picked}' does not have verified write permission on '${repository}'.`);
		}
		selectedLogin = matched.login;
	}

	const candidateIdentity: GithubIdentity = { host: canonicalHost, login: selectedLogin };
	const latest = kernel.inspect();
	if (latest.githubIdentity) {
		return { host: latest.githubIdentity.host, login: latest.githubIdentity.login };
	}
	await kernel.apply({
		kind: "githubIdentity.bind",
		source: "native-ui",
		runId: latest.runId,
		expectedRevision: latest.revision,
		ownerEpoch: latest.ownerEpoch,
		githubIdentity: candidateIdentity,
	}, rt.live.binding);
	rt.host.notify(
		autoResolved
			? `已自动为 run ${latest.runId} 绑定唯一可写 GitHub 账号 ${selectedLogin} @ ${canonicalHost}。`
			: `已为 run ${latest.runId} 绑定 GitHub 账号 ${selectedLogin} @ ${canonicalHost}。`,
	);
	return { host: candidateIdentity.host, login: candidateIdentity.login };
}
