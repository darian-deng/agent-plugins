import { expect, test } from "bun:test";
import {
	continuationCommand,
	ensureWorkspace,
	findWorkspace,
	ownershipMarker,
	selectWorkspace,
	workspaceHostKind,
	type Run,
} from "../../src/workspace";

test("actual Orca host wins over inherited cmux, with an explicit host-off escape", () => {
	const names = ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "CMUX_WORKSPACE_ID", "OMP_FEAT_FLOW_CMUX", "OMP_FEAT_FLOW_WORKSPACE_HOST"];
	const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
	try {
		for (const name of names) delete process.env[name];
		expect(workspaceHostKind()).toBe("none");
		process.env.CMUX_WORKSPACE_ID = "legacy";
		expect(workspaceHostKind()).toBe("cmux");
		process.env.ORCA_AGENT_SESSION_ID = "actual";
		expect(workspaceHostKind()).toBe("orca");
		process.env.OMP_FEAT_FLOW_WORKSPACE_HOST = "none";
		expect(workspaceHostKind()).toBe("none");
		delete process.env.OMP_FEAT_FLOW_WORKSPACE_HOST;
		process.env.OMP_FEAT_FLOW_CMUX = "0";
		expect(workspaceHostKind()).toBe("none");
	} finally {
		for (const name of names) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
	}
});

const request = {
	runId: "desk-1",
	repoIdentity: "/repos/plaud-web/.git",
	worktree: "/tmp/flow/source-worktrees/desk-1",
	startCommand: "omp",
	launchNonce: "nonce-abc",
};

function runner(
	available: boolean,
	created = '{"workspace_id":"10001800-09AA-4BB1-8CC1-0F0E1D2C3B4A"}',
	listing?: string,
): Run {
	const marker = ownershipMarker(request.runId, request.repoIdentity, request.launchNonce);
	const defaultListing = JSON.stringify({
		workspaces: [{ id: "10001800-09AA-4BB1-8CC1-0F0E1D2C3B4A", description: marker, current_directory: request.worktree }],
	});
	return async (command, args) => {
		if (!available) throw Object.assign(new Error("not found"), { code: "ENOENT" });
		const joined = [command, ...args].join(" ");
		if (joined.includes("workspace list")) return { code: 0, stdout: listing ?? defaultListing, stderr: "" };
		if (joined.includes("workspace create")) return { code: 0, stdout: created, stderr: "" };
		if (joined.includes("workspace select")) return { code: 0, stdout: "", stderr: "" };
		return { code: 1, stdout: "", stderr: "unexpected" };
	};
}

test("without cmux the flow returns the real continuation instead of a fake switch", async () => {
	const receipt = await ensureWorkspace(request, runner(false));
	expect(receipt).toMatchObject({ mode: "non-cmux", handoff: "not-switched", verified: false, ownedByRun: false, workspaceId: null });
	expect(receipt.continuation).toBe(continuationCommand(request.worktree, request.runId));
	expect(receipt.ownershipMarker).toBe(ownershipMarker("desk-1", request.repoIdentity, "nonce-abc"));
});

test("verification checks the SAME workspace record for id and repo-scoped marker, never cross-record substrings", async () => {
	const verified = await ensureWorkspace(request, runner(true));
	expect(verified).toMatchObject({
		mode: "cmux",
		handoff: "switched",
		verified: true,
		ownedByRun: true,
		workspaceId: "10001800-09AA-4BB1-8CC1-0F0E1D2C3B4A",
	});

	// Marker appears on workspace B while created id is workspace A -> MUST NOT verify!
	const marker = ownershipMarker(request.runId, request.repoIdentity, request.launchNonce);
	const splitAcrossRecords = JSON.stringify({
		workspaces: [
			{ id: "10001800-09AA-4BB1-8CC1-0F0E1D2C3B4A", description: "other-ws" },
			{ id: "10001800-10BB-4BB1-8CC1-0F0E1D2C3B4B", description: marker },
		],
	});
	const unverified = await ensureWorkspace(request, runner(true, undefined, splitAcrossRecords));
	expect(unverified).toMatchObject({ mode: "cmux", handoff: "not-switched", verified: false, ownedByRun: false });
});

test("two repositories with identical runId produce distinct ownership markers and findWorkspace distinguishes owned vs manual panes", async () => {
	const m1 = ownershipMarker("fix-auth", "/repos/app-a/.git");
	const m2 = ownershipMarker("fix-auth", "/repos/app-b/.git");
	expect(m1).not.toBe(m2);

	// A manual user pane matching only cwd is focusable (ownedByRun: false, closeable: false).
	const manualListing = JSON.stringify({
		workspaces: [{ id: "manual-ws", title: "user-pane", current_directory: request.worktree }],
	});
	const foundManual = await findWorkspace({
		runId: request.runId,
		repoIdentity: request.repoIdentity,
		worktree: request.worktree,
		knownWorkspaceId: null,
	}, runner(true, undefined, manualListing));
	expect(foundManual).toMatchObject({ workspaceId: "manual-ws", ownedByRun: false });

	expect(await selectWorkspace("manual-ws", runner(true, undefined, manualListing))).toBe(true);
});

test("Strategy A adopts single-surface workspace into Feature group and isolates multi-surface workspace", async () => {
	const calls: string[] = [];
	const marker = ownershipMarker("desk-1", request.repoIdentity, "nonce-a");
	const makeRun = (surfaceCount: number, existingDesc: string | null = null, failRename = false): Run => async (command, args) => {
		calls.push([command, ...args].join(" "));
		const joined = args.join(" ");
		if (joined.includes("workspace-group list")) {
			return { code: 0, stdout: JSON.stringify({ groups: [{ ref: "workspace_group:1", name: "Feature", idempotency_key: "feature" }] }), stderr: "" };
		}
		if (joined.includes("workspace-group add")) return { code: 0, stdout: "{}", stderr: "" };
		if (joined.includes("tree --workspace ws-cur")) {
			return {
				code: 0,
				stdout: JSON.stringify({ windows: [{ workspaces: [{ id: "ws-cur", description: existingDesc, panes: [{ surface_count: surfaceCount }] }] }] }),
				stderr: "",
			};
		}
		if (joined.includes("workspace-action")) return { code: failRename && joined.includes("rename") ? 1 : 0, stdout: "{}", stderr: "" };
		if (joined.includes("new-surface")) return { code: 0, stdout: JSON.stringify({ surface_id: "surf-new" }), stderr: "" };
		if (joined.includes("workspace list")) {
			return {
				code: 0,
				stdout: JSON.stringify({
					workspaces: [
						{ id: "ws-cur", description: marker, current_directory: request.worktree },
						{ id: "ws-new", description: marker, current_directory: request.worktree },
					],
				}),
				stderr: "",
			};
		}
		if (joined.includes("workspace create")) return { code: 0, stdout: JSON.stringify({ workspace_id: "ws-new" }), stderr: "" };
		return { code: 1, stdout: "", stderr: "unexpected" };
	};

	const adopted = await ensureWorkspace({
		...request,
		launchNonce: "nonce-a",
		currentWorkspaceId: "ws-cur",
		currentSurfaceId: "surf-old",
	}, makeRun(1));
	expect(adopted).toMatchObject({
		mode: "cmux",
		handoff: "switched",
		verified: true,
		workspaceId: "ws-cur",
		surfaceId: "surf-new",
		adoptedCurrent: true,
		replacedSurfaceId: "surf-old",
	});
	expect(calls.some(c => c.includes("workspace-group add --group workspace_group:1 --workspace ws-cur"))).toBe(true);
	expect(calls.some(c => c.includes("--working-directory /tmp/flow/source-worktrees/desk-1"))).toBe(true);

	calls.length = 0;
	const forked = await ensureWorkspace({
		...request,
		launchNonce: "nonce-a",
		currentWorkspaceId: "ws-cur",
		currentSurfaceId: "surf-old",
	}, makeRun(2));
	expect(forked).toMatchObject({
		mode: "cmux",
		handoff: "switched",
		verified: true,
		workspaceId: "ws-new",
		adoptedCurrent: false,
		replacedSurfaceId: null,
	});
	expect(calls.some(c => c.includes("workspace create") && c.includes("--group workspace_group:1"))).toBe(true);
	calls.length = 0;
	const rolledBack = await ensureWorkspace({
		...request,
		launchNonce: "nonce-a",
		currentWorkspaceId: "ws-cur",
		currentSurfaceId: "surf-old",
	}, makeRun(1, "user scratch notes", true));
	expect(rolledBack).toMatchObject({
		mode: "cmux",
		handoff: "switched",
		verified: true,
		workspaceId: "ws-new",
		adoptedCurrent: false,
		replacedSurfaceId: null,
	});
	// Mid-flight adoption failure must close the stray surface and restore the pre-adoption description before falling back.
	expect(calls.some(c => c.includes("close-surface --surface surf-new --force"))).toBe(true);
	expect(calls.some(c => c.includes("set-description --description user scratch notes"))).toBe(true);
});
