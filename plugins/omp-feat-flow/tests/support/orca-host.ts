export const orcaCapabilities = [
	"agent.launch.v2", "agent.launch.replay.v1", "agent.launch.prompt-carry.v1",
	"worktree.create-idempotency.v1", "worktree.create-replay-only.v1",
];
export const orcaCommands = [
	{ command: "status", flags: ["environment", "json"] },
	{ command: "agent-context", flags: ["json"] },
	{ command: "repo list", flags: ["environment", "json"] },
	{ command: "repo add", flags: ["path", "kind", "environment", "json"] },
	{ command: "repo set", flags: ["repo", "external-worktree-visibility", "environment", "json"] },
	{ command: "terminal list", flags: ["worktree", "limit", "environment", "json"] },
	{ command: "terminal show", flags: ["terminal", "environment", "json"] },
	{ command: "terminal close", flags: ["terminal", "environment", "json"] },
	{ command: "worktree create", flags: ["repo", "name", "branch", "base-branch", "setup", "activate", "no-parent", "comment", "retry-request", "environment", "json"] },
	{ command: "worktree show", flags: ["worktree", "environment", "json"] },
	{ command: "worktree ps", flags: ["limit", "environment", "json"] },
	{ command: "worktree set", flags: ["worktree", "comment", "workspace-status", "environment", "json"] },
	{ command: "agent launch", flags: ["agent", "worktree", "prompt", "focus", "retry-launch", "environment", "json"] },
	{ command: "agent send", flags: ["id", "text", "retry-request", "environment", "json"] },
	{ command: "agent list", flags: ["worktree", "environment", "json"] },
	{ command: "agent show", flags: ["id", "environment", "json"] },
	{ command: "agent installed", flags: ["environment", "json"] },
	{ command: "reference add", flags: ["worktree", "environment", "json"], positionalArgs: ["url"] },
];
export function orcaDiscoveryResponse(args: string[]): { code: number; stdout: string; stderr: string } | null {
	if (args[0] === "agent-context") return { code: 0, stdout: JSON.stringify({ schemaVersion: 1, commands: orcaCommands }), stderr: "" };
	const result = args[0] === "status"
		? { runtime: { state: "ready", reachable: true, runtimeId: "fixture-runtime", capabilities: orcaCapabilities }, graph: { state: "ready" } }
		: args[0] === "agent" && args[1] === "installed" ? { agents: [{ id: "omp", name: "OMP", default: true }] } : null;
	return result ? { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" } : null;
}
