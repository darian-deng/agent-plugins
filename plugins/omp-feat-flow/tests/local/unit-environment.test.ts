import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";

const fixtures: GitFixture[] = [];
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

for (const usePreload of [true, false]) test(`project preparation stays in its fixture with inherited hook selectors (preload=${usePreload})`, async () => {
	const outer = await gitFixture();
	fixtures.push(outer);
	const inner = await gitFixture();
	fixtures.push(inner);
	const outerGit = join(outer.source, ".git");
	const preload = fileURLToPath(new URL("../support/unit-environment.ts", import.meta.url));
	const preparation = fileURLToPath(new URL("../../src/preparation.ts", import.meta.url));
	const gitModule = fileURLToPath(new URL("../../src/git.ts", import.meta.url));
	const child = Bun.spawnSync([process.execPath, ...(usePreload ? ["--preload", preload] : []), "-e", `
		import { savePreparedProject } from ${JSON.stringify(preparation)};
		import { inspectRepository } from ${JSON.stringify(gitModule)};
		await savePreparedProject(process.cwd(), {
			schemaVersion: 2, git: { prBase: "main" },
			github: { repository: "fixture/isolated", account: "fixture" },
			linear: { mode: "disabled" }
		}, async () => true);
		const location = await inspectRepository(process.cwd());
		const inheritedSelectors = Object.keys(process.env).filter(key => /^(GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_0|GIT_CONFIG_VALUE_0)$/.test(key));
		console.log(JSON.stringify({ repo: location.repo, commonDir: location.commonDir, inheritedSelectors }));
	`], {
		cwd: inner.source,
		timeout: 10_000,
		env: {
			...process.env,
			GIT_DIR: outerGit,
			GIT_COMMON_DIR: outerGit,
			GIT_WORK_TREE: outer.source,
			GIT_INDEX_FILE: join(outerGit, "index"),
			GIT_OBJECT_DIRECTORY: join(outerGit, "objects"),
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.hooksPath",
			GIT_CONFIG_VALUE_0: join(outer.root, "inherited-hooks"),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(child.exitCode).toBe(0);
	const result = JSON.parse(child.stdout.toString()) as { repo: string; commonDir: string; inheritedSelectors: string[] };
	if (usePreload) expect(result.inheritedSelectors).toEqual([]);
	expect(result.repo).toBe(realpathSync(inner.source));
	expect(result.commonDir).toBe(realpathSync(join(inner.source, ".git")));
	expect(existsSync(join(outerGit, "omp-feat-flow", "project.json"))).toBe(false);
	const saved = JSON.parse(await readFile(join(inner.source, ".git", "omp-feat-flow", "project.json"), "utf8")) as {
		github: { repository: string };
	};
	expect(saved.github.repository).toBe("fixture/isolated");
});

async function gitTreeDigest(root: string): Promise<string> {
	const hash = createHash("sha256");
	const entries = await readdir(root, { recursive: true, withFileTypes: true });
	entries.sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)));
	for (const entry of entries) {
		const path = join(entry.parentPath, entry.name);
		hash.update(relative(root, path));
		hash.update(entry.isDirectory() ? "\\0directory\\0" : "\\0file\\0");
		if (entry.isFile()) hash.update(await readFile(path));
	}
	return hash.digest("hex");
}

test("npm test starts Bun with a clean hook snapshot before delivery git subprocesses run", async () => {
	const guard = await gitFixture();
	fixtures.push(guard);
	const gitDir = join(guard.source, ".git");
	const head = await git(guard.source, ["rev-parse", "HEAD"]);
	const before = await gitTreeDigest(gitDir);
	const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
	const selected = "^git commit does not count as verification and thrown delivery ports reconcile cleanly on retry$";
	const child = Bun.spawnSync(["npm", "test", "--", "--test-name-pattern", selected], {
		cwd: packageRoot,
		timeout: 15_000,
		env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: guard.source, GIT_INDEX_FILE: join(gitDir, "index") },
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(child.exitCode).toBe(0);
	const output = child.stdout.toString() + child.stderr.toString();
	expect(output).toContain("1 pass");
	expect(output).toContain("0 fail");
	expect(await git(guard.source, ["rev-parse", "HEAD"])).toBe(head);
	expect(await gitTreeDigest(gitDir)).toBe(before);
	expect(existsSync(join(gitDir, "omp-feat-flow"))).toBe(false);
}, 20_000);
