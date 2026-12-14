import { lstat, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	effectiveRemote, effectiveStartRef, projectConfigSchemaV2, readProject, saveProject, type ProjectConfigV2,
} from "./config";
import { gitNoLock, inspectRepository, type RepositoryLocation } from "./git";
import { runGitCommand } from "./github-auth";
import { locateParentContext, locateRun } from "./run";

export class ProjectPreparationRequired extends Error {
	constructor(readonly task: string, readonly guidance: string, facts: string[]) {
		super(`项目准备尚未完成：\n${facts.map(fact => `- ${fact}`).join("\n")}`);
		this.name = "ProjectPreparationRequired";
	}
}

async function preparationRequired(cwd: string, task: string, facts: string[]): Promise<never> {
	const instructions = await readFile(new URL("../resources/project-preparation.md", import.meta.url), "utf8");
	const guidance = `${facts.map(fact => `- ${fact}`).join("\n")}\n\n${instructions.trim()}\n\nDATA\n${JSON.stringify({ cwd, task: task.slice(0, 1200) })}`;
	throw new ProjectPreparationRequired(task, guidance, facts);
}

export async function requirePreparedProject(cwd: string, task: string): Promise<void> {
	let location: RepositoryLocation;
	try {
		location = await inspectRepository(cwd);
	} catch (error) {
		const probe = await runGitCommand(cwd, ["rev-parse", "--is-inside-work-tree"]);
		if (probe.code === 128 && /(?:^|\n)fatal: not a git repository \(or any of the parent directories\): \.git(?:\r?\n|$)/.test(probe.stderr)) {
			// Git can emit the same diagnostic for an incomplete/corrupt .git directory.
			for (let directory = resolve(cwd);;) {
				const marker = await lstat(join(directory, ".git")).catch(markerError => {
					if (markerError.code !== "ENOENT") throw markerError;
					return null;
				});
				if (marker) throw error;
				const parent = dirname(directory);
				if (parent === directory) break;
				directory = parent;
			}
			await preparationRequired(cwd, task, ["当前目录不在 Git 工作区中。"]);
		}
		throw error;
	}
	const project = readProject(location.commonDir);
	const facts: string[] = [];
	try {
		await gitNoLock(location.repo, ["rev-parse", "--verify", "HEAD^{commit}"]);
	} catch (error) {
		if (!location.branch) throw error;
		const head = await runGitCommand(location.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${location.branch}`]);
		if (head.code !== 1 || head.stderr.trim()) throw error;
		facts.push("当前 Git 分支尚无初始提交（unborn HEAD）。");
	}
	const remote = project ? effectiveRemote(project.config) : "origin";
	const remotes = (await gitNoLock(location.repo, ["remote"])).split(/\r?\n/);
	if (!remotes.includes(remote)) {
		facts.push(`尚未配置名为 ${JSON.stringify(remote)} 的 Git remote${project ? `；配置的起点为 ${JSON.stringify(effectiveStartRef(project.config))}` : ""}。`);
	}
	if (!project) facts.push("尚未保存当前仓库的项目配置（omp-feat-flow/project.json）。");
	if (facts.length) await preparationRequired(cwd, task, facts);
}

export async function assertPreparationAllowed(cwd: string): Promise<void> {
	// A non-checkout or unreadable Git location is diagnosed again by start/setup
	// before any writes; this guard only rejects already-established run contexts.
	const location = await inspectRepository(cwd).catch(() => null);
	if (location) requirePreparationContext(location);
}

function requirePreparationContext(location: RepositoryLocation): void {
	if (locateRun(location) || locateParentContext(location, process.env.OMP_FEAT_FLOW_PARENT_RUN)) {
		throw new Error("现有 run 或只读父 run 上下文不能通过项目准备修改配置。");
	}
}

export async function savePreparedProject(
	cwd: string,
	project: ProjectConfigV2,
	confirm: (title: string, message: string) => Promise<boolean>,
): Promise<void> {
	const location = await inspectRepository(cwd);
	requirePreparationContext(location);
	const current = readProject(location.commonDir);
	const validated = projectConfigSchemaV2.parse(project);
	const summary = JSON.stringify({
		repo: location.repo,
		commonDir: location.commonDir,
		github: validated.github ?? null,
		remote: effectiveRemote(validated),
		startRef: effectiveStartRef(validated),
		prBase: validated.git.prBase,
		linearMode: validated.linear === null ? "disabled" : (validated.linear?.mode ?? "required"),
		project: validated,
	}, null, 2);
	if (!await confirm("保存项目配置", `仅保存此仓库的项目配置；不会启动正式 run，也不会修改用户模型或凭据。\n${summary}`)) {
		throw new Error("已取消保存项目配置。");
	}
	requirePreparationContext(location);
	await saveProject(location.commonDir, validated, current?.revision ?? 0);
}
