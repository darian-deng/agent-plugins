import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Run } from "./workspace";

export interface OrcaWorkspaceState {
	workspaceId: string;
	launchState: "pending" | "started" | "unknown" | "refused";
	sessionId?: string | undefined;
	handle?: string | undefined;
	kind?: "chat" | "terminal" | undefined;
	operationId?: string | undefined;
	prompt?: string | undefined;
	callerCwd?: string | undefined;
	replayAttempted?: boolean | undefined;
}

type RecordValue = Record<string, unknown>;
interface Snapshot { id: string; path: string; comment?: string | undefined }
interface Agent extends RecordValue { worktreeId: string; orcaSessionId?: string; kind?: string; paneKey?: string }
interface Terminal extends RecordValue { handle: string; worktreeId: string; worktreePath: string; tabId?: string; leafId?: string }
interface AttachInput {
	worktree: string;
	repoIdentity: string;
	confirm: (title: string, message: string) => Promise<boolean>;
}
interface EnsureInput extends AttachInput {
	runId: string;
	launchDir: string;
	saved: OrcaWorkspaceState | null;
	persist: (state: OrcaWorkspaceState) => Promise<void>;
	prompt: string;
}
interface OwnerInput { worktree: string; currentSessionId?: string; currentTerminalHandle?: string }

function record(value: unknown): RecordValue {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}
function text(value: unknown): string | undefined { return typeof value === "string" && value.length > 0 ? value : undefined; }
function canonical(path: string): string {
	try { return realpathSync(path); } catch { return resolve(path); }
}

export function resolveOrcaCommand(): string { return process.env.ORCA_CLI_COMMAND || "orca"; }

class OrcaFailure extends Error {
	constructor(readonly code: string, message: string, readonly data: RecordValue) { super(message); }
}
async function cli(run: Run, args: string[]): Promise<RecordValue> {
	const response = await run(resolveOrcaCommand(), [...args, "--environment", "local", "--json"]);
	let envelope: RecordValue;
	try { envelope = record(JSON.parse(response.stdout)); }
	catch { throw new Error(`Orca returned invalid JSON: ${response.stderr || response.stdout}`); }
	if (response.code !== 0 || envelope.ok !== true) {
		const error = record(envelope.error);
		throw new OrcaFailure(text(error.code) ?? "orca_failed", text(error.message) ?? response.stderr ?? "Orca command failed", record(error.data));
	}
	if (!envelope.result || typeof envelope.result !== "object") throw new Error("Orca result is missing; reconcile the workspace.");
	return record(envelope.result);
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
async function show(run: Run, path: string): Promise<Snapshot> {
	const result = await cli(run, ["worktree", "show", "--worktree", `path:${path}`]);
	const snapshot = record(result.worktree);
	const id = text(snapshot.id);
	const actualPath = text(snapshot.path);
	if (!id?.includes("::") || !actualPath || !isAbsolute(actualPath) || canonical(actualPath) !== canonical(path)
		|| canonical(id.slice(id.indexOf("::") + 2)) !== canonical(path)
		|| (snapshot.hostId !== undefined && snapshot.hostId !== "local")
		|| (record(snapshot.environment).id !== undefined && record(snapshot.environment).id !== "local")) {
		throw new Error("Orca workspace does not match the exact local worktree; no owner was launched.");
	}
	return { id, path: actualPath, comment: typeof snapshot.comment === "string" ? snapshot.comment : undefined };
}
async function attach(input: AttachInput, run: Run): Promise<Snapshot> {
	// Verify the fixed checkout before changing Orca registration or preferences.
	if (await commonDir(run, input.worktree) !== canonical(input.repoIdentity)) throw new Error("Orca worktree Git identity does not match this run.");
	try { return await show(run, input.worktree); }
	catch (error) { if (!(error instanceof OrcaFailure) || error.code !== "selector_not_found") throw error; }
	const listing = await cli(run, ["repo", "list"]);
	if (!Array.isArray(listing.repos) || listing.truncated === true) throw new Error("Orca repository inventory is incomplete; reconcile registration first.");
	let repo: RecordValue | undefined;
	for (const value of listing.repos) {
		const candidate = record(value);
		if (!text(candidate.id) || !text(candidate.path) || candidate.kind === "folder") continue;
		let identity: string;
		try { identity = await commonDir(run, candidate.path as string); } catch { continue; }
		if (identity === canonical(input.repoIdentity)) {
			if (repo) throw new Error("Multiple Orca repositories match this Git identity; reconcile registration first.");
			repo = candidate;
		}
	}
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
export async function attachOrcaWorkspace(input: AttachInput, run: Run): Promise<string> {
	const snapshot = await attach(input, run);
	if (await commonDir(run, snapshot.path) !== canonical(input.repoIdentity)) throw new Error("Orca selected a different Git repository; reconcile registration.");
	return snapshot.id;
}

async function agents(run: Run, snapshot: Snapshot): Promise<Agent[]> {
	const result = await cli(run, ["agent", "list", "--worktree", `id:${snapshot.id}`]);
	if (!Array.isArray(result.agents) || result.truncated === true) throw new Error("Orca agent inventory is incomplete; reconcile before launching or closing.");
	return result.agents.map(value => {
		const row = record(value);
		if (row.worktreeId !== snapshot.id || (row.hostId !== undefined && row.hostId !== "local")) throw new Error("Orca agent inventory has a mismatched target; reconcile ownership.");
		return row as Agent;
	});
}
async function terminals(run: Run, snapshot: Snapshot): Promise<Terminal[]> {
	const result = await cli(run, ["terminal", "list", "--worktree", `id:${snapshot.id}`]);
	if (!Array.isArray(result.terminals) || result.truncated === true) throw new Error("Orca terminal inventory is incomplete; reconcile ownership.");
	return result.terminals.map(value => {
		const row = record(value);
		if (!text(row.handle) || row.worktreeId !== snapshot.id || !text(row.worktreePath) || canonical(row.worktreePath as string) !== canonical(snapshot.path)
			|| (row.executionHostId !== undefined && row.executionHostId !== "local")) throw new Error("Orca terminal inventory has a mismatched target.");
		return row as Terminal;
	});
}
function terminalFor(row: Agent, inventory: Terminal[]): Terminal | undefined {
	return row.kind === "terminal" && row.paneKey ? inventory.find(t => `${t.tabId}:${t.leafId}` === row.paneKey) : undefined;
}

export async function ensureOrcaWorkspace(input: EnsureInput, run: Run): Promise<OrcaWorkspaceState> {
	const snapshot = await attach(input, run);
	if (await commonDir(run, snapshot.path) !== canonical(input.repoIdentity)) throw new Error("Orca selected a different Git repository; no owner was launched.");
	if (input.saved && input.saved.workspaceId !== snapshot.id) throw new Error("Saved Orca workspace differs from this worktree; reconcile ownership.");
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
					return saved;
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
				// This locates the original session, including a done/sleeping one; it does not prove work is running.
				const recovered: OrcaWorkspaceState = { ...saved, launchState: "started", sessionId };
				await input.persist(recovered);
				return recovered;
			}
			if (saved.launchState === "refused") {
				if (inventory.length > 0 || (await terminals(run, snapshot)).length > 0) throw new Error(recovery);
			} else if ((saved.launchState === "unknown" || saved.launchState === "pending")
				&& saved.operationId && !saved.replayAttempted && saved.prompt === input.prompt
				&& saved.callerCwd === callerCwd && inventory.length === 0) {
				replayId = saved.operationId;
			} else {
				throw new Error(recovery);
			}
		} catch (error) {
			await input.persist({ ...saved, launchState: saved.launchState === "refused" ? "refused" : "unknown" });
			throw new Error(`${error instanceof Error ? error.message : String(error)} ${recovery}`);
		}
	}
	if (inventory.length > 0) throw new Error(`This Orca worktree already has an unowned or unverifiable agent. ${recovery}`);
	const marker = `[omp-feat-flow:${input.runId}]`;
	if (!snapshot.comment?.includes(marker)) {
		await cli(run, ["worktree", "set", "--worktree", `id:${snapshot.id}`, "--comment", [snapshot.comment, marker].filter(Boolean).join("\n")]);
	}
	const pending: OrcaWorkspaceState = {
		...(replayId ? input.saved : {}),
		workspaceId: snapshot.id,
		launchState: "pending",
		prompt: input.prompt,
		callerCwd,
		...(replayId ? { operationId: replayId, replayAttempted: true } : {}),
	};
	await input.persist(pending);
	let launched: OrcaWorkspaceState = pending;
	try {
		const result = await cli(run, ["agent", "launch", "--agent", "omp", "--worktree", `id:${snapshot.id}`, "--prompt", input.prompt, ...(replayId ? ["--retry-launch", replayId] : [])]);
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
	return launched;
}

export async function assertOrcaOwnerAvailable(input: OwnerInput, run: Run): Promise<void> {
	let snapshot: Snapshot;
	try { snapshot = await show(run, input.worktree); }
	catch (error) {
		if (error instanceof OrcaFailure && error.code === "selector_not_found") throw new Error("Orca cannot address this worktree. Configure repository registration and external-worktree visibility through explicit start before migrating its owner.");
		throw error;
	}
	const inventory = await agents(run, snapshot);
	const terms = input.currentTerminalHandle ? await terminals(run, snapshot) : [];
	for (const row of inventory) {
		if (input.currentSessionId && row.orcaSessionId === input.currentSessionId) continue;
		if (input.currentTerminalHandle && terminalFor(row, terms)?.handle === input.currentTerminalHandle) continue;
		throw new Error("Another or unverifiable Orca agent owns this worktree; reconcile it before taking ownership.");
	}
}

export async function closeOrcaSession(input: OwnerInput & { saved: OrcaWorkspaceState }, run: Run): Promise<boolean> {
	const saved = input.saved;
	if (saved.launchState !== "started" || saved.kind !== "terminal" || !saved.handle
		|| saved.handle === input.currentTerminalHandle || (saved.sessionId && saved.sessionId === input.currentSessionId)) return false;
	try {
		const snapshot = await show(run, input.worktree);
		if (snapshot.id !== saved.workspaceId) return false;
		const inventory = await agents(run, snapshot);
		if (inventory.length > 1) return false;
		const terms = await terminals(run, snapshot);
		if (inventory.some(a => terminalFor(a, terms)?.handle !== saved.handle || (saved.sessionId && a.orcaSessionId !== saved.sessionId)
			|| (input.currentSessionId && a.orcaSessionId === input.currentSessionId))) return false;
		const terminal = record((await cli(run, ["terminal", "show", "--terminal", saved.handle])).terminal);
		if (terminal.handle !== saved.handle || terminal.worktreeId !== snapshot.id || !text(terminal.worktreePath)
			|| canonical(terminal.worktreePath as string) !== canonical(input.worktree) || terminal.executionHostId !== "local") return false;
		const close = record((await cli(run, ["terminal", "close", "--terminal", saved.handle])).close);
		return close.handle === saved.handle && close.ptyKilled === true;
	} catch { return false; }
}
