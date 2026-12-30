import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { z } from "zod";
import { writeAtomic } from "./config";
import { OrcaClient, OrcaFailure, resolveOrcaCommand, type OrcaAddress, type OrcaTarget } from "./orca-client";
import type { Run } from "./workspace";
export { resolveOrcaCommand };

export class OrcaOwnerConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OrcaOwnerConflictError";
	}
}

export interface OrcaWorkspaceState {
	workspaceId: string;
	address?: OrcaAddress | undefined;
	identity?: string | undefined;
	launchState: "prepared" | "pending" | "started" | "unknown" | "refused";
	wakeRequestId?: string | undefined;
	sessionId?: string | undefined;
	handle?: string | undefined;
	kind?: "chat" | "terminal" | undefined;
	operationId?: string | undefined;
	prompt?: string | undefined;
	callerCwd?: string | undefined;
	replayAttempted?: boolean | undefined;
}

type RecordValue = Record<string, unknown>;
type Snapshot = OrcaTarget;
interface Agent extends RecordValue {
	worktreeId: string;
	orcaSessionId?: string;
	kind?: string;
	agent?: string;
	state?: string;
	mainAgentState?: string;
	paneKey?: string;
}
interface Terminal extends RecordValue { handle: string; worktreeId: string; worktreePath: string; tabId?: string; leafId?: string }
interface AttachInput {
	worktree: string;
	repoIdentity: string;
	confirm: (title: string, message: string) => Promise<boolean>;
	address?: OrcaAddress | undefined;
}
interface EnsureInput extends AttachInput {
	runId: string;
	launchDir: string;
	saved: OrcaWorkspaceState | null;
	persist: (state: OrcaWorkspaceState) => Promise<void>;
	prompt: string;
	wakePath?: string | undefined;
	wakeKey?: string | undefined;
}
interface OwnerInput {
	worktree: string;
	currentSessionId?: string;
	currentTerminalHandle?: string;
	savedSessionId?: string | undefined;
	savedTerminalHandle?: string | undefined;
	address?: OrcaAddress | undefined;
}
export interface OrcaOwnerCheckResult {
	snapshot: OrcaTarget;
	warnings: string[];
}

function record(value: unknown): RecordValue {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}
function text(value: unknown): string | undefined { return typeof value === "string" && value.length > 0 ? value : undefined; }
function canonical(path: string): string {
	try { return realpathSync(path); } catch { return resolve(path); }
}

const clients = new WeakMap<Run, OrcaClient>();
function client(run: Run): OrcaClient {
	let value = clients.get(run);
	if (!value) { value = new OrcaClient(run); clients.set(run, value); }
	return value;
}
async function cli(run: Run, args: string[]): Promise<RecordValue> {
	return client(run).call(args);
}
async function git(run: Run, path: string, args: string[]): Promise<string> {
	const response = await run("git", ["-C", path, ...args]);
	if (response.code !== 0) throw new Error(`Cannot verify local Git identity at ${path}: ${response.stderr}`);
	return response.stdout.trim();
}
async function commonDir(run: Run, path: string): Promise<string> {
	const dir = await git(run, path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (!isAbsolute(dir)) throw new Error(`Git returned a non-absolute common directory for ${path}.`);
	return canonical(dir);
}
async function show(run: Run, path: string, address?: OrcaAddress): Promise<Snapshot> {
	return client(run).show(path, address);
}
async function showResolvingStaleAddress(run: Run, path: string, address?: OrcaAddress): Promise<Snapshot> {
	try {
		return await show(run, path, address);
	} catch (error) {
		if (address !== undefined && error instanceof OrcaFailure && error.code === "selector_not_found") {
			return await show(run, path);
		}
		throw error;
	}
}
async function attach(input: AttachInput, run: Run): Promise<Snapshot> {
	// Verify the fixed checkout before changing Orca registration or preferences.
	if (await commonDir(run, input.worktree) !== canonical(input.repoIdentity)) throw new Error("Orca worktree Git identity does not match this run.");
	try { return await showResolvingStaleAddress(run, input.worktree, input.address); }
	catch (error) { if (!(error instanceof OrcaFailure) || error.code !== "selector_not_found") throw error; }
	const listing = await cli(run, ["repo", "list"]);
	if (!Array.isArray(listing.repos) || listing.truncated === true) throw new Error("Orca repository inventory is incomplete; reconcile registration first.");
	let repo: RecordValue | undefined;
	for (const value of listing.repos) {
		const candidate = record(value);
		if (!text(candidate.id) || !text(candidate.path) || candidate.kind === "folder"
			|| (candidate.hostId !== undefined && candidate.hostId !== "local")
			|| (record(candidate.environment).id !== undefined && record(candidate.environment).id !== "local")) continue;
		let identity: string;
		try { identity = await commonDir(run, candidate.path as string); } catch { continue; }
		if (identity === canonical(input.repoIdentity)) {
			if (repo) throw new Error("Multiple Orca repositories match this Git identity; reconcile registration first.");
			repo = candidate;
		}
	}
	await client(run).preflight();
	if (!repo) {
		const listing = await git(run, input.worktree, ["worktree", "list", "--porcelain"]);
		const first = listing.split("\n")[0];
		const path = first?.startsWith("worktree ") ? first.slice(9) : "";
		if (!isAbsolute(path) || await commonDir(run, path) !== canonical(input.repoIdentity)) throw new Error("Cannot identify the main Git source checkout for Orca registration.");
		const source = canonical(path);
		if (!await input.confirm("Register repository in Orca?", `Register the existing main source checkout ${source} in local Orca? No clone will be created.`)) throw new Error("Orca registration cancelled.");
		repo = record((await cli(run, ["repo", "add", "--path", source])).repo);
		if (!text(repo.id) || !text(repo.path) || canonical(repo.path as string) !== source) throw new Error("Orca registered an unexpected repository; reconcile it before continuing.");
	}
	if (repo.externalWorktreeVisibility === "show") throw new Error("Orca still cannot address this worktree. Reconcile its visibility rules before continuing.");
	if (!await input.confirm("Show external worktrees in Orca?", `Allow local Orca to show externally created worktrees for ${repo.path}? This changes only this repository's visibility preference.`)) throw new Error("Orca visibility change cancelled.");
	await cli(run, ["repo", "set", "--repo", `id:${repo.id}`, "--external-worktree-visibility", "show"]);
	return show(run, input.worktree);
}
export async function attachOrcaWorkspace(input: AttachInput, run: Run): Promise<OrcaTarget> {
	const snapshot = await attach(input, run);
	if (await commonDir(run, snapshot.path) !== canonical(input.repoIdentity)) throw new Error("Orca selected a different Git repository; reconcile registration.");
	return snapshot;
}

async function agents(run: Run, snapshot: Snapshot): Promise<Agent[]> {
	const result = await cli(run, ["agent", "list", "--worktree", snapshot.address.worktree]);
	if (!Array.isArray(result.agents) || result.truncated === true) throw new OrcaOwnerConflictError("Orca agent inventory is incomplete; reconcile before launching or closing.");
	return result.agents.map(value => {
		const row = record(value);
		if (row.worktreeId !== snapshot.id || (row.hostId !== undefined && row.hostId !== "local")) throw new OrcaOwnerConflictError("Orca agent inventory has a mismatched target; reconcile ownership.");
		return row as Agent;
	});
}
async function terminals(run: Run, snapshot: Snapshot): Promise<Terminal[]> {
	const result = await cli(run, ["terminal", "list", "--worktree", snapshot.address.worktree]);
	if (!Array.isArray(result.terminals) || result.truncated === true) throw new OrcaOwnerConflictError("Orca terminal inventory is incomplete; reconcile ownership.");
	return result.terminals.map(value => {
		const row = record(value);
		if (!text(row.handle) || row.worktreeId !== snapshot.id || !text(row.worktreePath) || canonical(row.worktreePath as string) !== canonical(snapshot.path)
			|| (row.executionHostId !== undefined && row.executionHostId !== "local")) throw new OrcaOwnerConflictError("Orca terminal inventory has a mismatched target.");
		return row as Terminal;
	});
}
function terminalFor(row: Agent, inventory: Terminal[]): Terminal | undefined {
	return row.kind === "terminal" && row.paneKey ? inventory.find(t => `${t.tabId}:${t.leafId}` === row.paneKey) : undefined;
}

const wakeSchema = z.object({
	schemaVersion: z.literal(1), targetSessionId: z.string(), callerCwd: z.string(), callerId: z.string(),
	prompt: z.string(), key: z.string(), state: z.enum(["pending", "accepted", "unknown"]), requestId: z.string().optional(),
}).strict();

async function wakeChat(input: EnsureInput, run: Run, sessionId: string): Promise<string> {
	try {
		await client(run).preflight();
		const path = input.wakePath!;
		const callerCwd = canonical(process.env.ORCA_CLI_CWD || process.cwd());
		const callerId = process.env.ORCA_AGENT_SESSION_ID || process.env.ORCA_TERMINAL_HANDLE || "";
		const key = input.wakeKey ?? input.prompt;
		let prior = existsSync(path) ? wakeSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : null;
		if (prior?.state === "accepted" && prior.key === key && prior.targetSessionId === sessionId && prior.requestId) return prior.requestId;
		const replay = prior && prior.state !== "accepted" ? prior : null;
		if (replay && (!replay.requestId || replay.targetSessionId !== sessionId || replay.callerCwd !== callerCwd || replay.callerId !== callerId
			|| replay.prompt !== input.prompt || replay.key !== key)) throw new Error(`An earlier resume request is unconfirmed; reconcile ${path}, do not resend it.`);
		prior = { schemaVersion: 1, targetSessionId: sessionId, callerCwd, callerId, prompt: input.prompt, key, state: "pending",
			...(replay?.requestId ? { requestId: replay.requestId } : {}) };
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await writeAtomic(path, JSON.stringify(prior, null, 2) + "\n");
		try {
			const result = await cli(run, ["agent", "send", sessionId, input.prompt, ...(replay?.requestId ? ["--retry-request", replay.requestId] : [])]);
			const receipt = record(result.receipt);
			const requestId = text(receipt.requestId);
			if (result.status !== "accepted" || receipt.orcaSessionId !== sessionId || !requestId
				|| (replay?.requestId && requestId !== replay.requestId)) throw new Error("Orca did not confirm this exact resume request.");
			await writeAtomic(path, JSON.stringify({ ...prior, state: "accepted", requestId }, null, 2) + "\n");
			return requestId;
		} catch (error) {
			await writeAtomic(path, JSON.stringify({ ...prior, state: "unknown",
				...(error instanceof OrcaFailure && error.requestId ? { requestId: error.requestId } : {}) }, null, 2) + "\n");
			throw error;
		}
	} catch (error) {
		throw new OrcaFailure("orca_wake_unconfirmed", `Resume request was not confirmed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

export interface EnsureOrcaWorkspaceResult extends OrcaWorkspaceState {
	focusConfirmed?: boolean | undefined;
}

export async function ensureOrcaWorkspace(input: EnsureInput, run: Run): Promise<EnsureOrcaWorkspaceResult> {
	const snapshot = await attach({ ...input, address: input.saved?.address ?? input.address }, run);
	if (await commonDir(run, snapshot.path) !== canonical(input.repoIdentity)) throw new Error("Orca selected a different Git repository; no owner was launched.");
	if (input.saved && (input.saved.workspaceId !== snapshot.id || (input.saved.identity && input.saved.identity !== snapshot.identity))) throw new Error("Saved Orca workspace differs from this worktree; reconcile ownership.");
	const launchDir = canonical(input.launchDir);
	const root = canonical(input.worktree);
	if (launchDir !== root && !launchDir.startsWith(root + sep)) throw new Error("Orca launch directory escapes its worktree.");
	let inventory: Agent[];
	try { inventory = await agents(run, snapshot); }
	catch (error) {
		if (input.saved) await input.persist({ ...input.saved, launchState: input.saved.launchState === "refused" ? "refused" : "unknown" });
		throw error;
	}
	const callerCwd = canonical(process.env.ORCA_CLI_CWD || process.cwd());
	const recovery = `Reconcile the existing Orca session at ${input.worktree}: run /feat-flow-start directly in that confirmed session. Do not edit run metadata or start another owner.`;
	let replayId: string | undefined;
	if (input.saved) {
		const saved = input.saved;
		try {
			let match = saved.sessionId ? inventory.find(a => a.orcaSessionId === saved.sessionId) : undefined;
			if (!match && !saved.sessionId && saved.launchState === "started" && saved.handle && saved.kind === "terminal") {
				const terms = await terminals(run, snapshot);
				match = inventory.find(a => terminalFor(a, terms)?.handle === saved.handle);
				// A launch receipt's exact terminal handle is usable before its first agent report.
				if (inventory.length === 0 && terms.some(t => t.handle === saved.handle && t.connected === true)) {
					await input.persist(saved);
					const focusConfirmed = await cli(run, ["worktree", "activate", "--worktree", snapshot.address.worktree]).then(() => true, () => false);
					return { ...saved, focusConfirmed };
				}
			}
			if (match && inventory.length === 1) {
				const sessionId = saved.sessionId ?? text(match.orcaSessionId);
				if (!sessionId) throw new Error(recovery);
				const location = await cli(run, ["agent", "show", "--id", sessionId]);
				const places = Array.isArray(location.places) ? location.places.map(record) : [];
				if (location.orcaSessionId !== sessionId || places.length !== 1
					|| places[0]!.orcaSessionId !== sessionId || places[0]!.worktreeId !== snapshot.id
					|| places[0]!.hostId !== "local") throw new Error(recovery);
				const recovered: OrcaWorkspaceState = { ...saved, launchState: "started", sessionId, address: snapshot.address,
					...(snapshot.identity ? { identity: snapshot.identity } : {}) };
				if (match.kind === "chat" && match.state === "done" && places[0]!.kind === "chat" && places[0]!.state === "done"
					&& sessionId !== process.env.ORCA_AGENT_SESSION_ID && input.wakePath) {
					const wakeRequestId = await wakeChat(input, run, sessionId);
					const focusConfirmed = await cli(run, ["worktree", "activate", "--worktree", snapshot.address.worktree]).then(() => true, () => false);
					return { ...recovered, wakeRequestId, focusConfirmed };
				}
				const focusConfirmed = await cli(run, ["worktree", "activate", "--worktree", snapshot.address.worktree]).then(() => true, () => false);
				return { ...recovered, focusConfirmed };
			}
			if (saved.launchState === "prepared") {
				if (saved.sessionId || saved.handle || saved.operationId || inventory.length) throw new Error(recovery);
			} else if (saved.launchState === "refused") {
				if (inventory.length > 0 || (await terminals(run, snapshot)).length > 0) throw new Error(recovery);
			} else if ((saved.launchState === "unknown" || saved.launchState === "pending")
				&& saved.operationId && !saved.replayAttempted && saved.prompt === input.prompt
				&& saved.callerCwd === callerCwd && inventory.length === 0) {
				replayId = saved.operationId;
			} else {
				throw new Error(recovery);
			}
		} catch (error) {
			if (error instanceof OrcaFailure && error.code === "orca_wake_unconfirmed") throw error;
			await input.persist({ ...saved, launchState: saved.launchState === "refused" ? "refused" : "unknown" });
			throw new Error(`${error instanceof Error ? error.message : String(error)} ${recovery}`);
		}
	}
	if (inventory.length > 0) throw new Error(`This Orca worktree already has an unowned or unverifiable agent. ${recovery}`);
	await client(run).preflight();
	const marker = `[omp-feat-flow:${input.runId}]`;
	if (!snapshot.comment?.includes(marker)) {
		await cli(run, ["worktree", "set", "--worktree", snapshot.address.worktree, "--comment", [snapshot.comment, marker].filter(Boolean).join("\n")]);
	}
	const pending: OrcaWorkspaceState = {
		...(replayId ? input.saved : {}),
		workspaceId: snapshot.id,
		address: snapshot.address,
		...(snapshot.identity ? { identity: snapshot.identity } : {}),
		launchState: "pending",
		prompt: input.prompt,
		callerCwd,
		...(replayId ? { operationId: replayId, replayAttempted: true } : {}),
	};
	await input.persist(pending);
	let launched: OrcaWorkspaceState = pending;
	try {
		const result = await cli(run, ["agent", "launch", "--agent", "omp", "--worktree", snapshot.address.worktree, "--focus", "--prompt", input.prompt, ...(replayId ? ["--retry-launch", replayId] : [])]);
		if (replayId && result.operationId !== replayId) throw new Error("Orca did not confirm the original launch operation.");
		const outcome = record(result.outcome);
		const handle = text(outcome.handle);
		const kind = outcome.kind === "structured" ? "chat" : outcome.kind === "terminal" ? "terminal" : undefined;
		launched = { ...pending, ...(handle ? { handle } : {}), ...(kind ? { kind } : {}), ...(text(result.operationId) ? { operationId: result.operationId as string } : {}) };
		if (result.worktreeId !== snapshot.id || !handle || !kind || !["journaled", "handed-to-terminal"].includes(String(record(result.prompt).outcome))) throw new Error("Orca launch or prompt delivery is unconfirmed; reconcile the original launch without retrying.");
		const sessionId = kind === "chat" ? text(outcome.sessionId) : undefined;
		launched = { ...launched, launchState: "started", ...(sessionId ? { sessionId } : {}) };
		// Save the exact receipt before optional inventory enrichment can fail.
		await input.persist(launched);
	} catch (error) {
		const operationId = replayId ?? (error instanceof OrcaFailure ? text(error.data.operationId) : undefined);
		// A replay refusal proves nothing about the original launch's effects.
		const refused = !replayId && error instanceof OrcaFailure
			&& error.code !== "agent_session_operation_unknown" && error.code !== "agent_session_operation_expired"
			&& (error.data.effectsApplied === false || error.code === "incompatible_runtime" || error.code === "invalid_argument");
		await input.persist({ ...launched, launchState: refused ? "refused" : "unknown", ...(operationId ? { operationId } : {}) });
		throw new Error(`${error instanceof Error ? error.message : String(error)} ${recovery}`);
	}
	if (!launched.sessionId && launched.kind === "terminal") {
		try {
			const inventory = await agents(run, snapshot);
			const terms = await terminals(run, snapshot);
			const matched = inventory.filter(a => terminalFor(a, terms)?.handle === launched.handle);
			if (matched.length === 1 && text(matched[0]!.orcaSessionId)) {
				launched = { ...launched, sessionId: matched[0]!.orcaSessionId };
				await input.persist(launched);
			}
		} catch { /* The persisted exact launch handle remains sufficient; never launch again. */ }
	}
	return { ...launched, focusConfirmed: true };
}

function safeToken(value: unknown, maxLen: number): string {
	if (typeof value !== "string") return "unknown";
	const cleaned = value.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, maxLen);
	return cleaned.length > 0 ? cleaned : "unknown";
}

function compactSessionId(value: unknown): string {
	const cleaned = safeToken(value, 64);
	return cleaned.length > 16 ? cleaned.slice(0, 8) : cleaned;
}

function formatAgentDescriptor(row: Agent): string {
	const id = compactSessionId(row.orcaSessionId);
	const kind = safeToken(row.kind, 16);
	const agent = safeToken(row.agent, 24);
	const state = safeToken(row.state, 16);
	return `${id}(${kind}/${agent},state=${state})`;
}

export async function assertOrcaOwnerAvailable(input: OwnerInput, run: Run): Promise<OrcaOwnerCheckResult> {
	let snapshot: Snapshot;
	try { snapshot = await showResolvingStaleAddress(run, input.worktree, input.address); }
	catch (error) {
		if (error instanceof OrcaFailure && error.code === "selector_not_found") throw new OrcaOwnerConflictError("Orca cannot address this worktree. Configure repository registration and external-worktree visibility through explicit start before migrating its owner.");
		throw error;
	}
	const inventory = await agents(run, snapshot);
	const terms = input.currentTerminalHandle ? await terminals(run, snapshot) : [];
	const isSelf = (row: Agent): boolean =>
		Boolean(
			(input.currentSessionId && row.orcaSessionId === input.currentSessionId)
			|| (input.currentTerminalHandle && terminalFor(row, terms)?.handle === input.currentTerminalHandle),
		);
	const callerMatched = inventory.some(isSelf);
	const callerIsSavedOwner = Boolean(
		(input.savedSessionId && input.currentSessionId === input.savedSessionId)
		|| (input.savedTerminalHandle && input.currentTerminalHandle === input.savedTerminalHandle),
	);

	const conflicting: Agent[] = [];
	const idleOmpExtras: Agent[] = [];
	for (const row of inventory) {
		if (isSelf(row)) continue;
		const finishedOmp = row.agent === "omp"
			&& row.state === "done"
			&& (row.mainAgentState === undefined || row.mainAgentState === "done");
		if (callerMatched && callerIsSavedOwner && finishedOmp) {
			idleOmpExtras.push(row);
			continue;
		}
		conflicting.push(row);
	}
	if (conflicting.length > 0) {
		const selfToken = input.currentSessionId
			? compactSessionId(input.currentSessionId)
			: input.currentTerminalHandle
				? compactSessionId(input.currentTerminalHandle)
				: "none";
		const listed = conflicting.slice(0, 3).map(formatAgentDescriptor).join(", ");
		const overflow = conflicting.length > 3 ? ` (+${conflicting.length - 3} more)` : "";
		throw new OrcaOwnerConflictError(
			`Another or unverifiable Orca agent owns this worktree (self=${selfToken}; conflicts: ${listed}${overflow}). Close the conflicting Orca session(s) in this worktree, then continue or run /feat-flow-start.`,
		);
	}
	const warnings = idleOmpExtras.length > 0
		? [`Orca worktree has ${idleOmpExtras.length} extra finished omp session(s): ${idleOmpExtras.slice(0, 3).map(formatAgentDescriptor).join(", ")}${idleOmpExtras.length > 3 ? ` (+${idleOmpExtras.length - 3} more)` : ""}. Close idle duplicate tab(s) when convenient.`]
		: [];
	return { snapshot, warnings };
}

export async function closeOrcaSession(input: OwnerInput & { saved: OrcaWorkspaceState }, run: Run): Promise<boolean> {
	const saved = input.saved;
	if (saved.launchState !== "started" || saved.kind !== "terminal" || !saved.handle
		|| saved.handle === input.currentTerminalHandle || (saved.sessionId && saved.sessionId === input.currentSessionId)) return false;
	try {
		const snapshot = await show(run, input.worktree, saved.address);
		if (snapshot.id !== saved.workspaceId || (saved.identity && saved.identity !== snapshot.identity)) return false;
		const inventory = await agents(run, snapshot);
		if (inventory.length > 1) return false;
		const terms = await terminals(run, snapshot);
		if (inventory.some(a => terminalFor(a, terms)?.handle !== saved.handle || (saved.sessionId && a.orcaSessionId !== saved.sessionId)
			|| (input.currentSessionId && a.orcaSessionId === input.currentSessionId))) return false;
		const terminal = record((await cli(run, ["terminal", "show", "--terminal", saved.handle])).terminal);
		if (terminal.handle !== saved.handle || terminal.worktreeId !== snapshot.id || !text(terminal.worktreePath)
			|| canonical(terminal.worktreePath as string) !== canonical(input.worktree) || terminal.executionHostId !== "local") return false;
		await client(run).preflight();
		const close = record((await cli(run, ["terminal", "close", "--terminal", saved.handle])).close);
		return close.handle === saved.handle && close.ptyKilled === true;
	} catch { return false; }
}
