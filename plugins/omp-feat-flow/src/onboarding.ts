import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import {
	detectProjectDrift,
	detectUserDrift,
	effectiveRemote,
	mainCheckoutRoot,
	projectConfigPath,
	readProject,
	readUserConfig,
	saveProject,
	saveUserConfig,
	userConfigPath,
	type LinearPromptField,
	type OnboardingStep,
	type ProjectConfigV2,
	type ResolvedProject,
	type RoleEffort,
	type RoleModelSpec,
	type UserConfigV1,
} from "./config";
import {
	formatNoWritableGithubAccountError,
	inspectGitRemoteTarget,
	listGithubAccounts,
	orderPreferredGithubAccounts,
	probeWritableGithubAccounts,
	resolveGhHost,
	runGitCommand,
	verifyGithubIdentity,
	type GithubAccount,
	type RemoteTargetSummary,
	type WritableGithubProbeResult,
} from "./github-auth";
import { linearClient, resolveLinearKey, type LinearTeamSummary } from "./linear";
import { workspaceHostKind, type WorkspaceHostKind } from "./workspace";

export interface AvailableModelChoice {
	spec: string; // provider/id
	label: string;
}

export interface OnboardingUI {
	hasUI: boolean;
	notify(text: string, type?: "info" | "warning" | "error"): void;
	confirm(title: string, message: string): Promise<boolean>;
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string, options?: { secret?: boolean }): Promise<string | undefined>;
	formDialog?: ((html: string) => Promise<Record<string, unknown> | undefined>) | undefined;
}

const EFFORT_OPTIONS: RoleEffort[] = ["low", "medium", "high", "xhigh", "minimal", "off"];
const ALL_PROMPT_FIELDS: LinearPromptField[] = ["project", "milestone", "release", "labels", "priority", "cycle"];

function escapeHtml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function isTruthyFormValue(value: unknown): boolean {
	if (value === true || value === "true" || value === "on" || value === "1") return true;
	if (Array.isArray(value)) return value.some(isTruthyFormValue);
	return false;
}

type SelectChoice = string | { value: string; label: string };

function selectOptionsHtml(values: readonly SelectChoice[], selectedValue: string): string {
	return values
		.map(entry => {
			const val = typeof entry === "string" ? entry : entry.value;
			const label = typeof entry === "string" ? entry : entry.label;
			return `<option value="${escapeHtml(val)}"${val === selectedValue ? " selected" : ""}>${escapeHtml(label)}</option>`;
		})
		.join("");
}

const EFFORT_CHOICES: SelectChoice[] = [
	{ value: "low", label: "low — 快速响应" },
	{ value: "medium", label: "medium — 均衡（日常推荐）" },
	{ value: "high", label: "high — 深度思考（设计/审查推荐）" },
	{ value: "xhigh", label: "xhigh — 极深推理（耗时更长）" },
	{ value: "minimal", label: "minimal — 极简" },
	{ value: "off", label: "off — 关闭深度推理" },
];
async function pickModelAndEffort(
	ui: OnboardingUI,
	roleTitle: string,
	models: AvailableModelChoice[],
	defaultModel: string,
	defaultEffort: RoleEffort,
): Promise<RoleModelSpec> {
	const labels = models.map(m => m.spec);
	const ordered = [defaultModel, ...labels.filter(l => l !== defaultModel)];
	const pickedModel = await ui.select(`Select model for ${roleTitle}`, ordered);
	if (!pickedModel) throw new Error(`Cancelled onboarding while configuring ${roleTitle}.`);
	const effortOrder = [defaultEffort, ...EFFORT_OPTIONS.filter(e => e !== defaultEffort)];
	const pickedEffort = await ui.select(`Select thinking effort for ${roleTitle} (${pickedModel})`, effortOrder);
	if (!pickedEffort) throw new Error(`Cancelled onboarding while configuring ${roleTitle} effort.`);
	return { model: pickedModel, effort: pickedEffort as RoleEffort };
}

async function checkGhCli(): Promise<{ ok: boolean; user?: string }> {
	try {
		const accounts = await listGithubAccounts("github.com");
		if (accounts.length === 0) return { ok: false };
		const preferred = accounts.find(a => a.active)?.login ?? accounts[0]!.login;
		return { ok: true, user: preferred };
	} catch {
		return { ok: false };
	}
}

interface OptionalLinearContext {
	key: string | null;
	credSource: "env" | "keychain" | "none";
	viewerId?: string;
	teams: LinearTeamSummary[];
}

/** Silent best-effort Linear check: never prompts or blocks onboarding when no Personal API Key is configured. */
async function detectOptionalLinear(): Promise<OptionalLinearContext> {
	const key = await resolveLinearKey();
	if (!key) return { key: null, credSource: "none", teams: [] };
	const credSource: "env" | "keychain" = process.env.LINEAR_API_KEY?.trim() ? "env" : "keychain";
	if (process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE === "1") {
		return { key, credSource, teams: [] };
	}
	try {
		const info = await linearClient(key).fetchTeams?.();
		return {
			key,
			credSource,
			...(info?.viewerId ? { viewerId: info.viewerId } : {}),
			teams: info?.teams ?? [],
		};
	} catch {
		return { key, credSource, teams: [] };
	}
}

function pickTeamMeta(
	teams: LinearTeamSummary[],
	preferredId?: string,
	selectedLabel?: string,
): { defaultTeamId?: string; defaultTeamKey?: string } {
	if (teams.length === 0) return {};
	if (teams.length === 1) {
		return { defaultTeamId: teams[0]!.id, defaultTeamKey: teams[0]!.key };
	}
	const matched = selectedLabel
		? teams.find(t => selectedLabel.startsWith(`${t.key} `))
		: teams.find(t => t.id === preferredId);
	const chosen = matched ?? teams[0]!;
	return { defaultTeamId: chosen.id, defaultTeamKey: chosen.key };
}

export async function ensureUserOnboarding(input: {
	ui: OnboardingUI;
	availableModels: AvailableModelChoice[];
	hasProviderKey(spec: string): Promise<boolean>;
	resolveModel(spec: string): boolean;
	forceReconfigure?: boolean | undefined;
	configPath?: string | undefined;
	hasLinearMcp?: boolean | undefined;
	checkLinearCredential?: boolean | undefined;
}): Promise<UserConfigV1> {
	const { ui, availableModels } = input;
	const existing = readUserConfig(input.configPath);

	if (existing && existing.onboarding.status === "completed" && !input.forceReconfigure) {
		const checkLinear = input.checkLinearCredential ?? true;
		const drift = await detectUserDrift(existing, {
			resolveModel: input.resolveModel,
			hasProviderKey: input.hasProviderKey,
			hasLinearKey: checkLinear ? async () => Boolean(await resolveLinearKey()) : async () => true,
		});
		if (!drift.drifted) return existing;
		if (!ui.hasUI) {
			throw new Error(
				`feat-flow user config drifted (missing models: ${drift.missingModels.join(", ") || "none"}; `
				+ `unauthenticated: ${drift.unauthenticatedModels.join(", ") || "none"}; linearMissing: ${drift.linearMissing}). `
				+ `Update ${userConfigPath(input.configPath)} interactively or fix credentials.`,
			);
		}
		ui.notify(
			`检测到 feat-flow 环境配置变化（缺失模型: ${drift.missingModels.join(", ") || "无"}；未认证: ${drift.unauthenticatedModels.join(", ") || "无"}；Linear凭据缺失: ${drift.linearMissing}），开始修复。`,
			"warning",
		);
		const repaired: UserConfigV1 = {
			...existing,
			roles: { ...existing.roles },
			integrations: { ...existing.integrations, linear: { ...existing.integrations.linear } },
		};
		for (const broken of [...drift.missingModels, ...drift.unauthenticatedModels]) {
			const role = broken.split(":")[0] as "author" | "scout" | "coldReader" | "reviewer";
			const fallback = availableModels[0]?.spec;
			if (!fallback) throw new Error("No authenticated models available in omp; run /login or configure a provider first.");
			if (role === "author") {
				const follow = await ui.confirm("Repair author model?", "Author model is unavailable. Follow active /model session instead?");
				repaired.roles.author = follow ? null : await pickModelAndEffort(ui, "author", availableModels, fallback, "high");
			} else {
				repaired.roles[role] = await pickModelAndEffort(ui, role, availableModels, fallback, role === "reviewer" ? "high" : "medium");
			}
		}
		if (drift.linearMissing) {
			repaired.integrations.linear.enabled = false;
			repaired.integrations.linear.credentialSource = "none";
			ui.notify(
				input.hasLinearMcp
					? "已检测到对话中的 Linear MCP，移除缺失的独立 Linear API Key 依赖。"
					: "未检测到 Linear API Key，已切为仅 GitHub PR 模式。",
				"info",
			);
		}
		return saveUserConfig(repaired, input.configPath);
	}

	if (!ui.hasUI) {
		throw new Error(
			`feat-flow user onboarding has not completed. Create ${userConfigPath(input.configPath)} or run /feat-flow-start in an interactive terminal.`,
		);
	}
	if (availableModels.length === 0) {
		throw new Error("No authenticated omp models found. Run /login or configure a provider before onboarding feat-flow.");
	}

	const modelSpecs = availableModels.map(m => m.spec);
	const fastGuess = availableModels.find(m => /flash|mini|haiku|smol|deepseek/i.test(m.spec))?.spec ?? modelSpecs[0]!;
	const strongGuess = availableModels.find(m => /glm|kimi|sonnet|opus|sol|pro/i.test(m.spec))?.spec ?? modelSpecs[0]!;

	// Native one-shot formDialog path when supported by the host TUI.
	if (ui.formDialog && (input.forceReconfigure || !existing || existing.onboarding.completedSteps.length === 0)) {
		const existingLinearEnabled = Boolean(existing?.integrations.linear.enabled);
		let optLinear: OptionalLinearContext | null = existingLinearEnabled ? await detectOptionalLinear() : null;
		const gh = await checkGhCli();
		const authorChoices: SelectChoice[] = [
			{ value: "follow-session", label: "跟随当前对话模型（推荐，直接用主窗口 /model）" },
			...modelSpecs,
		];
		const defaultAuthor = existing?.roles.author?.model ?? "follow-session";
		const preferredTeam = optLinear
			? (optLinear.teams.find(t => t.id === existing?.integrations.linear.defaultTeamId) ?? optLinear.teams[0])
			: undefined;
		const teamLabels = optLinear ? optLinear.teams.map(t => `${t.key} — ${t.name}`) : [];
		const defaultTeamLabel = preferredTeam ? `${preferredTeam.key} — ${preferredTeam.name}` : "";
		const linearStatusText = optLinear?.key
			? `Linear API 已就绪${optLinear.teams.length > 0 ? ` (${optLinear.teams.length} 个团队)` : ""}`
			: input.hasLinearMcp
				? "Linear MCP 已连接"
				: "未连接 Linear（默认仅使用 GitHub PR）";

		const html = [
			"<form>",
			"<p><strong>首次本机配置 omp-feat-flow</strong>（配置仅保存在本机，可随时通过 <code>/feat-flow-start config</code> 修改）</p>",
			`<p>环境就绪：${linearStatusText} · <code>gh</code> ${gh.ok ? `已登录 (${escapeHtml(gh.user ?? "ok")})` : "未登录"}</p>`,
			"<fieldset><legend>Linear 协作集成（可选）</legend>",
			"<p>默认仅使用 GitHub PR；只有当你希望通过 Linear API 关联/建单时才勾选（勾选后才会读取本机 <code>LINEAR_API_KEY</code> 或 Keychain）。</p>",
			`<label><input type="checkbox" name="linearEnabled" value="true"${existingLinearEnabled ? " checked" : ""}> 启用本机 Linear API 集成</label>`,
			...(optLinear && optLinear.teams.length > 1
				? [
					`<label>常用团队（新仓库接入时默认预选） <select name="linearTeam">${selectOptionsHtml(teamLabels, defaultTeamLabel)}</select></label>`,
				]
				: []),
			"</fieldset>",
			"<fieldset><legend>主力开发模型</legend>",
			"<p>负责拆解需求、写代码和跑测试；选「跟随当前对话模型」即可随主窗口 <code>/model</code> 自由切换。</p>",
			`<label>主力开发模型 <select name="authorModel">${selectOptionsHtml(authorChoices, defaultAuthor)}</select></label>`,
			`<label>主力模型思考深度（仅指定固定模型时生效） <select name="authorEffort">${selectOptionsHtml(EFFORT_CHOICES, existing?.roles.author?.effort ?? "high")}</select></label>`,
			"</fieldset>",
			"<fieldset><legend>后台分工辅助模型（按推荐默认值即可）</legend>",
			"<p><strong>1. 代码库摸底模型</strong> — 改代码前快速翻目录、查调用链和依赖文件（只读不改）。建议选<strong>速度快、成本低</strong>的模型，深度 <code>medium</code>。</p>",
			`<label>代码库摸底模型 <select name="scoutModel">${selectOptionsHtml(modelSpecs, existing?.roles.scout.model ?? fastGuess)}</select></label>`,
			`<label>摸底思考深度 <select name="scoutEffort">${selectOptionsHtml(EFFORT_CHOICES, existing?.roles.scout.effort ?? "medium")}</select></label>`,
			"<p><strong>2. 方案查漏模型</strong> — 中大型需求交给你审批前，换一个干净窗口通读一遍技术方案，专门抓漏掉的边界条件和矛盾点（小改动会自动跳过）。建议选<strong>高性价比模型</strong>，深度 <code>medium</code>。</p>",
			`<label>方案查漏模型 <select name="coldReaderModel">${selectOptionsHtml(modelSpecs, existing?.roles.coldReader.model ?? fastGuess)}</select></label>`,
			`<label>查漏思考深度 <select name="coldReaderEffort">${selectOptionsHtml(EFFORT_CHOICES, existing?.roles.coldReader.effort ?? "medium")}</select></label>`,
			"<p><strong>3. 独立代码审查（CR）模型</strong> — 代码写完、提交 PR 前独立做一轮 Code Review，同时兼任安全与性能风险检查。建议选<strong>推理能力强</strong>的模型，深度 <code>high</code>。</p>",
			`<label>代码审查（CR）模型 <select name="reviewerModel">${selectOptionsHtml(modelSpecs, existing?.roles.reviewer.model ?? strongGuess)}</select></label>`,
			`<label>审查思考深度 <select name="reviewerEffort">${selectOptionsHtml(EFFORT_CHOICES, existing?.roles.reviewer.effort ?? "high")}</select></label>`,
			"</fieldset>",
			"</form>",
		].join("");

		const submitted = await ui.formDialog(html);
		if (!submitted) throw new Error("Cancelled feat-flow onboarding.");

		const authorChoice = String(submitted.authorModel ?? "follow-session");
		const authorSpec: RoleModelSpec | null = authorChoice === "follow-session"
			? null
			: { model: authorChoice, effort: (String(submitted.authorEffort ?? "high") as RoleEffort) };
		const scout: RoleModelSpec = {
			model: String(submitted.scoutModel ?? fastGuess),
			effort: String(submitted.scoutEffort ?? "medium") as RoleEffort,
		};
		const coldReader: RoleModelSpec = {
			model: String(submitted.coldReaderModel ?? fastGuess),
			effort: String(submitted.coldReaderEffort ?? "medium") as RoleEffort,
		};
		const reviewer: RoleModelSpec = {
			model: String(submitted.reviewerModel ?? strongGuess),
			effort: String(submitted.reviewerEffort ?? "high") as RoleEffort,
		};
		const wantsLinear = isTruthyFormValue(submitted.linearEnabled);
		let resolvedLinear: OptionalLinearContext = { key: null, credSource: "none", teams: [] };
		let selectedTeamLabel = typeof submitted.linearTeam === "string" ? submitted.linearTeam : undefined;
		if (wantsLinear) {
			resolvedLinear = optLinear ?? (await detectOptionalLinear());
			if (!resolvedLinear.key) {
				ui.notify(
					input.hasLinearMcp
						? "已勾选 Linear 集成，但未检测到独立 Linear API Key；将保持仅 GitHub PR / Linear MCP 模式。"
						: "已勾选 Linear 集成，但未检测到 LINEAR_API_KEY 或 Keychain 凭据；保持仅 GitHub PR 模式。",
					"warning",
				);
			} else if (resolvedLinear.teams.length > 1 && !selectedTeamLabel && ui.hasUI) {
				selectedTeamLabel = await ui.select(
					"选择常用默认 Linear 团队（新仓库接入时将默认预选）",
					resolvedLinear.teams.map(t => `${t.key} — ${t.name}`),
				);
			}
		}
		const teamInfo = pickTeamMeta(
			resolvedLinear.teams,
			existing?.integrations.linear.defaultTeamId,
			selectedTeamLabel,
		);
		if (!gh.ok) ui.notify("未检测到已登录的 gh CLI（后续开 PR 前请运行 gh auth login）。", "warning");

		const completed: UserConfigV1 = {
			schemaVersion: 1,
			onboarding: {
				status: "completed",
				completedSteps: ["welcome", "linear", "models", "github"],
				completedAt: new Date().toISOString(),
			},
			roles: { author: authorSpec, scout, coldReader, reviewer },
			integrations: {
				linear: {
					enabled: Boolean(wantsLinear && resolvedLinear.key),
					credentialSource: wantsLinear ? resolvedLinear.credSource : "none",
					...(teamInfo.defaultTeamId ? { defaultTeamId: teamInfo.defaultTeamId } : {}),
					...(teamInfo.defaultTeamKey ? { defaultTeamKey: teamInfo.defaultTeamKey } : {}),
				},
				githubCliChecked: gh.ok,
			},
			...(existing?.methods ? { methods: existing.methods } : {}),
			observedEnv: {
				configuredProviders: [...new Set(availableModels.map(m => m.spec.split("/")[0] ?? ""))],
				...(gh.user ? { ghUser: gh.user } : {}),
				...(wantsLinear && resolvedLinear.viewerId ? { linearViewerId: resolvedLinear.viewerId } : {}),
				checkedAt: new Date().toISOString(),
			},
		};
		await saveUserConfig(completed, input.configPath);
		ui.notify("feat-flow 本机初始化完成！", "info");
		return completed;
	}
	// Sequential fallback (partial resume or hosts without formDialog).
	let draft: UserConfigV1 = existing ?? {
		schemaVersion: 1,
		onboarding: { status: "in_progress", completedSteps: [] },
		roles: {
			author: null,
			scout: { model: fastGuess, effort: "medium" },
			coldReader: { model: fastGuess, effort: "medium" },
			reviewer: { model: strongGuess, effort: "high" },
		},
		integrations: {
			linear: { enabled: false, credentialSource: "none" },
			githubCliChecked: false,
		},
	};

	const orderedFallbackSteps = ["welcome", "models", "linear", "github"] as const;
	const pending = input.forceReconfigure
		? orderedFallbackSteps
		: orderedFallbackSteps.filter(step => !draft.onboarding.completedSteps.includes(step));
	if (existing?.onboarding.status === "in_progress" && !input.forceReconfigure) {
		ui.notify(`检测到上次 feat-flow 初始化未完成，将从步骤 [${pending[0]}] 继续。`);
	}

	if (pending.includes("welcome")) {
		const go = await ui.confirm(
			"欢迎首次使用 omp-feat-flow",
			"这是首次运行的一次性本机配置，将依次完成：\n"
			+ "1. 选择主力写代码、翻代码摸底、方案查漏、独立 CR 模型\n"
			+ "2. 检查 GitHub CLI 登录状态\n\n配置仅保存在本机，可随时通过 /feat-flow-start config 修改。",
		);
		if (!go) throw new Error("Cancelled feat-flow onboarding.");
		draft = {
			...draft,
			onboarding: { status: "in_progress", completedSteps: [...new Set([...draft.onboarding.completedSteps, "welcome"])] as OnboardingStep[] },
		};
		await saveUserConfig(draft, input.configPath);
	}

	if (pending.includes("linear")) {
		const alreadyEnabled = draft.integrations.linear.enabled;
		const wantsLinear = alreadyEnabled
			? await ui.confirm("Linear 集成", "当前已启用 Linear API 集成，是否继续保持启用？（选「否」将切为仅 GitHub PR）")
			: await ui.confirm(
				"是否启用 Linear 集成？（可选，默认仅 GitHub PR）",
				"若团队使用 Linear 且本机已配置 LINEAR_API_KEY / Keychain 凭据，可选「是」开启；纯 GitHub 项目选「否」即可（不会读取 Keychain）。",
			);
		let optLinear: OptionalLinearContext = { key: null, credSource: "none", teams: [] };
		let selectedTeamLabel: string | undefined;
		if (wantsLinear) {
			optLinear = await detectOptionalLinear();
			if (!optLinear.key) {
				ui.notify("未检测到 LINEAR_API_KEY 或 Keychain 凭据，保持仅 GitHub PR 模式。", "info");
			} else if (optLinear.teams.length > 1) {
				const preferred = optLinear.teams.find(t => t.id === draft.integrations.linear.defaultTeamId);
				const ordered = preferred ? [preferred, ...optLinear.teams.filter(t => t.id !== preferred.id)] : optLinear.teams;
				selectedTeamLabel = await ui.select("选择常用默认 Linear 团队（新仓库接入时将默认预选）", ordered.map(t => `${t.key} — ${t.name}`));
				if (!selectedTeamLabel) throw new Error("Cancelled feat-flow onboarding.");
			}
		}
		const teamInfo = pickTeamMeta(optLinear.teams, draft.integrations.linear.defaultTeamId, selectedTeamLabel);
		draft = {
			...draft,
			integrations: {
				...draft.integrations,
				linear: {
					enabled: Boolean(wantsLinear && optLinear.key),
					credentialSource: wantsLinear ? optLinear.credSource : "none",
					...(teamInfo.defaultTeamId ? { defaultTeamId: teamInfo.defaultTeamId } : {}),
					...(teamInfo.defaultTeamKey ? { defaultTeamKey: teamInfo.defaultTeamKey } : {}),
				},
			},
			observedEnv: {
				configuredProviders: [...new Set(availableModels.map(m => m.spec.split("/")[0] ?? ""))],
				...(wantsLinear && optLinear.viewerId ? { linearViewerId: optLinear.viewerId } : {}),
				checkedAt: new Date().toISOString(),
			},
			onboarding: { status: "in_progress", completedSteps: [...new Set([...draft.onboarding.completedSteps, "linear"])] as OnboardingStep[] },
		};
		await saveUserConfig(draft, input.configPath);
	}

	if (pending.includes("models")) {
		const authorMode = await ui.select("主开发会话 (author) 模型策略", [
			"跟随当前 omp 会话 /model（推荐，不强抢临时切换）",
			"为 feat-flow 指定固定默认模型与 effort",
		]);
		if (!authorMode) throw new Error("Cancelled feat-flow onboarding.");
		const authorSpec = authorMode.startsWith("跟随")
			? null
			: await pickModelAndEffort(ui, "author", availableModels, modelSpecs[0]!, "high");
		const scout = await pickModelAndEffort(ui, "代码库摸底助手 (改前翻文件定位相关代码，建议选快而便宜的模型)", availableModels, fastGuess, "medium");
		const coldReader = await pickModelAndEffort(ui, "方案查漏助手 (审批前通读方案抓漏洞和遗漏，小改动会跳过)", availableModels, fastGuess, "medium");
		const reviewer = await pickModelAndEffort(ui, "独立代码审查 CR / reviewer (交 PR 前挑 Bug、安全与性能风险，建议选强模型)", availableModels, strongGuess, "high");
		draft = {
			...draft,
			roles: { author: authorSpec, scout, coldReader, reviewer },
			onboarding: { status: "in_progress", completedSteps: [...new Set([...draft.onboarding.completedSteps, "models"])] as OnboardingStep[] },
		};
		await saveUserConfig(draft, input.configPath);
	}

	if (pending.includes("github")) {
		const gh = await checkGhCli();
		if (!gh.ok) ui.notify("未检测到已登录的 gh CLI（后续开 PR 前请运行 gh auth login）。", "warning");
		draft = {
			...draft,
			integrations: {
				...draft.integrations,
				githubCliChecked: gh.ok,
			},
			observedEnv: {
				configuredProviders: draft.observedEnv?.configuredProviders ?? [],
				...(gh.user ? { ghUser: gh.user } : {}),
				...(draft.observedEnv?.linearViewerId ? { linearViewerId: draft.observedEnv.linearViewerId } : {}),
				checkedAt: new Date().toISOString(),
			},
			onboarding: {
				status: "completed",
				completedSteps: ["welcome", "linear", "models", "github"],
				completedAt: new Date().toISOString(),
			},
		};
		await saveUserConfig(draft, input.configPath);
		ui.notify("feat-flow 本机初始化完成！", "info");
	}

	return draft;
}

function parseHostFromRemoteUrl(url: string): string | undefined {
	const cleaned = url.trim();
	const ssh = /^(?:[^@]+@)?([A-Za-z0-9_.-]+):[^/]/.exec(cleaned);
	if (ssh?.[1]) return ssh[1];
	const https = /^[a-z+]+:\/\/(?:[^@]+@)?([A-Za-z0-9_.-]+)(?::\d+)?\//.exec(cleaned);
	return https?.[1];
}

function parseRepoFromRemoteUrl(url: string): string | null {
	const cleaned = url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
	const ssh = /:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(cleaned);
	if (ssh?.[1]) return ssh[1];
	const https = /\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(cleaned);
	return https?.[1] ?? null;
}

async function gitOut(cwd: string, args: string[]): Promise<string> {
	const res = await runGitCommand(cwd, args);
	if (res.code !== 0) {
		throw new Error(res.stderr.trim() || `git ${args[0] ?? ""} failed`);
	}
	return res.stdout.trim();
}

async function selectAndVerifyRepoAccount(input: {
	ui: OnboardingUI;
	host: string;
	repository: string;
	accounts: GithubAccount[];
	cwd?: string | undefined;
	preselected?: string | undefined;
	preferredAccount?: string | undefined;
	precomputedProbe?: WritableGithubProbeResult | undefined;
}): Promise<{ login: string; autoResolved: boolean }> {
	const { ui, host, repository, accounts } = input;
	if (accounts.length === 0) {
		throw new Error(`No registered gh accounts found for ${host}. Run gh auth login -h ${host} first.`);
	}
	const preselected = input.preselected?.trim();
	if (preselected) {
		const matched = accounts.find(a => a.login === preselected)
			?? accounts.find(a => a.login.toLowerCase() === preselected.toLowerCase());
		if (!matched) {
			throw new Error(`Selected GitHub account '${preselected}' is not registered for host '${host}'.`);
		}
		const alreadyVerified = input.precomputedProbe?.writable.find(
			a => a.login.toLowerCase() === matched.login.toLowerCase(),
		);
		if (!alreadyVerified) {
			await verifyGithubIdentity({ host, login: matched.login }, repository, "write");
		}
		return { login: alreadyVerified?.login ?? matched.login, autoResolved: false };
	}

	const probe = input.precomputedProbe ?? await probeWritableGithubAccounts(host, repository, accounts);
	if (probe.writable.length === 0) {
		throw new Error(formatNoWritableGithubAccountError(probe));
	}
	if (probe.writable.length === 1 && probe.indeterminate.length === 0) {
		return { login: probe.writable[0]!.login, autoResolved: true };
	}

	if (probe.indeterminate.length > 0) {
		const failedLogins = probe.indeterminate.map(f => f.login).join(", ");
		ui.notify(
			`部分 GitHub 账号写入权限探测失败（${failedLogins}），无法自动判定唯一可写账号；请显式确认已验证账号或取消重试。`,
			"warning",
		);
	}
	const gitUserName = input.cwd ? await gitOut(input.cwd, ["config", "user.name"]).catch(() => "") : "";
	const ordered = orderPreferredGithubAccounts(probe.writable, [input.preferredAccount, gitUserName]);
	const selectTitle = probe.indeterminate.length > 0
		? `选择仓库 ${repository} (${host}) 的 GitHub 执行账号（部分账号探测失败，请确认或取消重试）`
		: `选择仓库 ${repository} (${host}) 的 GitHub 执行账号（检测到多个可写账号）`;
	const picked = await ui.select(
		selectTitle,
		ordered.map(a => a.login),
	);
	if (!picked) throw new Error("Cancelled project onboarding.");
	const matched = ordered.find(a => a.login === picked)
		?? ordered.find(a => a.login.toLowerCase() === picked.toLowerCase());
	if (!matched) {
		throw new Error(`Selected GitHub account '${picked}' does not have verified write permission on '${repository}'.`);
	}
	return { login: matched.login, autoResolved: false };
}

export async function ensureProjectOnboarding(input: {
	cwd: string;
	commonDir: string;
	ui: OnboardingUI;
	userConfig: UserConfigV1;
	hasLinearMcp?: boolean | undefined;
	forceReconfigure?: boolean;
	workspaceHostKind?: WorkspaceHostKind | undefined;
}): Promise<ResolvedProject> {
	const { cwd, commonDir, ui, userConfig } = input;
	const isOrcaNative = (input.workspaceHostKind ?? workspaceHostKind()) === "orca";
	const existing = readProject(commonDir);

	const remotesRaw = await gitOut(cwd, ["remote"]).catch(() => "");
	const remotes = remotesRaw.split(/\r?\n/).filter(Boolean);
	const remote = existing ? effectiveRemote(existing.config) : (remotes.includes("origin") ? "origin" : (remotes[0] ?? "origin"));
	const remoteSummary: RemoteTargetSummary | null = remotes.includes(remote)
		? await inspectGitRemoteTarget(cwd, remote)
		: null;

	if (existing && !input.forceReconfigure) {
		// Use fast local refs on startup rather than network `git ls-remote` on every `/feat-flow-start`.
		const drift = await detectProjectDrift(cwd, existing.config, {
			hasRemoteBranch: async (r, branch) => {
				const remoteRef = await gitOut(cwd, ["show-ref", `refs/remotes/${r}/${branch}`]).catch(() => "");
				if (remoteRef.trim()) return true;
				const localRef = await gitOut(cwd, ["show-ref", `refs/heads/${branch}`]).catch(() => "");
				return Boolean(localRef.trim());
			},
			verifyLinear: async (teamId, reviewState) => {
				if (process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE === "1") return null;
				const key = await resolveLinearKey();
				if (!key) return null;
				const info = await linearClient(key).fetchTeams?.().catch(() => null);
				if (!info) return null;
				const team = info.teams.find(t => t.id === teamId);
				if (!team) return { teamExists: false, reviewStateExists: false };
				return { teamExists: true, reviewStateExists: team.states.some(s => s.name === reviewState) };
			},
		});
		const needsGithubAccount = remoteSummary?.kind === "remote" && !existing.config.github?.account;
		if (!drift.drifted && !needsGithubAccount) return existing;
		if (!ui.hasUI) {
			if (drift.drifted) {
				throw new Error(
					`Project config drifted (missingPrBase: ${drift.missingPrBase}, missingLinearTeam: ${drift.missingLinearTeam}, missingLinearReviewState: ${drift.missingLinearReviewState}). Reconfigure interactively.`,
				);
			}
			throw new Error(
				`Project config at ${projectConfigPath(commonDir)} is missing github.account for ${existing.config.github?.repository ?? (remoteSummary?.kind === "remote" ? remoteSummary.repository : "unknown")}. Run /feat-flow-start interactively to select and verify a GitHub account.`,
			);
		}
		if (!drift.drifted && needsGithubAccount && remoteSummary?.kind === "remote") {
			const targetRepo = existing.config.github?.repository ?? remoteSummary.repository;
			if (targetRepo.toLowerCase() !== remoteSummary.repository.toLowerCase()) {
				throw new Error(
					`Configured repository '${targetRepo}' does not match remote '${remote}' (${remoteSummary.repository}).`,
				);
			}
			const targetHost = existing.config.github?.host
				? await resolveGhHost(existing.config.github.host)
				: remoteSummary.host;
			if (targetHost !== remoteSummary.host) {
				throw new Error(
					`Configured host '${targetHost}' does not match remote '${remote}' host '${remoteSummary.host}'.`,
				);
			}
			const probe = await probeWritableGithubAccounts(remoteSummary.host, targetRepo);
			if (probe.writable.length === 0) {
				throw new Error(formatNoWritableGithubAccountError(probe));
			}
			const chosen = await selectAndVerifyRepoAccount({
				ui,
				host: remoteSummary.host,
				repository: targetRepo,
				accounts: probe.accounts,
				cwd,
				precomputedProbe: probe,
			});
			const updatedConfig: ProjectConfigV2 = {
				...existing.config,
				github: {
					...(existing.config.github ?? { repository: targetRepo }),
					account: chosen.login,
				},
			};
			const saved = await saveProject(commonDir, updatedConfig, existing.revision);
			ui.notify(
				chosen.autoResolved
					? `已自动绑定仓库唯一可写 GitHub 账号：${chosen.login} @ ${remoteSummary.host} -> ${targetRepo}`
					: `仓库 GitHub 执行账号已保存：${chosen.login} @ ${remoteSummary.host} -> ${targetRepo}`,
			);
			return saved;
		}
		ui.notify("检测到当前仓库 feat-flow 配置发生漂移，正在打开修复引导。", "warning");
	}

	if (!ui.hasUI) {
		throw new Error(
			`This repository has no feat-flow project.json at ${join(commonDir, "omp-feat-flow", "project.json")}. Run /feat-flow-start interactively to configure it.`,
		);
	}

	const mainRoot = await mainCheckoutRoot(cwd);
	const remoteUrl = await gitOut(cwd, ["remote", "get-url", remote]).catch(() => "");
	const canonicalRemoteHost = remoteSummary?.kind === "remote" ? remoteSummary.host : undefined;
	const inferredHost = canonicalRemoteHost ?? existing?.config.github?.host ?? parseHostFromRemoteUrl(remoteUrl);
	const inferredRepo = remoteSummary?.kind === "remote"
		? remoteSummary.repository
		: (existing?.config.github?.repository ?? parseRepoFromRemoteUrl(remoteUrl));
	const remoteProbe = remoteSummary?.kind === "remote"
		? await probeWritableGithubAccounts(remoteSummary.host, remoteSummary.repository)
		: null;
	if (remoteProbe && remoteProbe.writable.length === 0) {
		throw new Error(formatNoWritableGithubAccountError(remoteProbe));
	}
	const gitUserName = remoteProbe ? await gitOut(cwd, ["config", "user.name"]).catch(() => "") : "";
	const orderedWritableAccounts = remoteProbe
		? orderPreferredGithubAccounts(remoteProbe.writable, [existing?.config.github?.account, gitUserName])
		: [];
	const remoteBranchesRaw = await gitOut(cwd, ["for-each-ref", "--format=%(refname:short)", `refs/remotes/${remote}/`]).catch(() => "");
	const localBranchesRaw = await gitOut(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).catch(() => "");
	const candidates = [
		...new Set([
			...remoteBranchesRaw.split(/\r?\n/).map(r => r.replace(`${remote}/`, "").trim()),
			...localBranchesRaw.split(/\r?\n/).map(r => r.trim()),
		]),
	].filter(r => r && r !== "HEAD");
	const priority = ["staging", "develop", "main", "master"];
	const sortedBranches = [
		...priority.filter(b => candidates.includes(b)),
		...candidates.filter(b => !priority.includes(b)),
	];
	const defaultPrBase = existing?.config.git.prBase ?? sortedBranches[0] ?? "main";
	const defaultWorktreeRoot = existing?.config.git.worktreeRoot ?? `../${basename(mainRoot)}-worktrees`;

	const detectedDocs = ["apps/desktop/GLOSSARY.md", "GLOSSARY.md", "GLOSSARY-MAP.md", "CODING_STANDARDS.md", "docs/adr", "docs/agents", ".claude/rules"]
		.filter(rel => existsSync(join(mainRoot, rel)));

	let teams: LinearTeamSummary[] = [];
	const linearKey = userConfig.integrations.linear.enabled ? await resolveLinearKey() : null;
	if (linearKey) {
		try {
			teams = (await linearClient(linearKey).fetchTeams?.())?.teams ?? [];
		} catch {
			teams = [];
		}
	}

	const existingHasActiveLinear = Boolean(
		existing && (
			existing.config.linear === undefined
			|| (existing.config.linear !== null && existing.config.linear.mode !== "disabled")
		),
	);
	if (teams.length === 0 && existingHasActiveLinear) {
		ui.notify("未获取到 Linear 团队列表（可能离线或凭据不可用），已默认保留原 Linear 配置；如需停用请在下方显式选择 disabled。", "warning");
	} else if (userConfig.integrations.linear.enabled && teams.length === 0 && !input.hasLinearMcp) {
		ui.notify("未获取到 Linear 团队列表，本仓库将默认以 GitHub PR 模式保存。", "info");
	}

	const preferredTeam = teams.find(t => t.id === (existing?.config.linear?.teamId ?? userConfig.integrations.linear.defaultTeamId)) ?? teams[0];
	const defaultReviewState = existing?.config.linear?.reviewState
		?? preferredTeam?.states.find(s => /in\s*qa|in\s*review|review/i.test(s.name))?.name
		?? preferredTeam?.states[0]?.name
		?? "In Review";
	const defaultFields = new Set<LinearPromptField>(existing?.config.linear?.promptFields ?? ["project", "labels", "priority"]);

	let prBase = defaultPrBase;
	let worktreeRoot = defaultWorktreeRoot;
	let repository = inferredRepo ?? "";
	let selectedAccount = remoteSummary?.kind === "remote" ? undefined : existing?.config.github?.account;
	let linearBlock: ProjectConfigV2["linear"] = null;

	if (ui.formDialog) {
		const branchList = sortedBranches.length > 0 ? sortedBranches : [defaultPrBase];
		const stateNames = preferredTeam ? preferredTeam.states.map(s => s.name) : [defaultReviewState];
		const orderedStates = [defaultReviewState, ...stateNames.filter(s => s !== defaultReviewState)];
		const existingMode = existing
			? (existing.config.linear === null ? "disabled" : (existing.config.linear?.mode ?? "required"))
			: "disabled";
		const modeOptions: SelectChoice[] = teams.length > 0
			? [
				{ value: "disabled", label: "不关联（仅提交 GitHub PR，新项目默认）" },
				{ value: "optional", label: "可选关联（允许跳过建单直接开发）" },
				{ value: "required", label: "强制关联（先绑定或新建 Linear 单再写代码）" },
			]
			: existingHasActiveLinear
				? [
					{ value: existingMode, label: `${existingMode} — 保留现有 Linear 配置（当前团队列表不可达）` },
					{ value: "disabled", label: "disabled — 显式停用 Linear（切为纯 GitHub PR）" },
				]
				: [{ value: "disabled", label: "不关联（仅提交 GitHub PR）" }];
		const defaultMode = teams.length === 0 && !existingHasActiveLinear ? "disabled" : existingMode;
		const defaultRoutingMetadata = existing?.config.linear
			? (existing.config.linear.routingMetadata ?? true)
			: false;
		const teamLabels = teams.map(t => `${t.key} — ${t.name}`);
		const defaultTeamLabel = preferredTeam ? `${preferredTeam.key} — ${preferredTeam.name}` : "";

		const existingWritableAccount = existing?.config.github?.account
			? orderedWritableAccounts.find(a => a.login.toLowerCase() === existing.config.github!.account!.toLowerCase())
			: undefined;
		const hasIndeterminateRemoteProbes = Boolean(remoteProbe && remoteProbe.indeterminate.length > 0);
		if (hasIndeterminateRemoteProbes && remoteProbe) {
			const failedLogins = remoteProbe.indeterminate.map(f => f.login).join(", ");
			ui.notify(
				`部分 GitHub 账号写入权限探测失败（${failedLogins}），请显式确认 GitHub 执行账号或取消重试。`,
				"warning",
			);
		}
		const requiresExplicitAccountChoice = (orderedWritableAccounts.length > 1 || hasIndeterminateRemoteProbes) && !existingWritableAccount;
		const accountChoices: SelectChoice[] = remoteSummary?.kind === "remote"
			? (
				requiresExplicitAccountChoice
					? [
						{ value: "", label: hasIndeterminateRemoteProbes ? "-- 请选择 GitHub 账号（部分账号探测失败）--" : "-- 请选择 GitHub 账号 --" },
						...orderedWritableAccounts.map(a => `${a.login}`),
					]
					: orderedWritableAccounts.map(a => `${a.login}`)
			)
			: [];
		const defaultAccountChoice = remoteSummary?.kind === "remote"
			? (
				existingWritableAccount
					? existingWritableAccount.login
					: (!requiresExplicitAccountChoice && orderedWritableAccounts.length === 1)
						? orderedWritableAccounts[0]!.login
						: ""
			)
			: "";

		const html = [
			"<form>",
			`<p><strong>仓库接入配置</strong>（保存至 <code>${escapeHtml(join(commonDir, "omp-feat-flow", "project.json"))}</code>）</p>`,
			"<fieldset><legend>Git 与 GitHub 设置</legend>",
			`<label>PR 合入目标分支 <select name="prBase">${selectOptionsHtml(branchList, defaultPrBase)}</select></label>`,
			...(!isOrcaNative
				? [`<label>需求隔离工作区存放目录（每个需求在此新建独立目录，不污染当前分支） <input type="text" name="worktreeRoot" value="${escapeHtml(defaultWorktreeRoot)}" required></label>`]
				: []),
			`<label>GitHub 仓库（owner/repo） <input type="text" name="repository" value="${escapeHtml(repository)}" placeholder="owner/repo" required pattern="^[a-zA-Z0-9_.-]+\\/[a-zA-Z0-9_.-]+$"></label>`,
			...(remoteSummary?.kind === "remote"
				? [`<label>GitHub 执行账号 (${escapeHtml(remoteSummary.host)}) <select name="githubAccount">${selectOptionsHtml(accountChoices, defaultAccountChoice)}</select></label>`]
				: []),
			"</fieldset>",
			"<fieldset><legend>Linear 协作策略</legend>",
			`<label>Linear 关联方式 <select name="linearMode">${selectOptionsHtml(modeOptions, defaultMode)}</select></label>`,
			...(teams.length > 0
				? [
					`<label>所属 Linear 团队 <select name="linearTeam">${selectOptionsHtml(teamLabels, defaultTeamLabel)}</select></label>`,
					`<label>PR 创建后自动将 Linear 单改到哪个状态 <select name="reviewState">${selectOptionsHtml(orderedStates, defaultReviewState)}</select></label>`,
					`<label><input type="checkbox" name="routingMetadata" value="true"${defaultRoutingMetadata ? " checked" : ""}> 自动写入 Bug-Controller 路由元数据（在 Linear 描述末尾维护 Dev Branch / Feature PR / Integration PRs）</label>`,
				]
				: existingHasActiveLinear
					? ["<p>当前无法获取 Linear 团队列表，已保留现有 Linear 配置（仅在显式选择 disabled 时停用）。</p>"]
					: ["<p>当前无可用 Linear 团队，将只走 GitHub PR 流程。</p>"]),
			"</fieldset>",
			...(teams.length > 0
				? [
					"<fieldset><legend>在终端里新建 Linear 单时顺便收集哪些字段</legend>",
					...ALL_PROMPT_FIELDS.map(f =>
						`<label><input type="checkbox" name="promptFields" value="${f}"${defaultFields.has(f) ? " checked" : ""}> ${f}</label>`),
					"</fieldset>",
				]
				: []),
			"</form>",
		].join("");

		const submitted = await ui.formDialog(html);
		if (!submitted) throw new Error("Cancelled project onboarding.");
		prBase = String(submitted.prBase ?? defaultPrBase).trim();
		worktreeRoot = isOrcaNative
			? defaultWorktreeRoot
			: (String(submitted.worktreeRoot ?? defaultWorktreeRoot).trim() || defaultWorktreeRoot);
		repository = String(submitted.repository ?? "").trim();
		if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) {
			throw new Error(`Invalid GitHub repository "${repository}" — expected "owner/repo".`);
		}
		if (remoteSummary?.kind === "remote" && remoteProbe) {
			if (repository.toLowerCase() !== remoteSummary.repository.toLowerCase()) {
				throw new Error(`Configured repository '${repository}' does not match remote '${remote}' (${remoteSummary.repository}).`);
			}
			const rawAccount = typeof submitted.githubAccount === "string" ? submitted.githubAccount.trim() : "";
			if (!rawAccount && (orderedWritableAccounts.length > 1 || hasIndeterminateRemoteProbes)) {
				throw new Error(
					hasIndeterminateRemoteProbes
						? "An explicit GitHub account selection is required because one or more account probes failed."
						: "A GitHub account selection is required when multiple writable gh accounts are registered.",
				);
			}
			selectedAccount = (await selectAndVerifyRepoAccount({
				ui,
				host: remoteSummary.host,
				repository,
				accounts: remoteProbe.accounts,
				cwd,
				preselected: rawAccount || ((!hasIndeterminateRemoteProbes && orderedWritableAccounts.length === 1) ? orderedWritableAccounts[0]!.login : undefined),
				precomputedProbe: remoteProbe,
			})).login;
		}
		const chosenMode = String(submitted.linearMode ?? defaultMode) as "required" | "optional" | "disabled";
		if (chosenMode !== "disabled" && teams.length > 0) {
			const teamLabel = String(submitted.linearTeam ?? defaultTeamLabel);
			const chosenTeam = teams.find(t => teamLabel.startsWith(`${t.key} `)) ?? preferredTeam!;
			let reviewState = String(submitted.reviewState ?? defaultReviewState).trim() || defaultReviewState;
			if (chosenTeam.states.length > 0 && !chosenTeam.states.some(s => s.name === reviewState)) {
				const fallbackState = chosenTeam.states.find(s => /in\s*qa|in\s*review|review/i.test(s.name))?.name ?? chosenTeam.states[0]!.name;
				const stateChoice = await ui.select(
					`选择团队 ${chosenTeam.key} 的交付回写状态`,
					[fallbackState, ...chosenTeam.states.map(s => s.name).filter(s => s !== fallbackState)],
				);
				if (!stateChoice) throw new Error("Cancelled project onboarding.");
				reviewState = stateChoice;
			}
			const rawFields = Array.isArray(submitted.promptFields)
				? submitted.promptFields.map(String).filter((f): f is LinearPromptField => (ALL_PROMPT_FIELDS as string[]).includes(f))
				: typeof submitted.promptFields === "string" && (ALL_PROMPT_FIELDS as string[]).includes(submitted.promptFields)
					? [submitted.promptFields as LinearPromptField]
					: [];
			linearBlock = {
				mode: chosenMode,
				teamId: chosenTeam.id,
				teamKey: chosenTeam.key,
				reviewState,
				promptFields: rawFields,
				routingMetadata: isTruthyFormValue(submitted.routingMetadata),
			};
		} else if (chosenMode !== "disabled" && teams.length === 0 && existingHasActiveLinear) {
			linearBlock = existing!.config.linear;
		}
	} else {
		const pickedBase = await ui.select("选择目标 PR 分支 (git.prBase)", sortedBranches.length > 0 ? sortedBranches : [defaultPrBase]);
		if (!pickedBase) throw new Error("Cancelled project onboarding.");
		prBase = pickedBase;
		if (!repository || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) {
			const typedRepo = await ui.input("输入 GitHub 仓库 (owner/repo):", "owner/repo");
			if (!typedRepo?.trim() || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(typedRepo.trim())) {
				throw new Error("A valid GitHub repository (owner/repo) is required.");
			}
			repository = typedRepo.trim();
		}
		if (remoteSummary?.kind === "remote" && remoteProbe) {
			if (repository.toLowerCase() !== remoteSummary.repository.toLowerCase()) {
				throw new Error(`Configured repository '${repository}' does not match remote '${remote}' (${remoteSummary.repository}).`);
			}
			selectedAccount = (await selectAndVerifyRepoAccount({
				ui,
				host: remoteSummary.host,
				repository,
				accounts: remoteProbe.accounts,
				cwd,
				preferredAccount: existing?.config.github?.account,
				precomputedProbe: remoteProbe,
			})).login;
		}
		if (teams.length === 0 && existingHasActiveLinear) {
			const existingMode = existing?.config.linear?.mode ?? "required";
			const teamLabel = existing?.config.linear?.teamKey ? ` · ${existing.config.linear.teamKey}` : "";
			const unreachablePick = await ui.select("Linear 团队列表不可达，是否保留现有 Linear 配置？", [
				`保留现有配置 (${existingMode}${teamLabel})`,
				"disabled — 显式停用 Linear（切为纯 GitHub PR）",
			]);
			if (!unreachablePick) throw new Error("Cancelled project onboarding.");
			linearBlock = unreachablePick.startsWith("disabled") ? null : existing!.config.linear;
		} else if (teams.length > 0) {
			const existingMode = existing
				? (existing.config.linear === null ? "disabled" : (existing.config.linear?.mode ?? "required"))
				: "disabled";
			const modeChoices = existingMode === "disabled"
				? [
					"disabled — 纯 GitHub PR（不使用 Linear，默认）",
					"optional — 可选关联 Linear 单",
					"required — 强制关联 Linear 单",
				]
				: existingMode === "optional"
					? [
						"optional — 可选关联 Linear 单",
						"required — 强制关联 Linear 单",
						"disabled — 纯 GitHub PR",
					]
					: [
						"required — 强制关联 Linear 单",
						"optional — 可选关联 Linear 单",
						"disabled — 纯 GitHub PR",
					];
			const modePick = await ui.select("Linear 单据策略", modeChoices);
			if (!modePick) throw new Error("Cancelled project onboarding.");
			const mode = modePick.startsWith("disabled") ? "disabled" : modePick.startsWith("optional") ? "optional" : "required";
			if (mode !== "disabled") {
				let selectedTeam = preferredTeam;
				if (teams.length > 1) {
					const orderedTeams = preferredTeam ? [preferredTeam, ...teams.filter(t => t.id !== preferredTeam.id)] : teams;
					const pickedTeam = await ui.select("选择本仓库关联的 Linear 团队", orderedTeams.map(t => `${t.key} — ${t.name}`));
					if (!pickedTeam) throw new Error("Cancelled project onboarding.");
					selectedTeam = teams.find(t => pickedTeam.startsWith(`${t.key} `)) ?? preferredTeam;
				}
				if (selectedTeam) {
					const stateNames = selectedTeam.states.map(s => s.name);
					const teamDefaultState = existing?.config.linear?.reviewState
						?? selectedTeam.states.find(s => /in\s*qa|in\s*review|review/i.test(s.name))?.name
						?? selectedTeam.states[0]?.name
						?? defaultReviewState;
					const orderedStates = [teamDefaultState, ...stateNames.filter(s => s !== teamDefaultState)];
					const reviewState = await ui.select(`选择交付后回写的 Linear 状态 (${selectedTeam.key})`, orderedStates);
					if (!reviewState) throw new Error("Cancelled project onboarding.");
					const routingMetadata = existing?.config.linear
						? (existing.config.linear.routingMetadata ?? true)
						: false;
					linearBlock = {
						mode,
						teamId: selectedTeam.id,
						teamKey: selectedTeam.key,
						reviewState,
						promptFields: [...defaultFields],
						routingMetadata,
					};
				}
			}
		}
	}

	const nextConfig: ProjectConfigV2 = {
		schemaVersion: 2,
		revision: existing?.revision ?? 0,
		git: {
			prBase,
			remote,
			startRef: `${remote}/${prBase}`,
			worktreeRoot,
		},
		github: {
			...(inferredHost && inferredHost !== "github.com" ? { host: inferredHost } : {}),
			...(selectedAccount ? { account: selectedAccount } : {}),
			repository,
		},
		linear: linearBlock,
		knowledge: detectedDocs.length > 0 ? { entryPaths: detectedDocs } : existing?.config.knowledge,
		...(existing?.config.context ? { context: existing.config.context } : {}),
	};
	const saved = await saveProject(commonDir, nextConfig, existing?.revision ?? 0);
	const linearSummary = linearBlock === null
		? "disabled"
		: linearBlock === undefined
			? "required (legacy)"
			: `${linearBlock.teamKey ?? "configured"} (${linearBlock.mode})`;
	ui.notify(`仓库配置已保存：prBase=${prBase}, repo=${repository}, linear=${linearSummary}`);
	return saved;
}
