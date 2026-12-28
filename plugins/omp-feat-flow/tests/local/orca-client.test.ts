import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrcaClient, OrcaFailure, parseOrcaTarget, resolveOrcaCommand } from "../../src/orca-client";
import type { Run } from "../../src/workspace";

const path = "/fixture/worktrees/native";
const id = `repo-1::${path}`;
const identity = "wt2:local:instance-1";
const address = { environment: "local" as const, worktree: `identity:${identity}` };
const target = { id, path, repoId: "repo-1", hostId: "local", workspaceKind: "git", identity: { key: identity, executionHostId: "local" }, environment: { id: "local" }, address, git: { path } };
const capabilities = ["agent.launch.v2", "agent.launch.replay.v1", "agent.launch.prompt-carry.v1", "worktree.create-idempotency.v1", "worktree.create-replay-only.v1"];
const commandFlags: [string, string[]][] = [
	["status", []], ["agent-context", []], ["agent installed", []],
	["worktree create", ["repo", "name", "branch", "base-branch", "no-parent", "setup", "activate", "comment", "retry-request"]],
	["worktree show", ["worktree"]], ["worktree ps", ["limit"]],
	["repo list", []], ["repo add", ["path", "kind"]], ["repo set", ["repo", "external-worktree-visibility"]],
	["agent launch", ["agent", "worktree", "prompt", "focus", "retry-launch"]], ["agent list", ["worktree"]],
	["agent show", ["id"]], ["agent send", ["retry-request"]],
	["terminal list", ["worktree", "limit"]], ["terminal show", ["terminal"]], ["terminal close", ["terminal"]],
	["worktree set", ["worktree", "comment", "workspace-status"]], ["reference add", ["worktree"]],
];
const commands = commandFlags.map(([command, flags]) => ({
	command,
	flags: command === "agent-context" ? ["help", "json"] : ["environment", "json", ...flags],
	positionalArgs: command === "reference add" ? ["url"] : [],
}));
const schema = () => ({ schemaVersion: 1, commands: commands.map(row => ({ ...row, flags: [...row.flags] })) });
const ready = (runtimeId: string | undefined = "runtime-1") => ({ target: { kind: "local" }, runtime: { state: "ready", reachable: true, runtimeId, capabilities }, graph: { state: "ready" } });
const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
const raw = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const fail = (code: string, data: unknown = {}) => ({ code: 1, stdout: JSON.stringify({ ok: false, id: "not-a-replay-key", error: { code, message: code, data } }), stderr: "" });

interface CliResponse { code: number; stdout: string; stderr: string }
function harness() {
	const calls: { command: string; args: string[] }[] = [];
	const state = { status: ready() as unknown, schema: schema() as unknown, installed: { agents: [{ id: "omp", name: "OMP", default: true }] } as unknown, shown: { worktree: target } as unknown, inventory: { worktrees: [] as unknown[], truncated: false, hostScope: { omittedHostIds: [] as string[] } }, failure: undefined as CliResponse | undefined };
	let mutations = 0;
	const run: Run = async (command, args) => {
		calls.push({ command, args });
		if (args[0] === "agent-context") {
			expect(args).toEqual(["agent-context", "--json"]);
			return raw(state.schema);
		}
		expect(args.slice(-3)).toEqual(["--environment", "local", "--json"]);
		if (args[0] === "status") return ok(state.status);
		const action = args.slice(0, 2).join(" ");
		if (action === "agent installed") return ok(state.installed);
		if (action === "worktree show") return state.failure ?? ok(state.shown);
		if (action === "worktree ps") return ok(state.inventory);
		if (action === "worktree create") { mutations++; return state.failure ?? ok({ worktree: target }); }
		throw new Error(`Unexpected command ${args.join(" ")}`);
	};
	const client = new OrcaClient(run);
	return { client, state, calls, mutations: () => mutations, count: (action: string) => calls.filter(call => call.args.slice(0, action.split(" ").length).join(" ") === action).length };
}
async function create(client: OrcaClient) { await client.preflight(); return client.call(["worktree", "create", "--repo", "repo-1", "--name", "native"]); }

test("selects Linux-safe, development and explicitly configured executables without inspecting installed programs", () => {
	expect(resolveOrcaCommand({}, "linux")).toBe("orca-ide");
	expect(resolveOrcaCommand({ ORCA_TERMINAL_HANDLE: "term-1" }, "linux")).toBe("orca");
	expect(resolveOrcaCommand({ ORCA_DEV_REPO_ROOT: "/dev/orca" }, "linux")).toBe("orca-dev");
	expect(resolveOrcaCommand({ ORCA_CLI_COMMAND: "/custom/Orca CLI", ORCA_DEV_REPO_ROOT: "/dev/orca" }, "linux")).toBe("/custom/Orca CLI");
	expect(resolveOrcaCommand({ ORCA_CLI_COMMAND: " " }, "linux")).toBe("orca-ide");
	expect(resolveOrcaCommand({}, "darwin")).toBe("orca");
});

test("a missing selected executable never falls through to another host", async () => {
	const previous = process.env.ORCA_CLI_COMMAND;
	const calls: string[] = [];
	try {
		process.env.ORCA_CLI_COMMAND = "/unavailable/custom-orca";
		const client = new OrcaClient(async command => { calls.push(command); throw new Error("ENOENT custom-orca"); });
		await expect(client.preflight()).rejects.toThrow("ENOENT custom-orca");
		expect(calls).toEqual(["/unavailable/custom-orca"]);
	} finally {
		if (previous === undefined) delete process.env.ORCA_CLI_COMMAND; else process.env.ORCA_CLI_COMMAND = previous;
	}
});

test("a client keeps the originally selected executable even if the process environment changes", async () => {
	const previous = process.env.ORCA_CLI_COMMAND;
	const calls: string[] = [];
	try {
		process.env.ORCA_CLI_COMMAND = "/chosen/orca-dev";
		const client = new OrcaClient(async command => { calls.push(command); return ok({}); });
		process.env.ORCA_CLI_COMMAND = "/different/orca";
		await client.call(["repo", "list"]);
		await client.call(["repo", "list"]);
		expect(calls).toEqual(["/chosen/orca-dev", "/chosen/orca-dev"]);
	} finally {
		if (previous === undefined) delete process.env.ORCA_CLI_COMMAND; else process.env.ORCA_CLI_COMMAND = previous;
	}
});

test("offline, non-ready, unready graph and remote status refuse all native creates", async () => {
	for (const status of [
		{ ...ready(), runtime: { ...ready().runtime, reachable: false } },
		{ ...ready(), runtime: { ...ready().runtime, state: "starting" } },
		{ ...ready(), graph: { state: "loading" } },
		{ ...ready(), target: { kind: "remote" } },
	]) {
		const h = harness(); h.state.status = status;
		await expect(create(h.client)).rejects.toBeInstanceOf(OrcaFailure);
		expect(h.mutations()).toBe(0);
		expect(h.count("agent-context")).toBe(0);
	}
});

test("missing documented capability, command or required flag refuses native effects", async () => {
	const h = harness();
	h.state.status = { ...ready(), runtime: { ...ready().runtime, capabilities: capabilities.filter(value => value !== "worktree.create-replay-only.v1") } };
	await expect(create(h.client)).rejects.toBeInstanceOf(OrcaFailure);
	h.state.status = ready();
	h.state.schema = { schemaVersion: 1, commands: commands.filter(row => row.command !== "agent send") };
	await expect(create(h.client)).rejects.toBeInstanceOf(OrcaFailure);
	h.state.schema = { schemaVersion: 1, commands: commands.map(row => row.command === "worktree create" ? { ...row, flags: row.flags.filter(flag => flag !== "setup") } : row) };
	await expect(create(h.client)).rejects.toBeInstanceOf(OrcaFailure);
	expect(h.mutations()).toBe(0);
});

test("local registry discovery needs no environment flag and positional reference URLs enable native orchestration", async () => {
	const h = harness();
	await create(h.client);
	expect(h.mutations()).toBe(1);
});

test("missing positional URL support rejects mutations even when a legacy url flag exists", async () => {
	const h = harness();
	h.state.schema = {
		schemaVersion: 1,
		commands: commands.map(row => row.command === "reference add" ? { ...row, flags: [...row.flags, "url"], positionalArgs: [] } : row),
	};
	await expect(create(h.client)).rejects.toBeInstanceOf(OrcaFailure);
	expect(h.mutations()).toBe(0);
});

test("OMP absence blocks launch prerequisites and a later installation is rechecked", async () => {
	const h = harness(); h.state.installed = { agents: [{ id: "codex" }] };
	await expect(create(h.client)).rejects.toBeInstanceOf(OrcaFailure);
	expect(h.mutations()).toBe(0);
	h.state.installed = { agents: [{ id: "omp" }] };
	await create(h.client);
	expect(h.mutations()).toBe(1);
	expect(h.count("agent installed")).toBe(2);
});

test("status runs first every time, schema and OMP cache only within a successful runtime identity", async () => {
	const h = harness();
	await h.client.preflight(); await h.client.preflight();
	expect(h.calls.map(call => call.args.slice(0, call.args[0] === "agent" ? 2 : 1).join(" "))).toEqual(["status", "agent-context", "agent installed", "status"]);
	h.state.status = ready("runtime-2"); h.state.installed = { agents: [] };
	await expect(create(h.client)).rejects.toBeInstanceOf(OrcaFailure);
	expect(h.mutations()).toBe(0);
	h.state.installed = { agents: [{ id: "omp" }] };
	await h.client.preflight();
	expect(h.count("agent-context")).toBe(3);
	expect(h.count("agent installed")).toBe(3);
});

test("missing runtimeId remains usable but schema and OMP are never cached", async () => {
	const h = harness();
	const { runtimeId: _runtimeId, ...runtime } = ready().runtime;
	h.state.status = { ...ready(), runtime };
	await h.client.preflight(); await h.client.preflight();
	expect(h.count("status")).toBe(2);
	expect(h.count("agent-context")).toBe(2);
	expect(h.count("agent installed")).toBe(2);
});

test("a failed same-runtime status invalidates old positive capability results", async () => {
	const h = harness(); await h.client.preflight();
	h.state.status = { ...ready(), graph: { state: "loading" } };
	await expect(h.client.preflight()).rejects.toBeInstanceOf(OrcaFailure);
	h.state.status = ready(); h.state.installed = { agents: [] };
	await expect(create(h.client)).rejects.toBeInstanceOf(OrcaFailure);
	expect(h.mutations()).toBe(0);
	expect(h.count("agent installed")).toBe(2);
});

test("transport rejects malformed/empty envelopes and never retries uncertain mutations", async () => {
	for (const response of [raw(null), raw({ ok: true }), raw({ ok: true, result: [] }), { code: 0, stdout: "not json", stderr: "" }, raw({ result: {} })]) {
		let calls = 0;
		const client = new OrcaClient(async () => { calls++; return response; });
		await expect(client.call(["worktree", "create"])).rejects.toBeInstanceOf(OrcaFailure);
		expect(calls).toBe(1);
	}
	const h = harness(); h.state.failure = fail("runtime_timeout", { requestId: "create-real", detail: "lost reply" });
	try { await h.client.call(["worktree", "create"]); throw new Error("expected failure"); }
	catch (error) {
		if (!(error instanceof OrcaFailure)) throw error;
		expect(error.code).toBe("runtime_timeout");
		expect(error.data).toEqual({ requestId: "create-real", detail: "lost reply" });
		expect(error.requestId).toBe("create-real");
	}
	expect(h.mutations()).toBe(1);
});

test("arbitrary envelope ids never become request replay identities", async () => {
	const client = new OrcaClient(async () => fail("runtime_timeout"));
	try { await client.call(["worktree", "create"]); throw new Error("expected failure"); }
	catch (error) { if (!(error instanceof OrcaFailure)) throw error; expect(error.requestId).toBeUndefined(); }
	const receipt = new OrcaClient(async () => fail("runtime_timeout", { mutation: { receipt: { requestId: "receipt-real" } } }));
	try { await receipt.call(["worktree", "create"]); throw new Error("expected failure"); }
	catch (error) { if (!(error instanceof OrcaFailure)) throw error; expect(error.requestId).toBe("receipt-real"); }
});

test("saved identity lookup verifies both the identity and canonical checkout, not address.line", async () => {
	const h = harness();
	h.state.shown = { worktree: { ...target, address: { ...address, line: "$(touch /do-not-evaluate)" } } };
	expect(await h.client.show(path, address)).toEqual({ id, path, repoId: "repo-1", identity, address });
	expect(h.calls[0]?.args).toEqual(["worktree", "show", "--worktree", `identity:${identity}`, "--environment", "local", "--json"]);
	h.state.shown = { worktree: { ...target, identity: { key: "wt2:local:other", executionHostId: "local" }, address: { environment: "local", worktree: "identity:wt2:local:other" } } };
	await expect(h.client.show(path, address)).rejects.toBeInstanceOf(OrcaFailure);
	h.state.shown = { worktree: { ...target, id: "repo-1::/fixture/other", path: "/fixture/other", git: { path: "/fixture/other" } } };
	await expect(h.client.show(path, address)).rejects.toBeInstanceOf(OrcaFailure);
	expect(h.count("worktree ps")).toBe(0);
});

test("native create records may omit address but may never contradict identity, id path or host", () => {
	const { address: _address, ...created } = target;
	expect(parseOrcaTarget({ worktree: created }, path).address).toEqual({ environment: "local", worktree: `id:${id}` });
	for (const invalid of [
		{ ...target, hostId: "ssh:foreign" }, { ...target, identity: { key: identity, executionHostId: "ssh:foreign" } },
		{ ...target, environment: { id: "paired-runtime" } }, { ...target, address: { ...address, environment: "paired-runtime" } },
		{ ...target, address: { ...address, worktree: "identity:wt2:local:other" } },
		{ ...target, address: { ...address, worktree: "id:repo-2::/fixture/other" } },
		{ ...target, id: "repo-1::/fixture/other" }, { ...target, repoId: "repo-2" },
		{ ...target, instanceId: "other", identity: { key: identity, executionHostId: "local", instanceId: "instance-1" } },
		{ ...target, identity: { key: identity, executionHostId: "local", instanceId: "other" } },
		{ ...target, id, worktreeId: "repo-2::/fixture/other" }, { ...target, identity: {} },
		{ ...target, workspaceKind: "folder" },
		{ ...target, git: { path: "/fixture/other" } }, { ...target, path: "relative" }, {}, null,
	]) expect(() => parseOrcaTarget(invalid, path)).toThrow(OrcaFailure);
});

test("canonical path aliases locate the same local worktree without replacing the saved identity", async () => {
	const root = mkdtempSync(join(tmpdir(), "orca-client-"));
	const alias = `${root}-alias`;
	try {
		symlinkSync(root, alias);
		const h = harness(); h.state.shown = { worktree: { ...target, id: `repo-1::${alias}`, path: alias, git: { path: root } } };
		expect((await h.client.show(root, address)).path).toBe(realpathSync(root));
	} finally { rmSync(alias, { force: true }); rmSync(root, { recursive: true, force: true }); }
});

test("ambiguous path selects only one exact local Git row, never a same-path folder", async () => {
	const h = harness(); h.state.failure = fail("selector_ambiguous");
	h.state.inventory.worktrees = [{ worktreeId: "folder:folder-1", path, workspaceKind: "folder", address: { environment: "local", worktree: "folder:folder-1" } }, { ...target, id: undefined, worktreeId: id }];
	expect((await h.client.show(path)).address).toEqual(address);
	expect(h.calls.at(-1)?.args).toEqual(["worktree", "ps", "--limit", "10000", "--environment", "local", "--json"]);
});

test("zero, remote-only, multiple or incomplete ambiguous inventories never select or mutate", async () => {
	for (const rows of [[], [{ ...target, hostId: "ssh:foreign" }], [{ ...target, workspaceKind: "folder" }], [{ ...target, address: undefined }], [target, { ...target, identity: { key: "wt2:local:other", executionHostId: "local" }, address: { ...address, worktree: "identity:wt2:local:other" } }]]) {
		const h = harness(); h.state.failure = fail("selector_ambiguous"); h.state.inventory.worktrees = rows;
		await expect(h.client.show(path)).rejects.toBeInstanceOf(OrcaFailure);
		expect(h.mutations()).toBe(0);
	}
	for (const incomplete of [{ truncated: true, hostScope: { omittedHostIds: [] } }, { truncated: false, hostScope: { omittedHostIds: ["ssh:foreign"] } }]) {
		const h = harness(); h.state.failure = fail("selector_ambiguous"); Object.assign(h.state.inventory, incomplete); h.state.inventory.worktrees = [target];
		await expect(h.client.show(path)).rejects.toBeInstanceOf(OrcaFailure);
	}
});

test("empty show and invalid saved remote routes cannot fall back to path or inventory", async () => {
	const h = harness(); h.state.shown = {};
	await expect(h.client.show(path)).rejects.toBeInstanceOf(OrcaFailure);
	const before = h.calls.length;
	await expect(h.client.show(path, { environment: "ssh:foreign", worktree: `id:${id}` } as never)).rejects.toBeInstanceOf(OrcaFailure);
	expect(h.calls.length).toBe(before);
	expect(h.count("worktree ps")).toBe(0);
});
