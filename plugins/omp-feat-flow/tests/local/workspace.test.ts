import { expect, test } from "bun:test";
import { continuationCommand, defaultRun, workspaceHostKind } from "../../src/workspace";

test("only Orca identity or explicit Orca selects a host; explicit none wins", () => {
	const names = ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "CMUX_WORKSPACE_ID", "OMP_FEAT_FLOW_CMUX", "OMP_FEAT_FLOW_WORKSPACE_HOST"];
	const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
	try {
		for (const name of names) delete process.env[name];
		expect(workspaceHostKind()).toBe("none");
		process.env.CMUX_WORKSPACE_ID = "inherited";
		process.env.OMP_FEAT_FLOW_CMUX = "1";
		expect(workspaceHostKind()).toBe("none");
		process.env.OMP_FEAT_FLOW_WORKSPACE_HOST = "orca";
		expect(workspaceHostKind()).toBe("orca");
		delete process.env.OMP_FEAT_FLOW_WORKSPACE_HOST;
		process.env.ORCA_AGENT_SESSION_ID = "actual";
		process.env.OMP_FEAT_FLOW_CMUX = "0";
		expect(workspaceHostKind()).toBe("orca");
		process.env.OMP_FEAT_FLOW_WORKSPACE_HOST = "none";
		expect(workspaceHostKind()).toBe("none");
	} finally {
		for (const name of names) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
	}
});

test("continuation enters the actual checkout with shell-safe quoting", () => {
	expect(continuationCommand("/tmp/user's checkout", "run")).toBe("cd '/tmp/user'\"'\"'s checkout' && omp");
});

test("command children never inherit terminal-host pollution, even in plain mode", async () => {
	const names = ["CMUX_WORKSPACE_ID", "OMP_FEAT_FLOW_WORKSPACE_HOST"];
	const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
	try {
		process.env.CMUX_WORKSPACE_ID = "inherited";
		process.env.OMP_FEAT_FLOW_WORKSPACE_HOST = "none";
		const result = await defaultRun(process.execPath, ["-e", "process.stdout.write(JSON.stringify(Object.keys(process.env).filter(k => k.startsWith('CMUX_'))))"]);
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual([]);
	} finally {
		for (const name of names) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
	}
});
