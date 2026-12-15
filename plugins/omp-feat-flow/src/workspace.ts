import { buildGitLocalEnv } from "./github-auth";

export type Run = (command: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

export function continuationCommand(worktree: string, _runId: string): string {
	return `cd ${shellQuote(worktree)} && omp`;
}

export type WorkspaceHostKind = "orca" | "none";

export function workspaceHostKind(): WorkspaceHostKind {
	const explicit = process.env.OMP_FEAT_FLOW_WORKSPACE_HOST;
	if (explicit === "none") return "none";
	if (process.env.ORCA_AGENT_SESSION_ID || process.env.ORCA_TERMINAL_HANDLE) return "orca";
	return explicit === "orca" ? "orca" : "none";
}

export const defaultRun: Run = async (command, args) => {
	const baseEnv = command === "git" ? buildGitLocalEnv() : process.env;
	const env = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !key.startsWith("CMUX_")));
	const child = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe", env });
	let timedOut = false;
	const timer = setTimeout(() => { timedOut = true; child.kill(); }, 15_000);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
	]).finally(() => clearTimeout(timer));
	if (timedOut) return { code: 124, stdout, stderr: `${stderr}\n${command} timed out after 15s`.trim() };
	return { code, stdout, stderr };
};
