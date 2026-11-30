import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import {
	detectProjectDrift,
	detectUserDrift,
	mainCheckoutRoot,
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
import { linearClient, resolveLinearKey, type LinearTeamSummary } from "./linear";

const execute = promisify(execFile);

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

async function storeLinearKeyInKeychain(key: string): Promise<boolean> {
	if (process.env.OMP_FEAT_FLOW_SKIP_KEYCHAIN === "1") return false;
	if (process.platform !== "darwin") return false;
	const user = process.env.USER || "omp";
	try {
		await execute("security", ["add-generic-password", "-U", "-a", user, "-s", "omp-linear-api-key", "-w", key]);
		return true;
	} catch {
		return false;
	}
}

async function checkGhCli(): Promise<{ ok: boolean; user?: string }> {
	try {
		const { stdout } = await execute("gh", ["auth", "status"]);
		const m = /Logged in to [^\s]+ account ([^\s(]+)/i.exec(stdout);
		return m?.[1] ? { ok: true, user: m[1] } : { ok: true };
	} catch {
		return { ok: false };
	}
}

async function persistLinearKey(ui: OnboardingUI, key: string): Promise<"keychain" | "env"> {
	const stored = await storeLinearKeyInKeychain(key);
	if (stored) {
		if (process.env.LINEAR_API_KEY !== undefined) process.env.LINEAR_API_KEY = key;
		return "keychain";
	}
	process.env.LINEAR_API_KEY = key;
	ui.notify("当前系统不支持 Keychain — LINEAR_API_KEY 仅对当前会话有效；如需持久化请在 shell 配置中导出。", "warning");
	return "env";
}

interface VerifiedLinearContext {
	key: string;
	credSource: "env" | "keychain";
	viewerId?: string;
	teams: LinearTeamSummary[];
}

/**
 * Mandatory pre-check BEFORE model configuration: ensures a Linear API key is present
 * and passes a live API team-list query (unless OMP_FEAT_FLOW_LINEAR_OFFLINE=1 in tests).
 */
async function ensureLinearConnectedFirst(ui: OnboardingUI): Promise<VerifiedLinearContext> {
	let key = await resolveLinearKey();
	let credSource: "env" | "keychain" = process.env.LINEAR_API_KEY?.trim() ? "env" : "keychain";
	if (!key) {
		const pasted = await ui.input(
			"使用 omp-feat-flow 前必须先连接 Linear — 请粘贴 Linear API Key (lin_api_...):",
			"lin_api_...",
			{ secret: true },
		);
		if (!pasted?.trim()) {
			throw new Error("未配置 Linear API Key，已取消初始化；请先在 Linear 创建 Personal API Key 后重试。");
		}
		key = pasted.trim();
		credSource = await persistLinearKey(ui, key);
	}

	if (process.env.OMP_FEAT_FLOW_LINEAR_OFFLINE === "1") {
		return { key, credSource, teams: [] };
	}

	const verify = async (candidateKey: string): Promise<{ viewerId: string; teams: LinearTeamSummary[] }> => {
		const info = await linearClient(candidateKey).fetchTeams?.();
		if (!info) throw new Error("Linear client does not support team verification.");
		return info;
	};

	try {
		const info = await verify(key);
		if (info.teams.length === 0) {
			throw new Error("当前 Linear 账号下未返回任何可用团队，请确认账号权限后重试。");
		}
		return { key, credSource, ...(info.viewerId ? { viewerId: info.viewerId } : {}), teams: info.teams };
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		ui.notify(`Linear 连接校验失败：${reason}`, "warning");
		const retryKey = await ui.input(
			"Linear 连接校验失败，请重新粘贴有效的 Linear API Key (lin_api_...)，或按 Esc 取消：",
			"lin_api_...",
			{ secret: true },
		);
		if (!retryKey?.trim()) {
			throw new Error(`Linear 连接校验失败（${reason}），已取消初始化。`);
		}
		key = retryKey.trim();
		credSource = await persistLinearKey(ui, key);
		const retried = await verify(key).catch(retryErr => {
			const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
			throw new Error(`Linear 连接校验失败（${msg}），请检查网络或 API Key 后重试。`);
		});
		if (retried.teams.length === 0) {
			throw new Error("当前 Linear 账号下未返回任何可用团队，请确认账号权限后重试。");
		}
		return { key, credSource, ...(retried.viewerId ? { viewerId: retried.viewerId } : {}), teams: retried.teams };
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
}): Promise<UserConfigV1> {
	const { ui, availableModels } = input;
	const existing = readUserConfig(input.configPath);

	if (existing && existing.onboarding.status === "completed" && !input.forceReconfigure) {
		const drift = await detectUserDrift(existing, {
			resolveModel: input.resolveModel,
			hasProviderKey: input.hasProviderKey,
			hasLinearKey: async () => Boolean(await resolveLinearKey()),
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
			const key = await ui.input(
				"Linear API Key 缺失 — 请粘贴 Linear API Key (lin_api_...)：",
				"lin_api_...",
				{ secret: true },
			);
			if (!key?.trim()) {
				throw new Error("未提供 Linear API Key，无法继续修复配置。");
			}
			const trimmed = key.trim();
			repaired.integrations.linear.enabled = true;
			repaired.integrations.linear.credentialSource = await persistLinearKey(ui, trimmed);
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
		const verifiedLinear = await ensureLinearConnectedFirst(ui);
		const gh = await checkGhCli();
		const authorChoices: SelectChoice[] = [
			{ value: "follow-session", label: "跟随当前对话模型（推荐，直接用主窗口 /model）" },
			...modelSpecs,
		];
		const defaultAuthor = existing?.roles.author?.model ?? "follow-session";
		const preferredTeam = verifiedLinear.teams.find(t => t.id === existing?.integrations.linear.defaultTeamId) ?? verifiedLinear.teams[0];
		const teamLabels = verifiedLinear.teams.map(t => `${t.key} — ${t.name}`);
		const defaultTeamLabel = preferredTeam ? `${preferredTeam.key} — ${preferredTeam.name}` : "";

		const html = [
			"<form>",
			"<p><strong>首次本机配置 omp-feat-flow</strong>（配置仅保存在本机，可随时通过 <code>/feat-flow-start config</code> 修改）</p>",
			`<p>环境就绪：Linear 已连接${verifiedLinear.teams.length > 0 ? ` (${verifiedLinear.teams.length} 个团队)` : ""} · <code>gh</code> ${gh.ok ? `已登录 (${escapeHtml(gh.user ?? "ok")})` : "未登录"}</p>`,
			...(verifiedLinear.teams.length > 1
				? [
					"<fieldset><legend>Linear 默认团队</legend>",
					`<label>常用团队（新仓库接入时默认预选） <select name="linearTeam">${selectOptionsHtml(teamLabels, defaultTeamLabel)}</select></label>`,
					"</fieldset>",
				]
				: []),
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
		const teamInfo = pickTeamMeta(
			verifiedLinear.teams,
			existing?.integrations.linear.defaultTeamId,
			typeof submitted.linearTeam === "string" ? submitted.linearTeam : undefined,
		);
		if (!gh.ok) ui.notify("未检测到已登录的 gh CLI（后续开 PR 前请运行 gh auth login）。", "warning");

		const completed: UserConfigV1 = {
			schemaVersion: 1,
			onboarding: {
				status: "completed",
				completedSteps: ["welcome", "linear", "models", "github", "cmux"],
				completedAt: new Date().toISOString(),
			},
			roles: { author: authorSpec, scout, coldReader, reviewer },
			integrations: {
				linear: {
					enabled: true,
					credentialSource: verifiedLinear.credSource,
					...(teamInfo.defaultTeamId ? { defaultTeamId: teamInfo.defaultTeamId } : {}),
					...(teamInfo.defaultTeamKey ? { defaultTeamKey: teamInfo.defaultTeamKey } : {}),
				},
				githubCliChecked: gh.ok,
				cmuxPreference: "auto",
			},
			...(existing?.methods ? { methods: existing.methods } : {}),
			observedEnv: {
				configuredProviders: [...new Set(availableModels.map(m => m.spec.split("/")[0] ?? ""))],
				...(gh.user ? { ghUser: gh.user } : {}),
				...(verifiedLinear.viewerId ? { linearViewerId: verifiedLinear.viewerId } : {}),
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
			cmuxPreference: "auto",
		},
	};

	const orderedFallbackSteps = ["welcome", "linear", "models", "github", "cmux"] as const;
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
			+ "1. 校验 Linear 账号与连接（前置必选）\n"
			+ "2. 选择主力写代码、翻代码摸底、方案查漏、独立 CR 模型\n"
			+ "3. 检查 GitHub CLI 登录状态\n\n配置仅保存在本机，可随时通过 /feat-flow-start config 修改。",
		);
		if (!go) throw new Error("Cancelled feat-flow onboarding.");
		draft = {
			...draft,
			onboarding: { status: "in_progress", completedSteps: [...new Set([...draft.onboarding.completedSteps, "welcome"])] as OnboardingStep[] },
		};
		await saveUserConfig(draft, input.configPath);
	}

	if (pending.includes("linear")) {
		const verifiedLinear = await ensureLinearConnectedFirst(ui);
		let selectedTeamLabel: string | undefined;
		if (verifiedLinear.teams.length > 1) {
			const preferred = verifiedLinear.teams.find(t => t.id === draft.integrations.linear.defaultTeamId);
			const ordered = preferred ? [preferred, ...verifiedLinear.teams.filter(t => t.id !== preferred.id)] : verifiedLinear.teams;
			selectedTeamLabel = await ui.select("选择常用默认 Linear 团队（新仓库接入时将默认预选）", ordered.map(t => `${t.key} — ${t.name}`));
			if (!selectedTeamLabel) throw new Error("Cancelled feat-flow onboarding.");
		}
		const teamInfo = pickTeamMeta(verifiedLinear.teams, draft.integrations.linear.defaultTeamId, selectedTeamLabel);
		draft = {
			...draft,
			integrations: {
				...draft.integrations,
				linear: {
					enabled: true,
					credentialSource: verifiedLinear.credSource,
					...(teamInfo.defaultTeamId ? { defaultTeamId: teamInfo.defaultTeamId } : {}),
					...(teamInfo.defaultTeamKey ? { defaultTeamKey: teamInfo.defaultTeamKey } : {}),
				},
			},
			observedEnv: {
				configuredProviders: [...new Set(availableModels.map(m => m.spec.split("/")[0] ?? ""))],
				...(verifiedLinear.viewerId ? { linearViewerId: verifiedLinear.viewerId } : {}),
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

	if (pending.includes("github") || pending.includes("cmux")) {
		const gh = await checkGhCli();
		if (!gh.ok) ui.notify("未检测到已登录的 gh CLI（后续开 PR 前请运行 gh auth login）。", "warning");
		draft = {
			...draft,
			integrations: {
				...draft.integrations,
				githubCliChecked: gh.ok,
				cmuxPreference: "auto",
			},
			observedEnv: {
				configuredProviders: draft.observedEnv?.configuredProviders ?? [],
				...(gh.user ? { ghUser: gh.user } : {}),
				...(draft.observedEnv?.linearViewerId ? { linearViewerId: draft.observedEnv.linearViewerId } : {}),
				checkedAt: new Date().toISOString(),
			},
			onboarding: {
				status: "completed",
				completedSteps: ["welcome", "linear", "models", "github", "cmux"],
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
	const { stdout } = await execute("git", ["-C", cwd, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
	return stdout.trim();
}

export async function ensureProjectOnboarding(input: {
	cwd: string;
	commonDir: string;
	ui: OnboardingUI;
	userConfig: UserConfigV1;
	forceReconfigure?: boolean;
}): Promise<ResolvedProject> {
	const { cwd, commonDir, ui, userConfig } = input;
	const existing = readProject(commonDir);
	if (existing && !input.forceReconfigure) {
		// Use fast local refs on startup rather than network `git ls-remote` on every `/feat-flow-start`.
		const drift = await detectProjectDrift(cwd, existing.config, {
			hasRemoteBranch: async (remote, branch) => {
				const remoteRef = await gitOut(cwd, ["show-ref", `refs/remotes/${remote}/${branch}`]).catch(() => "");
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
		if (!drift.drifted) return existing;
		if (!ui.hasUI) {
			throw new Error(
				`Project config drifted (missingPrBase: ${drift.missingPrBase}, missingLinearTeam: ${drift.missingLinearTeam}, missingLinearReviewState: ${drift.missingLinearReviewState}). Reconfigure interactively.`,
			);
		}
		ui.notify("检测到当前仓库 feat-flow 配置发生漂移，正在打开修复引导。", "warning");
	}

	if (!ui.hasUI) {
		throw new Error(
			`This repository has no feat-flow project.json at ${join(commonDir, "omp-feat-flow", "project.json")}. Run /feat-flow-start interactively to configure it.`,
		);
	}

	const mainRoot = await mainCheckoutRoot(cwd);
	const remotesRaw = await gitOut(cwd, ["remote"]).catch(() => "origin");
	const remotes = remotesRaw.split(/\r?\n/).filter(Boolean);
	const remote = remotes.includes("origin") ? "origin" : (remotes[0] ?? "origin");
	const remoteUrl = await gitOut(cwd, ["remote", "get-url", remote]).catch(() => "");
	const inferredHost = existing?.config.github?.host ?? parseHostFromRemoteUrl(remoteUrl);
	const inferredRepo = existing?.config.github?.repository ?? parseRepoFromRemoteUrl(remoteUrl);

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
	let linearQueryFailed = false;
	const linearKey = userConfig.integrations.linear.enabled ? await resolveLinearKey() : null;
	if (linearKey) {
		try {
			teams = (await linearClient(linearKey).fetchTeams?.())?.teams ?? [];
		} catch {
			linearQueryFailed = true;
		}
	}

	if (userConfig.integrations.linear.enabled && teams.length === 0) {
		const msg = !linearKey
			? "用户配置已启用 Linear，但当前未找到 Linear API Key。"
			: linearQueryFailed
				? "无法连接 Linear 获取团队列表（网络离线或 API Key 失效）。"
				: "当前 Linear 账号未返回任何可用团队。";
		const proceedGitHubOnly = await ui.confirm(
			"Linear 团队不可用",
			`${msg}\n\n是否暂以「仅 GitHub PR (disabled)」模式保存本仓库？选 No 将取消以便先联网或运行 /feat-flow-start config user 修复。`,
		);
		if (!proceedGitHubOnly) throw new Error(`Project onboarding aborted: ${msg}`);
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
	let linearBlock: ProjectConfigV2["linear"] = null;

	if (ui.formDialog) {
		const branchList = sortedBranches.length > 0 ? sortedBranches : [defaultPrBase];
		const stateNames = preferredTeam ? preferredTeam.states.map(s => s.name) : [defaultReviewState];
		const orderedStates = [defaultReviewState, ...stateNames.filter(s => s !== defaultReviewState)];
		const modeOptions: SelectChoice[] = teams.length > 0
			? [
				{ value: "required", label: "强制关联（推荐：先绑定或新建 Linear 单再写代码）" },
				{ value: "optional", label: "可选关联（允许跳过建单直接开发）" },
				{ value: "disabled", label: "不关联（仅提交 GitHub PR）" },
			]
			: [{ value: "disabled", label: "不关联（仅提交 GitHub PR）" }];
		const defaultMode = teams.length === 0 ? "disabled" : (existing?.config.linear?.mode ?? "required");
		const teamLabels = teams.map(t => `${t.key} — ${t.name}`);
		const defaultTeamLabel = preferredTeam ? `${preferredTeam.key} — ${preferredTeam.name}` : "";

		const html = [
			"<form>",
			`<p><strong>仓库接入配置</strong>（保存至 <code>${escapeHtml(join(commonDir, "omp-feat-flow", "project.json"))}</code>）</p>`,
			"<fieldset><legend>Git 与 GitHub 设置</legend>",
			`<label>PR 合入目标分支 <select name="prBase">${selectOptionsHtml(branchList, defaultPrBase)}</select></label>`,
			`<label>需求隔离工作区存放目录（每个需求在此新建独立目录，不污染当前分支） <input type="text" name="worktreeRoot" value="${escapeHtml(defaultWorktreeRoot)}" required></label>`,
			`<label>GitHub 仓库（owner/repo） <input type="text" name="repository" value="${escapeHtml(repository)}" placeholder="owner/repo" required pattern="^[a-zA-Z0-9_.-]+\\/[a-zA-Z0-9_.-]+$"></label>`,
			"</fieldset>",
			"<fieldset><legend>Linear 协作策略</legend>",
			`<label>Linear 关联方式 <select name="linearMode">${selectOptionsHtml(modeOptions, defaultMode)}</select></label>`,
			...(teams.length > 0
				? [
					`<label>所属 Linear 团队 <select name="linearTeam">${selectOptionsHtml(teamLabels, defaultTeamLabel)}</select></label>`,
					`<label>PR 创建后自动将 Linear 单改到哪个状态 <select name="reviewState">${selectOptionsHtml(orderedStates, defaultReviewState)}</select></label>`,
				]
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
		worktreeRoot = String(submitted.worktreeRoot ?? defaultWorktreeRoot).trim() || defaultWorktreeRoot;
		repository = String(submitted.repository ?? "").trim();
		if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository)) {
			throw new Error(`Invalid GitHub repository "${repository}" — expected "owner/repo".`);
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
			};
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
		if (teams.length > 0) {
			let selectedTeam = preferredTeam;
			if (teams.length > 1) {
				const pickedTeam = await ui.select("选择本仓库关联的 Linear 团队", [
					...teams.map(t => `${t.key} — ${t.name}`),
					"仅 GitHub PR（不使用 Linear）",
				]);
				if (!pickedTeam) throw new Error("Cancelled project onboarding.");
				selectedTeam = pickedTeam.startsWith("仅 GitHub") ? undefined : teams.find(t => pickedTeam.startsWith(`${t.key} `));
			}
			if (selectedTeam) {
				const modePick = await ui.select(`Linear 单据策略 (${selectedTeam.key})`, [
					"required — 批准方案前必须已有或创建 Linear 单（推荐）",
					"optional — 允许跳过建单直接写代码",
					"disabled — 纯 GitHub PR",
				]);
				if (!modePick) throw new Error("Cancelled project onboarding.");
				const mode = modePick.startsWith("disabled") ? "disabled" : modePick.startsWith("optional") ? "optional" : "required";
				if (mode !== "disabled") {
					const stateNames = selectedTeam.states.map(s => s.name);
					const teamDefaultState = selectedTeam.states.find(s => /in\s*qa|in\s*review|review/i.test(s.name))?.name
						?? selectedTeam.states[0]?.name
						?? defaultReviewState;
					const orderedStates = [teamDefaultState, ...stateNames.filter(s => s !== teamDefaultState)];
					const reviewState = await ui.select(`选择交付后回写的 Linear 状态 (${selectedTeam.key})`, orderedStates);
					if (!reviewState) throw new Error("Cancelled project onboarding.");
					linearBlock = {
						mode,
						teamId: selectedTeam.id,
						teamKey: selectedTeam.key,
						reviewState,
						promptFields: [...defaultFields],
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
		github: { ...(inferredHost && inferredHost !== "github.com" ? { host: inferredHost } : {}), repository },
		linear: linearBlock,
		knowledge: detectedDocs.length > 0 ? { entryPaths: detectedDocs } : undefined,
	};

	const saved = await saveProject(commonDir, nextConfig, existing?.revision ?? 0);
	ui.notify(`仓库配置已保存：prBase=${prBase}, repo=${repository}, linear=${linearBlock ? `${linearBlock.teamKey} (${linearBlock.mode})` : "disabled"}`);
	return saved;
}
