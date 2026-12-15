import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import {
	effectiveRemote,
	effectiveStartRef,
	readProject,
	resolveWorktreeRoot,
	sha256Hex,
	type UserConfigV1,
} from "./config";
import { defaultUiFromHost, effectiveLinearMode, ensureGithubIdentity, type FlowRuntime } from "./flow-context";
import { discoverRuns, inspectRepository, prepare, type PreparedWorktree, type RepositoryLocation } from "./git";
import { inspectGitRemoteTarget, resolveGhHost, runGitCommand, verifyGithubIdentity, type GithubIdentity } from "./github-auth";
import { linearClient, resolveLinearKey } from "./linear";
import { verifyBundledMethods } from "./methods";
import { ensureProjectOnboarding, ensureUserOnboarding } from "./onboarding";
import { requirePreparedProject } from "./preparation";
import { inspectPrototype } from "./prototype";
import { assertOrcaOwnerAvailable, attachOrcaWorkspace, ensureOrcaWorkspace } from "./workspace-orca";
import { locateRun, openRun, provisionRun, readRunState, recordProvisionedWorkspace, type HostBinding } from "./run";
import {
	closeWorkspace,
	continuationCommand,
	defaultRun,
	ensureWorkspace,
	findWorkspace,
	selectWorkspace,
	shellQuote,
	type Run,
} from "./workspace";

function scheduleSurfaceClose(surfaceId: string, runCmd: Run, isInjectedRun: boolean): void {
	if (isInjectedRun) {
		void runCmd("cmux", ["close-surface", "--surface", surfaceId, "--force"]).catch(() => {});
		return;
	}
	try {
		const child = Bun.spawn(
			["sh", "-c", "sleep 0.4 && cmux close-surface --surface \"$1\" --force >/dev/null 2>&1 || true", "_", surfaceId],
			{ stdout: "ignore", stderr: "ignore" },
		);
		child.unref();
	} catch { /* ignore */ }
}
function escapeRegExp(raw: string): string {
	return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function deriveSlugFromDescription(description: string): string {
	const cleaned = description.trim();
	if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(cleaned)) {
		return cleaned;
	}
	const hash8 = sha256Hex(cleaned).slice(0, 8);
	const asciiTokens = cleaned
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	if (asciiTokens.length === 0) {
		return `req-${hash8}`;
	}
	let prefix = "";
	for (const tok of asciiTokens) {
		const next = prefix ? `${prefix}-${tok}` : tok;
		if (next.length > 28) break;
		prefix = next;
	}
	if (!prefix) prefix = asciiTokens[0]!.slice(0, 28);
	return `${prefix}-${hash8.slice(0, 6)}`.slice(0, 48);
}

function parseStartTarget(
	raw: string,
	options?: { teamKey?: string | undefined; linearDisabled?: boolean | undefined },
): { slug: string; boundIssue: string | null; initialTask: string | null; explicitLinearUrl: boolean } {
	const input = raw.trim();
	if (!input) {
		throw new Error(
			options?.linearDisabled
				? "请提供需求描述，例如 /feat-flow-start 登录超时自动重试。"
				: "请提供需求描述或 Linear 单号/链接，例如 /feat-flow-start 登录超时自动重试 或 /feat-flow-start DESK-1234。",
		);
	}
	const urlMatch = /https?:\/\/linear\.app\/[^/\s]+\/issue\/([a-z][a-z0-9]+)-(\d+)(?:\/[^\s?#]*)?(?:[?#][^\s]*)?/i.exec(input);
	if (urlMatch) {
		if (options?.linearDisabled) {
			return {
				slug: deriveSlugFromDescription(input),
				boundIssue: null,
				initialTask: input.slice(0, 800),
				explicitLinearUrl: true,
			};
		}
		const extraNotes = input.replace(urlMatch[0], "").trim();
		return {
			slug: `${urlMatch[1]!.toLowerCase()}-${urlMatch[2]}`,
			boundIssue: `${urlMatch[1]!.toUpperCase()}-${urlMatch[2]}`,
			initialTask: extraNotes ? extraNotes.slice(0, 800) : null,
			explicitLinearUrl: true,
		};
	}
	if (!options?.linearDisabled) {
		const teamKey = options?.teamKey;
		const bare = /^([A-Z][A-Z0-9]+)-(\d+)(?:\s+([\s\S]+))?$/.exec(input);
		const lowerIssue = teamKey ? new RegExp(`^(${escapeRegExp(teamKey)})-(\\d+)(?:\\s+([\\s\\S]+))?$`, "i").exec(input) : null;
		const idMatch = bare ?? (lowerIssue ? [input, teamKey!, lowerIssue[2]!, lowerIssue[3]] : null);
		if (idMatch) {
			const extraNotes = typeof idMatch[3] === "string" ? idMatch[3].trim() : "";
			return {
				slug: `${idMatch[1]!.toLowerCase()}-${idMatch[2]}`,
				boundIssue: `${idMatch[1]!.toUpperCase()}-${idMatch[2]}`,
				initialTask: extraNotes ? extraNotes.slice(0, 800) : null,
				explicitLinearUrl: false,
			};
		}
	}
	return {
		slug: deriveSlugFromDescription(input),
		boundIssue: null,
		initialTask: input.slice(0, 800),
		explicitLinearUrl: false,
	};
}

async function verifyLinearIssue(rt: FlowRuntime, issueId: string, commonDir: string): Promise<string | null> {
	const projCfg = readProject(commonDir)?.config;
	if (effectiveLinearMode(projCfg) === "disabled") return null;
	const key = process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE === "1" ? null : await resolveLinearKey();
	if (key) {
		const described = await linearClient(key).describe(issueId).catch(() => null);
		if (!described) throw new Error(`${issueId} is not readable with the available Linear credential.`);
		const proj = readProject(commonDir)?.config;
		if (proj?.linear?.teamId && described.teamId !== proj.linear.teamId) {
			throw new Error(`${described.identifier} belongs to another team than the project's configured Linear team.`);
		}
		if (described.title) {
			const excerpt = described.description?.trim().replace(/\s+/g, " ").slice(0, 400);
			return excerpt ? `${described.identifier}: ${described.title} — ${excerpt}`.slice(0, 800) : `${described.identifier}: ${described.title}`.slice(0, 800);
		}
		return null;
	}
	rt.host.notify(`bound ${issueId} without a Linear read: no credential is available (or the flow is offline) to verify it now.`);
	return null;
}

async function cleanupFailedProvision(repoPath: string, slug: string, worktreePath: string, commonDir: string): Promise<void> {
	const runGit = (command: string[]) => runGitCommand(repoPath, command).then(r => r.code);
	await runGit(["worktree", "remove", "--force", worktreePath]).catch(() => {});
	await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
	await runGit(["branch", "-D", `feat/${slug}`]).catch(() => {});
	await runGit(["update-ref", "-d", `refs/omp-feat-flow/start/${slug}`]).catch(() => {});
	await rm(join(commonDir, "omp-feat-flow", "runs", slug), { recursive: true, force: true }).catch(() => {});
}

async function launchOrcaRun(
	rt: FlowRuntime,
	target: { runId: string; commonDir: string; repoIdentity: string; worktree: string; workSubdir?: string | null },
): Promise<void> {
	const path = join(target.commonDir, "omp-feat-flow", "runs", target.runId, "state.json");
	const saved = readRunState(path);
	if (!saved) throw new Error(`Cannot launch ${target.runId}: its run state is unavailable.`);
	if (saved.workspace?.host !== "orca") {
		const located = locateRun(await inspectRepository(target.worktree));
		if (!located) throw new Error("Cannot verify the saved run locator; no new session was launched.");
		const probe = await openRun({
			repo: located.repo, runId: located.runId, buildId: rt.host.buildId, mode: "inspect",
			binding: { processInstanceId: rt.host.processInstanceId, sessionId: rt.host.sessionId(), contextEpoch: 0 },
		});
		try {
			if (probe.inspect().ownerStatus !== "unclaimed") throw new Error("The existing run still has an owner. Continue in its session; no Orca session was launched.");
		} finally {
			await probe.dispose();
		}
		if (saved.workspace?.workspaceId && !await rt.host.confirm("迁移旧需求到 Orca？", "请先确认旧 cmux／终端会话已结束。不会关闭旧窗口或复制其临时状态；代码基线和审批记录保持原样。")) {
			throw new Error("Cancelled legacy host handoff; no Orca session was launched.");
		}
	}
	const subdir = target.workSubdir && existsSync(join(target.worktree, target.workSubdir))
		? join(target.worktree, target.workSubdir) : target.worktree;
	const launched = await ensureOrcaWorkspace({
		runId: target.runId,
		repoIdentity: target.repoIdentity,
		worktree: target.worktree,
		launchDir: subdir,
		saved: saved.workspace?.host === "orca" ? saved.workspace.orca ?? null : null,
		confirm: (title, message) => rt.host.confirm(title, message),
		persist: state => recordProvisionedWorkspace(target.commonDir, target.runId, {
			host: "orca", orca: state, workspaceId: state.workspaceId,
			ownedByRun: true, launchNonce: null, verified: state.launchState === "started",
			continuation: continuationCommand(subdir, target.runId), handoff: state.launchState,
		}),
		prompt: `请恢复 feat-flow run ${target.runId}，读取恢复摘要并继续；不要新建 run 或嵌套工作树。`,
	}, rt.host.workspace.run ?? defaultRun);
	rt.host.notify(`已记录／定位 Orca 会话：${target.runId} (${launched.workspaceId})。这不代表任务正在执行；请在原会话继续，未切换当前视图。`);
}

function fallbackUserConfig(): UserConfigV1 {
	return {
		schemaVersion: 1,
		onboarding: { status: "completed", completedSteps: ["welcome", "models", "linear", "github", "cmux"] },
		roles: { author: null, scout: { model: "default", effort: "medium" }, coldReader: { model: "default", effort: "medium" }, reviewer: { model: "default", effort: "high" } },
		integrations: { linear: { enabled: false, credentialSource: "none" }, githubCliChecked: true, cmuxPreference: "auto" },
	};
}

async function runReconfigureMenu(rt: FlowRuntime, modeArg: string): Promise<void> {
	const ui = defaultUiFromHost(rt.host);
	let mode = modeArg.trim().toLowerCase();
	if (!mode && ui.hasUI) {
		const picked = await ui.select("选择要修改的配置层", [
			"修改全部配置（个人本机 + 当前仓库）",
			"仅修改个人本机配置（模型 / Linear 连接）",
			"仅修改当前仓库配置（prBase / remote / Linear 团队）",
		]);
		if (!picked) return;
		mode = picked.includes("个人本机") ? "user" : picked.includes("当前仓库") ? "project" : "all";
	}
	if (!mode) mode = "all";
	if ((mode === "user" || mode === "all") && rt.host.onboarding?.enabled) {
		rt.cachedUserConfig = await ensureUserOnboarding({
			ui,
			availableModels: rt.host.onboarding.availableModels(),
			resolveModel: rt.host.onboarding.resolveModel,
			hasProviderKey: rt.host.onboarding.hasProviderKey,
			hasLinearMcp: rt.host.hasLinearMcp?.(),
			forceReconfigure: true,
			...(rt.host.onboarding.userConfigPath ? { configPath: rt.host.onboarding.userConfigPath } : {}),
		});
	}
	if (mode === "project" || mode === "all") {
		const loc = await inspectRepository(rt.host.cwd());
		await ensureProjectOnboarding({
			cwd: rt.host.cwd(),
			commonDir: loc.commonDir,
			ui,
			userConfig: rt.cachedUserConfig ?? fallbackUserConfig(),
			hasLinearMcp: rt.host.hasLinearMcp?.(),
			forceReconfigure: true,
		});
	}
}

export async function executeStart(rt: FlowRuntime, arguments_: string): Promise<void> {
	const ui = defaultUiFromHost(rt.host);
	const trimmedArg = arguments_.trim();
	if (/^config(?:\s+(?:user|project|all))?$/i.test(trimmedArg)) {
		const subMode = trimmedArg.split(/\s+/)[1] ?? "";
		await runReconfigureMenu(rt, subMode);
		return;
	}
	if (/^reopen\b/i.test(trimmedArg)) {
		if (!/^reopen(?:\s+stash)?$/i.test(trimmedArg)) {
			throw new Error("用法：/feat-flow-start reopen（工作区干净时直接退回对齐）或 /feat-flow-start reopen stash（自动暂存未提交改动并退回对齐）。");
		}
		const reopenStash = /^reopen\s+stash$/i.test(trimmedArg);
		if (!rt.live) await rt.ensureLoaded();
		if (!rt.live) throw new Error(`No run is available to reopen: ${rt.unavailable ?? "run-loading"}.`);
		const view = rt.live.kernel.inspect();
		if (view.phase === "delivered") throw new Error("Delivered runs cannot be reopened; start a new run instead.");
		if (rt.gateInFlight || rt.prototypeInFlight) {
			throw new Error("A gate or prototype action is in flight; finish or cancel it before reopening alignment.");
		}
		if (view.phase === "alignment") {
			if (view.pendingGate && view.pendingGate.kind !== "plan-approval") {
				throw new Error(`Cannot reopen while gate "${view.pendingGate.kind}" is pending.`);
			}
			if (!view.candidate && view.pendingGate?.kind !== "plan-approval") {
				throw new Error("No pending alignment candidate to withdraw; submit boundaries with explicit open categories to reconsider answers.");
			}
			const prototype = inspectPrototype(view);
			if (view.prototype?.hasProcess
				|| (view.prototype && ["preparing", "stopping", "unknown"].includes(view.prototype.status))
				|| prototype?.hasLiveProcess || prototype?.liveProcessUnknown
				|| (prototype && ["preparing", "stopping", "unknown"].includes(prototype.lifecycleState))) {
				throw new Error("Stop or reconcile the prototype process before reopening alignment.");
			}
		}
		if (view.readiness !== "ready") throw new Error(`Cannot reopen while recovery is blocked (${view.waitingReason ?? view.readiness}).`);
		if (view.operations.some(op => op.status === "dispatched" || op.status === "unknown")) {
			throw new Error("Cannot reopen while external operations remain unsettled; run /feat-flow-sync or /feat-flow-approve first.");
		}
		if (view.plan?.slices.some(s => s.status === "done")) {
			throw new Error("已有已提交的完成切片，不能退回清零；请让 AI 用 amendPlan 调整后续切片，或新开需求。");
		}
		const head = rt.gitHead(view.worktree);
		if (head !== view.currentIntegrationSha) {
			throw new Error(`Worktree HEAD (${head.slice(0, 12)}) has local commits beyond base ${view.currentIntegrationSha.slice(0, 12)}; use amendPlan or start a new run.`);
		}
		const dirtyLines = (await rt.gitText(view.worktree, ["status", "--porcelain"]))
			.split(/\r?\n/)
			.map(l => l.trimEnd())
			.filter(Boolean);
		let stashedCount = 0;
		if (dirtyLines.length > 0) {
			if (!reopenStash) {
				const preview = dirtyLines.slice(0, 5).join(", ");
				const more = dirtyLines.length > 5 ? ` 等共 ${dirtyLines.length} 处` : "";
				throw new Error(
					`工作区尚有 ${dirtyLines.length} 个未提交改动（${preview}${more}）。如需先了解影响请直接问 AI；确认自动 git stash 暂存这些改动并退回对齐，请运行 /feat-flow-start reopen stash。`,
				);
			}
			const stashRes = await runGitCommand(view.worktree, [
				"-c", "user.name=feat-flow",
				"-c", "user.email=feat-flow@invalid",
				"stash", "push", "-u", "-m", `feat-flow-reopen: ${view.runId}`,
			]);
			if (stashRes.code !== 0) {
				const detail = (stashRes.stderr || stashRes.stdout).trim() || `exit ${stashRes.code}`;
				throw new Error(`自动暂存（git stash）失败，未做任何阶段变更：${detail}`);
			}
			const postDirty = (await rt.gitText(view.worktree, ["status", "--porcelain"])).trim();
			if (postDirty) {
				throw new Error(`git stash 后工作区仍有未清理文件，已中止退回：\n${postDirty.split(/\r?\n/).slice(0, 5).join("\n")}`);
			}
			stashedCount = dirtyLines.length;
		}
		await rt.live.kernel.apply({ kind: "reopenAlignment" }, rt.live.binding);
		rt.backgroundColdRead = null;
		rt.pendingWrapUpMode = null;
		rt.needsRecoveryBrief = true;
		rt.host.notify(
			stashedCount > 0
				? `已将 ${stashedCount} 个未提交改动暂存至 git stash（可用 git stash list / git stash pop 找回），并将 ${view.runId} 退回对齐阶段。`
				: `已将 ${view.runId} 退回对齐阶段（alignment）；可继续调研并重提方案。`,
		);
		return;
	}
	if (!rt.live && rt.host.onboarding?.enabled) {
		await requirePreparedProject(rt.host.cwd(), trimmedArg);
	}
	let preInspectedLocation: RepositoryLocation | null = null;
	if (rt.host.onboarding?.enabled) {
		let checkLinearCredential = true;
		if (rt.live) {
			const liveView = rt.live.kernel.inspect();
			const projCfg = liveView.project?.config ?? readProject(liveView.commonDir)?.config;
			checkLinearCredential = effectiveLinearMode(projCfg) !== "disabled";
		} else {
			preInspectedLocation = await inspectRepository(rt.host.cwd()).catch(() => null);
			if (preInspectedLocation) {
				const located = locateRun(preInspectedLocation)
					?? (rt.known && rt.known.repo.worktree === preInspectedLocation.repo ? rt.known : null);
				const snapProj = located
					? readRunState(join(preInspectedLocation.commonDir, "omp-feat-flow", "runs", located.runId, "state.json"))?.project?.config
					: undefined;
				const diskProj = readProject(preInspectedLocation.commonDir)?.config;
				const effectiveProj = snapProj ?? diskProj;
				checkLinearCredential = effectiveProj ? effectiveLinearMode(effectiveProj) !== "disabled" : false;
			}
		}
		rt.cachedUserConfig = await ensureUserOnboarding({
			ui,
			availableModels: rt.host.onboarding.availableModels(),
			resolveModel: rt.host.onboarding.resolveModel,
			hasProviderKey: rt.host.onboarding.hasProviderKey,
			hasLinearMcp: rt.host.hasLinearMcp?.(),
			checkLinearCredential,
			...(rt.host.onboarding.userConfigPath ? { configPath: rt.host.onboarding.userConfigPath } : {}),
		});
	}

	if (rt.live) {
		let view = rt.live.kernel.inspect();
		const scope = view.approvedScope;
		if (trimmedArg) {
			const projCfg = view.project?.config ?? readProject(view.commonDir)?.config;
			const linearDisabled = effectiveLinearMode(projCfg) === "disabled";
			const parsed = parseStartTarget(trimmedArg, { teamKey: projCfg?.linear?.teamKey, linearDisabled });
			if (linearDisabled && parsed.explicitLinearUrl) {
				throw new Error("当前仓库已禁用 Linear（GitHub-only 模式），无法绑定 Linear 链接；请改用自然语言描述需求，或运行 /feat-flow-start config project 启用 Linear。");
			}
			const { boundIssue } = parsed;
			if (boundIssue) {
				if (view.operations.some(op => op.type === "linear-issue" && (op.status === "dispatched" || op.status === "unknown"))) {
					throw new Error("A previous Linear issue creation is unsettled; run /feat-flow-approve to reconcile before binding another issue.");
				}
				if (view.issue && view.issue !== boundIssue) throw new Error(`This run already delivers ${view.issue}.`);
				if (!view.issue) {
					await verifyLinearIssue(rt, boundIssue, view.commonDir);
					await rt.live.kernel.apply({ kind: "bindIssue", issue: boundIssue }, rt.live.binding);
					rt.host.notify(`bound ${boundIssue} to ${rt.live.runId}.`);
					view = rt.live.kernel.inspect();
					if (view.readiness !== "blocked") return;
				}
			}
		}
		const boundJustNow = !view.githubIdentity
			? await ensureGithubIdentity(rt, { access: "write" })
			: null;
		if (view.readiness !== "blocked") {
			if (boundJustNow) {
				rt.needsRecoveryBrief = true;
				return;
			}
			throw new Error(`This session already owns run ${rt.live.runId}.`);
		}
		const hasUnsettled = view.operations.some(op => op.status === "dispatched" || op.status === "unknown");
		if (!scope) {
			if (hasUnsettled) {
				throw new Error(`Run ${rt.live.runId} has unsettled operations; reconcile with /feat-flow-sync or /feat-flow-approve first.`);
			}
			await rt.live.kernel.apply({ kind: "restore" }, rt.live.binding);
			rt.needsRecoveryBrief = true;
			rt.host.notify(`restored alignment session for ${rt.live.runId}.`);
			return;
		}
		const confirmed = await rt.host.confirm(
			`Authorize this session as owner of ${rt.live.runId}?`,
			`The saved design is unchanged: scope ${scope.scope}. Approving here only lets this session continue that approved `
			+ "work; it grants no merge, publication or delivery, and an unresolved effect still blocks writes.",
		);
		if (!confirmed) throw new Error("Cancelled: this session stays unauthorized for the run.");
		await rt.live.kernel.apply({
			kind: "owner.authorize", source: "native-ui", approved: true, runId: rt.live.runId,
			digest: scope.digest, candidateRevision: scope.revision, ownerEpoch: rt.live.kernel.inspect().ownerEpoch,
		}, rt.live.binding);
		rt.host.notify(`authorized this session for ${rt.live.runId}; nothing was created.`);
		return;
	}

	const bundle = await verifyBundledMethods();
	if (!bundle.valid) {
		throw new Error(`Bundled private skills invalid (${[...bundle.missing, ...bundle.mismatched].join(", ")}); reinstall omp-feat-flow.`);
	}
	const model = await rt.host.modelStatus();
	if (!model.ready) throw new Error(model.guidance ?? `No usable model: ${model.reason}.`);

	const location = preInspectedLocation ?? await inspectRepository(rt.host.cwd());
	const projResolved = await ensureProjectOnboarding({
		cwd: rt.host.cwd(),
		commonDir: location.commonDir,
		ui,
		userConfig: rt.cachedUserConfig ?? fallbackUserConfig(),
		hasLinearMcp: rt.host.hasLinearMcp?.(),
	});
	const proj = projResolved.config;
	const linearDisabled = effectiveLinearMode(proj) === "disabled";
	let rawArg = trimmedArg;
	let selectedExistingRunId: string | null = null;
	const preCatalog = await discoverRuns(location.commonDir, location.repo);
	if (!rawArg && !locateRun(location)) {
		if (ui.hasUI) {
			const runOptions = preCatalog.runs.map(r => {
				const excerpt = r.initialTask ? ` — ${r.initialTask.replace(/\s+/g, " ").slice(0, 42)}` : "";
				return `${r.runId}${excerpt} (${r.issue ?? "未绑单"} · ${r.phase})`;
			});
			const newOpt = "+ 启动新需求...";
			const cfgOpt = "⚙ 修改个人 / 当前仓库配置...";
			const picked = await ui.select("选择已有需求、创建新需求或修改配置", [
				...runOptions,
				newOpt,
				cfgOpt,
			]);
			if (!picked) throw new Error("Cancelled /feat-flow-start.");
			if (picked === cfgOpt) {
				await runReconfigureMenu(rt, "");
				return;
			}
			if (picked === newOpt) {
				rawArg = (await ui.input(
					linearDisabled
						? "描述你要做的需求:"
						: "描述你要做的需求，或粘贴 Linear 单号 / 链接:",
				))?.trim() ?? "";
			} else {
				const pickedIdx = runOptions.indexOf(picked);
				selectedExistingRunId = pickedIdx >= 0 ? preCatalog.runs[pickedIdx]!.runId : null;
				rawArg = selectedExistingRunId ?? "";
			}
		}
	}

	const existingHere = locateRun(location) ?? (rt.known && rt.known.repo.worktree === location.repo ? rt.known : null);
	if (!selectedExistingRunId && !existingHere && rawArg) {
		const matchedByRunId = preCatalog.runs.find(r => r.runId === rawArg);
		if (matchedByRunId) selectedExistingRunId = matchedByRunId.runId;
	}
	const parsed = selectedExistingRunId || (!rawArg && existingHere)
		? null
		: parseStartTarget(rawArg, { teamKey: proj.linear?.teamKey, linearDisabled });
	if (linearDisabled && !selectedExistingRunId && parsed?.explicitLinearUrl) {
		throw new Error("当前仓库已禁用 Linear（GitHub-only 模式），无法绑定 Linear 链接；请改用自然语言描述需求，或运行 /feat-flow-start config project 启用 Linear。");
	}
	let slug = selectedExistingRunId ?? parsed?.slug ?? existingHere?.runId ?? "";
	const boundIssue = selectedExistingRunId || linearDisabled ? null : (parsed?.boundIssue ?? null);
	let initialTask = selectedExistingRunId ? null : (parsed?.initialTask ?? null);
	if (boundIssue) {
		const issueSummary = await verifyLinearIssue(rt, boundIssue, location.commonDir);
		if (issueSummary) {
			initialTask = initialTask ? `${issueSummary}\n\n补充说明：${initialTask}`.slice(0, 1200) : issueSummary;
		}
	}

	if (existingHere) {
		let attachedOrcaId: string | undefined;
		if (rt.host.workspace.kind === "orca") {
			const state = readRunState(join(existingHere.repo.commonDir, "omp-feat-flow", "runs", existingHere.runId, "state.json"));
			if (state?.workspace?.workspaceId && state.workspace.host !== "orca" && !rt.authorizedLegacyWorktrees.has(existingHere.repo.worktree)) {
				if (!await rt.host.confirm("接续旧宿主中的需求？", "请先确认原 cmux／终端会话已结束。本操作不会关闭旧会话、删除工作树或继承旧批准；仍需获取唯一 owner。")) {
					throw new Error("Cancelled legacy host handoff; no owner was acquired.");
				}
				rt.authorizedLegacyWorktrees.add(existingHere.repo.worktree);
			}
			attachedOrcaId = await attachOrcaWorkspace({
				worktree: existingHere.repo.worktree,
				repoIdentity: existingHere.repo.repoIdentity,
				confirm: (title, message) => rt.host.confirm(title, message),
			}, rt.host.workspace.run ?? defaultRun);
			await assertOrcaOwnerAvailable({
				worktree: existingHere.repo.worktree,
				...(process.env.ORCA_AGENT_SESSION_ID ? { currentSessionId: process.env.ORCA_AGENT_SESSION_ID } : {}),
				...(process.env.ORCA_TERMINAL_HANDLE ? { currentTerminalHandle: process.env.ORCA_TERMINAL_HANDLE } : {}),
			}, rt.host.workspace.run ?? defaultRun);
		}
		const binding: HostBinding = { processInstanceId: rt.host.processInstanceId, sessionId: rt.host.sessionId(), contextEpoch: 0 };
		const kernel = await openRun({ repo: existingHere.repo, runId: existingHere.runId, buildId: rt.host.buildId, mode: "owner", binding });
		const view0 = kernel.inspect();
		if (boundIssue && view0.issue && view0.issue !== boundIssue) {
			await kernel.dispose();
			throw new Error(`This worktree already delivers ${view0.issue}, not ${boundIssue}.`);
		}
		if (boundIssue && !view0.issue && view0.operations.some(op => op.type === "linear-issue" && (op.status === "dispatched" || op.status === "unknown"))) {
			await kernel.dispose();
			throw new Error("A previous Linear issue creation is unsettled; run /feat-flow-approve to reconcile before binding another issue.");
		}
		rt.live = { kernel, binding, runId: existingHere.runId };
		rt.known = { repo: existingHere.repo, runId: existingHere.runId };
		rt.observed = null;
		rt.parentContext = null;
		const view = view0;
		await rt.ensurePack(location.commonDir, view.methodDigest).catch(() => { rt.cachedPack = null; });
		const scope = view.approvedScope;
		if (boundIssue && !view.issue) await kernel.apply({ kind: "bindIssue", issue: boundIssue }, binding);
		if (!view.githubIdentity) {
			try {
				await ensureGithubIdentity(rt, { access: "write" });
			} catch (err) {
				await kernel.dispose();
				rt.live = null;
				throw err;
			}
		}
		if (view.readiness === "blocked" && scope) {
			const confirmed = await rt.host.confirm(`Authorize this session as owner of ${existingHere.runId}?`,
				`The saved design is unchanged: scope ${scope.scope}.`);
			if (!confirmed) {
				await kernel.dispose();
				rt.live = null;
				throw new Error("Cancelled: this session stays unauthorized for the run.");
			}
			await kernel.apply({
				kind: "owner.authorize", source: "native-ui", approved: true, runId: existingHere.runId,
				digest: scope.digest, candidateRevision: scope.revision, ownerEpoch: kernel.inspect().ownerEpoch,
			}, binding);
		} else if (view.readiness === "blocked" && !scope
			&& !view.operations.some(operation => operation.status === "dispatched" || operation.status === "unknown")) {
			await kernel.apply({ kind: "restore" }, binding);
		}
		if (attachedOrcaId && (process.env.ORCA_AGENT_SESSION_ID || process.env.ORCA_TERMINAL_HANDLE)) {
			const sessionId = process.env.ORCA_AGENT_SESSION_ID;
			const handle = process.env.ORCA_TERMINAL_HANDLE;
			await kernel.apply({
				kind: "workspace.record",
				workspace: {
					host: "orca",
					orca: {
						workspaceId: attachedOrcaId, launchState: "started",
						...(sessionId ? { sessionId } : {}),
						...(handle ? { handle, kind: "terminal" as const } : { kind: "chat" as const }),
					},
					workspaceId: attachedOrcaId, ownedByRun: true, verified: true,
					launchNonce: null, handoff: "located", continuation: continuationCommand(existingHere.repo.worktree, existingHere.runId),
				},
			}, binding);
		}
		rt.needsRecoveryBrief = true;
		rt.unavailable = null;
		rt.host.notify(`resumed ${existingHere.runId}; nothing was created.`);
		return;
	}

	const worktreeRoot = await resolveWorktreeRoot(location.repo, proj);
	const lockPath = join(location.commonDir, "omp-feat-flow", "provisioning.lock");
	await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
	const launchResult = await withFileLock(lockPath, async (): Promise<
		| { kind: "existing"; run: (typeof preCatalog.runs)[number] }
		| { kind: "provisioned"; repo: PreparedWorktree; slug: string }
	> => {
		const catalog = await discoverRuns(location.commonDir, location.repo);
		let candidateSlug = slug;
		let targetWorktree = join(worktreeRoot, candidateSlug);
		for (let attempt = 0; attempt <= 20; attempt += 1) {
			targetWorktree = join(worktreeRoot, candidateSlug);
			const match = catalog.match({ slug: candidateSlug, boundIssue, targetWorktree });
			if (match.kind === "run") {
				const exactBySelection = selectedExistingRunId === match.run.runId;
				const exactByIssue = Boolean(boundIssue && (match.run.issue === boundIssue || match.run.settledIssue === boundIssue));
				const exactByTask = !boundIssue && (
					(match.run.initialTask && initialTask && match.run.initialTask === initialTask)
					|| (!match.run.initialTask && match.run.runId === rawArg)
				);
				if (exactBySelection || exactByIssue || exactByTask) {
					return { kind: "existing", run: match.run };
				}
				if (boundIssue) return { kind: "existing", run: match.run };
				candidateSlug = `${slug}-${attempt + 2}`;
				continue;
			}
			if (match.kind === "orphan-branch" || match.kind === "path-exists") {
				if (!boundIssue && attempt < 20 && rt.host.workspace.kind !== "orca") {
					candidateSlug = `${slug}-${attempt + 2}`;
					continue;
				}
				if (match.kind === "orphan-branch") {
					throw new Error(`Branch ${match.branch} already exists without a feat-flow run; remove or pick a different target.`);
				}
				throw new Error(`Worktree path ${match.path} already exists without a feat-flow run.`);
			}
			break;
		}
		slug = candidateSlug;
		targetWorktree = join(worktreeRoot, slug);

		const remote = effectiveRemote(proj);
		const startRef = effectiveStartRef(proj);
		const pack = await rt.ensurePack(location.commonDir);
		if (!pack) {
			throw new Error("Failed to materialize private MethodPack into commonDir; check disk permissions and retry.");
		}
		const cwdReal = (() => { try { return realpathSync(rt.host.cwd()); } catch { return rt.host.cwd(); } })();
		const rawRel = relative(location.repo, cwdReal).replace(/\\/g, "/");
		const workSubdir = rawRel && !rawRel.startsWith("..") && rawRel !== "." ? rawRel : null;
		let pinnedGithubIdentity: GithubIdentity | null = null;
		const remoteTarget = await inspectGitRemoteTarget(location.repo, remote);
		if (remoteTarget.kind === "remote") {
			if (!proj.github?.account) {
				throw new Error(`Project config is missing github.account for ${remoteTarget.repository}; run /feat-flow-start config project.`);
			}
			const configuredHost = proj.github?.host ? await resolveGhHost(proj.github.host) : remoteTarget.host;
			if (configuredHost !== remoteTarget.host) {
				throw new Error(`Configured GitHub host '${configuredHost}' does not match remote '${remote}' host '${remoteTarget.host}'.`);
			}
			if (proj.github.repository.toLowerCase() !== remoteTarget.repository.toLowerCase()) {
				throw new Error(`Configured repository '${proj.github.repository}' does not match remote '${remote}' (${remoteTarget.repository}).`);
			}
			pinnedGithubIdentity = { host: remoteTarget.host, login: proj.github.account };
			await verifyGithubIdentity(pinnedGithubIdentity, remoteTarget.repository, "write");
		} else if (proj.github?.account) {
			const configuredHost = await resolveGhHost(proj.github.host);
			pinnedGithubIdentity = { host: configuredHost, login: proj.github.account };
			await verifyGithubIdentity(pinnedGithubIdentity, proj.github.repository, "write");
		}
		let repo: PreparedWorktree | undefined;
		try {
			repo = await prepare({
				repo: location.repo, remote, startRef,
				prBase: proj.git.prBase, runId: slug, branch: `feat/${slug}`, worktree: targetWorktree,
				githubIdentity: pinnedGithubIdentity,
				githubRepository: proj.github?.repository ?? null,
				githubHost: proj.github?.host ?? null,
			});
			// P0-1 & P0-2: provision state.json & locator BEFORE launching cmux/omp (and with owner: null in non-cmux too!).
			await provisionRun({
				repo,
				runId: slug,
				buildId: rt.host.buildId,
				methodDigest: pack.methodDigest,
				project: projResolved,
				workspace: null,
				workSubdir,
				issue: boundIssue,
				initialTask,
				githubIdentity: pinnedGithubIdentity,
				skipLock: true,
			});
			return { kind: "provisioned", repo, slug };
		} catch (error) {
			if (repo && rt.host.workspace.kind !== "orca") {
				await cleanupFailedProvision(location.repo, slug, repo.worktree, location.commonDir);
			}
			throw error;
		}
	}, { retries: 50, retryDelayMs: 10 });

	if (rt.host.workspace.kind === "orca") {
		const target = launchResult.kind === "existing"
			? { ...launchResult.run, repoIdentity: location.repoIdentity, commonDir: location.commonDir }
			: { ...launchResult.repo, workSubdir: readRunState(join(location.commonDir, "omp-feat-flow", "runs", launchResult.slug, "state.json"))?.workSubdir ?? null };
		const lock = join(location.commonDir, "omp-feat-flow", `launch-${target.runId}.lock`);
		await withFileLock(lock, () => launchOrcaRun(rt, target), { retries: 30, retryDelayMs: 10 });
		return;
	}
	const cmuxOn = rt.host.workspace.enabled && (rt.host.workspace.kind ?? "cmux") === "cmux";
	const runCmd = cmuxOn ? rt.host.workspace.run ?? defaultRun : async () => ({ code: 127, stdout: "", stderr: "cmux disabled" });
	const activeSlug = launchResult.kind === "existing" ? launchResult.run.runId : launchResult.slug;
	const launchLockPath = join(location.commonDir, "omp-feat-flow", `launch-${activeSlug}.lock`);

	if (launchResult.kind === "existing") {
		const foundRun = launchResult.run;
		const launchCwd = foundRun.workSubdir && existsSync(join(foundRun.worktree, foundRun.workSubdir))
			? join(foundRun.worktree, foundRun.workSubdir)
			: foundRun.worktree;
		const resumed = await withFileLock(launchLockPath, async () => {
			if (!cmuxOn) return false;
			const ws = await findWorkspace({
				runId: foundRun.runId,
				repoIdentity: location.repoIdentity,
				worktree: foundRun.worktree,
				knownWorkspaceId: foundRun.workspaceId,
			}, runCmd);
			if (ws && (await selectWorkspace(ws.workspaceId, runCmd))) {
				rt.host.notify(`需求 ${foundRun.runId} (${foundRun.issue ?? "未绑单"} · ${foundRun.phase}) 已存在于 ${foundRun.worktree}，已为你切换到对应 cmux 工作区。`);
				return true;
			}
			const launchNonce = randomUUID().slice(0, 8);
			const recreated = await ensureWorkspace({
				runId: foundRun.runId,
				repoIdentity: location.repoIdentity,
				worktree: launchCwd,
				startCommand: "omp",
				...(foundRun.initialTask ? { displayTitle: foundRun.initialTask } : {}),
				launchNonce,
				currentWorkspaceId: process.env.CMUX_WORKSPACE_ID ?? null,
				currentSurfaceId: process.env.CMUX_SURFACE_ID ?? null,
			}, runCmd);
			if (recreated.handoff === "switched") {
				await recordProvisionedWorkspace(location.commonDir, foundRun.runId, {
					workspaceId: recreated.workspaceId,
					ownedByRun: recreated.ownedByRun,
					launchNonce,
					verified: recreated.verified,
					continuation: recreated.continuation,
					handoff: recreated.handoff,
				});
				if (recreated.replacedSurfaceId) {
					scheduleSurfaceClose(recreated.replacedSurfaceId, runCmd, Boolean(rt.host.workspace.run));
				}
				rt.host.notify(recreated.adoptedCurrent
					? `已将当前工作区移入 Feature 分组并切入 ${foundRun.runId} worktree (${launchCwd})。`
					: `需求 ${foundRun.runId} 已存在于 ${launchCwd}（原工作区已关闭），已在 Feature 分组新建工作区并切换过去。`);
				return true;
			}
			return false;
		}, { retries: 30, retryDelayMs: 10 });
		if (resumed) return;

		rt.host.notify(`需求 ${foundRun.runId} 已存在于 ${launchCwd}。\n继续执行请运行: ${continuationCommand(launchCwd, foundRun.runId)}`);
		return;
	}

	const { repo } = launchResult;
	const launchCwdReal = (() => { try { return realpathSync(rt.host.cwd()); } catch { return rt.host.cwd(); } })();
	const rawSub = relative(location.repo, launchCwdReal).replace(/\\/g, "/");
	const launchDir = rawSub && !rawSub.startsWith("..") && rawSub !== "." && existsSync(join(repo.worktree, rawSub))
		? join(repo.worktree, rawSub)
		: repo.worktree;
	const wsReceipt = await withFileLock(launchLockPath, async () => {
		const launchNonce = randomUUID().slice(0, 8);
		const receipt = await ensureWorkspace({
			runId: activeSlug,
			repoIdentity: repo.repoIdentity,
			worktree: launchDir,
			startCommand: initialTask ? `omp ${shellQuote("请查看 feat-flow 恢复摘要并开始对齐当前需求。")}` : "omp",
			...(initialTask ? { displayTitle: initialTask } : {}),
			launchNonce,
			currentWorkspaceId: process.env.CMUX_WORKSPACE_ID ?? null,
			currentSurfaceId: process.env.CMUX_SURFACE_ID ?? null,
		}, runCmd);
		const wsState = {
			workspaceId: receipt.workspaceId,
			ownedByRun: receipt.ownedByRun,
			launchNonce,
			verified: receipt.verified,
			continuation: receipt.continuation,
			handoff: receipt.handoff,
		};
		await recordProvisionedWorkspace(location.commonDir, activeSlug, wsState).catch(async error => {
			if (receipt.workspaceId && receipt.ownedByRun && !receipt.adoptedCurrent) {
				await closeWorkspace(receipt.workspaceId, runCmd).catch(() => {});
			} else if (receipt.adoptedCurrent && receipt.surfaceId) {
				await runCmd("cmux", ["close-surface", "--surface", receipt.surfaceId, "--force"]).catch(() => {});
			}
			throw error;
		});
		return receipt;
	}, { retries: 30, retryDelayMs: 10 });

	if (wsReceipt.handoff === "switched") {
		if (wsReceipt.replacedSurfaceId) {
			scheduleSurfaceClose(wsReceipt.replacedSurfaceId, runCmd, Boolean(rt.host.workspace.run));
		}
		rt.host.notify(wsReceipt.adoptedCurrent
			? `已将当前工作区移入 Feature 分组并切入 ${activeSlug} worktree (${repo.worktree})。`
			: `已为 ${activeSlug} 建立 worktree (${repo.worktree}) 并切入 Feature 分组工作区 ${wsReceipt.workspaceId}。`);
	} else {
		// Non-cmux launcher never claims RunOwner in the main checkout; user enters the provisioned worktree to start working.
		rt.host.notify(`run ${activeSlug} provisioned at ${repo.worktree}; continue with: ${wsReceipt.continuation}`);
	}
}
