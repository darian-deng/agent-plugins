import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { z } from "zod";
import { sha256Hex, writeAtomic } from "./config";
import { buildGitLocalEnv } from "./github-auth";

const execFileAsync = promisify(execFile);
const HOST_INSTANCE_ID = randomUUID();

const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_PREVIEW_LEASE_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_WRITE_FILES = 64;
const MAX_WRITE_FILE_BYTES = 256 * 1024;
const MAX_WRITE_TOTAL_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_FILES = 200;
const MAX_SNAPSHOT_FILE_BYTES = 256 * 1024;
const MAX_SNAPSHOT_TOTAL_BYTES = 2 * 1024 * 1024;

const runIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);

const variantSchema = z.object({
	id: z.string().trim().min(1).max(64),
	name: z.string().trim().min(1).max(120),
	rationale: z.string().trim().min(1).max(1000),
}).strict();

const writeFileInputSchema = z.object({
	path: z.string().min(1).max(512),
	content: z.string(),
}).strict();

export const prototypeActionSchema = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("start"),
		question: z.string().trim().min(1).max(2000),
		variants: z.array(variantSchema).min(1).max(8),
	}).strict(),
	z.object({
		action: z.literal("write"),
		files: z.array(writeFileInputSchema).min(1).max(MAX_WRITE_FILES),
	}).strict(),
	z.object({
		action: z.literal("run"),
		argv: z.array(z.string().min(1).max(2000)).min(1).max(64),
		preview: z.boolean().optional(),
		port: z.number().int().min(1).max(65535).optional(),
	}).strict(),
	z.object({
		action: z.literal("stop"),
	}).strict(),
	z.object({
		action: z.literal("complete"),
		notes: z.string().trim().min(1).max(8000),
		componentRefs: z.array(z.string().trim().min(1).max(512)).max(128),
		states: z.array(z.string().trim().min(1).max(512)).max(64),
		assumptions: z.array(z.string().trim().min(1).max(512)).max(64),
	}).strict(),
	z.object({
		action: z.literal("discard"),
	}).strict(),
	z.object({
		action: z.literal("status"),
	}).strict(),
]);

export type PrototypeAction = z.infer<typeof prototypeActionSchema>;

export const prototypeReferenceSchema = z.object({
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	selectionDigest: z.string().regex(/^[a-f0-9]{64}$/),
	selectedId: z.string().min(1).max(64),
	summary: z.string().min(1).max(4000),
}).strict();

export type PrototypeReference = z.infer<typeof prototypeReferenceSchema>;

export type PrototypeLifecyclePhase = "preparing" | "active" | "stopping" | "completed" | "abandoned" | "unknown";

export interface PrototypeLifecycleEvent {
	action: PrototypeAction["action"] | "stop-teardown";
	stage: "prepare" | "settle" | "fail";
	state: PrototypeLifecyclePhase;
	hasProcess?: boolean;
	pid?: number | null;
	command?: string | null;
	snapshotDigest?: string | null;
	selectionDigest?: string | null;
	selectedId?: string | null;
	detail?: string;
}

export interface PrototypeStorageContext {
	commonDir: string;
	runId: string;
	onLifecycle?: ((event: PrototypeLifecycleEvent) => Promise<void> | void) | undefined;
}

export interface PrototypeContext extends PrototypeStorageContext {
	worktree: string;
	/** Host-only owner/session/context binding; never accepted from prototype actions. */
	executionAuthority: string;
	confirm(title: string, message: string): Promise<boolean>;
	select(title: string, options: string[]): Promise<string | undefined>;
	hasUI: boolean;
	isCurrent?: (() => boolean) | undefined;
}

export interface PrototypeSummary {
	status: "active" | "completed" | "discarded";
	lifecycleState: PrototypeLifecyclePhase;
	active: boolean;
	runId: string;
	question: string;
	variants: Array<{ id: string; name: string; rationale: string }>;
	baseHead: string;
	prototypeWorktree: string;
	previewUrl: string | null;
	previewPort: number | null;
	previewPid: number | null;
	previewRunning: boolean;
	previewListeningVerified: boolean;
	hasLiveProcess: boolean;
	liveProcessUnknown: boolean;
	selectedId: string | null;
	snapshotDigest: string | null;
	selectionDigest: string | null;
	selectedRef: PrototypeReference | null;
	lockfileChanged: boolean;
	message: string;
}

export interface PrototypeActionResult {
	message: string;
	reference?: PrototypeReference;
	hasProcess?: boolean;
	processExitedCleanly?: boolean;
}

const persistedProcessSchema = z.object({
	pid: z.number().int().positive(),
	pgid: z.number().int().positive().nullable(),
	hostInstanceId: z.string().min(1),
	processToken: z.string().min(1),
	argv: z.array(z.string()),
	preview: z.boolean(),
	port: z.number().int().min(1).max(65535).nullable(),
	url: z.string().nullable(),
	listeningVerified: z.boolean().default(false),
	startedAt: z.string(),
	leaseExpiresAt: z.string(),
}).strict();

const completedReceiptSchema = z.object({
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	selectionDigest: z.string().regex(/^[a-f0-9]{64}$/),
	selectedId: z.string().min(1),
	selectedName: z.string().min(1),
	summary: z.string().min(1),
	notes: z.string(),
	componentRefs: z.array(z.string()),
	states: z.array(z.string()),
	assumptions: z.array(z.string()),
	lockfileChanged: z.boolean(),
	changedLockfiles: z.array(z.string()),
	baseHead: z.string().regex(/^[a-f0-9]{40,64}$/),
	completedAt: z.string(),
}).strict();

const prototypeRecordSchema = z.object({
	schemaVersion: z.literal(1),
	runId: runIdSchema,
	commonDir: z.string().min(1),
	status: z.enum(["active", "completed", "discarded"]),
	lifecycleState: z.enum(["preparing", "active", "stopping", "completed", "abandoned", "unknown"]),
	attempt: z.number().int().positive(),
	question: z.string().min(1),
	variants: z.array(variantSchema).min(1),
	baseHead: z.string().regex(/^[a-f0-9]{40,64}$/),
	prototypeWorktree: z.string().min(1),
	activeProcess: persistedProcessSchema.nullable(),
	lastPreviewTreeDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable().default(null),
	sourceModifiedDuringPreview: z.boolean().default(false),
	completed: completedReceiptSchema.nullable(),
	startedAt: z.string(),
	updatedAt: z.string(),
}).strict();

type PrototypeRecord = z.infer<typeof prototypeRecordSchema>;

const snapshotFileEntrySchema = z.object({
	path: z.string().min(1),
	kind: z.enum(["tracked-modified", "tracked-added", "tracked-renamed", "tracked-deleted", "untracked"]),
	origPath: z.string().min(1).nullable().optional(),
	mode: z.string().nullable(),
	sha256: z.string(),
	size: z.number().int().nonnegative(),
	encoding: z.enum(["utf8", "base64"]),
	content: z.string(),
}).strict();

const prototypeSnapshotSchema = z.object({
	schemaVersion: z.literal(1),
	runId: runIdSchema,
	baseHead: z.string().regex(/^[a-f0-9]{40,64}$/),
	question: z.string().min(1),
	variants: z.array(variantSchema).min(1),
	alternativesDigest: z.string().regex(/^[a-f0-9]{64}$/),
	selectedId: z.string().min(1),
	selectedName: z.string().min(1),
	notes: z.string().min(1),
	componentRefs: z.array(z.string()),
	states: z.array(z.string()),
	assumptions: z.array(z.string()),
	trackedDiff: z.string(),
	files: z.array(snapshotFileEntrySchema),
	changedLockfiles: z.array(z.string()),
	lockfileChanged: z.boolean(),
	notMerged: z.literal(true),
}).strict();

const selectionCertificateSchema = z.object({
	schemaVersion: z.literal(1),
	runId: runIdSchema,
	snapshotDigest: z.string().regex(/^[a-f0-9]{64}$/),
	alternativeId: z.string().min(1),
	alternativesDigest: z.string().regex(/^[a-f0-9]{64}$/),
	selectedBy: z.literal("native-ui"),
}).strict();

interface LiveManagedProcess {
	runKey: string;
	processToken: string;
	pid: number;
	pgid: number | null;
	child: ChildProcess;
	watchdog: ChildProcess | null;
	leaseTimer: ReturnType<typeof setTimeout> | null;
	preview: boolean;
	port: number | null;
	url: string | null;
	listeningVerified: boolean;
	argv: string[];
	exited: boolean;
	stopping: boolean;
	startupProbePending: boolean;
	cancelledByStop: boolean;
	exitCode: number | null;
	exitSignal: NodeJS.Signals | null;
	exitPromise: Promise<void>;
	cancelPromise: Promise<void>;
	resolveCancel: () => void;
	teardownPromise: Promise<boolean> | null;
	stdout: BoundedOutput;
	stderr: BoundedOutput;
}

class BoundedOutput {
	#chunks: Buffer[] = [];
	#bytes = 0;
	#truncated = false;
	readonly #maxBytes: number;

	constructor(maxBytes = MAX_OUTPUT_BYTES) {
		this.#maxBytes = maxBytes;
	}

	append(chunk: Buffer | string): void {
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		if (buf.length === 0) return;
		if (this.#bytes >= this.#maxBytes) {
			this.#truncated = true;
			return;
		}
		const remaining = this.#maxBytes - this.#bytes;
		if (buf.length > remaining) {
			this.#chunks.push(buf.subarray(0, remaining));
			this.#bytes += remaining;
			this.#truncated = true;
			return;
		}
		this.#chunks.push(buf);
		this.#bytes += buf.length;
	}

	text(): string {
		const raw = Buffer.concat(this.#chunks).toString("utf8");
		return this.#truncated ? `${raw}\n… [output truncated]` : raw;
	}
}

interface PrototypeExecutionConsent {
	executionAuthority: string;
	attempt: number;
	prototypeWorktree: string;
	baseHead: string;
}

// Deliberately process-local: persisted activity records are not execution authorization.
const executionConsents = new Map<string, PrototypeExecutionConsent>();

const EXECUTION_CONSENT_SCOPE = [
	"Authorize any subsequent prototype.run command for this activity without separate command confirmations, not only installation, build, preview, or browser commands.",
	"SECURITY WARNING: Commands run directly with full local user machine rights, full network access, inherited environment credentials, and possible writes outside the prototype worktree. They may delete files, write the main project, push, or publish; the host will NOT intercept these effects command by command. The isolated git worktree is NOT an OS security sandbox. No node_modules symlink will be created.",
	"This authorization does not approve flow-level push/PR intents, Gate 1, final variant selection, or snapshot approval; their separate gates do not technically restrict the actual side effects of arbitrary run commands.",
	"Valid until this activity is completed/discarded, the context is cleared/switched, the owner changes, or this host process exits. Stopping a preview alone does not end authorization. The preview's 15-minute lease is NOT the authorization lifetime.",
].join("\n");

const liveProcesses = new Map<string, LiveManagedProcess>();
const runActionMutexes = new Map<string, Promise<void>>();
const teardownEpochs = new Map<string, number>();
let exitHookRegistered = false;

function ensureExitHook(): void {
	if (exitHookRegistered) return;
	exitHookRegistered = true;
	process.once("exit", () => {
		// Only terminate live processes owned by THIS host instance; never touch persisted foreign PIDs.
		// On POSIX, negative-PID process-group signaling kills leader + descendants even if leader exited;
		// on Windows, POSIX PGIDs do not exist and there is no parent-death group guarantee.
		for (const live of liveProcesses.values()) {
			try {
				if (live.watchdog && !live.watchdog.killed) {
					try { live.watchdog.kill("SIGKILL"); } catch { /* ignore */ }
				}
				if (process.platform !== "win32" && live.pgid) {
					try { process.kill(-live.pgid, "SIGKILL"); } catch { /* ignore */ }
				}
				if (!live.exited) {
					try { live.child.kill("SIGKILL"); } catch { /* ignore */ }
				}
			} catch { /* ignore */ }
		}
	});
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>).sort();
	const entries = keys
		.filter(key => (value as Record<string, unknown>)[key] !== undefined)
		.map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
	return `{${entries.join(",")}}`;
}

function sha256BytesHex(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function missing(error: unknown): boolean {
	return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function resolveCommonDirSync(commonDir: string): string {
	const resolved = resolve(commonDir);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

interface PrototypeStoragePaths {
	resolvedCommonDir: string;
	validRunId: string;
	runKey: string;
	runDir: string;
	recordPath: string;
	lockPath: string;
	snapshotsDir: string;
	selectionsDir: string;
}

function storagePaths(commonDir: string, runId: string): PrototypeStoragePaths {
	const validRunId = runIdSchema.parse(runId);
	const resolvedCommonDir = resolveCommonDirSync(commonDir);
	const runDir = join(resolvedCommonDir, "omp-feat-flow", "runs", validRunId);
	return {
		resolvedCommonDir,
		validRunId,
		runKey: `${resolvedCommonDir}\0${validRunId}`,
		runDir,
		recordPath: join(runDir, "prototype.json"),
		lockPath: join(runDir, "prototype.lock"),
		snapshotsDir: join(runDir, "prototype-snapshots"),
		selectionsDir: join(runDir, "prototype-selections"),
	};
}

async function withRunActionLock<T>(runKey: string, fn: () => Promise<T>): Promise<T> {
	const previous = runActionMutexes.get(runKey) ?? Promise.resolve();
	const { promise: current, resolve: release } = Promise.withResolvers<void>();
	const chained = previous.then(() => current, () => current);
	runActionMutexes.set(runKey, chained);
	await previous.catch(() => {});
	try {
		return await fn();
	} finally {
		release();
		if (runActionMutexes.get(runKey) === chained) {
			runActionMutexes.delete(runKey);
		}
	}
}

function readPrototypeRecordSync(recordPath: string): PrototypeRecord | null {
	let raw: string;
	try {
		raw = readFileSync(recordPath, "utf8");
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
	const parsed = JSON.parse(raw) as unknown;
	return prototypeRecordSchema.parse(parsed);
}

async function writePrototypeRecord(paths: PrototypeStoragePaths, record: PrototypeRecord): Promise<void> {
	await mkdir(paths.runDir, { recursive: true, mode: 0o700 });
	await writeAtomic(paths.recordPath, JSON.stringify(record, null, 2) + "\n");
}

async function withRecordFileLock<T>(paths: PrototypeStoragePaths, fn: () => Promise<T>): Promise<T> {
	await mkdir(paths.runDir, { recursive: true, mode: 0o700 });
	return withFileLock(paths.lockPath, fn, { retries: 50, retryDelayMs: 10 });
}

async function emitLifecycle(
	context: PrototypeStorageContext,
	event: PrototypeLifecycleEvent,
): Promise<void> {
	if (!context.onLifecycle) return;
	await context.onLifecycle(event);
}

export function revokePrototypeExecutionConsent(context: PrototypeStorageContext, executionAuthority: string): void {
	const { runKey } = storagePaths(context.commonDir, context.runId);
	if (executionConsents.get(runKey)?.executionAuthority === executionAuthority) {
		executionConsents.delete(runKey);
	}
}

function sameExecutionActivity(
	record: PrototypeRecord | null,
	binding: Pick<PrototypeExecutionConsent, "attempt" | "prototypeWorktree" | "baseHead">,
): record is PrototypeRecord {
	return record !== null
		&& record.status === "active"
		&& record.attempt === binding.attempt
		&& record.prototypeWorktree === binding.prototypeWorktree
		&& record.baseHead === binding.baseHead;
}

function hasExecutionConsent(paths: PrototypeStoragePaths, authority: string, record: PrototypeRecord | null): boolean {
	const grant = executionConsents.get(paths.runKey);
	return grant !== undefined && grant.executionAuthority === authority && sameExecutionActivity(record, grant);
}

function assertExecutionActivity(
	context: PrototypeContext,
	paths: PrototypeStoragePaths,
	epoch: number,
	binding: PrototypeExecutionConsent,
): PrototypeRecord {
	assertCurrent(context, epoch, paths.runKey);
	if (context.executionAuthority !== binding.executionAuthority) {
		throw new Error("Prototype execution authority changed while action was pending.");
	}
	const fresh = readPrototypeRecordSync(paths.recordPath);
	if (!sameExecutionActivity(fresh, binding)) {
		throw new Error("Prototype activity status, worktree, attempt, or base HEAD changed while action was pending.");
	}
	return fresh;
}

function assertCurrent(context: PrototypeContext, initialTeardownEpoch: number, runKey: string): void {
	if (context.isCurrent && !context.isCurrent()) {
		revokePrototypeExecutionConsent(context, context.executionAuthority);
		throw new Error("Run is no longer current; prototype action aborted.");
	}
	if ((teardownEpochs.get(runKey) ?? 0) !== initialTeardownEpoch) {
		throw new Error("Prototype was stopped or disposed while action was pending; aborted.");
	}
}

async function gitCmd(cwd: string, args: string[], timeoutMs = 15_000): Promise<string> {
	const { stdout } = await execFileAsync("git", [
		"--no-optional-locks",
		"-c", "core.fsmonitor=false",
		"-c", "diff.external=",
		...args,
	], {
		cwd,
		env: { ...buildGitLocalEnv(), GIT_OPTIONAL_LOCKS: "0" },
		maxBuffer: 16 * 1024 * 1024,
		timeout: timeoutMs,
	});
	return stdout;
}

function isWithinOrEqual(candidate: string, ancestor: string): boolean {
	return candidate === ancestor || candidate.startsWith(ancestor + sep);
}

const SENSITIVE_EXTENSIONS: readonly string[] = [
	".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".crt", ".cer", ".der", ".secret",
];
const SENSITIVE_BASENAMES: Record<string, true> = {
	".env": true,
	".npmrc": true,
	".netrc": true,
	".pypirc": true,
	"credentials.json": true,
	"secrets.json": true,
	"secrets.yaml": true,
	"secrets.yml": true,
	"secrets.toml": true,
};
const SENSITIVE_KEY_PREFIXES = ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"];
const DEPENDENCY_OR_BUILD_DIRS: Record<string, true> = {
	"node_modules": true,
	".pnpm-store": true,
	".yarn": true,
};
const LOCKFILE_BASENAMES: Record<string, true> = {
	"package-lock.json": true,
	"bun.lock": true,
	"bun.lockb": true,
	"pnpm-lock.yaml": true,
	"yarn.lock": true,
	"Cargo.lock": true,
	"poetry.lock": true,
	"uv.lock": true,
	"Gemfile.lock": true,
	"go.sum": true,
	"composer.lock": true,
	"Pipfile.lock": true,
};

function isSensitiveSegmentOrName(relPath: string): string | null {
	const segments = relPath.split("/");
	for (const seg of segments) {
		if (seg.toLowerCase() === ".git") return `".git" path segment in "${relPath}"`;
	}
	const base = basename(relPath).toLowerCase();
	if (base === ".env" || base.startsWith(".env.")) {
		return `environment secret file "${relPath}"`;
	}
	if (SENSITIVE_BASENAMES[base] === true) {
		return `sensitive credential file "${relPath}"`;
	}
	for (const prefix of SENSITIVE_KEY_PREFIXES) {
		if (base === prefix || base.startsWith(`${prefix}.`)) {
			return `private key file "${relPath}"`;
		}
	}
	for (const ext of SENSITIVE_EXTENSIONS) {
		if (base.endsWith(ext)) {
			return `key/certificate file "${relPath}"`;
		}
	}
	return null;
}

function assertSafeProtoWritePath(protoWorktree: string, rawPath: string): { relPath: string; targetPath: string } {
	if (rawPath.includes("\0")) {
		throw new Error("Invalid prototype file path: NUL byte is not allowed.");
	}
	if (isAbsolute(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("\\") || /^[a-zA-Z]:/.test(rawPath)) {
		throw new Error(`Refusing prototype write outside worktree: "${rawPath}" must be a relative path.`);
	}
	if (rawPath.includes("\\")) {
		throw new Error(`Invalid prototype file path "${rawPath}": backslashes are not allowed.`);
	}
	const segments = rawPath.split("/");
	if (segments.length === 0 || segments.some(s => s === "" || s === "." || s === "..")) {
		throw new Error(`Refusing prototype write traversal path "${rawPath}".`);
	}
	const relPath = segments.join("/");
	const sensitiveReason = isSensitiveSegmentOrName(relPath);
	if (sensitiveReason) {
		throw new Error(`Refusing prototype write to ${sensitiveReason}.`);
	}
	if (segments.some(seg => DEPENDENCY_OR_BUILD_DIRS[seg.toLowerCase()] === true)) {
		throw new Error(`Refusing prototype write inside dependency directory "${relPath}".`);
	}
	const root = realpathSync(resolve(protoWorktree));
	const targetPath = resolve(root, ...segments);
	if (!isWithinOrEqual(targetPath, root) || targetPath === root) {
		throw new Error(`Refusing prototype write outside worktree: "${rawPath}".`);
	}

	let current = root;
	for (let i = 0; i < segments.length; i += 1) {
		current = join(current, segments[i]!);
		let st: Stats;
		try {
			st = lstatSync(current);
		} catch (error) {
			if (missing(error)) break;
			throw error;
		}
		if (st.isSymbolicLink()) {
			throw new Error(`Refusing prototype write through symlink "${relPath}" (at "${current}").`);
		}
		if (i < segments.length - 1 && !st.isDirectory()) {
			throw new Error(`Refusing prototype write "${relPath}": parent "${current}" is not a directory.`);
		}
	}

	return { relPath, targetPath };
}

interface PorcelainEntry {
	xy: string;
	path: string;
	origPath?: string;
}

function parsePorcelainZ(raw: string): PorcelainEntry[] {
	const entries: PorcelainEntry[] = [];
	const parts = raw.split("\0");
	for (let i = 0; i < parts.length; i += 1) {
		const token = parts[i];
		if (!token) continue;
		if (token.length < 4 || token[2] !== " ") {
			throw new Error(`Unexpected git status porcelain record: ${JSON.stringify(token)}`);
		}
		const xy = token.slice(0, 2);
		const path = token.slice(3);
		const isRenameOrCopy = xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C";
		if (isRenameOrCopy) {
			const origPath = parts[i + 1];
			i += 1;
			entries.push(origPath !== undefined ? { xy, path, origPath } : { xy, path });
		} else {
			entries.push({ xy, path });
		}
	}
	return entries;
}

function assertContainedSnapshotFile(root: string, relPath: string): { target: string; isSymlink: boolean } {
	const segments = relPath.split("/");
	if (relPath.includes("\0") || relPath.startsWith("/") || segments.some(s => s === "" || s === "." || s === "..")) {
		throw new Error(`Refusing completion: unsafe path "${relPath}" in prototype worktree.`);
	}
	const sensitiveReason = isSensitiveSegmentOrName(relPath);
	if (sensitiveReason) {
		throw new Error(`Refusing completion before copying ${sensitiveReason}. Remove or gitignore sensitive files before completing.`);
	}
	if (segments.some(seg => DEPENDENCY_OR_BUILD_DIRS[seg.toLowerCase()] === true)) {
		throw new Error(`Refusing completion before copying unignored dependency directory "${relPath}". Add it to .gitignore or remove it first.`);
	}
	let cur = root;
	let targetIsSymlink = false;
	for (let i = 0; i < segments.length; i += 1) {
		cur = join(cur, segments[i]!);
		const st = lstatSync(cur);
		if (st.isSymbolicLink()) {
			let resolved: string;
			try {
				resolved = realpathSync(cur);
			} catch {
				throw new Error(`Refusing completion: broken symlink "${relPath}" in prototype worktree.`);
			}
			if (!isWithinOrEqual(resolved, root)) {
				throw new Error(`Refusing completion: symlink "${relPath}" resolves outside the prototype worktree.`);
			}
			if (i < segments.length - 1) {
				throw new Error(`Refusing completion: symlinked directory "${relPath}" in prototype worktree.`);
			}
			targetIsSymlink = true;
			const targetRel = resolved === root ? "" : resolved.slice(root.length + 1).split(sep).join("/");
			if (targetRel) {
				const targetSensitive = isSensitiveSegmentOrName(targetRel);
				if (targetSensitive) {
					throw new Error(`Refusing completion: symlink "${relPath}" targets ${targetSensitive}.`);
				}
			}
		}
	}
	return { target: cur, isSymlink: targetIsSymlink };
}

interface CollectedSnapshotData {
	trackedDiff: string;
	files: Array<z.infer<typeof snapshotFileEntrySchema>>;
	changedLockfiles: string[];
	lockfileChanged: boolean;
	totalBytes: number;
	fingerprint: string;
}

async function assertNoHiddenTrackedFlags(root: string): Promise<void> {
	const raw = await gitCmd(root, ["ls-files", "-v", "-z"]);
	for (const entry of raw.split("\0")) {
		if (!entry || entry.length < 3 || entry[1] !== " ") continue;
		const tag = entry[0]!;
		if (tag === "S" || (tag >= "a" && tag <= "z")) {
			throw new Error(
				`Refusing completion: tracked file "${entry.slice(2)}" has hidden git index flag (${tag}: assume-unchanged/skip-worktree). Clear index flags before completing.`,
			);
		}
	}
}

type SnapshotEntryKind = z.infer<typeof snapshotFileEntrySchema>["kind"];

function entryKindFromPorcelain(xy: string): Exclude<SnapshotEntryKind, "tracked-deleted"> {
	return xy === "??"
		? "untracked"
		: xy[0] === "A"
			? "tracked-added"
			: xy[0] === "R" || xy[1] === "R"
				? "tracked-renamed"
				: "tracked-modified";
}

interface FingerprintEntry {
	kind: SnapshotEntryKind;
	path: string;
	origPath?: string | null | undefined;
	mode: string | null;
	sha256: string;
}

function fingerprintFromSnapshotData(
	files: readonly FingerprintEntry[],
	trackedDiff: string,
): string {
	const canonicalItems = files
		.map(f => ({
			kind: f.kind,
			path: f.path,
			origPath: f.origPath ?? null,
			mode: f.mode,
			sha256: f.sha256,
		}))
		.sort((a, b) => a.path.localeCompare(b.path));
	return sha256Hex(canonicalJson({
		files: canonicalItems,
		trackedDiffDigest: sha256Hex(trackedDiff),
	}));
}

function assertSafeRenameOriginPath(origPath: string): void {
	const segments = origPath.split("/");
	if (origPath.includes("\0") || origPath.startsWith("/") || segments.some(s => s === "" || s === "." || s === "..")) {
		throw new Error(`Refusing completion: unsafe rename origin path "${origPath}" in prototype worktree.`);
	}
	const sensitiveOrigin = isSensitiveSegmentOrName(origPath);
	if (sensitiveOrigin) {
		throw new Error(`Refusing completion before reading diff: rename/copy origin involves ${sensitiveOrigin}.`);
	}
	if (segments.some(seg => DEPENDENCY_OR_BUILD_DIRS[seg.toLowerCase()] === true)) {
		throw new Error(`Refusing completion before reading diff: rename/copy origin "${origPath}" is inside a dependency directory.`);
	}
}

async function collectSnapshotData(protoWorktree: string, expectedBaseHead: string): Promise<CollectedSnapshotData> {
	const root = realpathSync(resolve(protoWorktree));
	const currentHead = (await gitCmd(root, ["rev-parse", "--verify", "HEAD"])).trim().toLowerCase();
	if (currentHead !== expectedBaseHead) {
		throw new Error(
			`Refusing completion: prototype worktree HEAD (${currentHead}) differs from base HEAD (${expectedBaseHead}); commits inside prototype worktree would omit changes from HEAD diff.`,
		);
	}
	await assertNoHiddenTrackedFlags(root);
	const porcelainRaw = await gitCmd(root, ["status", "--porcelain=v1", "-z", "-uall"]);
	const entries = parsePorcelainZ(porcelainRaw);
	if (entries.length > MAX_SNAPSHOT_FILES) {
		throw new Error(`Refusing completion: ${entries.length} changed/untracked files exceed the ${MAX_SNAPSHOT_FILES}-file snapshot cap.`);
	}

	type SnapshotPlanItem =
		| { kind: "tracked-deleted"; relPath: string; origPath: string | null }
		| {
			kind: "tracked-modified" | "tracked-added" | "tracked-renamed" | "untracked";
			relPath: string;
			origPath: string | null;
			target: string;
			isSymlink: boolean;
			modeStr: string;
			statSize: number;
			statMtimeMs: number;
		};

	const lockfiles = new Set<string>();
	const planItems: SnapshotPlanItem[] = [];
	let totalBytes = 0;

	// Pass 1: enumerate and validate path/origPath/sensitivity/symlink/size caps BEFORE reading any file content or diff.
	for (const entry of entries) {
		const relPath = entry.path;
		const origPath = entry.origPath ?? null;
		if (origPath !== null) {
			assertSafeRenameOriginPath(origPath);
		}
		if (LOCKFILE_BASENAMES[basename(relPath)] === true) {
			lockfiles.add(relPath);
		}
		if (origPath && LOCKFILE_BASENAMES[basename(origPath)] === true) {
			lockfiles.add(origPath);
		}

		const isDeletedInWorktree = entry.xy[1] === "D" || (entry.xy[0] === "D" && entry.xy[1] === " ");
		if (isDeletedInWorktree) {
			const sensitiveDel = isSensitiveSegmentOrName(relPath);
			if (sensitiveDel) {
				throw new Error(`Refusing completion: sensitive path "${relPath}" appears in tracked changes.`);
			}
			planItems.push({ kind: "tracked-deleted", relPath, origPath });
			continue;
		}

		const { target, isSymlink } = assertContainedSnapshotFile(root, relPath);
		const st = lstatSync(target);
		if (!isSymlink && !st.isFile()) {
			throw new Error(`Refusing completion: non-regular entry "${relPath}" cannot be snapshotted.`);
		}
		if (st.size > MAX_SNAPSHOT_FILE_BYTES) {
			throw new Error(
				`Refusing completion before copying "${relPath}": size ${st.size} bytes exceeds per-file cap (${MAX_SNAPSHOT_FILE_BYTES} bytes).`,
			);
		}
		totalBytes += st.size;
		if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
			throw new Error(
				`Refusing completion before copying "${relPath}": total snapshot size exceeds ${MAX_SNAPSHOT_TOTAL_BYTES} bytes.`,
			);
		}

		const kind = entryKindFromPorcelain(entry.xy);
		const modeStr = isSymlink ? "120000" : ((st.mode & 0o111) !== 0 ? "100755" : "100644");
		planItems.push({
			kind,
			relPath,
			origPath,
			target,
			isSymlink,
			modeStr,
			statSize: st.size,
			statMtimeMs: st.mtimeMs,
		});
	}

	// Pass 2: read exact bytes (utf8 or base64 for binaries) and tracked git diff.
	const files: Array<z.infer<typeof snapshotFileEntrySchema>> = [];
	for (const item of planItems) {
		if (item.kind === "tracked-deleted") {
			files.push({
				path: item.relPath,
				kind: "tracked-deleted",
				...(item.origPath !== null ? { origPath: item.origPath } : {}),
				mode: null,
				sha256: "",
				size: 0,
				encoding: "utf8",
				content: "",
			});
			continue;
		}
		const buf = item.isSymlink
			? Buffer.from(readlinkSync(item.target), "utf8")
			: readFileSync(item.target);
		if (buf.length > MAX_SNAPSHOT_FILE_BYTES) {
			throw new Error(`Refusing completion: "${item.relPath}" grew past per-file cap while reading.`);
		}
		let decoded: string | null = null;
		if (!buf.includes(0)) {
			try {
				decoded = new TextDecoder("utf-8", { fatal: true }).decode(buf);
			} catch {
				decoded = null;
			}
		}
		files.push({
			path: item.relPath,
			kind: item.kind,
			...(item.origPath !== null ? { origPath: item.origPath } : {}),
			mode: item.modeStr,
			sha256: sha256BytesHex(buf),
			size: buf.length,
			encoding: decoded !== null ? "utf8" : "base64",
			content: decoded !== null ? decoded : buf.toString("base64"),
		});
	}

	const trackedDiff = await gitCmd(root, ["diff", "--no-ext-diff", "HEAD"]);
	if (Buffer.byteLength(trackedDiff, "utf8") > MAX_SNAPSHOT_TOTAL_BYTES) {
		throw new Error(`Refusing completion: tracked git diff exceeds ${MAX_SNAPSHOT_TOTAL_BYTES} bytes.`);
	}

	// Coherence check: ensure status and file stats remained unchanged while reading file bytes and git diff.
	const porcelainAfter = await gitCmd(root, ["status", "--porcelain=v1", "-z", "-uall"]);
	if (porcelainAfter !== porcelainRaw) {
		throw new Error("Refusing completion: prototype worktree status changed during snapshot collection.");
	}
	for (const item of planItems) {
		if (item.kind === "tracked-deleted") continue;
		const stAfter = lstatSync(item.target);
		if (stAfter.size !== item.statSize || stAfter.mtimeMs !== item.statMtimeMs) {
			throw new Error(`Refusing completion: "${item.relPath}" changed during snapshot collection.`);
		}
	}

	files.sort((a, b) => a.path.localeCompare(b.path));
	const changedLockfiles = [...lockfiles].sort();
	return {
		trackedDiff,
		files,
		changedLockfiles,
		lockfileChanged: changedLockfiles.length > 0,
		totalBytes,
		fingerprint: fingerprintFromSnapshotData(files, trackedDiff),
	};
}

async function computeWorktreeFingerprint(protoWorktree: string): Promise<string> {
	const root = realpathSync(resolve(protoWorktree));
	const porcelainRaw = await gitCmd(root, ["status", "--porcelain=v1", "-z", "-uall"]);
	const entries = parsePorcelainZ(porcelainRaw);
	const items: FingerprintEntry[] = [];
	for (const entry of entries) {
		const origPath = entry.origPath ?? null;
		const isDeleted = entry.xy[1] === "D" || (entry.xy[0] === "D" && entry.xy[1] === " ");
		if (isDeleted) {
			items.push({ kind: "tracked-deleted", path: entry.path, origPath, mode: null, sha256: "" });
			continue;
		}
		const kind = entryKindFromPorcelain(entry.xy);
		const target = resolve(root, entry.path);
		try {
			const st = lstatSync(target);
			if (st.isSymbolicLink()) {
				const buf = Buffer.from(readlinkSync(target), "utf8");
				items.push({ kind, path: entry.path, origPath, mode: "120000", sha256: sha256BytesHex(buf) });
			} else if (st.isFile()) {
				const modeStr = (st.mode & 0o111) !== 0 ? "100755" : "100644";
				const buf = st.size <= MAX_SNAPSHOT_FILE_BYTES ? readFileSync(target) : Buffer.from(`OVERSIZE:${st.size}`);
				items.push({ kind, path: entry.path, origPath, mode: modeStr, sha256: sha256BytesHex(buf) });
			} else {
				items.push({ kind, path: entry.path, origPath, mode: null, sha256: `NONFILE:${st.mode}` });
			}
		} catch {
			items.push({ kind, path: entry.path, origPath, mode: null, sha256: "UNREADABLE" });
		}
	}
	const trackedDiff = await gitCmd(root, ["diff", "--no-ext-diff", "HEAD"]);
	return fingerprintFromSnapshotData(items, trackedDiff);
}

async function allocateFreeLoopbackPort(): Promise<number> {
	const { promise, resolve: resolvePort, reject: rejectPort } = Promise.withResolvers<number>();
	const server = createServer();
	server.unref();
	server.on("error", rejectPort);
	server.listen(0, "127.0.0.1", () => {
		const addr = server.address();
		if (addr && typeof addr === "object") {
			const port = addr.port;
			server.close(() => resolvePort(port));
		} else {
			server.close(() => rejectPort(new Error("Failed to allocate an ephemeral loopback port.")));
		}
	});
	return promise;
}

function getCommandTimeoutMs(): number {
	const raw = Number(process.env.OMP_FEAT_FLOW_PROTOTYPE_CMD_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_COMMAND_TIMEOUT_MS;
}

function getPreviewLeaseMs(): number {
	const raw = Number(process.env.OMP_FEAT_FLOW_PROTOTYPE_LEASE_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PREVIEW_LEASE_MS;
}

const WATCHDOG_SCRIPT = [
	"const pid = Number(process.env.OMP_WATCHDOG_PID);",
	"const leaseMs = Number(process.env.OMP_WATCHDOG_LEASE_MS);",
	"const killG = (sig) => {",
	"  try { process.kill(-pid, sig); } catch {}",
	"  try { process.kill(pid, sig); } catch {}",
	"};",
	"let done = false;",
	"const shutdown = () => {",
	"  if (done) return; done = true;",
	"  killG('SIGTERM');",
	"  setTimeout(() => { killG('SIGKILL'); process.exit(0); }, 400).unref();",
	"};",
	"if (!Number.isFinite(pid) || pid <= 0) process.exit(0);",
	"if (Number.isFinite(leaseMs) && leaseMs > 0) setTimeout(shutdown, leaseMs).unref();",
	"process.stdin.resume();",
	"process.stdin.on('end', shutdown);",
	"process.stdin.on('close', shutdown);",
	"process.stdin.on('error', shutdown);",
].join("\n");

/**
 * Best-effort parent-death watchdog for POSIX process groups.
 * Known limits: (1) a brief race window exists between spawning the child and connecting the watchdog pipe
 * if the host receives SIGKILL immediately after spawn; (2) descendants that explicitly call `setsid()` or
 * join a new PGID escape `-pgid` group signaling; (3) Windows lacks POSIX PGIDs and parent-death pipes,
 * and an isolated git worktree is never an OS security sandbox.
 */
function spawnParentDeathWatchdog(targetPid: number, leaseMs: number): ChildProcess | null {
	// On Windows, POSIX process groups (-pid) and setsid do not exist; graceful best-effort fallback without full group guarantees.
	if (process.platform === "win32") return null;
	try {
		const wd = spawn(process.execPath, ["-e", WATCHDOG_SCRIPT], {
			detached: true,
			stdio: ["pipe", "ignore", "ignore"],
			env: {
				...process.env,
				OMP_WATCHDOG_PID: String(targetPid),
				OMP_WATCHDOG_LEASE_MS: String(leaseMs),
			},
		});
		wd.on("error", () => { /* best-effort watchdog; ignore spawn error events */ });
		wd.unref();
		const stdinObj = wd.stdin as unknown as { unref?: () => void; _handle?: { unref?: () => void } } | null;
		stdinObj?.unref?.();
		stdinObj?._handle?.unref?.();
		return wd;
	} catch {
		return null;
	}
}

function stopWatchdog(watchdog: ChildProcess | null): void {
	if (!watchdog) return;
	try { watchdog.stdin?.end(); } catch { /* ignore */ }
	try {
		if (process.platform !== "win32" && watchdog.pid) {
			try { process.kill(-watchdog.pid, "SIGKILL"); } catch { /* ignore */ }
		}
		watchdog.kill("SIGKILL");
	} catch { /* ignore */ }
}

function sendSignalToManagedProcess(live: LiveManagedProcess, signal: NodeJS.Signals): void {
	if (process.platform === "win32") {
		// Windows does not guarantee POSIX process-group signaling; best-effort taskkill /T on tree or direct child.kill.
		if (signal === "SIGKILL" && live.pid > 0) {
			try {
				spawn("taskkill", ["/PID", String(live.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
					.on("error", () => {});
			} catch { /* ignore */ }
		}
		if (!live.exited) {
			try { live.child.kill(signal); } catch { /* ignore */ }
		}
		return;
	}
	if (live.pgid) {
		try { process.kill(-live.pgid, signal); } catch { /* ignore */ }
	}
	if (!live.exited) {
		try { live.child.kill(signal); } catch { /* ignore */ }
	}
}

function isProcessGroupAlive(pgid: number): boolean {
	if (process.platform === "win32" || pgid <= 0) return false;
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		if (error !== null && typeof error === "object" && "code" in error && error.code === "EPERM") {
			return true;
		}
		return false;
	}
}

async function waitForGroupEmpty(pgid: number, timeoutMs: number): Promise<boolean> {
	if (process.platform === "win32" || pgid <= 0) return true;
	const deadline = Date.now() + timeoutMs;
	while (isProcessGroupAlive(pgid)) {
		if (Date.now() >= deadline) return false;
		await new Promise<void>(r => setTimeout(r, 25));
	}
	return true;
}

async function waitForPromiseOrTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
	const { promise: timeoutP, resolve: resolveTimeout } = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => resolveTimeout(false), timeoutMs);
	timer.unref();
	return Promise.race([promise.then(() => true), timeoutP]).finally(() => clearTimeout(timer));
}

function getGroupTeardownWaitMs(): number {
	const raw = Number(process.env.OMP_FEAT_FLOW_PROTOTYPE_TEARDOWN_WAIT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : 800;
}

async function teardownProcessGroup(
	live: LiveManagedProcess,
	options: { signalLeader?: boolean } = {},
): Promise<boolean> {
	if (live.teardownPromise) return live.teardownPromise;
	const runTeardown = async (): Promise<boolean> => {
		live.stopping = true;
		if (live.leaseTimer) {
			clearTimeout(live.leaseTimer);
			live.leaseTimer = null;
		}

		if (!live.exited && options.signalLeader !== false) {
			sendSignalToManagedProcess(live, "SIGTERM");
			const exitedAfterTerm = await waitForPromiseOrTimeout(live.exitPromise, 1000);
			if (!exitedAfterTerm && !live.exited) {
				sendSignalToManagedProcess(live, "SIGKILL");
				const exitedAfterKill = await waitForPromiseOrTimeout(live.exitPromise, 1000);
				if (!exitedAfterKill && !live.exited) {
					stopWatchdog(live.watchdog);
					live.watchdog = null;
					return false;
				}
			}
		}

		// Probe POSIX process group for surviving descendants even after the leader exited.
		const waitMs = getGroupTeardownWaitMs();
		if (process.platform !== "win32" && live.pgid && isProcessGroupAlive(live.pgid)) {
			try { process.kill(-live.pgid, "SIGTERM"); } catch { /* ignore */ }
			const emptyAfterTerm = await waitForGroupEmpty(live.pgid, waitMs);
			if (!emptyAfterTerm) {
				try { process.kill(-live.pgid, "SIGKILL"); } catch { /* ignore */ }
				const emptyAfterKill = await waitForGroupEmpty(live.pgid, waitMs);
				if (!emptyAfterKill) {
					stopWatchdog(live.watchdog);
					live.watchdog = null;
					return false;
				}
			}
		}
		stopWatchdog(live.watchdog);
		live.watchdog = null;
		if (liveProcesses.get(live.runKey)?.processToken === live.processToken) {
			liveProcesses.delete(live.runKey);
		}
		return true;
	};
	const pending = runTeardown().then(ok => {
		if (!ok && live.teardownPromise === pending) {
			live.teardownPromise = null;
		}
		return ok;
	});
	live.teardownPromise = pending;
	return pending;
}

async function settleStoppedRecord(
	paths: PrototypeStoragePaths,
	processToken: string | null,
	stoppedCleanly: boolean,
): Promise<void> {
	await withRecordFileLock(paths, async () => {
		const rec = readPrototypeRecordSync(paths.recordPath);
		if (!rec) return;
		if (processToken !== null && rec.activeProcess && rec.activeProcess.processToken !== processToken) {
			return;
		}
		if (stoppedCleanly) {
			rec.activeProcess = null;
			if (rec.lifecycleState === "stopping") {
				rec.lifecycleState = rec.status === "completed" ? "completed" : rec.status === "discarded" ? "abandoned" : "active";
			}
		} else {
			rec.lifecycleState = "unknown";
		}
		rec.updatedAt = new Date().toISOString();
		await writePrototypeRecord(paths, rec);
	});
}

async function tryTcpConnectLoopback(port: number, timeoutMs = 150): Promise<boolean> {
	const { promise, resolve: resolveConn } = Promise.withResolvers<boolean>();
	const socket = connect({ host: "127.0.0.1", port });
	let settled = false;
	const finish = (ok: boolean) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		socket.removeAllListeners();
		socket.destroy();
		resolveConn(ok);
	};
	const timer = setTimeout(() => finish(false), timeoutMs);
	timer.unref();
	socket.once("connect", () => finish(true));
	socket.once("error", () => finish(false));
	return promise;
}

type ListenerOwnershipResult = "verified" | "wildcard" | "other-owner" | "unknown";

function isLoopbackListenAddr(addr: string, port: number): boolean {
	return addr === `127.0.0.1:${port}` || addr === `[::1]:${port}`;
}

function isWildcardListenAddr(addr: string, port: number): boolean {
	return addr === `*:${port}` || addr === `0.0.0.0:${port}` || addr === `[::]:${port}`;
}

async function verifyListenerOwnership(port: number, live: LiveManagedProcess): Promise<ListenerOwnershipResult> {
	// Windows does not provide lsof; do not falsely claim ownership/loopback binding verification.
	if (process.platform === "win32") return "unknown";
	try {
		const { stdout } = await execFileAsync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"], {
			timeout: 2500,
		});
		const listeners: Array<{ pid: number; addrs: string[] }> = [];
		let current: { pid: number; addrs: string[] } | null = null;
		for (const line of stdout.split(/\r?\n/)) {
			if (line.startsWith("p")) {
				const parsedPid = Number(line.slice(1));
				if (Number.isInteger(parsedPid) && parsedPid > 0) {
					current = { pid: parsedPid, addrs: [] };
					listeners.push(current);
				} else {
					current = null;
				}
			} else if (line.startsWith("n") && current) {
				current.addrs.push(line.slice(1));
			}
		}
		if (listeners.length === 0) return "unknown";

		const ownedByLive = async (listenerPid: number): Promise<boolean> => {
			if (listenerPid === live.pid) return true;
			if (!live.pgid) return false;
			try {
				const { stdout: pgidOut } = await execFileAsync("ps", ["-p", String(listenerPid), "-o", "pgid="], {
					timeout: 500,
				});
				return Number(pgidOut.trim()) === live.pgid;
			} catch {
				return false;
			}
		};

		let sawOwnedWildcard = false;
		let sawOwnedLoopback = false;
		let sawOtherOwner = false;
		for (const entry of listeners) {
			const isOwned = await ownedByLive(entry.pid);
			if (isOwned) {
				if (entry.addrs.some(addr => isWildcardListenAddr(addr, port))) {
					sawOwnedWildcard = true;
				}
				if (entry.addrs.some(addr => isLoopbackListenAddr(addr, port))) {
					sawOwnedLoopback = true;
				}
			} else if (entry.addrs.some(addr => isLoopbackListenAddr(addr, port) || isWildcardListenAddr(addr, port))) {
				sawOtherOwner = true;
			}
		}
		// Wildcard binds MUST take precedence over loopback binds on the same PID/group.
		if (sawOwnedWildcard) return "wildcard";
		if (sawOtherOwner) return "other-owner";
		if (sawOwnedLoopback) return "verified";
		return "unknown";
	} catch {
		// lsof failed or timed out: honestly report unverified rather than assuming ownership.
		return "unknown";
	}
}

async function probePreviewListening(
	port: number,
	live: LiveManagedProcess,
): Promise<{ exitedEarly: boolean; listeningVerified: boolean; ownership: ListenerOwnershipResult }> {
	const deadline = Date.now() + 1200;
	while (Date.now() < deadline) {
		if (live.exited) {
			return { exitedEarly: true, listeningVerified: false, ownership: "unknown" };
		}
		const connected = await tryTcpConnectLoopback(port, 150);
		if (live.exited) {
			return { exitedEarly: true, listeningVerified: false, ownership: "unknown" };
		}
		if (connected) {
			const ownership = await verifyListenerOwnership(port, live);
			return {
				exitedEarly: false,
				listeningVerified: ownership === "verified",
				ownership,
			};
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		await waitForPromiseOrTimeout(live.exitPromise, Math.min(50, remaining));
	}
	return { exitedEarly: live.exited, listeningVerified: false, ownership: "unknown" };
}

function isPidAliveReadOnly(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error !== null && typeof error === "object" && "code" in error && error.code === "EPERM") {
			return true;
		}
		return false;
	}
}

function deriveSummary(record: PrototypeRecord, live: LiveManagedProcess | undefined): PrototypeSummary {
	const hasOwnedLive = Boolean(live && !live.exited);
	const hasPersistedProc = record.activeProcess !== null;
	const liveProcessUnknown =
		record.lifecycleState === "unknown"
		|| (hasPersistedProc && (!hasOwnedLive || record.activeProcess!.hostInstanceId !== HOST_INSTANCE_ID));

	const lifecycleState: PrototypeLifecyclePhase = liveProcessUnknown
		? "unknown"
		: record.lifecycleState;

	const previewRunning = hasOwnedLive && Boolean(live?.preview);
	const previewListeningVerified = previewRunning && Boolean(live?.listeningVerified);
	const hasLiveProcess = hasOwnedLive || liveProcessUnknown;
	const active = lifecycleState === "preparing" || lifecycleState === "active" || lifecycleState === "stopping" || lifecycleState === "unknown";

	const previewUrl = hasOwnedLive
		? (live?.url ?? record.activeProcess?.url ?? null)
		: liveProcessUnknown
			? (record.activeProcess?.url ?? null)
			: null;
	const previewPort = hasOwnedLive
		? (live?.port ?? record.activeProcess?.port ?? null)
		: liveProcessUnknown
			? (record.activeProcess?.port ?? null)
			: null;
	const previewPid = hasOwnedLive
		? (live?.pid ?? null)
		: liveProcessUnknown
			? (record.activeProcess?.pid ?? null)
			: null;

	const selectedRef: PrototypeReference | null = record.completed
		? {
			digest: record.completed.digest,
			selectionDigest: record.completed.selectionDigest,
			selectedId: record.completed.selectedId,
			summary: record.completed.summary,
		}
		: null;

	let message: string;
	if (liveProcessUnknown) {
		const procInfo = record.activeProcess
			? `persisted PID ${record.activeProcess.pid} (${record.activeProcess.argv.join(" ")})`
			: "unsettled lifecycle state";
		message = `Prototype for run ${record.runId} has an unknown process state (${procInfo}) from a previous session or failed teardown. Worktree: ${record.prototypeWorktree}. Run stop with UI confirmation to reconcile before continuing.`;
	} else if (record.status === "completed" && record.completed) {
		message = `Prototype completed (selected ${record.completed.selectedId}: ${record.completed.selectedName}, snapshot ${record.completed.digest.slice(0, 12)}, selection ${record.completed.selectionDigest.slice(0, 12)}). Retained worktree: ${record.prototypeWorktree}.${record.completed.lockfileChanged ? ` Lockfiles changed: ${record.completed.changedLockfiles.join(", ")}.` : ""}`;
	} else if (record.status === "discarded") {
		message = `Prototype discarded (worktree retained at ${record.prototypeWorktree}).`;
	} else if (previewRunning && previewUrl) {
		message = previewListeningVerified
			? `Prototype active (question: "${record.question}") at ${record.prototypeWorktree}; preview verified listening at ${previewUrl} (PID ${previewPid}).`
			: `Prototype active (question: "${record.question}") at ${record.prototypeWorktree}; preview PID ${previewPid} running (expected ${previewUrl}, loopback listener unverified).`;
	} else {
		message = `Prototype active (question: "${record.question}") at ${record.prototypeWorktree} (base ${record.baseHead.slice(0, 8)}, no preview running).`;
	}

	return {
		status: record.status,
		lifecycleState,
		active,
		runId: record.runId,
		question: record.question,
		variants: record.variants.map(v => ({ ...v })),
		baseHead: record.baseHead,
		prototypeWorktree: record.prototypeWorktree,
		previewUrl,
		previewPort,
		previewPid,
		previewRunning,
		previewListeningVerified,
		hasLiveProcess,
		liveProcessUnknown,
		selectedId: record.completed?.selectedId ?? null,
		snapshotDigest: record.completed?.digest ?? null,
		selectionDigest: record.completed?.selectionDigest ?? null,
		selectedRef,
		lockfileChanged: record.completed?.lockfileChanged ?? false,
		message,
	};
}
export function inspectPrototype(context: PrototypeStorageContext): PrototypeSummary | null {
	const paths = storagePaths(context.commonDir, context.runId);
	const record = readPrototypeRecordSync(paths.recordPath);
	if (!record) return null;
	const live = liveProcesses.get(paths.runKey);
	return deriveSummary(record, live);
}

/**
 * Verifies content-addressed byte integrity and cross-artifact consistency between
 * the sealed snapshot and native selection certificate (independent of mutable `prototype.json`).
 * Note: file bytes alone prove tamper detection, not host provenance; the RunKernel must also
 * authenticate `(digest, selectionDigest, selectedId)` against its durable `complete` settle record.
 */
export async function verifyPrototypeReference(
	context: PrototypeStorageContext,
	reference: PrototypeReference,
): Promise<void> {
	const ref = prototypeReferenceSchema.parse(reference);
	const paths = storagePaths(context.commonDir, context.runId);
	const snapshotPath = join(paths.snapshotsDir, `${ref.digest}.json`);
	const selectionPath = join(paths.selectionsDir, `${ref.selectionDigest}.json`);

	let rawSnapshot: string;
	try {
		rawSnapshot = readFileSync(snapshotPath, "utf8");
	} catch (error) {
		if (missing(error)) {
			throw new Error(`Prototype snapshot "${ref.digest}" does not exist for run ${paths.validRunId}.`);
		}
		throw error;
	}
	if (sha256Hex(rawSnapshot) !== ref.digest) {
		throw new Error(`Prototype snapshot tamper detected for "${ref.digest}": SHA-256 digest mismatch.`);
	}
	const snapshot = prototypeSnapshotSchema.parse(JSON.parse(rawSnapshot) as unknown);
	if (snapshot.runId !== paths.validRunId) {
		throw new Error(`Prototype snapshot "${ref.digest}" belongs to another run.`);
	}
	if (snapshot.selectedId !== ref.selectedId) {
		throw new Error(`Prototype reference selectedId "${ref.selectedId}" does not match snapshot "${snapshot.selectedId}".`);
	}
	const expectedAlternativesDigest = sha256Hex(canonicalJson(snapshot.variants));
	if (snapshot.alternativesDigest !== expectedAlternativesDigest) {
		throw new Error(`Prototype snapshot "${ref.digest}" alternatives digest mismatch.`);
	}
	if (!snapshot.variants.some(v => v.id === snapshot.selectedId && v.name === snapshot.selectedName)) {
		throw new Error(`Prototype snapshot "${ref.digest}" selected variant "${snapshot.selectedId}" is not a member of snapshot variants.`);
	}

	let rawSelection: string;
	try {
		rawSelection = readFileSync(selectionPath, "utf8");
	} catch (error) {
		if (missing(error)) {
			throw new Error(`Prototype selection certificate "${ref.selectionDigest}" does not exist for run ${paths.validRunId}.`);
		}
		throw error;
	}
	if (sha256Hex(rawSelection) !== ref.selectionDigest) {
		throw new Error(`Prototype selection certificate tamper detected for "${ref.selectionDigest}": SHA-256 digest mismatch.`);
	}
	const cert = selectionCertificateSchema.parse(JSON.parse(rawSelection) as unknown);
	if (cert.selectedBy !== "native-ui") {
		throw new Error(`Prototype selection certificate "${ref.selectionDigest}" lacks native-ui provenance.`);
	}
	if (cert.runId !== paths.validRunId) {
		throw new Error(`Prototype selection certificate "${ref.selectionDigest}" belongs to another run.`);
	}
	if (cert.snapshotDigest !== ref.digest) {
		throw new Error(`Prototype selection certificate "${ref.selectionDigest}" does not match snapshot "${ref.digest}".`);
	}
	if (cert.alternativeId !== ref.selectedId) {
		throw new Error(`Prototype selection certificate "${ref.selectionDigest}" does not match selectedId "${ref.selectedId}".`);
	}
	if (cert.alternativesDigest !== expectedAlternativesDigest) {
		throw new Error(`Prototype selection certificate "${ref.selectionDigest}" alternatives digest mismatch.`);
	}
}

export async function stopPrototype(context: PrototypeStorageContext): Promise<void> {
	const paths = storagePaths(context.commonDir, context.runId);
	teardownEpochs.set(paths.runKey, (teardownEpochs.get(paths.runKey) ?? 0) + 1);

	const live = liveProcesses.get(paths.runKey);
	if (live) {
		live.cancelledByStop = true;
		live.resolveCancel();
		await withRecordFileLock(paths, async () => {
			const rec = readPrototypeRecordSync(paths.recordPath);
			if (rec) {
				rec.lifecycleState = "stopping";
				rec.updatedAt = new Date().toISOString();
				await writePrototypeRecord(paths, rec);
			}
		});
		await emitLifecycle(context, {
			action: "stop-teardown",
			stage: "prepare",
			state: "stopping",
			hasProcess: true,
			pid: live.pid,
			command: live.argv.join(" "),
		});
		const stopped = await teardownProcessGroup(live);
		await settleStoppedRecord(paths, live.processToken, stopped);
		if (!stopped) {
			await emitLifecycle(context, {
				action: "stop-teardown",
				stage: "fail",
				state: "unknown",
				hasProcess: true,
				pid: live.pid,
				detail: "Timed out verifying child process group termination.",
			});
			return;
		}
		await emitLifecycle(context, {
			action: "stop-teardown",
			stage: "settle",
			state: "active",
			hasProcess: false,
			pid: null,
		});
		return;
	}

	const existing = readPrototypeRecordSync(paths.recordPath);
	if (!existing || !existing.activeProcess) return;

	// Never kill raw persisted PID blindly on reload/shutdown. Persist unknown so human must reconcile via stop UI.
	if (existing.lifecycleState !== "unknown") {
		await withRecordFileLock(paths, async () => {
			const rec = readPrototypeRecordSync(paths.recordPath);
			if (rec && rec.activeProcess && !liveProcesses.has(paths.runKey)) {
				rec.lifecycleState = "unknown";
				rec.updatedAt = new Date().toISOString();
				await writePrototypeRecord(paths, rec);
			}
		});
	}
	await emitLifecycle(context, {
		action: "stop-teardown",
		stage: "fail",
		state: "unknown",
		hasProcess: true,
		pid: existing.activeProcess.pid,
		detail: "Persisted prototype process has no live host handle; marked unknown without killing PID.",
	});
}

async function handleStart(
	context: PrototypeContext,
	action: Extract<PrototypeAction, { action: "start" }>,
	paths: PrototypeStoragePaths,
	epoch: number,
): Promise<PrototypeActionResult> {
	if (!context.hasUI) {
		throw new Error("Prototype start requires an interactive UI (hasUI=true).");
	}
	assertCurrent(context, epoch, paths.runKey);

	const variantIds = new Set(action.variants.map(v => v.id));
	if (variantIds.size !== action.variants.length) {
		throw new Error("Prototype variants must have unique IDs.");
	}

	const executionAuthority = context.executionAuthority;
	const realReqWorktree = realpathSync(resolve(context.worktree));
	const repoTopLevel = realpathSync((await gitCmd(realReqWorktree, ["rev-parse", "--show-toplevel"])).trim());
	const baseHead = (await gitCmd(realReqWorktree, ["rev-parse", "--verify", "HEAD"])).trim().toLowerCase();

	let priorRecord: PrototypeRecord | null = null;
	let nextAttempt = 1;
	await withRecordFileLock(paths, async () => {
		const existing = readPrototypeRecordSync(paths.recordPath);
		priorRecord = existing;
		if (existing && (existing.status === "active" || existing.lifecycleState === "unknown" || existing.activeProcess !== null)) {
			throw new Error(`A prototype is already ${existing.lifecycleState} for run ${paths.validRunId}; complete, stop, or discard it first.`);
		}
		nextAttempt = (existing?.attempt ?? 0) + 1;
	});

	const baseProtoRoot = process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT
		? resolve(process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT)
		: join(homedir(), ".omp", "feat-flow-prototypes");
	const repoKey = sha256Hex(paths.resolvedCommonDir).slice(0, 12);
	const protoParent = join(baseProtoRoot, `${repoKey}-${paths.validRunId}`);
	let protoWorktree = join(protoParent, `v${nextAttempt}`);
	while (existsSync(protoWorktree)) {
		nextAttempt += 1;
		protoWorktree = join(protoParent, `v${nextAttempt}`);
	}

	const resolvedCandidate = resolve(protoWorktree);
	if (
		isWithinOrEqual(resolvedCandidate, realReqWorktree)
		|| isWithinOrEqual(resolvedCandidate, repoTopLevel)
		|| isWithinOrEqual(resolvedCandidate, paths.resolvedCommonDir)
		|| isWithinOrEqual(realReqWorktree, resolvedCandidate)
		|| isWithinOrEqual(repoTopLevel, resolvedCandidate)
		|| isWithinOrEqual(paths.resolvedCommonDir, resolvedCandidate)
	) {
		throw new Error(`Refusing prototype worktree inside repository boundaries: ${resolvedCandidate}`);
	}

	const variantsSummary = action.variants.map(v => `- ${v.id}: ${v.name} — ${v.rationale}`).join("\n");
	const confirmed = await context.confirm(
		"Create and authorize this prototype activity?",
		[
			`Question: ${action.question}`,
			`Base HEAD: ${baseHead}`,
			`Isolated detached worktree: ${resolvedCandidate}`,
			`Variants:\n${variantsSummary}`,
			"",
			EXECUTION_CONSENT_SCOPE,
		].join("\n"),
	);
	if (!confirmed) {
		throw new Error("Prototype start was denied by the user.");
	}
	assertCurrent(context, epoch, paths.runKey);

	if (context.executionAuthority !== executionAuthority) {
		throw new Error("Prototype execution authority changed while waiting for confirmation.");
	}
	if ((await gitCmd(realReqWorktree, ["rev-parse", "--verify", "HEAD"])).trim().toLowerCase() !== baseHead) {
		throw new Error("Prototype base HEAD changed while waiting for confirmation.");
	}
	await withRecordFileLock(paths, async () => {
		assertCurrent(context, epoch, paths.runKey);
		const existing = readPrototypeRecordSync(paths.recordPath);
		if (context.executionAuthority !== executionAuthority || canonicalJson(existing) !== canonicalJson(priorRecord)) {
			throw new Error("Prototype state or execution authority changed while waiting for confirmation.");
		}
	});

	await emitLifecycle(context, {
		action: "start",
		stage: "prepare",
		state: "preparing",
		hasProcess: false,
	});

	try {
		assertCurrent(context, epoch, paths.runKey);
		if (context.executionAuthority !== executionAuthority) {
			throw new Error("Prototype execution authority changed before activity creation.");
		}
		await mkdir(protoParent, { recursive: true, mode: 0o700 });
		await gitCmd(realReqWorktree, ["worktree", "add", "--detach", "--", resolvedCandidate, baseHead]);
		const realProtoWorktree = realpathSync(resolvedCandidate);
		const now = new Date().toISOString();
		const record: PrototypeRecord = {
			schemaVersion: 1,
			runId: paths.validRunId,
			commonDir: paths.resolvedCommonDir,
			status: "active",
			lifecycleState: "active",
			attempt: nextAttempt,
			question: action.question,
			variants: action.variants,
			baseHead,
			prototypeWorktree: realProtoWorktree,
			activeProcess: null,
			lastPreviewTreeDigest: null,
			sourceModifiedDuringPreview: false,
			completed: null,
			startedAt: now,
			updatedAt: now,
		};
		await withRecordFileLock(paths, async () => {
			assertCurrent(context, epoch, paths.runKey);
			if (context.executionAuthority !== executionAuthority || canonicalJson(readPrototypeRecordSync(paths.recordPath)) !== canonicalJson(priorRecord)) {
				throw new Error("Prototype state or execution authority changed before activity persistence.");
			}
			await writePrototypeRecord(paths, record);
		});
		await emitLifecycle(context, {
			action: "start",
			stage: "settle",
			state: "active",
			hasProcess: false,
		});
		const grant: PrototypeExecutionConsent = {
			executionAuthority,
			attempt: nextAttempt,
			prototypeWorktree: realProtoWorktree,
			baseHead,
		};
		assertExecutionActivity(context, paths, epoch, grant);
		executionConsents.set(paths.runKey, grant);
		return {
			message: `Started isolated prototype v${nextAttempt} at ${realProtoWorktree} (detached at ${baseHead.slice(0, 8)}).`,
			hasProcess: false,
		};
	} catch (error) {
		await emitLifecycle(context, {
			action: "start",
			stage: "fail",
			state: "unknown",
			hasProcess: false,
			detail: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
}

async function handleWrite(
	context: PrototypeContext,
	action: Extract<PrototypeAction, { action: "write" }>,
	paths: PrototypeStoragePaths,
	epoch: number,
): Promise<PrototypeActionResult> {
	if (!context.hasUI) {
		throw new Error("Prototype write requires an interactive UI (hasUI=true).");
	}
	assertCurrent(context, epoch, paths.runKey);

	const record = readPrototypeRecordSync(paths.recordPath);
	if (!record || record.status !== "active") {
		throw new Error("No active prototype exists; call start first.");
	}
	if (record.lifecycleState === "unknown" || (record.activeProcess && !liveProcesses.has(paths.runKey))) {
		throw new Error("Prototype has an unknown process state from a prior session; run stop to reconcile before writing.");
	}
	if (record.lifecycleState === "stopping") {
		throw new Error("Prototype process is currently stopping; wait or reconcile before writing.");
	}

	let totalBytes = 0;
	const planned: Array<{ relPath: string; targetPath: string; content: string; bytes: number }> = [];
	for (const file of action.files) {
		if (file.content.includes("\0")) {
			throw new Error(`Refusing prototype write to "${file.path}": NUL byte in text write content.`);
		}
		const bytes = Buffer.byteLength(file.content, "utf8");
		if (bytes > MAX_WRITE_FILE_BYTES) {
			throw new Error(`Refusing prototype write to "${file.path}": ${bytes} bytes exceeds per-file cap (${MAX_WRITE_FILE_BYTES} bytes).`);
		}
		totalBytes += bytes;
		if (totalBytes > MAX_WRITE_TOTAL_BYTES) {
			throw new Error(`Refusing prototype write: total batch size exceeds ${MAX_WRITE_TOTAL_BYTES} bytes.`);
		}
		const checked = assertSafeProtoWritePath(record.prototypeWorktree, file.path);
		planned.push({ ...checked, content: file.content, bytes });
	}

	const live = liveProcesses.get(paths.runKey);
	const hasProc = Boolean(live && !live.exited);
	await emitLifecycle(context, {
		action: "write",
		stage: "prepare",
		state: "active",
		hasProcess: hasProc,
	});

	for (const item of planned) {
		await mkdir(dirname(item.targetPath), { recursive: true });
		let prevMode: number | null = null;
		try {
			prevMode = lstatSync(item.targetPath).mode & 0o777;
		} catch (error) {
			if (!missing(error)) throw error;
		}
		await writeAtomic(item.targetPath, item.content);
		await chmod(item.targetPath, prevMode ?? 0o644);
	}

	await withRecordFileLock(paths, async () => {
		const fresh = readPrototypeRecordSync(paths.recordPath);
		if (fresh && fresh.status === "active") {
			if (fresh.lastPreviewTreeDigest !== null) {
				fresh.sourceModifiedDuringPreview = true;
			}
			fresh.updatedAt = new Date().toISOString();
			await writePrototypeRecord(paths, fresh);
		}
	});

	await emitLifecycle(context, {
		action: "write",
		stage: "settle",
		state: "active",
		hasProcess: hasProc,
	});

	const listed = planned.map(p => `${p.relPath} (${p.bytes}B)`).join(", ");
	return {
		message: `Wrote ${planned.length} prototype file(s) in ${record.prototypeWorktree}: ${listed}.`,
		hasProcess: hasProc,
	};
}

async function handleRun(
	context: PrototypeContext,
	action: Extract<PrototypeAction, { action: "run" }>,
	paths: PrototypeStoragePaths,
	epoch: number,
): Promise<PrototypeActionResult> {
	if (!context.hasUI) {
		throw new Error("Prototype run requires an interactive UI (hasUI=true).");
	}
	assertCurrent(context, epoch, paths.runKey);

	for (const arg of action.argv) {
		if (arg.includes("\0")) {
			throw new Error("Invalid command argument: NUL byte is not allowed.");
		}
	}

	const record = readPrototypeRecordSync(paths.recordPath);
	if (!record || record.status !== "active") {
		throw new Error("No active prototype exists; call start first.");
	}
	const existingLive = liveProcesses.get(paths.runKey);
	if (record.lifecycleState === "unknown" || (record.activeProcess && (!existingLive || record.activeProcess.hostInstanceId !== HOST_INSTANCE_ID))) {
		throw new Error("Prototype has an unverified process from a previous session; run stop (with UI confirmation) or discard after reconciling before running commands.");
	}
	if (action.preview && existingLive && !existingLive.exited) {
		throw new Error(`A preview process is already running (PID ${existingLive.pid}); stop it before starting another preview.`);
	}

	const targetWorktree = record.prototypeWorktree;
	const targetAttempt = record.attempt;
	const targetBaseHead = record.baseHead;
	const binding: PrototypeExecutionConsent = {
		executionAuthority: context.executionAuthority,
		attempt: targetAttempt,
		prototypeWorktree: targetWorktree,
		baseHead: targetBaseHead,
	};
	const isPreview = Boolean(action.preview);
	const chosenPort = isPreview ? (action.port ?? await allocateFreeLoopbackPort()) : (action.port ?? null);
	const previewUrl = isPreview && chosenPort !== null ? `http://127.0.0.1:${chosenPort}` : null;
	const leaseMs = getPreviewLeaseMs();
	const cmdTimeoutMs = getCommandTimeoutMs();

	const argvDisplay = JSON.stringify(action.argv);
	const needsConsent = !hasExecutionConsent(paths, binding.executionAuthority, record);
	if (needsConsent) {
		const confirmed = await context.confirm(
			"Authorize subsequent commands for this prototype activity?",
			[
				`Question: ${record.question}`,
				`First command argv: ${argvDisplay}`,
				`Working directory (fixed): ${targetWorktree}`,
				`Prototype revision: v${targetAttempt} (base HEAD ${targetBaseHead})`,
				...(isPreview && previewUrl
					? [`Preview port hint: ${chosenPort} (expected ${previewUrl}, finite lease ${Math.round(leaseMs / 1000)}s). Host passes HOST=127.0.0.1 & PORT=${chosenPort} as env hints, but the command itself controls what address/port it actually binds.`]
					: [`Port: ${chosenPort ?? "none"}, timeout: ${Math.round(cmdTimeoutMs / 1000)}s`]),
				"",
				EXECUTION_CONSENT_SCOPE,
			].join("\n"),
		);
		if (!confirmed) {
			throw new Error("Prototype activity execution was denied by the user.");
		}
	}

	// Even cached authorization never skips fresh currentness/activity/process checks.
	const fresh = assertExecutionActivity(context, paths, epoch, binding);
	const freshLive = liveProcesses.get(paths.runKey);
	if (fresh.lifecycleState === "unknown" || (fresh.activeProcess && (!freshLive || fresh.activeProcess.hostInstanceId !== HOST_INSTANCE_ID))) {
		throw new Error("Prototype entered an unknown process state while waiting for confirmation; reconcile with stop first.");
	}
	if (isPreview && freshLive && !freshLive.exited) {
		throw new Error(`A preview process is already running (PID ${freshLive.pid}).`);
	}

	const treeDigestAtStart = isPreview ? await computeWorktreeFingerprint(targetWorktree) : null;
	const commandDisplay = action.argv.join(" ");

	await emitLifecycle(context, {
		action: "run",
		stage: "prepare",
		state: "active",
		hasProcess: true,
		command: commandDisplay,
	});

	// Re-check currentness/stop epoch immediately before spawn after async fingerprint & prepare callback.
	if ((teardownEpochs.get(paths.runKey) ?? 0) !== epoch || context.executionAuthority !== binding.executionAuthority || (context.isCurrent && !context.isCurrent())) {
		await emitLifecycle(context, {
			action: "run",
			stage: "settle",
			state: "active",
			hasProcess: false,
			pid: null,
			command: commandDisplay,
			detail: "Stopped or superseded before process spawn.",
		});
		throw new Error("Prototype was stopped or ceased to be current before process spawn.");
	}

	const spawnRecord = assertExecutionActivity(context, paths, epoch, binding);
	const spawnLive = liveProcesses.get(paths.runKey);
	if (spawnRecord.lifecycleState === "unknown" || (spawnRecord.activeProcess && (!spawnLive || spawnRecord.activeProcess.hostInstanceId !== HOST_INSTANCE_ID))) {
		throw new Error("Prototype entered an unknown process state before spawn; reconcile with stop first.");
	}
	if (needsConsent) executionConsents.set(paths.runKey, binding);

	ensureExitHook();
	const isWin = process.platform === "win32";
	const processToken = randomUUID();
	const env: Record<string, string | undefined> = {
		...process.env,
		OMP_FEAT_FLOW_PROTOTYPE: "1",
		...(chosenPort !== null ? { PORT: String(chosenPort), HOST: "127.0.0.1" } : {}),
		...(previewUrl ? { OMP_FEAT_FLOW_PROTOTYPE_URL: previewUrl } : {}),
	};

	const redactOutput = (rawText: string): string => {
		if (!rawText) return rawText;
		const SENSITIVE_ENV_NAME_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;
		const needles = new Set<string>();
		for (const [k, v] of Object.entries(env)) {
			if (!v || !SENSITIVE_ENV_NAME_RE.test(k)) continue;
			const trimmed = v.trim();
			if (trimmed.length >= 4 && trimmed !== "true" && trimmed !== "false") {
				needles.add(v);
				const normalized = v.replace(/\r\n/g, "\n");
				if (normalized !== v) needles.add(normalized);
				if (trimmed !== v && trimmed.length >= 4) needles.add(trimmed);
			}
			if (v.includes("\n") || v.includes("\r")) {
				for (const line of v.split(/\r?\n/)) {
					const lineTrim = line.trim();
					if (lineTrim.length >= 6) needles.add(lineTrim);
					if (line.length >= 6) needles.add(line);
				}
			}
		}
		if (needles.size === 0) return rawText;
		let out = rawText;
		const sorted = [...needles].sort((a, b) => b.length - a.length);
		for (const secret of sorted) {
			if (out.includes(secret)) {
				out = out.split(secret).join("[REDACTED]");
			}
		}
		return out;
	};

	let child: ChildProcess;
	try {
		child = spawn(action.argv[0]!, action.argv.slice(1), {
			cwd: targetWorktree,
			detached: !isWin,
			stdio: ["ignore", "pipe", "pipe"],
			env,
			shell: false,
			windowsHide: true,
		});
	} catch (error) {
		await emitLifecycle(context, {
			action: "run",
			stage: "fail",
			state: "unknown",
			hasProcess: true,
			command: commandDisplay,
			detail: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}

	const pid = child.pid;
	if (!pid) {
		await emitLifecycle(context, {
			action: "run",
			stage: "fail",
			state: "unknown",
			hasProcess: true,
			command: commandDisplay,
			detail: "Spawned child process has no PID.",
		});
		throw new Error(`Failed to start command ${argvDisplay}: no PID returned.`);
	}

	const stdout = new BoundedOutput();
	const stderr = new BoundedOutput();
	child.stdout?.on("data", chunk => stdout.append(chunk as Buffer));
	child.stderr?.on("data", chunk => stderr.append(chunk as Buffer));

	const { promise: exitPromise, resolve: resolveExit } = Promise.withResolvers<void>();
	const { promise: cancelPromise, resolve: resolveCancel } = Promise.withResolvers<void>();

	const live: LiveManagedProcess = {
		runKey: paths.runKey,
		processToken,
		pid,
		pgid: isWin ? null : pid,
		child,
		watchdog: null,
		leaseTimer: null,
		preview: isPreview,
		port: chosenPort,
		url: previewUrl,
		listeningVerified: false,
		argv: [...action.argv],
		exited: false,
		stopping: false,
		startupProbePending: isPreview,
		cancelledByStop: false,
		exitCode: null,
		exitSignal: null,
		exitPromise,
		cancelPromise,
		resolveCancel,
		teardownPromise: null,
		stdout,
		stderr,
	};

	// Register live handle synchronously immediately after spawn before any await.
	liveProcesses.set(paths.runKey, live);
	const nowMs = Date.now();
	const watchdogTimeoutMs = isPreview ? leaseMs : cmdTimeoutMs;
	live.watchdog = spawnParentDeathWatchdog(pid, watchdogTimeoutMs);

	child.once("error", err => {
		stderr.append(err.message);
		live.exited = true;
		resolveExit();
		if (!live.stopping && !live.startupProbePending && isPreview) {
			void (async () => {
				const groupCleaned = await teardownProcessGroup(live, { signalLeader: false });
				await settleStoppedRecord(paths, processToken, groupCleaned);
				await emitLifecycle(context, {
					action: "run",
					stage: groupCleaned ? "settle" : "fail",
					state: groupCleaned ? "active" : "unknown",
					hasProcess: !groupCleaned,
					pid: groupCleaned ? null : pid,
					command: commandDisplay,
				});
			})().catch(() => {});
		}
	});

	child.once("exit", (code, signal) => {
		live.exited = true;
		live.exitCode = code;
		live.exitSignal = signal;
		if (live.leaseTimer) { clearTimeout(live.leaseTimer); live.leaseTimer = null; }
		// Signal surviving descendants in process group BEFORE stopping watchdog.
		if (!live.stopping && process.platform !== "win32" && live.pgid) {
			try { process.kill(-live.pgid, "SIGTERM"); } catch { /* ignore */ }
		}
		resolveExit();
		if (isPreview && !live.stopping && !live.startupProbePending) {
			void (async () => {
				const groupCleaned = await teardownProcessGroup(live, { signalLeader: false });
				await settleStoppedRecord(paths, processToken, groupCleaned);
				await emitLifecycle(context, {
					action: "run",
					stage: groupCleaned ? "settle" : "fail",
					state: groupCleaned ? "active" : "unknown",
					hasProcess: !groupCleaned,
					pid: groupCleaned ? null : pid,
					command: commandDisplay,
				});
			})().catch(() => {});
		}
	});

	// Re-check epoch synchronously immediately after handle registration.
	if ((teardownEpochs.get(paths.runKey) ?? 0) !== epoch || context.executionAuthority !== binding.executionAuthority || (context.isCurrent && !context.isCurrent())) {
		live.cancelledByStop = true;
		const groupCleaned = await teardownProcessGroup(live, { signalLeader: true });
		await settleStoppedRecord(paths, processToken, groupCleaned);
		await emitLifecycle(context, {
			action: "run",
			stage: groupCleaned ? "settle" : "fail",
			state: groupCleaned ? "active" : "unknown",
			hasProcess: !groupCleaned,
			pid: groupCleaned ? null : pid,
			command: commandDisplay,
		});
		throw new Error("Prototype was stopped or ceased to be current during process startup.");
	}

	if (!isPreview) {
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			if (!live.exited) sendSignalToManagedProcess(live, "SIGTERM");
		}, cmdTimeoutMs);
		timer.unref();

		await withRecordFileLock(paths, async () => {
			const rec = readPrototypeRecordSync(paths.recordPath);
			if (rec) {
				rec.activeProcess = {
					pid,
					pgid: live.pgid,
					hostInstanceId: HOST_INSTANCE_ID,
					processToken,
					argv: [...action.argv],
					preview: false,
					port: chosenPort,
					url: null,
					listeningVerified: false,
					startedAt: new Date(nowMs).toISOString(),
					leaseExpiresAt: new Date(nowMs + cmdTimeoutMs).toISOString(),
				};
				rec.updatedAt = new Date().toISOString();
				await writePrototypeRecord(paths, rec);
			}
		});

		const { promise: hardWaitP, resolve: resolveHardWait } = Promise.withResolvers<string>();
		const hardTimer = setTimeout(() => {
			timedOut = true;
			resolveHardWait("timeout");
		}, cmdTimeoutMs + 2500);
		hardTimer.unref();
		const reason = await Promise.race([
			exitPromise.then(() => "exit"),
			cancelPromise.then(() => "cancel"),
			hardWaitP,
		]).finally(() => {
			clearTimeout(timer);
			clearTimeout(hardTimer);
		});

		const groupCleaned = await teardownProcessGroup(live, { signalLeader: reason !== "exit" || timedOut || live.cancelledByStop });
		await settleStoppedRecord(paths, processToken, groupCleaned);

		if (!groupCleaned) {
			await emitLifecycle(context, {
				action: "run",
				stage: "fail",
				state: "unknown",
				hasProcess: true,
				pid,
				command: commandDisplay,
				detail: "Command or descendant group teardown could not confirm exit.",
			});
			throw new Error(`Prototype command ${argvDisplay} teardown could not confirm all processes exited; state marked unknown.`);
		}

		await emitLifecycle(context, {
			action: "run",
			stage: "settle",
			state: "active",
			hasProcess: false,
			pid: null,
			command: commandDisplay,
		});

		const outText = redactOutput(stdout.text()).trim();
		const errText = redactOutput(stderr.text()).trim();
		const outputBlock = [outText ? `stdout:\n${outText}` : "", errText ? `stderr:\n${errText}` : ""].filter(Boolean).join("\n\n");
		if (live.cancelledByStop) {
			throw new Error(`Prototype command ${argvDisplay} was stopped by stop action.${outputBlock ? `\n${outputBlock}` : ""}`);
		}
		if (timedOut) {
			throw new Error(`Prototype command ${argvDisplay} timed out after ${cmdTimeoutMs}ms.${outputBlock ? `\n${outputBlock}` : ""}`);
		}
		if (live.exitCode !== 0) {
			throw new Error(
				`Prototype command ${argvDisplay} exited with code ${live.exitCode ?? "null"}${live.exitSignal ? ` (signal ${live.exitSignal})` : ""}.${outputBlock ? `\n${outputBlock}` : ""}`,
			);
		}
		return {
			message: `Command ${argvDisplay} exited 0 in ${targetWorktree}.${outputBlock ? `\n${outputBlock}` : ""}`,
			hasProcess: false,
			processExitedCleanly: true,
		};
	}

	// Persist activeProcess BEFORE probing so an early-exit teardown failure preserves PID/PGID metadata under unknown.
	const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
	await withRecordFileLock(paths, async () => {
		const rec = readPrototypeRecordSync(paths.recordPath);
		if (rec) {
			rec.activeProcess = {
				pid,
				pgid: live.pgid,
				hostInstanceId: HOST_INSTANCE_ID,
				processToken,
				argv: [...action.argv],
				preview: true,
				port: chosenPort,
				url: previewUrl,
				listeningVerified: false,
				startedAt: new Date(nowMs).toISOString(),
				leaseExpiresAt,
			};
			rec.lastPreviewTreeDigest = treeDigestAtStart;
			rec.sourceModifiedDuringPreview = false;
			rec.updatedAt = new Date().toISOString();
			await writePrototypeRecord(paths, rec);
		}
	});

	// Preview process path: probe loopback connect + ownership while checking early exit.
	const probe = await probePreviewListening(chosenPort!, live);
	live.startupProbePending = false;
	if (probe.exitedEarly) {
		const groupCleaned = await teardownProcessGroup(live, { signalLeader: false });
		await settleStoppedRecord(paths, processToken, groupCleaned);
		const errText = redactOutput(stderr.text()).trim();
		if (!groupCleaned) {
			await emitLifecycle(context, {
				action: "run",
				stage: "fail",
				state: "unknown",
				hasProcess: true,
				pid,
				command: commandDisplay,
				detail: "Preview exited early and descendant process group teardown could not confirm exit.",
			});
			throw new Error(
				`Prototype preview command ${argvDisplay} exited immediately (code ${live.exitCode ?? "null"}), and descendant teardown failed; state marked unknown.${errText ? `\nstderr:\n${errText}` : ""}`,
			);
		}
		await emitLifecycle(context, {
			action: "run",
			stage: "settle",
			state: "active",
			hasProcess: false,
			pid: null,
			command: commandDisplay,
		});
		throw new Error(
			`Prototype preview command ${argvDisplay} exited immediately (code ${live.exitCode ?? "null"}).${errText ? `\nstderr:\n${errText}` : ""}`,
		);
	}
	live.listeningVerified = probe.listeningVerified;

	live.leaseTimer = setTimeout(() => {
		void (async () => {
			await withRecordFileLock(paths, async () => {
				const rec = readPrototypeRecordSync(paths.recordPath);
				if (rec && rec.activeProcess?.processToken === processToken) {
					rec.lifecycleState = "stopping";
					rec.updatedAt = new Date().toISOString();
					await writePrototypeRecord(paths, rec);
				}
			});
			const ok = await teardownProcessGroup(live);
			await settleStoppedRecord(paths, processToken, ok);
			await emitLifecycle(context, {
				action: "stop-teardown",
				stage: ok ? "settle" : "fail",
				state: ok ? "active" : "unknown",
				hasProcess: !ok,
				pid: ok ? null : pid,
				command: commandDisplay,
				detail: ok ? "Preview lease expired and process group stopped." : "Preview lease expired but teardown failed to confirm group exit.",
			});
		})();
	}, leaseMs);
	live.leaseTimer.unref();

	if (probe.listeningVerified) {
		await withRecordFileLock(paths, async () => {
			const rec = readPrototypeRecordSync(paths.recordPath);
			if (rec && rec.activeProcess?.processToken === processToken) {
				rec.activeProcess.listeningVerified = true;
				rec.updatedAt = new Date().toISOString();
				await writePrototypeRecord(paths, rec);
			}
		});
	}

	await emitLifecycle(context, {
		action: "run",
		stage: "settle",
		state: "active",
		hasProcess: true,
		pid,
		command: commandDisplay,
	});

	const winNote = isWin ? " (Windows: no full POSIX process-group guarantees)" : "";
	const startupOut = redactOutput(stdout.text()).trim();
	const listenMessage = probe.listeningVerified
		? `Started prototype preview (PID ${pid}) verified listening at ${previewUrl} in ${targetWorktree}; lease expires ${leaseExpiresAt}.`
		: probe.ownership === "wildcard"
			? `Started prototype preview (PID ${pid}) in ${targetWorktree}, WARNING: command bound a wildcard address (*:${chosenPort} / 0.0.0.0) instead of loopback 127.0.0.1 (loopback listener UNVERIFIED); lease expires ${leaseExpiresAt}.`
			: probe.ownership === "other-owner"
				? `Started prototype preview (PID ${pid}) in ${targetWorktree}, WARNING: loopback ${previewUrl} is held by another process (listener UNVERIFIED); lease expires ${leaseExpiresAt}.`
				: `Started prototype preview (PID ${pid}) in ${targetWorktree}; expected ${previewUrl} (loopback listener UNVERIFIED — command controls binding, is still starting, or ownership check unavailable); lease expires ${leaseExpiresAt}.`;
	return {
		message: `${listenMessage}${winNote}${startupOut ? `\nstdout:\n${startupOut}` : ""}`,
		hasProcess: true,
	};
}

async function handleStop(
	context: PrototypeContext,
	paths: PrototypeStoragePaths,
	epoch: number,
): Promise<PrototypeActionResult> {
	// Note: stop IS allowed without UI for a live owned handle in this process;
	// unknown external/persisted process reconciliation requires hasUI=true + explicit confirm.
	assertCurrent(context, epoch, paths.runKey);
	const record = readPrototypeRecordSync(paths.recordPath);
	if (!record) {
		return { message: "No prototype exists for this run.", hasProcess: false, processExitedCleanly: true };
	}

	const live = liveProcesses.get(paths.runKey);
	if (live) {
		await withRecordFileLock(paths, async () => {
			const rec = readPrototypeRecordSync(paths.recordPath);
			if (rec) {
				rec.lifecycleState = "stopping";
				rec.updatedAt = new Date().toISOString();
				await writePrototypeRecord(paths, rec);
			}
		});
		await emitLifecycle(context, {
			action: "stop",
			stage: "prepare",
			state: "stopping",
			hasProcess: true,
			pid: live.pid,
			command: live.argv.join(" "),
		});
		const stopped = await teardownProcessGroup(live);
		await settleStoppedRecord(paths, live.processToken, stopped);
		if (!stopped) {
			await emitLifecycle(context, {
				action: "stop",
				stage: "fail",
				state: "unknown",
				hasProcess: true,
				pid: live.pid,
				detail: "Failed to verify preview process group exit.",
			});
			throw new Error(`Failed to confirm exit of prototype process PID ${live.pid}; state marked unknown.`);
		}

		let modifiedDuringPreview = false;
		await withRecordFileLock(paths, async () => {
			const rec = readPrototypeRecordSync(paths.recordPath);
			if (rec) {
				if (rec.lastPreviewTreeDigest !== null) {
					const postStopDigest = await computeWorktreeFingerprint(rec.prototypeWorktree).catch(() => null);
					if (postStopDigest !== null && postStopDigest !== rec.lastPreviewTreeDigest) {
						rec.sourceModifiedDuringPreview = true;
					}
					modifiedDuringPreview = rec.sourceModifiedDuringPreview;
				}
				await writePrototypeRecord(paths, rec);
			}
		});
		await emitLifecycle(context, {
			action: "stop",
			stage: "settle",
			state: "active",
			hasProcess: false,
			pid: null,
		});
		return {
			message: `Stopped prototype process group (PID ${live.pid}).${modifiedDuringPreview ? " Note: source files changed during preview; re-preview or confirm final diff before completing." : ""}`,
			hasProcess: false,
			processExitedCleanly: true,
		};
	}

	const isUnknown =
		record.lifecycleState === "unknown"
		|| record.lifecycleState === "stopping"
		|| record.activeProcess !== null;
	if (!isUnknown) {
		return { message: "No prototype process is running.", hasProcess: false, processExitedCleanly: true };
	}

	if (!context.hasUI) {
		throw new Error("Reconciling an unknown persisted prototype process requires interactive UI confirmation (hasUI=true); refused blind PID kill.");
	}

	const proc = record.activeProcess;
	const pidAliveNote = proc
		? (isPidAliveReadOnly(proc.pid)
			? `OS currently reports PID ${proc.pid} is present (may be the old process or a reused PID).`
			: `OS currently reports PID ${proc.pid} is not present.`)
		: "No PID metadata was recorded.";

	const confirmed = await context.confirm(
		"Reconcile unknown prototype process",
		[
			`A previous session or failed teardown left an unverified prototype process state.`,
			...(proc ? [`Recorded PID: ${proc.pid}, command: ${JSON.stringify(proc.argv)}`] : []),
			pidAliveNote,
			"",
			"The host will NOT kill this raw PID automatically. Please verify externally that any old preview/command process has ended, then confirm to mark the prototype process stopped and resume.",
		].join("\n"),
	);
	if (!confirmed) {
		throw new Error("Human reconciliation of unknown prototype process was cancelled.");
	}
	assertCurrent(context, epoch, paths.runKey);

	await emitLifecycle(context, {
		action: "stop",
		stage: "prepare",
		state: "stopping",
		hasProcess: true,
		pid: proc?.pid ?? null,
	});

	await withRecordFileLock(paths, async () => {
		const rec = readPrototypeRecordSync(paths.recordPath);
		if (rec) {
			rec.activeProcess = null;
			rec.lifecycleState = rec.status === "completed" ? "completed" : rec.status === "discarded" ? "abandoned" : "active";
			rec.updatedAt = new Date().toISOString();
			await writePrototypeRecord(paths, rec);
		}
	});

	await emitLifecycle(context, {
		action: "stop",
		stage: "settle",
		state: record.status === "completed" ? "completed" : record.status === "discarded" ? "abandoned" : "active",
		hasProcess: false,
		pid: null,
	});

	return {
		message: "Reconciled unknown prototype process via explicit human confirmation without blind PID signaling; prototype is resumable.",
		hasProcess: false,
		processExitedCleanly: true,
	};
}

async function handleComplete(
	context: PrototypeContext,
	action: Extract<PrototypeAction, { action: "complete" }>,
	paths: PrototypeStoragePaths,
	epoch: number,
): Promise<PrototypeActionResult> {
	if (!context.hasUI) {
		throw new Error("Prototype completion requires an interactive UI (hasUI=true).");
	}
	assertCurrent(context, epoch, paths.runKey);

	const record = readPrototypeRecordSync(paths.recordPath);
	if (!record || record.status !== "active") {
		throw new Error("No active prototype exists to complete.");
	}
	const live = liveProcesses.get(paths.runKey);
	if (
		record.lifecycleState === "unknown"
		|| (record.activeProcess !== null && (!live || record.activeProcess.hostInstanceId !== HOST_INSTANCE_ID))
	) {
		throw new Error("Prototype has an unknown process state from a prior session; run stop to reconcile before completing.");
	}

	// Validate snapshot completeness BEFORE prompting or stopping (never silently exclude sensitive/oversize/outside-symlink files).
	const preConfirmData = await collectSnapshotData(record.prototypeWorktree, record.baseHead);
	// Human variant selection via native select.
	const options = record.variants.map(v => `${v.id}: ${v.name} — ${v.rationale}`);
	const chosen = await context.select(
		`Select winning prototype variant for: ${record.question}`,
		options,
	);
	assertCurrent(context, epoch, paths.runKey);
	if (!chosen) {
		throw new Error("Prototype variant selection was cancelled by the user.");
	}
	const selectedVariant = record.variants.find((v, idx) => chosen === options[idx] || chosen === v.id);
	if (!selectedVariant) {
		throw new Error(`Invalid variant selection: ${JSON.stringify(chosen)}.`);
	}

	const changedDuringOrAfterPreview =
		(record.lastPreviewTreeDigest !== null && preConfirmData.fingerprint !== record.lastPreviewTreeDigest)
		|| record.sourceModifiedDuringPreview;

	const fileListLines = preConfirmData.files.length > 0
		? preConfirmData.files.map(f => `  - [${f.kind}] ${f.path} (${f.size}B, ${f.encoding})`).join("\n")
		: "  (no modified or untracked files)";

	const confirmMessage = [
		`Selected variant: ${selectedVariant.id} (${selectedVariant.name})`,
		`Base HEAD: ${record.baseHead}`,
		`Prototype worktree (retained, not merged): ${record.prototypeWorktree}`,
		`Files to seal (${preConfirmData.files.length}, ${preConfirmData.totalBytes}B):`,
		fileListLines,
		...(preConfirmData.lockfileChanged ? [`Lockfiles changed: ${preConfirmData.changedLockfiles.join(", ")}`] : []),
		"",
		"Confirm you personally inspected the selected variant and exact final file list above (a running/started preview server alone is not proof of visual inspection).",
		...(changedDuringOrAfterPreview ? [
			"WARNING: Source files changed during or after the last preview run. Confirm only if you accept this final diff as-is; otherwise cancel and re-run preview first.",
		] : []),
	].join("\n");

	const confirmed = await context.confirm("Confirm inspected prototype and seal snapshot?", confirmMessage);
	if (!confirmed) {
		throw new Error("Prototype completion was denied by the user.");
	}
	assertCurrent(context, epoch, paths.runKey);

	// Stop live owned preview process (if any) before stability check and sealing.
	const liveAtStop = liveProcesses.get(paths.runKey);
	if (liveAtStop) {
		await withRecordFileLock(paths, async () => {
			const rec = readPrototypeRecordSync(paths.recordPath);
			if (rec) {
				rec.lifecycleState = "stopping";
				rec.updatedAt = new Date().toISOString();
				await writePrototypeRecord(paths, rec);
			}
		});
		await emitLifecycle(context, {
			action: "complete",
			stage: "prepare",
			state: "stopping",
			hasProcess: true,
			pid: liveAtStop.pid,
			command: liveAtStop.argv.join(" "),
		});
		const stopped = await teardownProcessGroup(liveAtStop);
		await settleStoppedRecord(paths, liveAtStop.processToken, stopped);
		if (!stopped) {
			await emitLifecycle(context, {
				action: "complete",
				stage: "fail",
				state: "unknown",
				hasProcess: true,
				pid: liveAtStop.pid,
				detail: "Preview process group did not exit cleanly during completion.",
			});
			throw new Error(`Failed to stop preview process group PID ${liveAtStop.pid} during completion; state marked unknown.`);
		}
	} else {
		await emitLifecycle(context, {
			action: "complete",
			stage: "prepare",
			state: "active",
			hasProcess: false,
		});
	}

	// Post-stop source stability check & final snapshot from the SAME collected bytes.
	const finalData = await collectSnapshotData(record.prototypeWorktree, record.baseHead);
	if (finalData.fingerprint !== preConfirmData.fingerprint) {
		await withRecordFileLock(paths, async () => {
			const rec = readPrototypeRecordSync(paths.recordPath);
			if (rec) {
				rec.activeProcess = null;
				rec.sourceModifiedDuringPreview = true;
				rec.lifecycleState = "active";
				rec.updatedAt = new Date().toISOString();
				await writePrototypeRecord(paths, rec);
			}
		});
		await emitLifecycle(context, {
			action: "complete",
			stage: "fail",
			state: "active",
			hasProcess: false,
			detail: "Prototype source changed while stopping/confirming completion.",
		});
		throw new Error("Prototype source files changed while stopping the preview or confirming completion; re-inspect and complete again.");
	}
	const alternativesDigest = sha256Hex(canonicalJson(record.variants));
	const snapshotPayload: z.infer<typeof prototypeSnapshotSchema> = {
		schemaVersion: 1,
		runId: paths.validRunId,
		baseHead: record.baseHead,
		question: record.question,
		variants: record.variants,
		alternativesDigest,
		selectedId: selectedVariant.id,
		selectedName: selectedVariant.name,
		notes: action.notes,
		componentRefs: action.componentRefs,
		states: action.states,
		assumptions: action.assumptions,
		trackedDiff: finalData.trackedDiff,
		files: finalData.files,
		changedLockfiles: finalData.changedLockfiles,
		lockfileChanged: finalData.lockfileChanged,
		notMerged: true,
	};
	const snapshotBody = canonicalJson(snapshotPayload);
	const snapshotDigest = sha256Hex(snapshotBody);

	const selectionPayload: z.infer<typeof selectionCertificateSchema> = {
		schemaVersion: 1,
		runId: paths.validRunId,
		snapshotDigest,
		alternativeId: selectedVariant.id,
		alternativesDigest,
		selectedBy: "native-ui",
	};
	const selectionBody = canonicalJson(selectionPayload);
	const selectionDigest = sha256Hex(selectionBody);

	await mkdir(paths.snapshotsDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.selectionsDir, { recursive: true, mode: 0o700 });
	await writeAtomic(join(paths.snapshotsDir, `${snapshotDigest}.json`), snapshotBody);
	await writeAtomic(join(paths.selectionsDir, `${selectionDigest}.json`), selectionBody);

	const summary = [
		`Selected ${selectedVariant.id} (${selectedVariant.name})`,
		`from ${record.variants.length} variant(s)`,
		`base ${record.baseHead.slice(0, 8)}`,
		`${finalData.files.length} file(s)`,
		...(finalData.lockfileChanged ? [`lockfiles changed: ${finalData.changedLockfiles.join(", ")}`] : []),
		"real component prototype, not merged",
	].join("; ");

	const reference: PrototypeReference = {
		digest: snapshotDigest,
		selectionDigest,
		selectedId: selectedVariant.id,
		summary,
	};

	await withRecordFileLock(paths, async () => {
		const rec = readPrototypeRecordSync(paths.recordPath);
		if (!rec || rec.status !== "active") {
			throw new Error("Prototype record changed concurrently before sealing completion.");
		}
		rec.status = "completed";
		rec.lifecycleState = "completed";
		rec.activeProcess = null;
		rec.completed = {
			digest: snapshotDigest,
			selectionDigest,
			selectedId: selectedVariant.id,
			selectedName: selectedVariant.name,
			summary,
			notes: action.notes,
			componentRefs: action.componentRefs,
			states: action.states,
			assumptions: action.assumptions,
			lockfileChanged: finalData.lockfileChanged,
			changedLockfiles: finalData.changedLockfiles,
			baseHead: record.baseHead,
			completedAt: new Date().toISOString(),
		};
		rec.updatedAt = new Date().toISOString();
		await writePrototypeRecord(paths, rec);
	});

	await emitLifecycle(context, {
		action: "complete",
		stage: "settle",
		state: "completed",
		hasProcess: false,
		pid: null,
		snapshotDigest,
		selectionDigest,
		selectedId: selectedVariant.id,
	});

	return {
		message: `Completed prototype (selected ${selectedVariant.id}: ${selectedVariant.name}, snapshot ${snapshotDigest.slice(0, 12)}, selection ${selectionDigest.slice(0, 12)}). Retained worktree: ${record.prototypeWorktree}.${finalData.lockfileChanged ? ` Lockfiles changed: ${finalData.changedLockfiles.join(", ")}.` : ""}`,
		reference,
		hasProcess: false,
		processExitedCleanly: true,
	};
}

async function handleDiscard(
	context: PrototypeContext,
	paths: PrototypeStoragePaths,
	epoch: number,
): Promise<PrototypeActionResult> {
	if (!context.hasUI) {
		throw new Error("Prototype discard requires an interactive UI (hasUI=true).");
	}
	assertCurrent(context, epoch, paths.runKey);

	const record = readPrototypeRecordSync(paths.recordPath);
	if (!record) {
		throw new Error("No prototype exists to discard.");
	}
	const live = liveProcesses.get(paths.runKey);
	if (
		record.lifecycleState === "unknown"
		|| (record.activeProcess !== null && (!live || record.activeProcess.hostInstanceId !== HOST_INSTANCE_ID))
	) {
		throw new Error("Cannot discard while an unknown persisted process exists; reconcile with stop first.");
	}
	if (record.status === "discarded" && !live) {
		return {
			message: `Prototype is already discarded (worktree retained at ${record.prototypeWorktree}).`,
			hasProcess: false,
			processExitedCleanly: true,
		};
	}

	if (live) {
		await withRecordFileLock(paths, async () => {
			const rec = readPrototypeRecordSync(paths.recordPath);
			if (rec) {
				rec.lifecycleState = "stopping";
				rec.updatedAt = new Date().toISOString();
				await writePrototypeRecord(paths, rec);
			}
		});
		await emitLifecycle(context, {
			action: "discard",
			stage: "prepare",
			state: "stopping",
			hasProcess: true,
			pid: live.pid,
			command: live.argv.join(" "),
		});
		const stopped = await teardownProcessGroup(live);
		await settleStoppedRecord(paths, live.processToken, stopped);
		if (!stopped) {
			await emitLifecycle(context, {
				action: "discard",
				stage: "fail",
				state: "unknown",
				hasProcess: true,
				pid: live.pid,
				detail: "Failed to stop preview process group during discard.",
			});
			throw new Error(`Failed to confirm exit of prototype process PID ${live.pid}; discard aborted and state marked unknown.`);
		}
	} else {
		await emitLifecycle(context, {
			action: "discard",
			stage: "prepare",
			state: "active",
			hasProcess: false,
		});
	}

	await withRecordFileLock(paths, async () => {
		const rec = readPrototypeRecordSync(paths.recordPath);
		if (rec) {
			rec.status = "discarded";
			rec.lifecycleState = "abandoned";
			rec.activeProcess = null;
			rec.updatedAt = new Date().toISOString();
			await writePrototypeRecord(paths, rec);
		}
	});

	await emitLifecycle(context, {
		action: "discard",
		stage: "settle",
		state: "abandoned",
		hasProcess: false,
		pid: null,
	});

	return {
		message: `Discarded prototype (retained worktree preserved at ${record.prototypeWorktree}).`,
		hasProcess: false,
		processExitedCleanly: true,
	};
}

function reconcileExecutionConsent(
	context: PrototypeContext,
	paths: PrototypeStoragePaths,
	executionAuthority: string,
	previousGrant: PrototypeExecutionConsent | undefined,
	actionEpoch: number,
): void {
	const grant = executionConsents.get(paths.runKey);
	if (!grant || grant.executionAuthority !== executionAuthority) return;

	let keep = false;
	try {
		const record = readPrototypeRecordSync(paths.recordPath);
		keep = sameExecutionActivity(record, grant)
			&& context.executionAuthority === executionAuthority
			&& (!context.isCurrent || context.isCurrent())
			&& (grant === previousGrant || (teardownEpochs.get(paths.runKey) ?? 0) === actionEpoch);
	} finally {
		if (!keep) revokePrototypeExecutionConsent(context, executionAuthority);
	}
}

export async function executePrototypeAction(
	context: PrototypeContext,
	rawAction: PrototypeAction,
): Promise<PrototypeActionResult> {
	const action = prototypeActionSchema.parse(rawAction);
	const paths = storagePaths(context.commonDir, context.runId);
	const executionAuthority = context.executionAuthority;
	if (typeof executionAuthority !== "string" || executionAuthority.length === 0) {
		throw new Error("Prototype execution requires a host execution authority.");
	}

	if (action.action === "status") {
		const summary = inspectPrototype(context);
		const current = !context.isCurrent || context.isCurrent();
		if (!current) revokePrototypeExecutionConsent(context, executionAuthority);
		const authorized = current && hasExecutionConsent(paths, executionAuthority, readPrototypeRecordSync(paths.recordPath));
		return {
			message: [
				summary ? summary.message : `No prototype has been started for run ${paths.validRunId}.`,
				"Host runtime (in-memory facts only; not a node CLI version probe):",
				JSON.stringify({
					execPath: process.execPath,
					version: process.version,
					bunVersion: typeof Bun === "undefined" ? null : Bun.version,
					platform: process.platform,
					arch: process.arch,
					ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND ?? null,
					ORCA_DEV_REPO_ROOT: process.env.ORCA_DEV_REPO_ROOT ?? null,
					cmuxKeys: Object.keys(process.env).filter(key => key.startsWith("CMUX_")).sort(),
				}),
				`Execution authorization: ${authorized ? "active" : "required"}`,
				"No command was executed or confirmed. Use read for existing guides; execution authorization covers only the current prototype activity and owner/context.",
			].join("\n"),
			hasProcess: summary?.hasLiveProcess ?? false,
		};
	}

	const initialEpoch = teardownEpochs.get(paths.runKey) ?? 0;
	if (action.action === "stop") {
		// Preempt any pending confirmation or hung one-shot run BEFORE waiting on the per-run action mutex.
		teardownEpochs.set(paths.runKey, initialEpoch + 1);
		const live = liveProcesses.get(paths.runKey);
		if (live) {
			live.cancelledByStop = true;
			live.resolveCancel();
			sendSignalToManagedProcess(live, "SIGTERM");
		}
	}

	const actionEpoch = action.action === "stop" ? (teardownEpochs.get(paths.runKey) ?? 0) : initialEpoch;
	return withRunActionLock(paths.runKey, async () => {
		const previousGrant = executionConsents.get(paths.runKey);
		try {
			assertCurrent(context, actionEpoch, paths.runKey);
			if (context.executionAuthority !== executionAuthority) {
				throw new Error("Prototype execution authority changed while action was queued.");
			}
			switch (action.action) {
				case "start":
					return await handleStart(context, action, paths, actionEpoch);
				case "write":
					return await handleWrite(context, action, paths, actionEpoch);
				case "run":
					return await handleRun(context, action, paths, actionEpoch);
				case "stop":
					return await handleStop(context, paths, actionEpoch);
				case "complete":
					return await handleComplete(context, action, paths, actionEpoch);
				case "discard":
					return await handleDiscard(context, paths, actionEpoch);
			}
		} finally {
			reconcileExecutionConsent(context, paths, executionAuthority, previousGrant, actionEpoch);
		}
	});
}
