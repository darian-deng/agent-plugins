import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, realpathSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { readProject, writeAtomic } from "./config";
import { resolveOrcaCommand } from "./orca-client";
import type { RecoveryProjection } from "./flow-context";
import type { RunView } from "./run";

const execFileAsync = promisify(execFile);

export const MAX_CONSECUTIVE_AUTO_CLEARS_WITHOUT_PROGRESS = 2;
export const MAX_CONSECUTIVE_ALIGNMENT_AUTO_CLEARS = 5;
const ORCA_SHOW_TIMEOUT_MS = 10_000;
const ORCA_SEND_TIMEOUT_MS = 15_000;
const GIT_FINGERPRINT_TIMEOUT_MS = 5_000;

export interface AutoClearCommandExecResult {
	code: number;
	stdout: string;
	stderr: string;
	timedOut?: boolean | undefined;
	signal?: string | null | undefined;
}

export type AutoClearExec = (
	command: string,
	args: readonly string[],
	options: { timeoutMs: number; env: NodeJS.ProcessEnv; cwd?: string },
) => Promise<AutoClearCommandExecResult>;

export const autoClearStateSchema = z.object({
	consecutiveWithoutProgress: z.number().int().nonnegative().default(0),
	consecutiveAlignmentAutoClears: z.number().int().nonnegative().default(0),
	lastProgressKey: z.string().nullable().default(null),
	pendingToken: z.string().nullable().default(null),
	pendingRequestId: z.string().nullable().default(null),
	pendingSentAt: z.string().nullable().default(null),
	lastDispatchedToken: z.string().nullable().default(null),
});

export type OrcaAutoClearState = z.infer<typeof autoClearStateSchema>;

export type ParsedClearArgs =
	| { mode: "manual" }
	| { mode: "auto"; sessionId: string; revision: number; token: string }
	| { mode: "invalid" };

export type AutoClearDispatchResult =
	| { ok: true; token: string; requestId: string | null }
	| { ok: false; reason: "already-dispatched" | "cancelled" | "fingerprint-unavailable" | "loop-cap" | "target-unverified" | "send-failed"; detail: string; errorCode?: string | undefined };

const EMPTY_STATE: OrcaAutoClearState = {
	consecutiveWithoutProgress: 0,
	consecutiveAlignmentAutoClears: 0,
	lastProgressKey: null,
	pendingToken: null,
	pendingRequestId: null,
	pendingSentAt: null,
	lastDispatchedToken: null,
};

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

export function defaultAutoClearExec(): AutoClearExec {
	return async (command, args, options) => {
		try {
			const res = await execFileAsync(command, [...args], {
				cwd: options.cwd,
				env: options.env,
				timeout: options.timeoutMs,
				maxBuffer: 2 * 1024 * 1024,
			});
			return { code: 0, stdout: res.stdout, stderr: res.stderr };
		} catch (error) {
			const err = error as {
				code?: number | string;
				stdout?: string;
				stderr?: string;
				message?: string;
				killed?: boolean;
				signal?: string | null;
			};
			return {
				code: typeof err.code === "number" ? err.code : 1,
				stdout: typeof err.stdout === "string" ? err.stdout : "",
				stderr: typeof err.stderr === "string" ? err.stderr : (err.message ?? String(error)),
				timedOut: Boolean(err.killed && (err.signal === "SIGTERM" || err.signal === "SIGKILL")),
				signal: typeof err.signal === "string" ? err.signal : null,
			};
		}
	};
}

export function sanitizeLocalOrcaEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const cleaned: NodeJS.ProcessEnv = { ...env };
	delete cleaned.ORCA_ENVIRONMENT;
	delete cleaned.ORCA_PAIRING_CODE;
	delete cleaned.ORCA_REMOTE_PAIRING;
	return cleaned;
}

const runStateQueues = new Map<string, Promise<void>>();

async function withAutoClearStateLock<T>(commonDir: string, runId: string, fn: () => Promise<T>): Promise<T> {
	const key = autoClearStatePath(commonDir, runId);
	const prev = runStateQueues.get(key) ?? Promise.resolve();
	let release!: () => void;
	const next = new Promise<void>(resolveLock => { release = resolveLock; });
	const chained = prev.catch(() => {}).then(() => next);
	runStateQueues.set(key, chained);
	await prev.catch(() => {});
	try {
		return await fn();
	} finally {
		release();
		if (runStateQueues.get(key) === chained) runStateQueues.delete(key);
	}
}

export function autoClearStatePath(commonDir: string, runId: string): string {
	return join(commonDir, "omp-feat-flow", "runs", runId, "auto-clear.json");
}

export function readAutoClearState(commonDir: string, runId: string): OrcaAutoClearState {
	try {
		const raw = JSON.parse(readFileSync(autoClearStatePath(commonDir, runId), "utf8"));
		const parsed = autoClearStateSchema.safeParse(raw);
		return parsed.success ? parsed.data : { ...EMPTY_STATE };
	} catch {
		return { ...EMPTY_STATE };
	}
}

export async function writeAutoClearState(commonDir: string, runId: string, state: OrcaAutoClearState): Promise<void> {
	await writeAtomic(autoClearStatePath(commonDir, runId), `${JSON.stringify(state, null, 2)}\n`);
}

export async function resetAutoClearOnManualClear(commonDir: string, runId: string): Promise<void> {
	await withAutoClearStateLock(commonDir, runId, async () => {
		await writeAutoClearState(commonDir, runId, { ...EMPTY_STATE });
	});
}

export async function resetAutoClearOnHumanInput(commonDir: string, runId: string): Promise<void> {
	await withAutoClearStateLock(commonDir, runId, async () => {
		const state = readAutoClearState(commonDir, runId);
		if (state.consecutiveWithoutProgress === 0 && state.consecutiveAlignmentAutoClears === 0) return;
		await writeAutoClearState(commonDir, runId, {
			...state,
			consecutiveWithoutProgress: 0,
			consecutiveAlignmentAutoClears: 0,
		});
	});
}

export interface SyntheticUserMessageRecord {
	text: string;
	at: number;
}

const SYNTHETIC_MESSAGE_TTL_MS = 60_000;

/**
 * Splits a queued/single `before_agent_start.prompt` into `\n\n`-delimited blocks and removes
 * plugin-authored synthetic wake/resume turns, returning only residual human-authored text.
 */
export function extractHumanPromptResidual(
	prompt: string,
	recordedSynthetics: SyntheticUserMessageRecord[],
	clearResumeMarker: string,
	nowMs: number = Date.now(),
): string {
	for (let i = recordedSynthetics.length - 1; i >= 0; i -= 1) {
		if (nowMs - recordedSynthetics[i]!.at > SYNTHETIC_MESSAGE_TTL_MS) {
			recordedSynthetics.splice(i, 1);
		}
	}
	const trimmedPrompt = prompt.trim();
	if (!trimmedPrompt) return "";
	let remainder = trimmedPrompt;
	for (let i = 0; i < recordedSynthetics.length; ) {
		const candidate = recordedSynthetics[i]!.text.trim();
		if (!candidate) {
			recordedSynthetics.splice(i, 1);
			continue;
		}
		if (remainder === candidate) {
			recordedSynthetics.splice(i, 1);
			return "";
		}
		if (remainder.startsWith(`${candidate}\n\n`)) {
			remainder = remainder.slice(candidate.length + 2).trim();
			recordedSynthetics.splice(i, 1);
			continue;
		}
		if (remainder.endsWith(`\n\n${candidate}`)) {
			remainder = remainder.slice(0, remainder.length - candidate.length - 2).trim();
			recordedSynthetics.splice(i, 1);
			continue;
		}
		const midToken = `\n\n${candidate}\n\n`;
		const midIdx = remainder.indexOf(midToken);
		if (midIdx >= 0) {
			remainder = `${remainder.slice(0, midIdx)}\n\n${remainder.slice(midIdx + midToken.length)}`.trim();
			recordedSynthetics.splice(i, 1);
			continue;
		}
		i += 1;
	}
	const residualBlocks = remainder
		.split(/\n\n+/)
		.map(block => block.trim())
		.filter(block =>
			block.length > 0
			&& !block.includes(clearResumeMarker)
			&& !block.startsWith("[feat-flow command ")
			&& !block.startsWith("/"),
		);
	return residualBlocks.join("\n\n");
}

export async function markAutoClearCompleted(commonDir: string, runId: string, token?: string | null): Promise<void> {
	await withAutoClearStateLock(commonDir, runId, async () => {
		const state = readAutoClearState(commonDir, runId);
		if (!state.pendingToken) return;
		if (token && state.pendingToken !== token) return;
		await writeAutoClearState(commonDir, runId, {
			...state,
			pendingToken: null,
			pendingRequestId: null,
			pendingSentAt: null,
		});
	});
}

export function buildAutoClearToken(sessionId: string, revision: number): string {
	return `${sessionId}:${revision}`;
}

export function parseAutoClearCommandArgs(args: string): ParsedClearArgs {
	const trimmed = args.trim();
	if (trimmed.length === 0) return { mode: "manual" };
	const match = /^--auto\s+(\S+)$/.exec(trimmed);
	if (!match) return { mode: "invalid" };
	const token = match[1]!;
	const sep = token.lastIndexOf(":");
	if (sep <= 0 || sep === token.length - 1) return { mode: "invalid" };
	const sessionId = token.slice(0, sep);
	const revText = token.slice(sep + 1);
	if (!/^(?:0|[1-9]\d*)$/.test(revText)) return { mode: "invalid" };
	const revision = Number(revText);
	if (!Number.isSafeInteger(revision)) return { mode: "invalid" };
	return { mode: "auto", sessionId, revision, token };
}

export function canAutoClearAfterCheckpoint(view: Readonly<RunView>): boolean {
	if (view.phase !== "implementation" && view.phase !== "alignment") return false;
	if (view.pendingAmendment || view.syncConflict) return false;
	if (view.operations.some(op => op.status === "dispatched" || op.status === "unknown")) return false;
	if (view.phase === "implementation") {
		return !view.pendingGate;
	}
	if (view.pendingGate && view.pendingGate.kind !== "plan-approval") return false;
	const proto = view.prototype;
	if (
		proto
		&& (
			proto.hasProcess
			|| proto.status === "preparing"
			|| proto.status === "active"
			|| proto.status === "stopping"
			|| proto.status === "unknown"
		)
	) {
		return false;
	}
	return true;
}

export function isAutoClearViewEligible(view: Readonly<RunView>): boolean {
	if (!canAutoClearAfterCheckpoint(view)) return false;
	if (!view.contextWrapUp?.checkpointed) return false;
	if (!view.contextWrapUp.sourceSessionId) return false;
	if ((view.handoff?.artifactWarnings?.length ?? 0) > 0) return false;
	return true;
}

export function isAutoClearEligibleState(snap: RecoveryProjection): boolean {
	const view = snap.view;
	if (!snap.located || !snap.isOwner || snap.readiness !== "ready" || !view) return false;
	if (snap.gateToken) {
		const isAlignmentPlanGate = view.phase === "alignment"
			&& view.pendingGate?.kind === "plan-approval"
			&& snap.gateToken.kind === "plan-approval";
		if (!isAlignmentPlanGate) return false;
	}
	return isAutoClearViewEligible(view);
}

export function validateAutoClearToken(
	snap: RecoveryProjection,
	currentSessionId: string,
	expectedSessionId: string,
	expectedRevision: number,
): boolean {
	if (!isAutoClearEligibleState(snap)) return false;
	const view = snap.view!;
	if (currentSessionId !== expectedSessionId) return false;
	if (view.contextWrapUp?.sourceSessionId !== expectedSessionId) return false;
	if (view.revision !== expectedRevision) return false;
	return true;
}

export function isOrcaAutoClearEnabled(
	view: Pick<RunView, "commonDir">,
	isAcp: boolean,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!isAcp) return false;
	if (env.ORCA_STRUCTURED_SESSION !== "1") return false;
	if (!env.ORCA_AGENT_SESSION_ID?.trim()) return false;
	if (env.OMP_FEAT_FLOW_AUTO_CLEAR === "0") return false;
	try {
		const resolved = readProject(view.commonDir);
		if (resolved?.config.context?.autoClearInOrca === false) return false;
	} catch {
		// Corrupt/missing project config falls back to default enabled when Orca ACP is active.
	}
	return true;
}

export function lastAssistantStopReason(messages: readonly unknown[] | undefined): string | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const entry = messages[i];
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as { role?: unknown; stopReason?: unknown };
		if (rec.role !== "assistant") continue;
		return typeof rec.stopReason === "string" ? rec.stopReason : undefined;
	}
	return undefined;
}

const UNTRACKED_HASH_MAX_FILES = 256;
const UNTRACKED_HASH_MAX_BYTES_PER_FILE = 1024 * 1024;

function streamGitDiffHash(worktree: string, env: NodeJS.ProcessEnv): Promise<string | null> {
	return new Promise(resolveHash => {
		const child = spawn("git", ["-C", worktree, "diff", "HEAD"], {
			env,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const hash = createHash("sha256");
		let settled = false;
		const finish = (value: string | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolveHash(value);
		};
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(null);
		}, GIT_FINGERPRINT_TIMEOUT_MS);
		child.stdout.on("data", (chunk: Buffer) => {
			hash.update(chunk);
		});
		child.on("error", () => finish(null));
		child.on("close", code => {
			finish(code === 0 ? hash.digest("hex") : null);
		});
	});
}

async function hashUntrackedFile(worktree: string, relPath: string): Promise<string> {
	const fullPath = join(worktree, relPath);
	const st = await lstat(fullPath);
	if (st.isSymbolicLink() || !st.isFile()) {
		return `meta:${st.mode}:${st.size}:${Math.floor(st.mtimeMs)}`;
	}
	if (st.size > UNTRACKED_HASH_MAX_BYTES_PER_FILE) {
		return `large:${st.size}:${Math.floor(st.mtimeMs)}`;
	}
	return await new Promise<string>((resolveHash, rejectHash) => {
		const hash = createHash("sha256");
		const stream = createReadStream(fullPath);
		stream.on("data", chunk => hash.update(chunk));
		stream.on("error", rejectHash);
		stream.on("end", () => resolveHash(hash.digest("hex")));
	});
}

export async function computeAutoClearProgressKey(
	view: Readonly<RunView>,
	exec?: AutoClearExec | undefined,
	env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
	const runner = exec ?? defaultAutoClearExec();
	const [statusRes, untrackedRes, diffHash] = await Promise.all([
		runner("git", ["-C", view.worktree, "status", "--porcelain", "--untracked-files=all", "-z"], {
			timeoutMs: GIT_FINGERPRINT_TIMEOUT_MS,
			env,
		}),
		runner("git", ["-C", view.worktree, "ls-files", "--others", "--exclude-standard", "-z"], {
			timeoutMs: GIT_FINGERPRINT_TIMEOUT_MS,
			env,
		}),
		exec
			? runner("git", ["-C", view.worktree, "diff", "HEAD"], {
				timeoutMs: GIT_FINGERPRINT_TIMEOUT_MS,
				env,
			}).then(r => (r.code === 0 ? createHash("sha256").update(r.stdout).digest("hex") : null))
			: streamGitDiffHash(view.worktree, env),
	]);
	if (statusRes.code !== 0 || untrackedRes.code !== 0 || diffHash === null) {
		return null;
	}
	const untrackedPaths = untrackedRes.stdout.split("\0").filter(Boolean).sort();
	const untrackedHashes: Array<[string, string]> = [];
	try {
		for (const relPath of untrackedPaths.slice(0, UNTRACKED_HASH_MAX_FILES)) {
			untrackedHashes.push([relPath, await hashUntrackedFile(view.worktree, relPath)]);
		}
	} catch {
		return null;
	}
	let checkpointArtifactHashes: string[] | undefined;
	if (view.phase === "alignment") {
		const checkpointsDir = join(view.commonDir, "omp-feat-flow", "runs", view.runId, "materials", "checkpoints");
		try {
			const entries = await readdir(checkpointsDir);
			checkpointArtifactHashes = entries.filter(name => /^[a-f0-9]{64}$/.test(name)).sort();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				checkpointArtifactHashes = [];
			} else {
				return null;
			}
		}
	}
	const payload = {
		phase: view.phase,
		gitHead: view.handoff?.gitHead ?? null,
		slices: (view.plan?.slices ?? []).map(s => [s.id, s.status, s.commitSha ?? null, s.testProof ?? null]),
		proofsCount: view.proofs.length,
		verifiedChecksCount: (view.verifiedChecks ?? []).length,
		deviationsCount: (view.deviations ?? []).length,
		grilling: view.grilling ? { decided: view.grilling.decided, open: view.grilling.open } : null,
		candidateDigest: view.candidate?.digest ?? null,
		issue: view.issue ?? null,
		prototypeDigest: view.prototype ? [view.prototype.status, view.prototype.selectionDigest ?? null] : null,
		...(checkpointArtifactHashes !== undefined ? { checkpointArtifactHashes } : {}),
		worktreeStatusHash: createHash("sha256").update(statusRes.stdout).digest("hex"),
		worktreeDiffHash: diffHash,
		untrackedTotal: untrackedPaths.length,
		untrackedHashes,
	};
	return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

const orcaPlaceSchema = z.object({
	kind: z.string().optional(),
	hostId: z.string().optional(),
	agent: z.string().optional(),
	worktreeId: z.string().optional(),
}).passthrough();

const orcaShowEnvelopeSchema = z.object({
	ok: z.boolean(),
	result: z.object({
		kind: z.string().optional(),
		places: z.array(orcaPlaceSchema).optional(),
	}).optional(),
}).passthrough();

const orcaSendEnvelopeSchema = z.object({
	ok: z.boolean().optional(),
	effectsApplied: z.boolean().optional(),
	error: z.object({
		code: z.string().optional(),
		effectsApplied: z.boolean().optional(),
	}).passthrough().optional(),
	result: z.object({
		status: z.string().optional(),
		effectsApplied: z.boolean().optional(),
		receipt: z.object({
			requestId: z.string().optional(),
			orcaSessionId: z.string().optional(),
		}).passthrough().optional(),
	}).passthrough().optional(),
}).passthrough();

const DEFINITE_NOT_DELIVERED_CODES: Record<string, true> = {
	retry_not_replayable: true,
	selector_not_found: true,
	invalid_argument: true,
	session_not_found: true,
	worktree_not_found: true,
	incompatible_runtime: true,
};

function extractSafeOrcaErrorCode(stdout: string): string | undefined {
	try {
		const parsed = orcaSendEnvelopeSchema.safeParse(JSON.parse(stdout));
		const code = parsed.success ? parsed.data.error?.code : undefined;
		return code && /^[a-z0-9_-]{1,64}$/.test(code) ? code : undefined;
	} catch {
		return undefined;
	}
}

function isDefiniteNotDelivered(sendRes: AutoClearCommandExecResult, errorCode: string | undefined): boolean {
	if (sendRes.code === 0) return false;
	if (sendRes.timedOut === true || sendRes.signal === "SIGTERM" || sendRes.signal === "SIGKILL") return false;
	let raw: unknown;
	try {
		raw = JSON.parse(sendRes.stdout);
	} catch {
		return false;
	}
	const parsed = orcaSendEnvelopeSchema.safeParse(raw);
	if (!parsed.success) return false;
	const effectsApplied = parsed.data.effectsApplied
		?? parsed.data.error?.effectsApplied
		?? parsed.data.result?.effectsApplied;
	if (effectsApplied === false) return true;
	if (effectsApplied === true) return false;
	return Boolean(errorCode && DEFINITE_NOT_DELIVERED_CODES[errorCode] === true);
}

function worktreePathFromId(worktreeId: string): string | null {
	const idx = worktreeId.indexOf("::");
	if (idx <= 0 || idx + 2 >= worktreeId.length) return null;
	return worktreeId.slice(idx + 2);
}

export async function verifyLocalOrcaChatTarget(
	orcaSessionId: string,
	expectedWorktree: string,
	exec: AutoClearExec = defaultAutoClearExec(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: true } | { ok: false; detail: string }> {
	const orcaBin = resolveOrcaCommand(env);
	const cleanEnv = sanitizeLocalOrcaEnv(env);
	const res = await exec(
		orcaBin,
		["agent", "show", "--id", `orca_session_id:${orcaSessionId}`, "--environment", "local", "--json"],
		{ timeoutMs: ORCA_SHOW_TIMEOUT_MS, env: cleanEnv },
	);
	if (res.code !== 0) {
		return { ok: false, detail: `orca agent show failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}` };
	}
	let rawJson: unknown;
	try {
		rawJson = JSON.parse(res.stdout);
	} catch {
		return { ok: false, detail: "orca agent show returned non-JSON output" };
	}
	const parsed = orcaShowEnvelopeSchema.safeParse(rawJson);
	if (!parsed.success || !parsed.data.ok || parsed.data.result?.kind !== "chat" || !parsed.data.result.places) {
		return { ok: false, detail: "orca agent show did not confirm a local chat session" };
	}
	const places = parsed.data.result.places;
	if (places.length !== 1) {
		return { ok: false, detail: `orca agent show returned ${places.length} places (expected exactly 1)` };
	}
	const place = places[0]!;
	if (place.kind !== "chat" || place.hostId !== "local" || place.agent !== "omp") {
		return { ok: false, detail: `unexpected place metadata (kind=${String(place.kind)}, hostId=${String(place.hostId)}, agent=${String(place.agent)})` };
	}
	const wtPath = typeof place.worktreeId === "string" ? worktreePathFromId(place.worktreeId) : null;
	if (!wtPath || canonicalPath(wtPath) !== canonicalPath(expectedWorktree)) {
		return { ok: false, detail: "orca chat worktree does not match the bound feat-flow worktree" };
	}
	return { ok: true };
}

export async function dispatchOrcaAutoClear(options: {
	view: Readonly<RunView>;
	sessionId: string;
	orcaSessionId: string;
	exec?: AutoClearExec | undefined;
	env?: NodeJS.ProcessEnv | undefined;
	now?: (() => string) | undefined;
	isStillCurrent?: (() => boolean) | undefined;
}): Promise<AutoClearDispatchResult> {
	const exec = options.exec ?? defaultAutoClearExec();
	const env = options.env ?? process.env;
	const now = options.now ?? (() => new Date().toISOString());
	const isStillCurrent = options.isStillCurrent ?? (() => true);
	const { view, sessionId, orcaSessionId } = options;
	const token = buildAutoClearToken(sessionId, view.revision);

	const initialState = readAutoClearState(view.commonDir, view.runId);
	if (initialState.lastDispatchedToken === token) {
		return { ok: false, reason: "already-dispatched", detail: `token ${token} already dispatched` };
	}

	const progressKey = await computeAutoClearProgressKey(view, options.exec, env);
	if (!isStillCurrent()) {
		return { ok: false, reason: "cancelled", detail: "session or clear generation changed during fingerprinting" };
	}
	if (progressKey === null) {
		return { ok: false, reason: "fingerprint-unavailable", detail: "git worktree progress fingerprint unavailable" };
	}

	const verified = await verifyLocalOrcaChatTarget(orcaSessionId, view.worktree, exec, env);
	if (!isStillCurrent()) {
		return { ok: false, reason: "cancelled", detail: "session or clear generation changed during target verification" };
	}
	if (!verified.ok) {
		return { ok: false, reason: "target-unverified", detail: verified.detail };
	}

	const commitAttempt = await withAutoClearStateLock(view.commonDir, view.runId, async (): Promise<
		{ proceed: true; state: OrcaAutoClearState; previousLastDispatchedToken: string | null }
		| { proceed: false; result: AutoClearDispatchResult }
	> => {
		if (!isStillCurrent()) {
			return { proceed: false, result: { ok: false, reason: "cancelled", detail: "session or clear generation changed before state write" } };
		}
		const liveState = readAutoClearState(view.commonDir, view.runId);
		if (liveState.lastDispatchedToken === token) {
			return { proceed: false, result: { ok: false, reason: "already-dispatched", detail: `token ${token} already dispatched` } };
		}
		const nextConsecutive = liveState.lastProgressKey !== null && liveState.lastProgressKey === progressKey
			? liveState.consecutiveWithoutProgress + 1
			: 0;
		if (nextConsecutive >= MAX_CONSECUTIVE_AUTO_CLEARS_WITHOUT_PROGRESS) {
			return {
				proceed: false,
				result: {
					ok: false,
					reason: "loop-cap",
					detail: `stopped after ${MAX_CONSECUTIVE_AUTO_CLEARS_WITHOUT_PROGRESS} consecutive auto-clears without repository/plan progress`,
				},
			};
		}
		if (view.phase === "alignment" && liveState.consecutiveAlignmentAutoClears >= MAX_CONSECUTIVE_ALIGNMENT_AUTO_CLEARS) {
			return {
				proceed: false,
				result: {
					ok: false,
					reason: "loop-cap",
					detail: `stopped after ${MAX_CONSECUTIVE_ALIGNMENT_AUTO_CLEARS} consecutive alignment auto-clears without human input`,
				},
			};
		}
		const previousLastDispatchedToken = liveState.lastDispatchedToken;
		// Reserve mutual exclusion via pending/dispatched tokens only; commit progress/cap counters
		// strictly after Orca accepts `agent send` so definite transport failures never burn budget.
		const nextState: OrcaAutoClearState = {
			...liveState,
			pendingToken: token,
			pendingRequestId: null,
			pendingSentAt: now(),
			lastDispatchedToken: token,
		};
		await writeAutoClearState(view.commonDir, view.runId, nextState);
		return { proceed: true, state: nextState, previousLastDispatchedToken };
	});
	if (!commitAttempt.proceed) return commitAttempt.result;

	if (!isStillCurrent()) {
		await withAutoClearStateLock(view.commonDir, view.runId, async () => {
			const live = readAutoClearState(view.commonDir, view.runId);
			if (live.pendingToken !== token && live.lastDispatchedToken !== token) return;
			await writeAutoClearState(view.commonDir, view.runId, {
				...live,
				pendingToken: live.pendingToken === token ? null : live.pendingToken,
				pendingRequestId: live.pendingToken === token ? null : live.pendingRequestId,
				pendingSentAt: live.pendingToken === token ? null : live.pendingSentAt,
				lastDispatchedToken: live.lastDispatchedToken === token
					? commitAttempt.previousLastDispatchedToken
					: live.lastDispatchedToken,
			});
		}).catch(() => {});
		return { ok: false, reason: "cancelled", detail: "session or clear generation changed before agent send" };
	}

	const orcaBin = resolveOrcaCommand(env);
	const cleanEnv = sanitizeLocalOrcaEnv(env);
	// Never pass --retry-request on initial dispatch: Orca reserves it strictly for replaying a previously issued server receipt.
	const sendRes = await exec(
		orcaBin,
		[
			"agent",
			"send",
			"--id",
			`orca_session_id:${orcaSessionId}`,
			"--environment",
			"local",
			"--text",
			`/feat-flow-clear --auto ${token}`,
			"--json",
		],
		{ timeoutMs: ORCA_SEND_TIMEOUT_MS, env: cleanEnv },
	);
	let sendOk = sendRes.code === 0;
	let serverRequestId: string | null = null;
	if (sendOk) {
		try {
			const body = orcaSendEnvelopeSchema.safeParse(JSON.parse(sendRes.stdout));
			if (!body.success || body.data.ok !== true) {
				sendOk = false;
			} else {
				const status = body.data.result?.status;
				const receiptSessionId = body.data.result?.receipt?.orcaSessionId;
				if (status !== "accepted") {
					sendOk = false;
				} else if (
					!receiptSessionId
					|| (receiptSessionId !== orcaSessionId && receiptSessionId !== `orca_session_id:${orcaSessionId}`)
				) {
					sendOk = false;
				} else {
					const rawRequestId = body.data.result?.receipt?.requestId?.trim();
					serverRequestId = rawRequestId ? rawRequestId : null;
				}
			}
		} catch {
			sendOk = false;
		}
	}
	if (!sendOk) {
		const errorCode = extractSafeOrcaErrorCode(sendRes.stdout);
		if (isDefiniteNotDelivered(sendRes, errorCode)) {
			await withAutoClearStateLock(view.commonDir, view.runId, async () => {
				const live = readAutoClearState(view.commonDir, view.runId);
				if (live.pendingToken !== token && live.lastDispatchedToken !== token) return;
				await writeAutoClearState(view.commonDir, view.runId, {
					...live,
					pendingToken: null,
					pendingRequestId: null,
					pendingSentAt: null,
					lastDispatchedToken: live.lastDispatchedToken === token
						? commitAttempt.previousLastDispatchedToken
						: live.lastDispatchedToken,
				});
			}).catch(() => {});
		} else {
			await markAutoClearCompleted(view.commonDir, view.runId, token).catch(() => {});
		}
		return {
			ok: false,
			reason: "send-failed",
			detail: `orca agent send failed (exit ${sendRes.code}): ${sendRes.stderr.trim() || sendRes.stdout.trim()}`,
			...(errorCode ? { errorCode } : {}),
		};
	}
	await withAutoClearStateLock(view.commonDir, view.runId, async () => {
		const live = readAutoClearState(view.commonDir, view.runId);
		const nextConsecutive = live.lastProgressKey !== null && live.lastProgressKey === progressKey
			? live.consecutiveWithoutProgress + 1
			: 0;
		const nextAlignmentConsecutive = view.phase === "alignment"
			? live.consecutiveAlignmentAutoClears + 1
			: 0;
		const clearPending = !isStillCurrent() && live.pendingToken === token;
		await writeAutoClearState(view.commonDir, view.runId, {
			...live,
			consecutiveWithoutProgress: nextConsecutive,
			consecutiveAlignmentAutoClears: nextAlignmentConsecutive,
			lastProgressKey: progressKey,
			...(clearPending
				? { pendingToken: null, pendingRequestId: null, pendingSentAt: null }
				: serverRequestId !== null && live.pendingToken === token
					? { pendingRequestId: serverRequestId }
					: {}),
		});
	}).catch(() => {});
	if (!isStillCurrent()) {
		return { ok: false, reason: "cancelled", detail: "session or clear generation changed while agent send was in flight" };
	}
	return { ok: true, token, requestId: serverRequestId };
}
