import { afterEach, expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { saveProject } from "../../src/config";
import { createFlow, type FlowController, type NativeHost } from "../../src/flow";
import { inspectRepository, prepare } from "../../src/git";
import { discoverRuns } from "../../src/git";
import { readRunState } from "../../src/run";
import { continuationCommand } from "../../src/workspace";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";

const fixtures: GitFixture[] = [];
const flows: FlowController[] = [];
afterEach(async () => {
	for (const flow of flows.splice(0)) await flow.dispose();
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

function host(cwd: string, session: string): NativeHost {
	return {
		cwd: () => cwd, sessionId: () => session, processInstanceId: session,
		buildId: "directory-test", notify: () => {},
		modelStatus: async () => ({ ready: true, reason: "ready", provider: "test", model: "test", guidance: null }),
		confirm: async () => true, workspace: { kind: "none" },
		installedRelease: async () => null, activeTools: () => [],
		helperSdk: () => { throw new Error("Directory discovery does not run model helpers."); },
		modelRegistry: () => undefined, model: () => undefined,
	};
}

// A checkout path is a Git boundary, not a required naming/layout convention.
test("session directories resolve root, nested, symlink, linked worktree, and inner repository correctly", async () => {
	const fixture = await gitFixture(); fixtures.push(fixture);
	const root = await inspectRepository(fixture.source);
	const subdir = join(fixture.source, "apps", "web");
	await mkdir(subdir, { recursive: true });
	expect(await inspectRepository(subdir)).toMatchObject({ repo: root.repo, commonDir: root.commonDir });
	const alias = join(fixture.root, "web-alias");
	await symlink(subdir, alias);
	expect(await inspectRepository(alias)).toMatchObject({ repo: root.repo, commonDir: root.commonDir });

	const linked = await prepare({
		repo: fixture.source, remote: "origin", startRef: "main", prBase: "main",
		runId: "directory-linked", branch: "feat/directory-linked", worktree: join(fixture.root, "linked"),
	});
	const linkedLocation = await inspectRepository(linked.worktree);
	expect(linkedLocation.repo).toBe(await realpath(linked.worktree));
	expect(linkedLocation.commonDir).toBe(root.commonDir);
	expect(linkedLocation.worktreeGitDir).not.toBe(root.worktreeGitDir);

	const inner = join(subdir, "independent");
	await mkdir(inner); await git(inner, ["init", "--initial-branch=main"]);
	const innerLocation = await inspectRepository(inner);
	expect(innerLocation.repo).toBe(await realpath(inner));
	expect(innerLocation.commonDir).not.toBe(root.commonDir);

	const empty = join(fixture.root, "not-a-repository"); await mkdir(empty);
	await expect(inspectRepository(empty)).rejects.toThrow();
	await expect(inspectRepository(fixture.origin)).rejects.toThrow();
	// An unborn checkout is discoverable, but cannot supply a fetched starting branch.
	await expect(prepare({
		repo: inner, remote: "origin", startRef: "main", prBase: "main",
		runId: "unpublished", branch: "feat/unpublished", worktree: join(fixture.root, "unpublished"),
	})).rejects.toThrow();
});

test("start from a subdirectory preserves it, excludes local edits, and resumes the same owned run", async () => {
	const fixture = await gitFixture(); fixtures.push(fixture);
	await mkdir(join(fixture.seed, "apps", "web"), { recursive: true });
	await writeFile(join(fixture.seed, "apps", "web", "entry.ts"), "export const version = 1;\n");
	await git(fixture.seed, ["add", "apps"]); await git(fixture.seed, ["commit", "-m", "fixture: nested app"]);
	await git(fixture.seed, ["push", "origin", "main"]);
	await git(fixture.source, ["pull", "--ff-only"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2, git: { prBase: "main", worktreeRoot: "../directory-runs" },
		github: { repository: "sample/project" }, linear: null,
	}, 0);
	await writeFile(join(fixture.source, "README.md"), "uncommitted main-checkout work\n");
	const notices: string[] = [];
	const launchHost = host(join(fixture.source, "apps", "web"), "launcher");
	launchHost.notify = message => { notices.push(message); };
	const launcher = createFlow(launchHost); flows.push(launcher);
	await launcher.command("start", "directory-launch");
	const worktree = await realpath(join(fixture.root, "directory-runs", "directory-launch"));
	const catalog = await discoverRuns(loc.commonDir, fixture.source);
	const run = catalog.runs.find(item => item.runId === "directory-launch")!;
	expect(run.workSubdir).toBe("apps/web");
	expect(await Bun.file(join(worktree, "README.md")).text()).toBe("base\n");
	const statePath = join(loc.commonDir, "omp-feat-flow", "runs", "directory-launch", "state.json");
	const stateBeforeResume = await Bun.file(statePath).text();
	expect(readRunState(statePath)).toMatchObject({ owner: null, workspace: null });
	expect(notices.at(-1)).toContain(continuationCommand(join(worktree, "apps", "web"), "directory-launch"));
	await launcher.command("start", "directory-launch");
	expect(launcher.context().isOwner).toBe(false);
	expect(await Bun.file(statePath).text()).toBe(stateBeforeResume);
	expect(notices.at(-1)).toContain(continuationCommand(join(worktree, "apps", "web"), "directory-launch"));
	expect(await Bun.file(join(fixture.source, "README.md")).text()).toBe("uncommitted main-checkout work\n");
	expect((await inspectRepository(fixture.source)).repo).toBe(loc.repo);

	const owner = createFlow(host(join(worktree, "apps", "web"), "owner")); flows.push(owner);
	await owner.command("start", "");
	expect(owner.context()).toMatchObject({ runId: "directory-launch", isOwner: true, phase: "alignment" });
	await expect(owner.command("start", "")).rejects.toThrow("already owns run directory-launch");
	expect(owner.context().runId).toBe("directory-launch");
	expect((await discoverRuns(loc.commonDir, fixture.source)).runs).toHaveLength(1);
});
