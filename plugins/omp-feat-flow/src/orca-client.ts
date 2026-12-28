import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { Run } from "./workspace";

export type OrcaRecord = Record<string, unknown>;
export interface OrcaAddress { environment: "local"; worktree: string }
export interface OrcaTarget {
	id: string;
	path: string;
	address: OrcaAddress;
	identity?: string | undefined;
	repoId?: string | undefined;
	comment?: string | undefined;
	workspaceStatus?: string | undefined;
}

export class OrcaFailure extends Error {
	constructor(readonly code: string, message: string, readonly data: OrcaRecord = {}, readonly requestId?: string | undefined) {
		super(message);
		this.name = "OrcaFailure";
	}
}

const orcaRecordSchema = z.record(z.unknown());
function record(value: unknown): OrcaRecord {
	const parsed = orcaRecordSchema.safeParse(value);
	return parsed.success ? parsed.data : {};
}
function text(value: unknown): string | undefined { return typeof value === "string" && value.trim().length > 0 ? value : undefined; }
function canonical(path: string): string {
	try { return realpathSync(path); } catch { return resolve(path); }
}
function invalidTarget(): never {
	throw new OrcaFailure("orca_target_mismatch", "Orca workspace does not match the exact local Git worktree; reconcile its saved address before continuing.");
}
function localAddress(value: unknown): OrcaAddress {
	const address = record(value);
	const selector = text(address.worktree);
	if (address.environment !== "local" || !selector
		|| (!selector.startsWith("identity:") && !selector.startsWith("id:"))
		|| selector === "identity:" || selector === "id:") return invalidTarget();
	return { environment: "local", worktree: selector };
}
function matchesSelector(target: OrcaTarget, selector: string): boolean {
	return selector.startsWith("identity:") ? !!target.identity && selector === `identity:${target.identity}` : selector === `id:${target.id}`;
}

export function resolveOrcaCommand(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
	return text(env.ORCA_CLI_COMMAND) ?? (text(env.ORCA_DEV_REPO_ROOT) ? "orca-dev" : platform === "linux" && !text(env.ORCA_TERMINAL_HANDLE) ? "orca-ide" : "orca");
}

/** Parse native show/create records or inventory rows; never execute the human-readable address line. */
export function parseOrcaTarget(value: unknown, expectedPath?: string): OrcaTarget {
	const outer = record(value);
	const row = outer.worktree === undefined ? outer : record(outer.worktree);
	const id = text(row.id) ?? text(row.worktreeId);
	const path = text(row.path);
	if (!id || !path || !isAbsolute(path) || row.kind === "folder" || (row.workspaceKind !== undefined && row.workspaceKind !== "git")
		|| (row.id !== undefined && row.worktreeId !== undefined && row.id !== row.worktreeId)) return invalidTarget();
	const separator = id.indexOf("::");
	if (separator <= 0 || !isAbsolute(id.slice(separator + 2))) return invalidTarget();
	const actualPath = canonical(path);
	if (canonical(id.slice(separator + 2)) !== actualPath || (expectedPath !== undefined && (!isAbsolute(expectedPath) || canonical(expectedPath) !== actualPath))) return invalidTarget();
	const repoId = text(row.repoId);
	if (repoId !== undefined && repoId !== id.slice(0, separator)) return invalidTarget();
	const identityRecord = record(row.identity);
	const identity = text(row.identity) ?? text(identityRecord.key);
	if (row.identity !== undefined && !identity) return invalidTarget();
	const instanceId = text(row.instanceId);
	const identityInstanceId = text(identityRecord.instanceId);
	if ((instanceId && identityInstanceId && instanceId !== identityInstanceId)
		|| (identity?.startsWith("wt2:") && (instanceId || identityInstanceId) && identity !== `wt2:local:${instanceId ?? identityInstanceId}`)) return invalidTarget();
	const environment = typeof row.environment === "string" ? row.environment : record(row.environment).id;
	if ((row.environment !== undefined && environment !== "local")
		|| (row.hostId !== undefined && row.hostId !== "local")
		|| (row.executionHostId !== undefined && row.executionHostId !== "local")
		|| (identityRecord.executionHostId !== undefined && identityRecord.executionHostId !== "local")
		|| (identity?.startsWith("wt2:") && !identity.startsWith("wt2:local:"))) return invalidTarget();
	const gitPath = record(row.git).path;
	if (gitPath !== undefined && (typeof gitPath !== "string" || !isAbsolute(gitPath) || canonical(gitPath) !== actualPath)) return invalidTarget();
	const address: OrcaAddress = row.address === undefined ? { environment: "local", worktree: `id:${id}` } : localAddress(row.address);
	const result: OrcaTarget = { id, path: actualPath, address };
	if (identity !== undefined) result.identity = identity;
	if (repoId !== undefined) result.repoId = repoId;
	if (typeof row.comment === "string") result.comment = row.comment;
	if (typeof row.workspaceStatus === "string") result.workspaceStatus = row.workspaceStatus;
	if (!matchesSelector(result, address.worktree)) return invalidTarget();
	return result;
}

// These are native schema flags and runtime-advertised guarantees, not inferred CLI availability.
const requiredCommands: ReadonlyArray<readonly [string, readonly string[]]> = [
	["status", []], ["agent-context", []], ["agent installed", []],
	["worktree create", ["repo", "name", "branch", "base-branch", "no-parent", "setup", "activate", "comment", "retry-request"]],
	["worktree show", ["worktree"]], ["worktree ps", ["limit"]],
	["repo list", []], ["repo add", ["path", "kind"]], ["repo set", ["repo", "external-worktree-visibility"]],
	["agent launch", ["agent", "worktree", "prompt", "focus", "retry-launch"]], ["agent list", ["worktree"]],
	["agent show", ["id"]], ["agent send", ["retry-request"]],
	["terminal list", ["worktree", "limit"]], ["terminal show", ["terminal"]], ["terminal close", ["terminal"]],
	["worktree set", ["worktree", "comment", "workspace-status"]], ["reference add", ["worktree"]],
];
const requiredCapabilities = ["agent.launch.v2", "agent.launch.replay.v1", "agent.launch.prompt-carry.v1", "worktree.create-idempotency.v1", "worktree.create-replay-only.v1"];

function requestIdentity(envelope: OrcaRecord, error: OrcaRecord, data: OrcaRecord): string | undefined {
	const receipt = record(data.mutation).receipt;
	return text(envelope.requestId) ?? text(error.requestId) ?? text(data.requestId) ?? text(receipt) ?? text(record(receipt).requestId);
}

export class OrcaClient {
	private readonly command: string;
	private verifiedRuntimeId: string | undefined;

	constructor(private readonly run: Run) { this.command = resolveOrcaCommand(); }

	private async response(args: string[], routing: "local" | "registry" = "local"): Promise<OrcaRecord> {
		// Run owns process execution and environment sanitization; never try another executable.
		const response = await this.run(this.command, routing === "registry" ? [...args, "--json"] : [...args, "--environment", "local", "--json"]);
		let parsed: unknown;
		try { parsed = JSON.parse(response.stdout); }
		catch { throw new OrcaFailure("orca_invalid_json", `Orca returned invalid JSON: ${response.stderr || response.stdout}`); }
		const envelope = orcaRecordSchema.safeParse(parsed);
		if (!envelope.success) throw new OrcaFailure("orca_invalid_envelope", "Orca returned an invalid response envelope.");
		if (response.code !== 0 || envelope.data.ok === false) {
			const error = record(envelope.data.error);
			const data = record(error.data);
			throw new OrcaFailure(text(error.code) ?? "orca_failed", text(error.message) ?? (response.stderr || "Orca command failed."), data, requestIdentity(envelope.data, error, data));
		}
		return envelope.data;
	}

	async call(args: string[]): Promise<OrcaRecord> {
		const envelope = await this.response(args);
		const result = orcaRecordSchema.safeParse(envelope.result);
		if (envelope.ok !== true || !result.success) throw new OrcaFailure("orca_invalid_envelope", "Orca result is missing or malformed; reconcile the workspace before retrying a mutation.");
		return result.data;
	}

	async preflight(): Promise<void> {
		try {
			const status = await this.call(["status"]);
			const runtime = record(status.runtime);
			const target = record(status.target);
			if (runtime.state !== "ready" || runtime.reachable !== true || record(status.graph).state !== "ready"
				|| (target.kind !== undefined && target.kind !== "local")) {
				throw new OrcaFailure("orca_runtime_unavailable", "The selected local Orca runtime and workspace graph must be ready and reachable.");
			}
			const capabilities = runtime.capabilities;
			if (!Array.isArray(capabilities) || requiredCapabilities.some(capability => !capabilities.includes(capability))) {
				throw new OrcaFailure("orca_capability_missing", "Orca lacks the native launch/create replay guarantees required for safe orchestration.");
			}
			const runtimeId = text(runtime.runtimeId);
			if (runtimeId !== undefined && runtimeId === this.verifiedRuntimeId) return;
			this.verifiedRuntimeId = undefined;
			// agent-context is deliberately raw registry JSON, not a runtime RPC envelope.
			const schema = await this.response(["agent-context"], "registry");
			if (schema.schemaVersion !== 1 || !Array.isArray(schema.commands)) throw new OrcaFailure("orca_schema_missing", "Orca did not return its native command registry.");
			const commands = new Map<string, OrcaRecord>();
			for (const value of schema.commands) {
				const command = record(value);
				const name = text(command.command);
				if (name) commands.set(name, command);
			}
			for (const [command, flags] of requiredCommands) {
				const available = commands.get(command)?.flags;
				const requiredFlags = command === "agent-context" ? ["json", ...flags] : ["environment", "json", ...flags];
				if (!Array.isArray(available) || requiredFlags.some(flag => !available.includes(flag))) {
					throw new OrcaFailure("orca_schema_missing", `Orca command ${command} is missing required native flags.`, { command });
				}
			}
			const referenceArgs = commands.get("reference add")?.positionalArgs;
			if (!Array.isArray(referenceArgs) || !referenceArgs.includes("url")) {
				throw new OrcaFailure("orca_schema_missing", "Orca reference add is missing its positional URL argument.", { command: "reference add" });
			}
			const installed = await this.call(["agent", "installed"]);
			if (!Array.isArray(installed.agents) || !installed.agents.some(value => record(value).id === "omp")) throw new OrcaFailure("orca_omp_missing", "OMP is not available in the selected local Orca runtime; no agent was launched.");
			this.verifiedRuntimeId = runtimeId;
		} catch (error) {
			this.verifiedRuntimeId = undefined;
			throw error;
		}
	}

	async show(path: string, saved?: OrcaAddress): Promise<OrcaTarget> {
		if (!isAbsolute(path)) return invalidTarget();
		const route = saved === undefined ? undefined : localAddress(saved);
		try {
			const target = parseOrcaTarget(await this.call(["worktree", "show", "--worktree", route?.worktree ?? `path:${path}`]), path);
			if (route && !matchesSelector(target, route.worktree)) return invalidTarget();
			return target;
		} catch (error) {
			if (route || !(error instanceof OrcaFailure) || error.code !== "selector_ambiguous") throw error;
		}
		const inventory = await this.call(["worktree", "ps", "--limit", "10000"]);
		const omitted = record(inventory.hostScope).omittedHostIds;
		if (!Array.isArray(inventory.worktrees) || inventory.truncated !== false || !Array.isArray(omitted) || omitted.length > 0
			|| (typeof inventory.totalCount === "number" && inventory.totalCount > inventory.worktrees.length)) {
			throw new OrcaFailure("orca_inventory_incomplete", "Orca inventory is incomplete; the ambiguous path cannot be safely resolved.");
		}
		let match: OrcaTarget | undefined;
		for (const value of inventory.worktrees) {
			const row = record(value);
			if (row.workspaceKind !== "git" || row.address === undefined) continue;
			let candidate: OrcaTarget;
			try { candidate = parseOrcaTarget(value, path); }
			catch (error) { if (error instanceof OrcaFailure && error.code === "orca_target_mismatch") continue; throw error; }
			if (match) throw new OrcaFailure("orca_target_ambiguous", "Multiple local Git workspaces match this path; save an exact identity address before continuing.");
			match = candidate;
		}
		if (!match) throw new OrcaFailure("orca_target_not_found", "No unique local Git workspace matches this path; no alternative route was guessed.");
		return match;
	}
}
