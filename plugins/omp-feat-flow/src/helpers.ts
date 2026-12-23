import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { CreateAgentSessionOptions, ModelRegistry, SessionManager } from "@oh-my-pi/pi-coding-agent";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { RoleEffort } from "./config";

const THINKING_LEVEL_MAP: Record<RoleEffort, ConfiguredThinkingLevel> = {
	off: ThinkingLevel.Off,
	minimal: ThinkingLevel.Minimal,
	low: ThinkingLevel.Low,
	medium: ThinkingLevel.Medium,
	high: ThinkingLevel.High,
	xhigh: ThinkingLevel.XHigh,
};

/** The SDK entry points a helper needs; the extension passes `pi.pi`, tests pass the real module. */
export interface HelperSdk {
	createAgentSession: (options: CreateAgentSessionOptions) => Promise<{ session: HelperSession }>;
	SessionManager: { inMemory(cwd: string): SessionManager };
}

export interface HelperSession {
	readonly model?: Model | undefined;
	prompt(text: string): Promise<boolean>;
	waitForIdle(): Promise<void>;
	getLastAssistantText(): string | undefined;
	dispose(): Promise<void> | void;
	subscribe?: (listener: (event: unknown) => void) => () => void;
	abort?: () => Promise<void> | void;
}

export type HelperKind = "cold-read" | "review" | "sec-perf-review" | "test-verify" | "arch-check";

export interface HelperBinding {
	taskId: string;
	epoch: number;
	snapshotDigest: string;
}

export interface HelperProgress {
	turns: number;
	toolCalls: number;
	elapsedMs: number;
	lastTool?: string | undefined;
	lastTarget?: string | undefined;
}

export interface HelperJob {
	kind: HelperKind;
	cwd: string;
	prompt: string;
	model?: Model | undefined;
	thinkingLevel?: RoleEffort | undefined;
	modelRegistry?: ModelRegistry | undefined;
	binding: HelperBinding;
	onProgress?: ((progress: HelperProgress) => void) | undefined;
	heartbeatMs?: number | undefined;
	idleTimeoutMs?: number | undefined;
	maxTimeoutMs?: number | undefined;
}
export interface HelperReceipt {
	kind: HelperKind;
	text: string;
	tools: readonly string[];
	binding: HelperBinding;
	model: { provider: string; id: string };
	sessionId?: string;
}

/** A cold reader must not act; reviewers may only inspect. Nothing else is admitted. */
export const HELPER_TOOLS: Record<HelperKind, string[]> = {
	"cold-read": [],
	review: ["read", "grep", "glob"],
	"sec-perf-review": ["read", "grep", "glob"],
	"test-verify": ["read", "grep", "glob"],
	"arch-check": ["read", "grep", "glob"],
};

/**
 * One fresh isolated session per job. Ambient resources, MCP, process-state binding, warming,
 * fallback and extension discovery are off; only the job's read-only tools remain, and only this
 * child session is disposed.
 */
export async function runHelper(sdk: HelperSdk, job: HelperJob): Promise<HelperReceipt> {
	if (!job.binding.taskId || !Number.isSafeInteger(job.binding.epoch) || job.binding.epoch < 0
		|| !/^[a-f0-9]{64}$/.test(job.binding.snapshotDigest)) {
		throw new Error("A helper job needs its task, epoch and method snapshot identity.");
	}
	const tools = [...HELPER_TOOLS[job.kind]];
	const options: CreateAgentSessionOptions = {
		cwd: job.cwd,
		sessionManager: sdk.SessionManager.inMemory(job.cwd),
		restrictToolNames: true,
		toolNames: tools,
		enableMCP: false,
		enableLsp: false,
		enableIrc: false,
		noContextFiles: true,
		contextFiles: [],
		excludeAgentsMd: true,
		skills: [],
		promptTemplates: [],
		slashCommands: [],
		disableExtensionDiscovery: true,
		additionalExtensionPaths: [],
		bindProcessState: false,
		cacheWarming: "off",
		autoTitle: false,
		deferHintCompression: true,
		disableModelFallback: true,
		disableServerSideFallback: true,
	};
	if (job.model) {
		const expectedModel = job.model;
		options.model = expectedModel;
		options.assertDispatchModel = model => {
			if (model.provider !== expectedModel.provider || model.id !== expectedModel.id) {
				throw new Error(`Helper dispatch model mismatch: expected ${expectedModel.provider}/${expectedModel.id}, got ${model.provider}/${model.id}.`);
			}
		};
	}
	if (job.thinkingLevel) options.thinkingLevel = THINKING_LEVEL_MAP[job.thinkingLevel];
	if (job.modelRegistry) {
		options.modelRegistry = job.modelRegistry;
		options.authStorage = job.modelRegistry.authStorage;
	}
	const created = await sdk.createAgentSession(options);
	const session = created.session;
	let text: string | undefined;
	let capturedModel: Model | undefined;
	const startedAt = Date.now();
	let lastActivityAt = startedAt;
	let turns = 0;
	let toolCalls = 0;
	let lastTool: string | undefined;
	let lastTarget: string | undefined;
	let lastProgressEmitAt = 0;
	const idleTimeoutMs = job.idleTimeoutMs ?? (job.kind === "cold-read" || job.kind === "arch-check" ? 2 * 60_000 : 5 * 60_000);
	const maxTimeoutMs = job.maxTimeoutMs ?? (job.kind === "cold-read" || job.kind === "arch-check" ? 5 * 60_000 : 25 * 60_000);
	const emitProgress = (force = false) => {
		if (!job.onProgress) return;
		const now = Date.now();
		if (!force && now - lastProgressEmitAt < 4000) return;
		lastProgressEmitAt = now;
		try {
			job.onProgress({ turns, toolCalls, elapsedMs: now - startedAt, lastTool, lastTarget });
		} catch { /* never let progress UI errors abort helper */ }
	};
	const unsubscribe = typeof session.subscribe === "function"
		? session.subscribe(rawEvt => {
			lastActivityAt = Date.now();
			if (!rawEvt || typeof rawEvt !== "object") return;
			const evt = rawEvt as { type?: unknown; toolName?: unknown; args?: unknown };
			if (evt.type === "turn_start") {
				turns += 1;
				emitProgress(true);
			} else if (evt.type === "tool_execution_start") {
				toolCalls += 1;
				const prevTool = lastTool;
				if (typeof evt.toolName === "string" && evt.toolName.length > 0) lastTool = evt.toolName;
				const args = evt.args && typeof evt.args === "object" ? evt.args as Record<string, unknown> : null;
				const rawTarget = typeof args?.path === "string" ? args.path : typeof args?.pattern === "string" ? args.pattern : undefined;
				if (rawTarget) lastTarget = rawTarget.length > 60 ? `…${rawTarget.slice(-59)}` : rawTarget;
				emitProgress(toolCalls === 1 || lastTool !== prevTool);
			}
		})
		: undefined;
	let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	let watchdogTimer: ReturnType<typeof setInterval> | undefined;
	try {
		const runSession = async () => {
			const accepted = await session.prompt(job.prompt);
			if (!accepted) throw new Error("The helper session refused the job prompt.");
			await session.waitForIdle();
		};
		emitProgress(true);
		if (job.onProgress) {
			heartbeatTimer = setInterval(() => emitProgress(true), job.heartbeatMs ?? 15_000);
			heartbeatTimer.unref?.();
		}
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const hasSubscribe = typeof session.subscribe === "function";
			const checkIntervalMs = Math.min(5000, Math.max(20, Math.floor(Math.min(idleTimeoutMs, maxTimeoutMs) / 4)));
			const safeAbort = () => {
				try {
					void Promise.resolve(session.abort?.()).catch(() => {});
				} catch { /* ignore synchronous abort throws */ }
			};
			watchdogTimer = setInterval(() => {
				if (settled) return;
				const now = Date.now();
				if (hasSubscribe && now - lastActivityAt >= idleTimeoutMs) {
					settled = true;
					reject(new Error(`Helper ${job.kind} timed out after ${Math.round(idleTimeoutMs / 1000)}s with no session activity. Retry /feat-flow-finish.`));
					safeAbort();
					return;
				}
				if (now - startedAt >= maxTimeoutMs) {
					settled = true;
					reject(new Error(`Helper ${job.kind} exceeded maximum runtime (${Math.round(maxTimeoutMs / 1000)}s). Retry /feat-flow-finish.`));
					safeAbort();
				}
			}, checkIntervalMs);
			watchdogTimer.unref?.();
			try {
				runSession().then(
					() => {
						if (!settled) { settled = true; resolve(); }
					},
					err => {
						if (!settled) { settled = true; reject(err); }
					},
				);
			} catch (err) {
				if (!settled) { settled = true; reject(err); }
			}
		});
		text = session.getLastAssistantText();
		capturedModel = session.model;
	} finally {
		clearInterval(heartbeatTimer);
		clearInterval(watchdogTimer);
		try { unsubscribe?.(); } catch { /* ignore */ }
		await session.dispose();
	}
	if (text === undefined) throw new Error("The helper session ended without an assistant answer.");
	const actual = capturedModel ?? job.model;
	if (!actual) throw new Error("The helper session ran without a resolvable model identity.");
	return { kind: job.kind, text, tools, binding: job.binding, model: { provider: actual.provider, id: actual.id } };
}
