import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const REPOSITORY_PATTERN = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?::(\d{1,5}))?$/;
const IPV6_HOST_PATTERN = /^\[([0-9a-fA-F:]+)\](?::(\d{1,5}))?$/;
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;
const SAFE_REMOTE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const SAFE_JSON_FIELDS_PATTERN = /^[a-zA-Z0-9_,]+$/;
const HEX_SHA_PATTERN = /^[0-9a-f]{40,64}$/i;

const GITHUB_COMMAND_TIMEOUT_MS = 60_000;
const GIT_LOCAL_COMMAND_TIMEOUT_MS = 60_000;
const GIT_NETWORK_COMMAND_TIMEOUT_MS = 300_000;
const SSH_PROBE_TIMEOUT_MS = 2_000;

const GH_AMBIENT_ENV_KEYS = [
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"GH_ENTERPRISE_TOKEN",
	"GITHUB_ENTERPRISE_TOKEN",
	"GH_HOST",
	"GH_REPO",
	"GH_DEBUG",
	"DEBUG",
	"GH_FORCE_TTY",
] as const;

const GIT_PRESERVED_ENV_KEYS: Record<string, true> = {
	GIT_SSL_CAINFO: true,
	GIT_SSL_CAPATH: true,
};

const FIXED_CREDENTIAL_HELPER = [
	"!f() {",
	'  [ "$1" = "get" ] || exit 0;',
	'  p=""; h=""; a="";',
	'  while IFS= read -r l; do',
	'    l=${l%"$(printf \'\\r\')"};',
	'    [ -z "$l" ] && break;',
	'    case "$l" in',
	'      protocol=*) p=${l#protocol=} ;;',
	'      host=*) h=${l#host=} ;;',
	'      path=*) a=${l#path=} ;;',
	"    esac;",
	"  done;",
	"  a=${a#/};",
	'  if [ "$p" = "https" ] && [ "$h" = "$OMP_FF_CRED_HOST" ] && [ "$a" = "$OMP_FF_CRED_PATH" ]; then',
	'    printf "username=%s\\npassword=%s\\n" "$OMP_FF_CRED_USER" "$OMP_FF_CRED_TOKEN";',
	"  else",
	'    printf "quit=1\\n";',
	"  fi;",
	"}; f",
].join(" ");

const SAFE_LOCAL_GIT_COMMANDS: Record<string, true> = {
	add: true,
	am: true,
	apply: true,
	bisect: true,
	blame: true,
	branch: true,
	"cat-file": true,
	"check-ref-format": true,
	checkout: true,
	"cherry-pick": true,
	clean: true,
	commit: true,
	"commit-tree": true,
	config: true,
	"count-objects": true,
	describe: true,
	diff: true,
	"for-each-ref": true,
	fsck: true,
	gc: true,
	grep: true,
	"hash-object": true,
	init: true,
	log: true,
	"ls-files": true,
	"ls-tree": true,
	merge: true,
	"merge-base": true,
	mktree: true,
	mktag: true,
	mv: true,
	"name-rev": true,
	prune: true,
	"read-tree": true,
	rebase: true,
	reflog: true,
	remote: true,
	reset: true,
	"rev-list": true,
	"rev-parse": true,
	rm: true,
	shortlog: true,
	show: true,
	"show-ref": true,
	stash: true,
	status: true,
	switch: true,
	"symbolic-ref": true,
	tag: true,
	"update-index": true,
	"update-ref": true,
	var: true,
	version: true,
	worktree: true,
	"write-tree": true,
};

const UNSAFE_LOCAL_CONFIG_KEYS = [
	"credential.",
	"http.",
	"url.",
	"core.sshcommand",
	"core.askpass",
	"alias.",
	"protocol.",
];

export interface ProcessResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface GithubAccount {
	host: string;
	login: string;
	active: boolean;
}

export interface RunGitCommandOptions {
	identity?: GithubIdentity | null | undefined;
	repository?: string | undefined;
	host?: string | undefined;
	remote?: string | undefined;
}

export type RemoteTargetSummary =
	| { kind: "local"; path: string }
	| { kind: "remote"; host: string; repository: string; transport: "https" | "ssh" };

function redactUrlUserinfo(raw: string): string {
	return raw.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@\s]+@/g, "$1[REDACTED]@");
}

function safeHostErrorLabel(raw: string): string {
	const cleaned = redactUrlUserinfo(raw.trim());
	if (!cleaned || cleaned.includes("://") || cleaned.includes("@") || cleaned.includes("/")) {
		return "[invalid-host]";
	}
	return JSON.stringify(cleaned);
}

function validateHostSyntax(raw: string): { hostname: string; port: string; normalized: string; hasPort: boolean } {
	const trimmed = raw.trim();
	if (
		!trimmed
		|| trimmed.includes("://")
		|| trimmed.includes("/")
		|| trimmed.includes("\\")
		|| trimmed.includes("@")
		|| trimmed.includes("?")
		|| trimmed.includes("#")
		|| trimmed.includes("..")
		|| /\s/.test(trimmed)
		|| /[\x00-\x1f\x7f]/.test(trimmed)
	) {
		throw new Error(`Invalid GitHub host target: ${safeHostErrorLabel(raw)}`);
	}
	const ipv6 = IPV6_HOST_PATTERN.exec(trimmed);
	if (ipv6) {
		const addr = ipv6[1]!.toLowerCase();
		const portStr = ipv6[2] ?? "";
		if (portStr) {
			const portNum = Number(portStr);
			if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
				throw new Error(`Invalid port in GitHub host target: ${safeHostErrorLabel(raw)}`);
			}
			if (portNum === 443) {
				return { hostname: `[${addr}]`, port: "", normalized: `[${addr}]`, hasPort: true };
			}
			return { hostname: `[${addr}]`, port: portStr, normalized: `[${addr}]:${portStr}`, hasPort: true };
		}
		return { hostname: `[${addr}]`, port: "", normalized: `[${addr}]`, hasPort: false };
	}

	const m = HOST_PATTERN.exec(trimmed);
	if (!m) {
		throw new Error(`Invalid GitHub host target: ${safeHostErrorLabel(raw)}`);
	}
	const colonIdx = trimmed.lastIndexOf(":");
	const hostPart = (colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed).toLowerCase();
	const portStr = m[1] ?? "";
	if (portStr) {
		const portNum = Number(portStr);
		if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
			throw new Error(`Invalid port in GitHub host target: ${safeHostErrorLabel(raw)}`);
		}
		if ((hostPart === "github.com" || hostPart === "ssh.github.com") && portNum !== 443) {
			throw new Error(`Unsupported port ${portNum} for ${hostPart}.`);
		}
		if (portNum === 443) {
			return { hostname: hostPart, port: "", normalized: hostPart, hasPort: true };
		}
		return { hostname: hostPart, port: portStr, normalized: `${hostPart}:${portStr}`, hasPort: true };
	}
	return { hostname: hostPart, port: "", normalized: hostPart, hasPort: false };
}

function validateLoginSyntax(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || !LOGIN_PATTERN.test(trimmed)) {
		throw new Error(`Invalid GitHub login: ${JSON.stringify(raw)}`);
	}
	return trimmed;
}

function validateRepositorySyntax(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("..") || !REPOSITORY_PATTERN.test(trimmed)) {
		throw new Error(`Invalid GitHub repository target: ${JSON.stringify(raw)}`);
	}
	return trimmed;
}

export const githubIdentitySchema = z.object({
	host: z.string().trim().min(1).refine((v) => {
		try {
			validateHostSyntax(v);
			return true;
		} catch {
			return false;
		}
	}, "Invalid GitHub host"),
	login: z.string().trim().min(1).refine((v) => {
		try {
			validateLoginSyntax(v);
			return true;
		} catch {
			return false;
		}
	}, "Invalid GitHub login"),
}).strict();

export type GithubIdentity = z.infer<typeof githubIdentitySchema>;

function normalizeIdentityInput(identity: GithubIdentity | null | undefined): GithubIdentity {
	if (!identity || typeof identity !== "object") {
		throw new Error("Missing GitHub identity; refusing to use ambient credentials.");
	}
	return githubIdentitySchema.parse(identity);
}

/**
 * Resolves a host or SSH alias into a canonical GitHub host string.
 * Always returns a string; `github.com` and `ssh.github.com` normalize to `"github.com"`.
 */
export async function resolveGhHost(host?: string): Promise<string> {
	const trimmed = host?.trim();
	if (!trimmed) return "github.com";

	const parsed = validateHostSyntax(trimmed);
	if (parsed.hostname === "github.com" || parsed.hostname === "ssh.github.com") {
		return "github.com";
	}
	if (parsed.hasPort) {
		// Explicit host:port is an HTTPS API/Git endpoint, never an SSH alias.
		return parsed.normalized;
	}

	try {
		const child = Bun.spawn(["ssh", "-G", "--", trimmed], {
			stdout: "pipe",
			stderr: "ignore",
			env: buildScrubbedBaseEnv(),
		});
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, SSH_PROBE_TIMEOUT_MS);
		const [stdout, code] = await Promise.all([
			new Response(child.stdout).text(),
			child.exited,
		]).finally(() => clearTimeout(timer));
		if (!timedOut && code === 0) {
			const m = /^hostname\s+(\S+)/im.exec(stdout);
			const canonicalRaw = m?.[1]?.trim();
			if (canonicalRaw) {
				// Ignore ssh -G port (e.g. port 443 for ssh.github.com is an SSH port, not HTTPS port).
				const resolved = validateHostSyntax(canonicalRaw);
				if (resolved.hasPort) {
					throw new Error(`SSH config resolved host ${safeHostErrorLabel(trimmed)} to unexpected host:port.`);
				}
				if (resolved.hostname === "github.com" || resolved.hostname === "ssh.github.com") {
					return "github.com";
				}
				return resolved.hostname;
			}
		}
	} catch (error) {
		if (error instanceof Error && /Invalid GitHub host target|unexpected host:port/.test(error.message)) {
			throw error;
		}
		/* fall back to validated configured host on ssh probe failure */
	}

	return parsed.normalized;
}

function buildScrubbedBaseEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, val] of Object.entries(process.env)) {
		if (val === undefined) continue;
		if ((GH_AMBIENT_ENV_KEYS as readonly string[]).includes(key)) continue;
		if (key.startsWith("GIT_")) continue;
		if (key === "SSH_ASKPASS" || key === "SSH_ASKPASS_REQUIRE") continue;
		if (key.startsWith("OMP_FF_")) continue;
		env[key] = val;
	}
	env.GH_PROMPT_DISABLED = "1";
	env.GH_NO_UPDATE_NOTIFIER = "1";
	env.GIT_TERMINAL_PROMPT = "0";
	return env;
}

function buildGhTokenEnv(host: string, token: string): Record<string, string> {
	const env = buildScrubbedBaseEnv();
	if (host === "github.com" || host.endsWith(".ghe.com")) {
		env.GH_TOKEN = token;
	} else {
		env.GH_ENTERPRISE_TOKEN = token;
	}
	if (host !== "github.com") {
		env.GH_HOST = host;
	}
	return env;
}

const GIT_REPOSITORY_ENV_KEYS: Record<string, true> = {
	GIT_DIR: true, GIT_COMMON_DIR: true, GIT_WORK_TREE: true, GIT_IMPLICIT_WORK_TREE: true,
	GIT_INDEX_FILE: true, GIT_OBJECT_DIRECTORY: true, GIT_ALTERNATE_OBJECT_DIRECTORIES: true,
	GIT_QUARANTINE_PATH: true, GIT_NAMESPACE: true, GIT_PREFIX: true, GIT_CEILING_DIRECTORIES: true,
	GIT_DISCOVERY_ACROSS_FILESYSTEM: true, GIT_SHALLOW_FILE: true, GIT_REPLACE_REF_BASE: true,
	GIT_CONFIG: true, GIT_CONFIG_PARAMETERS: true, GIT_CONFIG_COUNT: true,
};

export function buildGitLocalEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, val] of Object.entries(process.env)) {
		if (val === undefined) continue;
		const upper = key.toUpperCase();
		if (GIT_REPOSITORY_ENV_KEYS[upper] || /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(upper) || upper.startsWith("GIT_PUSH_OPTION_")) continue;
		if ((GH_AMBIENT_ENV_KEYS as readonly string[]).includes(key)) continue;
		if (key === "SSH_ASKPASS" || key === "SSH_ASKPASS_REQUIRE" || key === "GIT_ASKPASS") continue;
		if (key.startsWith("GIT_TRACE") || key === "GIT_CURL_VERBOSE" || key === "GIT_DEBUG") continue;
		if (key.startsWith("OMP_FF_")) continue;
		env[key] = val;
	}
	env.GIT_TERMINAL_PROMPT = "0";
	return env;
}

function buildGitNetworkEnv(extra?: Record<string, string>): Record<string, string> {
	const env = buildScrubbedBaseEnv();
	for (const keep of Object.keys(GIT_PRESERVED_ENV_KEYS)) {
		const val = process.env[keep];
		if (val !== undefined && val.trim() !== "") {
			env[keep] = val;
		}
	}
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
	if (extra) {
		for (const [k, v] of Object.entries(extra)) {
			env[k] = v;
		}
	}
	return env;
}

function buildSecretVariants(token: string, login?: string): string[] {
	if (!token) return [];
	const forms = new Set<string>();
	forms.add(token);
	try {
		forms.add(encodeURIComponent(token));
	} catch { /* ignore */ }
	forms.add(Buffer.from(token, "utf8").toString("base64"));
	forms.add(Buffer.from(`:${token}`, "utf8").toString("base64"));
	forms.add(Buffer.from(`${token}:`, "utf8").toString("base64"));
	forms.add(Buffer.from(`x-access-token:${token}`, "utf8").toString("base64"));
	if (login) {
		forms.add(Buffer.from(`${login}:${token}`, "utf8").toString("base64"));
	}
	return [...forms].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
}

function sanitizeText(text: string, token?: string, login?: string, extraSecrets?: string[]): string {
	let out = text
		.replace(/(Authorization:\s*(?:Basic|Bearer|token)\s+)\S+/gi, "$1[REDACTED]")
		.replace(/(Proxy-Authorization:\s*(?:Basic|Bearer)\s+)\S+/gi, "$1[REDACTED]")
		.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^:@/\s]+:[^@/\s]+@/gi, "$1[REDACTED]@");
	if (token) {
		for (const variant of buildSecretVariants(token, login)) {
			if (out.includes(variant)) {
				out = out.split(variant).join("[REDACTED]");
			}
		}
	}
	if (extraSecrets) {
		for (const extra of extraSecrets.filter((s) => s.length > 0).sort((a, b) => b.length - a.length)) {
			if (out.includes(extra)) {
				out = out.split(extra).join("[REDACTED]");
			}
		}
	}
	return out;
}

function sanitizeError(error: unknown, token?: string, login?: string, extraSecrets?: string[]): Error {
	const raw = error instanceof Error ? error.message : String(error);
	return new Error(sanitizeText(raw, token, login, extraSecrets));
}

async function spawnProcess(
	cmd: string[],
	opts: { cwd?: string; env: Record<string, string>; timeoutMs: number; rawStdout?: boolean },
	secret?: { token?: string; login?: string; extraSecrets?: string[] },
): Promise<ProcessResult> {
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const child = Bun.spawn(cmd, {
			...(opts.cwd ? { cwd: opts.cwd } : {}),
			stdout: "pipe",
			stderr: "pipe",
			env: opts.env,
		});
		timer = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, opts.timeoutMs);
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (timedOut) {
			throw new Error(`${cmd[0]} ${cmd[1] ?? ""} timed out after ${Math.round(opts.timeoutMs / 1000)}s.`.trim());
		}
		return {
			code,
			stdout: opts.rawStdout ? stdout : sanitizeText(stdout, secret?.token, secret?.login, secret?.extraSecrets),
			stderr: sanitizeText(stderr, secret?.token, secret?.login, secret?.extraSecrets),
		};
	} catch (error) {
		throw sanitizeError(error, secret?.token, secret?.login, secret?.extraSecrets);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Lists registered GitHub CLI accounts for `host` without returning tokens.
 * Strips ambient token/host environment variables before invoking `gh`.
 */
export async function listGithubAccounts(host = "github.com"): Promise<GithubAccount[]> {
	const canonicalHost = await resolveGhHost(host);
	const res = await spawnProcess(
		["gh", "auth", "status", "--json", "hosts", "--hostname", canonicalHost],
		{ env: buildScrubbedBaseEnv(), timeoutMs: GITHUB_COMMAND_TIMEOUT_MS },
	);
	if (res.code !== 0) {
		throw new Error(`gh auth status failed: ${res.stderr.trim().slice(-400) || `exit ${res.code}`}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(res.stdout);
	} catch {
		throw new Error("gh auth status returned invalid JSON.");
	}
	const hostsRecord = (parsed && typeof parsed === "object" && "hosts" in parsed && parsed.hosts && typeof parsed.hosts === "object")
		? parsed.hosts as Record<string, unknown>
		: null;
	if (!hostsRecord) return [];

	const rawEntries: unknown[] = [];
	for (const [key, value] of Object.entries(hostsRecord)) {
		if (key.toLowerCase() === canonicalHost.toLowerCase() && Array.isArray(value)) {
			rawEntries.push(...value);
		}
	}

	const accounts: GithubAccount[] = [];
	const seen = new Set<string>();
	for (const entry of rawEntries) {
		if (!entry || typeof entry !== "object") continue;
		const obj = entry as Record<string, unknown>;
		if (typeof obj.login !== "string" || !obj.login.trim()) continue;
		if (typeof obj.state === "string" && obj.state !== "success") continue;
		const login = validateLoginSyntax(obj.login);
		const key = login.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		accounts.push({
			host: canonicalHost,
			login,
			active: Boolean(obj.active),
		});
	}
	return accounts;
}

async function resolveGithubTokenPrivate(host: string, login: string): Promise<string> {
	const res = await spawnProcess(
		["gh", "auth", "token", "--hostname", host, "--user", login],
		{ env: buildScrubbedBaseEnv(), timeoutMs: GITHUB_COMMAND_TIMEOUT_MS },
	);
	if (res.code !== 0) {
		throw new Error(`Failed to resolve GitHub token for ${login} on ${host}: ${res.stderr.trim().slice(-300) || `exit ${res.code}`}`);
	}
	const token = res.stdout.trim();
	if (!token) {
		throw new Error(`No GitHub token returned for ${login} on ${host}.`);
	}
	return token;
}

class GithubRepoPermissionDeniedError extends Error {
	readonly definitive = true;
	constructor(message: string) {
		super(message);
		this.name = "GithubRepoPermissionDeniedError";
	}
}

function isDefinitiveRepoNotFound(stdout: string, stderr: string): boolean {
	try {
		const parsed = JSON.parse(stdout);
		if (
			parsed
			&& typeof parsed === "object"
			&& ((parsed as Record<string, unknown>).status === "404" || (parsed as Record<string, unknown>).status === 404)
			&& typeof (parsed as Record<string, unknown>).message === "string"
			&& /^not found$/i.test(((parsed as Record<string, unknown>).message as string).trim())
		) {
			return true;
		}
	} catch {
		// Fallback to stderr HTTP 404 marker below.
	}
	return /\bHTTP\s+404\b/i.test(stderr);
}

async function verifyAccountTokenAndRepo(
	canonicalHost: string,
	login: string,
	cleanRepo: string,
	access: "read" | "write",
): Promise<{ host: string; login: string; token: string }> {
	const token = await resolveGithubTokenPrivate(canonicalHost, login);
	const secret = { token, login };
	const env = buildGhTokenEnv(canonicalHost, token);

	// Verify actual token viewer identity via GET /user.
	const userRes = await spawnProcess(
		["gh", "api", "--hostname", canonicalHost, "--method", "GET", "/user"],
		{ env, timeoutMs: GITHUB_COMMAND_TIMEOUT_MS },
		secret,
	);
	if (userRes.code !== 0) {
		throw new Error(`GitHub token verification failed for ${login} on ${canonicalHost}: ${userRes.stderr.trim().slice(-300) || `exit ${userRes.code}`}`);
	}
	let userJson: unknown;
	try {
		userJson = JSON.parse(userRes.stdout);
	} catch {
		throw new Error(`GitHub GET /user returned invalid JSON for ${login} on ${canonicalHost}.`);
	}
	const viewerLogin = (userJson && typeof userJson === "object" && "login" in userJson && typeof userJson.login === "string")
		? userJson.login.trim()
		: "";
	if (!viewerLogin || viewerLogin.toLowerCase() !== login.toLowerCase()) {
		throw new Error(`GitHub token for '${login}' on '${canonicalHost}' resolved to unexpected user '${viewerLogin || "unknown"}'.`);
	}

	// Verify actual repository visibility and permission via GET /repos/:owner/:repo.
	const repoRes = await spawnProcess(
		["gh", "api", "--hostname", canonicalHost, "--method", "GET", `/repos/${cleanRepo}`],
		{ env, timeoutMs: GITHUB_COMMAND_TIMEOUT_MS },
		secret,
	);
	if (repoRes.code !== 0) {
		const message = `GitHub repository check failed for ${cleanRepo} as ${login} on ${canonicalHost}: ${repoRes.stderr.trim().slice(-300) || `exit ${repoRes.code}`}`;
		if (isDefinitiveRepoNotFound(repoRes.stdout, repoRes.stderr)) {
			throw new GithubRepoPermissionDeniedError(message);
		}
		throw new Error(message);
	}
	let repoJson: unknown;
	try {
		repoJson = JSON.parse(repoRes.stdout);
	} catch {
		throw new Error(`GitHub repository metadata returned invalid JSON for ${cleanRepo}.`);
	}
	if (!repoJson || typeof repoJson !== "object") {
		throw new Error(`GitHub repository metadata was empty for ${cleanRepo}.`);
	}
	const permissions = "permissions" in repoJson && repoJson.permissions && typeof repoJson.permissions === "object"
		? repoJson.permissions as Record<string, unknown>
		: null;
	if (access === "write") {
		const canPush = Boolean(permissions && (permissions.push === true || permissions.admin === true || permissions.maintain === true));
		if (!canPush) {
			throw new GithubRepoPermissionDeniedError(`GitHub account '${login}' on '${canonicalHost}' lacks push permission on '${cleanRepo}'.`);
		}
	} else if (permissions && permissions.pull === false) {
		throw new GithubRepoPermissionDeniedError(`GitHub account '${login}' on '${canonicalHost}' lacks read permission on '${cleanRepo}'.`);
	}

	return { host: canonicalHost, login, token };
}

async function verifyAndResolveToken(
	identity: GithubIdentity,
	repository: string,
	access: "read" | "write" = "read",
): Promise<{ host: string; login: string; token: string }> {
	const parsedId = normalizeIdentityInput(identity);
	const canonicalHost = await resolveGhHost(parsedId.host);
	const cleanRepo = validateRepositorySyntax(repository);

	const accounts = await listGithubAccounts(canonicalHost);
	const matched = accounts.find((a) => a.login === parsedId.login)
		?? accounts.find((a) => a.login.toLowerCase() === parsedId.login.toLowerCase());
	if (!matched) {
		throw new Error(`GitHub account '${parsedId.login}' is not registered on host '${canonicalHost}'.`);
	}

	return verifyAccountTokenAndRepo(canonicalHost, matched.login, cleanRepo, access);
}

/**
 * Verifies that `identity` is registered in `gh`, resolves to the exact token user (`GET /user`),
 * and has the requested `access` (`read` or `write`) on `repository`.
 */
export async function verifyGithubIdentity(
	identity: GithubIdentity,
	repository: string,
	access: "read" | "write" = "read",
): Promise<void> {
	await verifyAndResolveToken(identity, repository, access);
}

export interface WritableGithubProbeFailure {
	login: string;
	kind: "denied" | "indeterminate";
	reason: string;
}

export interface WritableGithubProbeResult {
	host: string;
	repository: string;
	registeredCount: number;
	accounts: GithubAccount[];
	writable: GithubAccount[];
	denied: WritableGithubProbeFailure[];
	indeterminate: WritableGithubProbeFailure[];
	failures: WritableGithubProbeFailure[];
}

/**
 * Lists registered `gh` accounts for `host` once and probes each candidate in parallel
 * for `write` permission on `repository`.
 * Distinguishes definitive permission denials (404 after valid /user, or 200 without push/admin/maintain)
 * from indeterminate/transient failures (timeouts, 401/403/429/5xx, network or parse errors).
 */
export async function probeWritableGithubAccounts(
	host: string,
	repository: string,
	accounts?: GithubAccount[],
): Promise<WritableGithubProbeResult> {
	const canonicalHost = await resolveGhHost(host);
	const cleanRepo = validateRepositorySyntax(repository);
	const registered = await listGithubAccounts(canonicalHost);
	const candidates = accounts
		? accounts.flatMap((account) => {
			const matched = registered.find((a) => a.login === account.login)
				?? registered.find((a) => a.login.toLowerCase() === account.login.toLowerCase());
			return matched ? [matched] : [];
		})
		: registered;

	const settled = await Promise.all(
		candidates.map(async (account) => {
			try {
				await verifyAccountTokenAndRepo(canonicalHost, account.login, cleanRepo, "write");
				return { ok: true as const, account };
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				const kind: "denied" | "indeterminate" = error instanceof GithubRepoPermissionDeniedError
					? "denied"
					: "indeterminate";
				return { ok: false as const, login: account.login, kind, reason };
			}
		}),
	);

	const writable: GithubAccount[] = [];
	const denied: WritableGithubProbeFailure[] = [];
	const indeterminate: WritableGithubProbeFailure[] = [];
	const failures: WritableGithubProbeFailure[] = [];
	for (const item of settled) {
		if (item.ok) {
			writable.push(item.account);
		} else {
			const failure: WritableGithubProbeFailure = { login: item.login, kind: item.kind, reason: item.reason };
			failures.push(failure);
			if (item.kind === "denied") denied.push(failure);
			else indeterminate.push(failure);
		}
	}
	return {
		host: canonicalHost,
		repository: cleanRepo,
		registeredCount: registered.length,
		accounts: candidates,
		writable,
		denied,
		indeterminate,
		failures,
	};
}

export function formatNoWritableGithubAccountError(probe: WritableGithubProbeResult): string {
	if (probe.accounts.length === 0) {
		if (probe.registeredCount > 0) {
			return `None of the requested GitHub accounts are registered on host '${probe.host}'.`;
		}
		return `No registered gh accounts found for ${probe.host}. Run gh auth login -h ${probe.host} first.`;
	}
	const details = probe.failures.map((f) => `${f.login}: ${f.reason}`).join("; ");
	if (probe.indeterminate.length > 0) {
		return `Could not verify write permission on '${probe.repository}' (${probe.host}) because one or more GitHub account probes failed (${details}). Retry once GitHub CLI and network access are healthy.`;
	}
	return `No registered GitHub account on '${probe.host}' has write permission on '${probe.repository}' (${details}).`;
}

export function orderPreferredGithubAccounts(
	accounts: GithubAccount[],
	preferredLogins: Array<string | null | undefined>,
): GithubAccount[] {
	const ordered: GithubAccount[] = [];
	const seen = new Set<string>();
	const pushIfNew = (account: GithubAccount | undefined): void => {
		if (!account) return;
		const key = account.login.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		ordered.push(account);
	};
	for (const raw of preferredLogins) {
		const trimmed = raw?.trim();
		if (!trimmed) continue;
		const match = accounts.find((a) => a.login === trimmed)
			?? accounts.find((a) => a.login.toLowerCase() === trimmed.toLowerCase());
		pushIfNew(match);
	}
	for (const account of accounts) {
		if (account.active) pushIfNew(account);
	}
	for (const account of accounts) {
		pushIfNew(account);
	}
	return ordered;
}

function matchesTargetRepoArg(arg: string, canonicalHost: string, cleanRepo: string): boolean {
	if (arg.toLowerCase() === cleanRepo.toLowerCase()) return true;
	if (arg.toLowerCase() === `${canonicalHost}/${cleanRepo}`.toLowerCase()) return true;
	return false;
}

function validateWhitelistedGithubArgs(
	args: string[],
	canonicalHost: string,
	cleanRepo: string,
	requestedAccess?: "read" | "write",
): "read" | "write" {
	for (const arg of args) {
		if (typeof arg !== "string" || arg.includes("\0")) {
			throw new Error("Invalid gh argument.");
		}
	}
	// Whitelist exact PR-list shape constructed by githubClient.findPullRequests.
	if (
		args.length === 10
		&& args[0] === "pr"
		&& args[1] === "list"
		&& args[2] === "--repo"
		&& args[4] === "--head"
		&& args[6] === "--state"
		&& args[8] === "--json"
	) {
		const repoArg = args[3]!;
		const head = args[5]!;
		const state = args[7]!;
		const jsonFields = args[9]!;
		if (!matchesTargetRepoArg(repoArg, canonicalHost, cleanRepo)) {
			throw new Error(`Conflicting gh --repo target ${JSON.stringify(repoArg)} for expected ${cleanRepo}.`);
		}
		if (!head || head.startsWith("-")) {
			throw new Error("Invalid --head branch argument for gh pr list.");
		}
		if (state !== "all" && state !== "open" && state !== "closed" && state !== "merged") {
			throw new Error(`Unsupported --state ${JSON.stringify(state)} for gh pr list.`);
		}
		if (!SAFE_JSON_FIELDS_PATTERN.test(jsonFields)) {
			throw new Error("Invalid --json field list for gh pr list.");
		}
		return requestedAccess ?? "read";
	}

	// Whitelist exact PR-create shape constructed by githubClient.createPullRequest.
	if (
		args.length === 12
		&& args[0] === "pr"
		&& args[1] === "create"
		&& args[2] === "--repo"
		&& args[4] === "--head"
		&& args[6] === "--base"
		&& args[8] === "--title"
		&& args[10] === "--body"
	) {
		if (requestedAccess === "read") {
			throw new Error("gh pr create requires write access.");
		}
		const repoArg = args[3]!;
		const head = args[5]!;
		const base = args[7]!;
		const title = args[9]!;
		if (!matchesTargetRepoArg(repoArg, canonicalHost, cleanRepo)) {
			throw new Error(`Conflicting gh --repo target ${JSON.stringify(repoArg)} for expected ${cleanRepo}.`);
		}
		if (!head || head.startsWith("-") || !base || base.startsWith("-")) {
			throw new Error("Invalid --head or --base branch argument for gh pr create.");
		}
		if (!title.trim()) {
			throw new Error("PR title must not be empty.");
		}
		return "write";
	}

	throw new Error(`Unsupported gh command shape: ${args.slice(0, 3).join(" ")}`);
}

/**
 * Runs only exact whitelisted `gh pr list` / `gh pr create` commands using the verified bound identity.
 * Rejects invalid/conflicting arguments BEFORE resolving any credential.
 */
export async function runGithubCommand(
	identity: GithubIdentity,
	args: string[],
	options: { repository: string; access?: "read" | "write" | undefined },
): Promise<ProcessResult> {
	const parsedId = normalizeIdentityInput(identity);
	const cleanRepo = validateRepositorySyntax(options.repository);
	const canonicalHost = await resolveGhHost(parsedId.host);
	const effectiveAccess = validateWhitelistedGithubArgs(args, canonicalHost, cleanRepo, options.access);

	const verified = await verifyAndResolveToken(parsedId, cleanRepo, effectiveAccess);
	const env = buildGhTokenEnv(verified.host, verified.token);
	return await spawnProcess(
		["gh", ...args],
		{ env, timeoutMs: GITHUB_COMMAND_TIMEOUT_MS },
		{ token: verified.token, login: verified.login },
	);
}

function isExplicitLocalPath(raw: string): boolean {
	if (raw.startsWith("file://")) return true;
	if (/^[A-Za-z]:[/\\]/.test(raw)) return true;
	if (raw.startsWith("/") || raw.startsWith("./") || raw.startsWith("../") || raw === "." || raw === "..") return true;
	return false;
}

function parseRepoPathSegments(pathname: string): string {
	const cleaned = pathname.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
	return validateRepositorySyntax(cleaned);
}

async function parseRemoteTargetUrl(rawUrl: string, cwd: string): Promise<RemoteTargetSummary> {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		throw new Error("Remote URL must not be empty.");
	}

	if (trimmed.startsWith("file://")) {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw new Error("Malformed file:// remote URL.");
		}
		if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
			throw new Error("Unsupported remote file:// host.");
		}
		return { kind: "local", path: resolve(cwd, decodeURIComponent(parsed.pathname)) };
	}

	if (isExplicitLocalPath(trimmed)) {
		return { kind: "local", path: resolve(cwd, trimmed) };
	}

	if (trimmed.includes("://")) {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw new Error("Malformed remote URL.");
		}
		if (parsed.search || parsed.hash) {
			throw new Error("Remote URL must not contain query or fragment.");
		}
		if (parsed.password) {
			throw new Error("Remote URL must not contain embedded password.");
		}
		if (parsed.protocol === "https:") {
			const hostWithPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
			const canonicalHost = await resolveGhHost(hostWithPort);
			const repository = parseRepoPathSegments(parsed.pathname);
			return { kind: "remote", host: canonicalHost, repository, transport: "https" };
		}
		if (parsed.protocol === "ssh:") {
			// SSH port (e.g. ssh://git@ssh.github.com:443/...) is never an HTTPS API port.
			const canonicalHost = await resolveGhHost(parsed.hostname);
			const repository = parseRepoPathSegments(parsed.pathname);
			return { kind: "remote", host: canonicalHost, repository, transport: "ssh" };
		}
		throw new Error(`Unsupported remote transport '${parsed.protocol}'; only HTTPS, SSH, or local fixture paths are allowed.`);
	}

	if (trimmed.includes("::") || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
		const scheme = trimmed.split(/[:/]/)[0] || "unknown";
		throw new Error(`Unsupported remote transport (${JSON.stringify(scheme)}).`);
	}

	// SCP-like SSH syntax: [user@]host:owner/repo[.git]
	const scp = /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9._-]+):(.+)$/.exec(trimmed);
	if (scp) {
		const rawHost = scp[2]!;
		const rawPath = scp[3]!;
		const canonicalHost = await resolveGhHost(rawHost);
		const repository = parseRepoPathSegments(rawPath);
		return { kind: "remote", host: canonicalHost, repository, transport: "ssh" };
	}

	// Relative local path without explicit ./ prefix (only if it actually exists locally).
	if (!trimmed.includes(":") && !trimmed.includes("@")) {
		const candidate = resolve(cwd, trimmed);
		if (existsSync(candidate)) {
			return { kind: "local", path: candidate };
		}
	}

	throw new Error("Unsupported or unrecognized remote URL.");
}

async function gitConfigGetAllLocal(cwd: string, key: string): Promise<string[]> {
	const res = await spawnProcess(
		["git", "-C", cwd, "config", "--get-all", key],
		{ env: buildGitNetworkEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
	);
	if (res.code !== 0) return [];
	return res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

async function gitConfigGetRegexpLocal(cwd: string, pattern: string): Promise<Array<{ key: string; value: string }>> {
	const res = await spawnProcess(
		["git", "-C", cwd, "config", "--get-regexp", pattern],
		{ env: buildGitNetworkEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
	);
	if (res.code !== 0) return [];
	const out: Array<{ key: string; value: string }> = [];
	for (const line of res.stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const spaceIdx = line.search(/\s/);
		if (spaceIdx === -1) {
			out.push({ key: line.trim(), value: "" });
		} else {
			out.push({ key: line.slice(0, spaceIdx), value: line.slice(spaceIdx + 1).trim() });
		}
	}
	return out;
}

async function gitRemoteGetUrlsLocal(cwd: string, remote: string, push: boolean): Promise<string[]> {
	const args = ["git", "-C", cwd, "remote", "get-url", ...(push ? ["--push"] : []), "--all", "--", remote];
	const res = await spawnProcess(args, { env: buildGitNetworkEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS });
	if (res.code !== 0) {
		throw new Error(`Failed to resolve ${push ? "push" : "fetch"} URL for remote '${redactUrlUserinfo(remote)}': ${res.stderr.trim() || `exit ${res.code}`}`);
	}
	return res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

const NETWORK_PROTECTION_FLAGS = [
	"-c", "credential.useHttpPath=true",
	"-c", "http.sslVerify=true",
	"-c", "http.followRedirects=false",
];

async function gitConfigGetUrlMatch(cwd: string, key: string, targetHttpsUrl: string): Promise<ProcessResult> {
	return await spawnProcess(
		["git", "-C", cwd, ...NETWORK_PROTECTION_FLAGS, "config", "--get-urlmatch", key, targetHttpsUrl],
		{ env: buildGitNetworkEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
	);
}

function isGitConfigTruthy(raw: string): boolean {
	const lower = raw.trim().toLowerCase();
	return lower === "true" || lower === "1" || lower === "yes" || lower === "on";
}

function isGitConfigFalsy(raw: string): boolean {
	const lower = raw.trim().toLowerCase();
	return lower === "false" || lower === "0" || lower === "no" || lower === "off";
}

async function inspectAndCollectLocalGitConfigConflicts(
	cwd: string,
	targetHttpsUrl: string,
	targetHost: string,
	targetRepo: string,
): Promise<{ extraClearHelperKeys: string[] }> {
	const targetBareUrl = `https://${targetHost}/${targetRepo}`;

	// 1. Reject local url.<base>.insteadOf / pushInsteadOf rules that match our target HTTPS URL (static label; keys/values may hold userinfo).
	const urlRules = await gitConfigGetRegexpLocal(cwd, "^url\\..*\\.(insteadOf|pushInsteadOf)$");
	for (const { value } of urlRules) {
		if (!value) continue;
		const valLower = value.toLowerCase();
		if (
			`${targetHttpsUrl}/`.toLowerCase().startsWith(valLower)
			|| `${targetBareUrl}/`.toLowerCase().startsWith(valLower)
		) {
			throw new Error(`Conflicting local Git URL rewrite rule (url.*.insteadOf/pushInsteadOf) matches target '${targetHost}/${targetRepo}'.`);
		}
	}

	// 2. Evaluate effective URL-matched security settings under exact sanitized network env + protection flags.
	// Git's --get-urlmatch normalizes default port :443 and URL specificity rules accurately.
	const [sslRes, redirRes, useHttpPathRes, effectiveHeaderRes, extraHeaders] = await Promise.all([
		gitConfigGetUrlMatch(cwd, "http.sslVerify", targetHttpsUrl),
		gitConfigGetUrlMatch(cwd, "http.followRedirects", targetHttpsUrl),
		gitConfigGetUrlMatch(cwd, "credential.useHttpPath", targetHttpsUrl),
		gitConfigGetUrlMatch(cwd, "http.extraHeader", targetHttpsUrl),
		gitConfigGetRegexpLocal(cwd, "^http\\.(.*\\.)?extraheader$"),
	]);

	if (sslRes.code !== 0 || !isGitConfigTruthy(sslRes.stdout)) {
		throw new Error("Conflicting local Git config disables TLS verification (http.sslVerify).");
	}
	if (redirRes.code !== 0 || !isGitConfigFalsy(redirRes.stdout)) {
		throw new Error("Conflicting local Git config enables HTTP redirects (http.followRedirects).");
	}
	if (useHttpPathRes.code !== 0 || !isGitConfigTruthy(useHttpPathRes.stdout)) {
		throw new Error("Conflicting local Git config disables credential.useHttpPath.");
	}
	if (effectiveHeaderRes.code === 0 && effectiveHeaderRes.stdout.trim() !== "") {
		throw new Error("Conflicting local Git HTTP header config (http.extraHeader) is disallowed during credentialed operation.");
	}
	for (const { key, value } of extraHeaders) {
		const lowerKey = key.toLowerCase();
		if (lowerKey === "http.extraheader" || /^authorization\s*:/i.test(value)) {
			throw new Error("Conflicting local Git HTTP header config (http.extraHeader) is disallowed during credentialed operation.");
		}
	}

	const credHelpers = await gitConfigGetRegexpLocal(cwd, "^credential\\..+\\.helper$");
	const extraClearHelperKeys: string[] = [];
	for (const { key } of credHelpers) {
		if (!extraClearHelperKeys.includes(key)) {
			extraClearHelperKeys.push(key);
		}
	}

	return { extraClearHelperKeys };
}

interface ParsedLsRemoteArgs {
	kind: "ls-remote";
	flags: string[];
	target: string;
	patterns: string[];
}

interface ParsedFetchArgs {
	kind: "fetch";
	flags: string[];
	target: string;
	refspecs: string[];
}

interface ParsedPushArgs {
	kind: "push";
	flags: string[];
	target: string;
	refspecs: string[];
	setUpstream: boolean;
	dryRun: boolean;
}

function parseLsRemoteArgs(args: string[]): ParsedLsRemoteArgs {
	const flags: string[] = [];
	const positionals: string[] = [];
	let endOfOpts = false;
	for (const arg of args.slice(1)) {
		if (!endOfOpts && arg === "--") {
			endOfOpts = true;
			continue;
		}
		if (!endOfOpts && arg.startsWith("-")) {
			if (arg === "--heads" || arg === "-h" || arg === "--tags" || arg === "-t" || arg === "--refs" || arg === "--exit-code" || arg === "--quiet" || arg === "-q") {
				flags.push(arg);
				continue;
			}
			throw new Error(`Unsupported or disallowed git ls-remote flag: ${JSON.stringify(arg)}`);
		}
		positionals.push(arg);
	}
	const target = positionals[0];
	if (!target) {
		throw new Error("git ls-remote requires a remote or repository target.");
	}
	return { kind: "ls-remote", flags, target, patterns: positionals.slice(1) };
}

function parseFetchArgs(args: string[]): ParsedFetchArgs {
	const flags: string[] = [];
	const positionals: string[] = [];
	let endOfOpts = false;
	for (const arg of args.slice(1)) {
		if (!endOfOpts && arg === "--") {
			endOfOpts = true;
			continue;
		}
		if (!endOfOpts && arg.startsWith("-")) {
			if (
				arg === "--no-tags"
				|| arg === "--tags"
				|| arg === "-t"
				|| arg === "--no-write-fetch-head"
				|| arg === "--prune"
				|| arg === "-p"
				|| arg === "--prune-tags"
				|| arg === "-P"
				|| arg === "--force"
				|| arg === "-f"
				|| arg === "--quiet"
				|| arg === "-q"
				|| arg === "--no-recurse-submodules"
				|| /^--depth=\d+$/.test(arg)
			) {
				flags.push(arg);
				continue;
			}
			throw new Error(`Unsupported or disallowed git fetch flag: ${JSON.stringify(arg)}`);
		}
		positionals.push(arg);
	}
	const target = positionals[0];
	if (!target) {
		throw new Error("git fetch requires a remote or repository target.");
	}
	return { kind: "fetch", flags, target, refspecs: positionals.slice(1) };
}

function parsePushArgs(args: string[]): ParsedPushArgs {
	const flags: string[] = [];
	const positionals: string[] = [];
	let setUpstream = false;
	let dryRun = false;
	let endOfOpts = false;
	for (const arg of args.slice(1)) {
		if (!endOfOpts && arg === "--") {
			endOfOpts = true;
			continue;
		}
		if (!endOfOpts && arg.startsWith("-")) {
			if (arg === "-u" || arg === "--set-upstream") {
				setUpstream = true;
				continue;
			}
			if (arg === "--dry-run" || arg === "-n") {
				dryRun = true;
				flags.push(arg);
				continue;
			}
			if (
				arg === "--force"
				|| arg === "-f"
				|| arg === "--force-with-lease"
				|| /^--force-with-lease=.+$/.test(arg)
				|| arg === "--atomic"
				|| arg === "--quiet"
				|| arg === "-q"
				|| arg === "--porcelain"
			) {
				flags.push(arg);
				continue;
			}
			throw new Error(`Unsupported or disallowed git push flag: ${JSON.stringify(arg)}`);
		}
		positionals.push(arg);
	}
	const target = positionals[0];
	const refspecs = positionals.slice(1);
	if (!target) {
		throw new Error("git push requires a remote or repository target.");
	}
	if (refspecs.length === 0) {
		throw new Error("git push requires explicit refspec(s).");
	}
	for (const spec of refspecs) {
		const cleaned = spec.startsWith("+") ? spec.slice(1) : spec;
		if (!cleaned || cleaned.startsWith(":") || cleaned.includes("*")) {
			throw new Error(`Unsupported git push refspec: ${JSON.stringify(spec)}`);
		}
	}
	return { kind: "push", flags, target, refspecs, setUpstream, dryRun };
}

function validateRemoteSubcommand(rest: string[]): void {
	if (rest.length === 0) return;
	const first = rest[0]!;
	if (first === "-v" || first === "--verbose") {
		if (rest.length === 1) return;
		throw new Error(`Unsupported git remote arguments: ${rest.join(" ")}`);
	}
	if (first === "get-url") {
		let endOfOpts = false;
		let positionals = 0;
		for (const arg of rest.slice(1)) {
			if (!endOfOpts && arg === "--") {
				endOfOpts = true;
				continue;
			}
			if (!endOfOpts && arg.startsWith("-")) {
				if (arg === "--push" || arg === "--all") continue;
				throw new Error(`Unsupported git remote get-url flag: ${JSON.stringify(arg)}`);
			}
			positionals++;
		}
		if (positionals !== 1) {
			throw new Error("git remote get-url requires exactly one remote name.");
		}
		return;
	}
	if (first === "show") {
		let hasNoNetwork = false;
		let endOfOpts = false;
		let positionals = 0;
		for (const arg of rest.slice(1)) {
			if (!endOfOpts && arg === "--") {
				endOfOpts = true;
				continue;
			}
			if (!endOfOpts && arg.startsWith("-")) {
				if (arg === "-n") {
					hasNoNetwork = true;
					continue;
				}
				throw new Error(`Unsupported git remote show flag: ${JSON.stringify(arg)}`);
			}
			positionals++;
		}
		if (hasNoNetwork && positionals === 1) return;
		throw new Error("git remote show is only allowed with -n and a remote name.");
	}
	throw new Error(`Unsupported or network-capable git remote subcommand: ${rest.join(" ")}`);
}

const CONFIG_READ_ONLY_FLAGS: Record<string, true> = {
	"--get": true,
	"--get-all": true,
	"--get-regexp": true,
	"--get-urlmatch": true,
	"--list": true,
	"-l": true,
	"--bool": true,
	"--int": true,
	"--bool-or-int": true,
	"--path": true,
	"--expiry-date": true,
	"--null": true,
	"-z": true,
	"--local": true,
	"--show-origin": true,
	"--show-scope": true,
	"--includes": true,
	"--no-includes": true,
	"--name-only": true,
};

function validateConfigSubcommand(rest: string[]): void {
	let hasReadMode = false;
	let hasListMode = false;
	let hasWriteMode = false;
	let endOfOpts = false;
	const positionals: string[] = [];

	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!endOfOpts && arg === "--") {
			endOfOpts = true;
			continue;
		}
		if (!endOfOpts && arg.startsWith("-")) {
			if (
				arg === "--global"
				|| arg === "--system"
				|| arg === "--file"
				|| arg === "-f"
				|| arg.startsWith("--file=")
				|| arg === "--blob"
				|| arg.startsWith("--blob=")
				|| arg === "--edit"
				|| arg === "-e"
				|| arg === "--rename-section"
				|| arg === "--remove-section"
			) {
				throw new Error(`Disallowed git config flag: ${JSON.stringify(arg)}`);
			}
			if (arg === "--default") {
				i++;
				continue;
			}
			if (arg.startsWith("--default=")) continue;
			if (arg === "--unset" || arg === "--unset-all" || arg === "--replace-all" || arg === "--add") {
				hasWriteMode = true;
				continue;
			}
			if (arg === "--list" || arg === "-l") {
				hasListMode = true;
				hasReadMode = true;
				continue;
			}
			if (arg === "--get" || arg === "--get-all" || arg === "--get-regexp" || arg === "--get-urlmatch") {
				hasReadMode = true;
				continue;
			}
			if (CONFIG_READ_ONLY_FLAGS[arg]) continue;
			throw new Error(`Unsupported git config flag: ${JSON.stringify(arg)}`);
		}
		positionals.push(arg);
	}

	if (hasReadMode && hasWriteMode) {
		throw new Error("Conflicting read and write flags in git config.");
	}
	if (hasListMode) {
		if (positionals.length > 0) {
			throw new Error("git config --list does not accept positional arguments.");
		}
		return;
	}
	if (hasReadMode) {
		if (positionals.length < 1) {
			throw new Error("git config read requires a key or pattern.");
		}
		return;
	}
	if (hasWriteMode || positionals.length >= 2) {
		const key = positionals[0] ?? "";
		if (!/^branch\..+\.(remote|merge|rebase|pushRemote)$/i.test(key)) {
			throw new Error(`Local git config writes are restricted to branch.* tracking keys; disallowed key ${JSON.stringify(key)}.`);
		}
		return;
	}
	if (positionals.length === 1) {
		return; // Single-arg `git config <key>` is a read.
	}
	throw new Error("git config requires a key or read flag.");
}

function splitLeadingGitGlobalFlags(args: string[]): { prefixArgs: string[]; subcommand: string; restArgs: string[]; hasConfigOverride: boolean } {
	const prefixArgs: string[] = [];
	let hasConfigOverride = false;
	let i = 0;
	while (i < args.length) {
		const arg = args[i]!;
		if (arg === "--no-optional-locks" || arg === "--no-pager" || arg === "--literal-pathspecs") {
			prefixArgs.push(arg);
			i++;
			continue;
		}
		if (arg === "-c") {
			const next = args[i + 1];
			if (!next) throw new Error("Missing argument after -c.");
			const lower = next.toLowerCase();
			if (UNSAFE_LOCAL_CONFIG_KEYS.some((prefix) => lower.startsWith(prefix))) {
				throw new Error(`Disallowed git -c configuration override: ${next.split("=")[0]}`);
			}
			hasConfigOverride = true;
			prefixArgs.push(arg, next);
			i += 2;
			continue;
		}
		if (arg === "-C") {
			const next = args[i + 1];
			if (!next) throw new Error("Missing argument after -C.");
			hasConfigOverride = true;
			prefixArgs.push(arg, next);
			i += 2;
			continue;
		}
		if (arg.startsWith("-")) {
			if (arg === "--version" || arg === "-v") {
				return { prefixArgs, subcommand: "version", restArgs: [], hasConfigOverride };
			}
			throw new Error(`Unsupported leading git flag: ${JSON.stringify(arg)}`);
		}
		return { prefixArgs, subcommand: arg, restArgs: args.slice(i + 1), hasConfigOverride };
	}
	throw new Error("Missing git subcommand.");
}

async function resolvePushUpstreamTargets(
	cwd: string,
	refspecs: string[],
): Promise<Array<{ localBranch: string; remoteBranch: string; commitSha: string }>> {
	const results: Array<{ localBranch: string; remoteBranch: string; commitSha: string }> = [];
	for (const rawSpec of refspecs) {
		const spec = rawSpec.startsWith("+") ? rawSpec.slice(1) : rawSpec;
		const colonIdx = spec.indexOf(":");
		const srcRaw = colonIdx >= 0 ? spec.slice(0, colonIdx) : spec;
		const dstRaw = colonIdx >= 0 ? spec.slice(colonIdx + 1) : spec;
		if (!srcRaw || !dstRaw) continue;

		const remoteBranch = dstRaw.startsWith("refs/heads/")
			? dstRaw.slice("refs/heads/".length)
			: dstRaw.startsWith("refs/")
				? ""
				: dstRaw;
		if (!remoteBranch) continue;

		const revRes = await spawnProcess(
			["git", "-C", cwd, "rev-parse", "--verify", `${srcRaw}^{commit}`],
			{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
		);
		if (revRes.code !== 0) continue;
		const commitSha = revRes.stdout.trim();
		if (!HEX_SHA_PATTERN.test(commitSha)) continue;

		let localBranch: string | null = null;
		const srcBranchCandidate = srcRaw.startsWith("refs/heads/") ? srcRaw.slice("refs/heads/".length) : srcRaw;
		if (!HEX_SHA_PATTERN.test(srcRaw) && srcRaw !== "HEAD") {
			const checkSrc = await spawnProcess(
				["git", "-C", cwd, "show-ref", "--verify", "--quiet", `refs/heads/${srcBranchCandidate}`],
				{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
			);
			if (checkSrc.code === 0) localBranch = srcBranchCandidate;
		} else if (srcRaw === "HEAD") {
			const headBranch = await spawnProcess(
				["git", "-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"],
				{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
			);
			if (headBranch.code === 0 && headBranch.stdout.trim()) {
				localBranch = headBranch.stdout.trim();
			}
		}
		if (!localBranch) {
			const checkDst = await spawnProcess(
				["git", "-C", cwd, "show-ref", "--verify", "--quiet", `refs/heads/${remoteBranch}`],
				{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
			);
			if (checkDst.code === 0) localBranch = remoteBranch;
		}
		if (localBranch) {
			results.push({ localBranch, remoteBranch, commitSha });
		}
	}
	return results;
}

/**
 * Sets `branch.<branch>.remote` and `branch.<branch>.merge` to a named remote (never a URL),
 * and optionally records the remote-tracking ref when `commitSha` is provided.
 * Safe for both post-push `-u` application and reconciliation of confirmed pushes.
 */
export async function setBranchUpstream(
	cwd: string,
	branch: string,
	remote: string,
	remoteBranch = branch,
	commitSha?: string,
): Promise<void> {
	const cleanRemote = remote.trim();
	if (!cleanRemote || !SAFE_REMOTE_NAME_PATTERN.test(cleanRemote) || cleanRemote.includes("://")) {
		throw new Error(`Invalid named remote for upstream tracking: ${JSON.stringify(remote)}`);
	}
	const cleanBranch = branch.trim();
	const cleanRemoteBranch = remoteBranch.trim();
	const checkLocal = await spawnProcess(
		["git", "-C", cwd, "check-ref-format", "--branch", cleanBranch],
		{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
	);
	if (checkLocal.code !== 0) {
		throw new Error(`Invalid local branch name: ${JSON.stringify(branch)}`);
	}
	const checkRemote = await spawnProcess(
		["git", "-C", cwd, "check-ref-format", "--branch", cleanRemoteBranch],
		{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
	);
	if (checkRemote.code !== 0) {
		throw new Error(`Invalid remote branch name: ${JSON.stringify(remoteBranch)}`);
	}
	const remoteUrls = await gitConfigGetAllLocal(cwd, `remote.${cleanRemote}.url`);
	if (remoteUrls.length === 0) {
		throw new Error(`Remote '${cleanRemote}' is not configured in repository.`);
	}
	if (commitSha) {
		const cleanSha = commitSha.trim();
		if (!HEX_SHA_PATTERN.test(cleanSha)) {
			throw new Error(`Invalid commit SHA for remote tracking ref: ${JSON.stringify(commitSha)}`);
		}
		const upd = await spawnProcess(
			["git", "-C", cwd, "update-ref", `refs/remotes/${cleanRemote}/${cleanRemoteBranch}`, cleanSha],
			{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
		);
		if (upd.code !== 0) {
			throw new Error(`Failed to update remote-tracking ref: ${upd.stderr.trim() || `exit ${upd.code}`}`);
		}
	}
	const setRemote = await spawnProcess(
		["git", "-C", cwd, "config", `branch.${cleanBranch}.remote`, cleanRemote],
		{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
	);
	if (setRemote.code !== 0) {
		throw new Error(`Failed to set branch.${cleanBranch}.remote: ${setRemote.stderr.trim() || `exit ${setRemote.code}`}`);
	}
	const setMerge = await spawnProcess(
		["git", "-C", cwd, "config", `branch.${cleanBranch}.merge`, `refs/heads/${cleanRemoteBranch}`],
		{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
	);
	if (setMerge.code !== 0) {
		throw new Error(`Failed to set branch.${cleanBranch}.merge: ${setMerge.stderr.trim() || `exit ${setMerge.code}`}`);
	}
}

async function resolveAndValidateNetworkTarget(
	cwd: string,
	target: string,
	options?: RunGitCommandOptions,
): Promise<
	| {
		kind: "local";
		namedRemote: string | null;
		effectiveTarget: string;
		configuredFetchRefspecs: string[];
	}
	| {
		kind: "remote";
		namedRemote: string | null;
		host: string;
		repository: string;
		transport: "https" | "ssh";
		httpsUrl: string;
		configuredFetchRefspecs: string[];
	}
> {
	const safeTarget = redactUrlUserinfo(target);
	if (options?.remote !== undefined && target !== options.remote) {
		throw new Error(`Git remote target mismatch: expected '${options.remote}', got '${safeTarget}'.`);
	}

	const rawFetchUrls = await gitConfigGetAllLocal(cwd, `remote.${target}.url`);
	const isNamedRemote = rawFetchUrls.length > 0;

	let fetchCandidates: RemoteTargetSummary[];
	let pushCandidates: RemoteTargetSummary[];
	let configuredFetchRefspecs: string[] = [];

	if (isNamedRemote) {
		const rawPushUrls = await gitConfigGetAllLocal(cwd, `remote.${target}.pushurl`);
		const effectiveFetchUrls = await gitRemoteGetUrlsLocal(cwd, target, false);
		const effectivePushUrls = await gitRemoteGetUrlsLocal(cwd, target, true);

		const parsedRawFetch = await Promise.all(rawFetchUrls.map((u) => parseRemoteTargetUrl(u, cwd)));
		const parsedRawPush = await Promise.all(rawPushUrls.map((u) => parseRemoteTargetUrl(u, cwd)));
		fetchCandidates = await Promise.all(effectiveFetchUrls.map((u) => parseRemoteTargetUrl(u, cwd)));
		pushCandidates = await Promise.all(effectivePushUrls.map((u) => parseRemoteTargetUrl(u, cwd)));

		// Verify raw configured fetch/push URLs match their own effective resolved URLs (no silent rewrite).
		const compareRawToEffective = (rawTargets: RemoteTargetSummary[], effectiveTargets: RemoteTargetSummary[], label: string) => {
			const eff = effectiveTargets[0];
			if (!eff) return;
			for (const rawTarget of rawTargets) {
				if (rawTarget.kind !== eff.kind) {
					throw new Error(`Remote '${safeTarget}' ${label} configuration mixes local and remote transports.`);
				}
				if (rawTarget.kind === "local" && eff.kind === "local") {
					if (rawTarget.path !== eff.path) {
						throw new Error(`Remote '${safeTarget}' ${label} URL was rewritten.`);
					}
				} else if (rawTarget.kind === "remote" && eff.kind === "remote") {
					if (rawTarget.host !== eff.host || rawTarget.repository.toLowerCase() !== eff.repository.toLowerCase()) {
						throw new Error(
							`Remote '${safeTarget}' ${label} URL was rewritten from '${rawTarget.host}/${rawTarget.repository}' to '${eff.host}/${eff.repository}'.`,
						);
					}
				}
			}
		};
		compareRawToEffective(parsedRawFetch, fetchCandidates, "fetch");
		compareRawToEffective(parsedRawPush, pushCandidates, "push");
		configuredFetchRefspecs = await gitConfigGetAllLocal(cwd, `remote.${target}.fetch`);
	} else {
		const parsed = await parseRemoteTargetUrl(target, cwd);
		fetchCandidates = [parsed];
		pushCandidates = [parsed];
	}

	const allTargets = [...fetchCandidates, ...pushCandidates];
	if (allTargets.length === 0) {
		throw new Error(`No URLs resolved for remote target '${safeTarget}'.`);
	}

	const first = allTargets[0]!;
	if (first.kind === "local") {
		for (const candidate of allTargets) {
			if (candidate.kind !== "local" || candidate.path !== first.path) {
				throw new Error(`Remote '${safeTarget}' fetch and push URLs do not match the same local repository path.`);
			}
		}
		return {
			kind: "local",
			namedRemote: isNamedRemote ? target : null,
			effectiveTarget: isNamedRemote ? target : first.path,
			configuredFetchRefspecs,
		};
	}

	for (const candidate of allTargets) {
		if (
			candidate.kind !== "remote"
			|| candidate.host !== first.host
			|| candidate.repository.toLowerCase() !== first.repository.toLowerCase()
		) {
			throw new Error(`Remote '${safeTarget}' fetch and push URLs do not resolve to the same canonical host and repository.`);
		}
	}

	if (options?.repository !== undefined) {
		const expectedRepo = validateRepositorySyntax(options.repository);
		if (first.repository.toLowerCase() !== expectedRepo.toLowerCase()) {
			throw new Error(
				`Remote '${safeTarget}' repository '${first.repository}' does not match expected project repository '${expectedRepo}'.`,
			);
		}
	}

	if (options?.host !== undefined) {
		const expectedHost = await resolveGhHost(options.host);
		if (first.host !== expectedHost) {
			throw new Error(`Remote '${safeTarget}' host '${first.host}' does not match expected host '${expectedHost}'.`);
		}
	}

	const canonicalRepo = options?.repository ? validateRepositorySyntax(options.repository) : first.repository;
	const httpsUrl = `https://${first.host}/${canonicalRepo}.git`;
	return {
		kind: "remote",
		namedRemote: isNamedRemote ? target : null,
		host: first.host,
		repository: canonicalRepo,
		transport: first.transport,
		httpsUrl,
		configuredFetchRefspecs,
	};
}

/**
 * Inspects a Git remote name or URL in `cwd`, returning whether it is a local fixture path
 * or a canonical remote `{ host, repository, transport }`. Fails closed on mismatched fetch/push URLs.
 */
export async function inspectGitRemoteTarget(cwd: string, target: string): Promise<RemoteTargetSummary> {
	const resolved = await resolveAndValidateNetworkTarget(cwd, target);
	if (resolved.kind === "local") {
		return { kind: "local", path: resolved.effectiveTarget };
	}
	return {
		kind: "remote",
		host: resolved.host,
		repository: resolved.repository,
		transport: resolved.transport,
	};
}

function extractProxySecrets(httpProxy: string | null): string[] {
	if (!httpProxy) return [];
	const secrets: string[] = [];
	try {
		const parsed = new URL(httpProxy);
		if (parsed.password) {
			secrets.push(parsed.password);
			try {
				secrets.push(decodeURIComponent(parsed.password));
			} catch { /* ignore */ }
			if (parsed.username) {
				secrets.push(Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`, "utf8").toString("base64"));
			}
		}
	} catch { /* ignore */ }
	return secrets;
}

async function readTrustedGlobalNetworkSettings(
	cwd: string,
	targetHttpsUrl?: string,
): Promise<{ hooksPath: string | null; httpProxy: string | null }> {
	const readEnv = buildScrubbedBaseEnv();
	const [hooksRes, proxyRes] = await Promise.all([
		spawnProcess(
			["git", "-C", cwd, "config", "--get", "core.hooksPath"],
			{ env: readEnv, timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
		),
		targetHttpsUrl
			? spawnProcess(
				["git", "-C", cwd, "config", "--get-urlmatch", "http.proxy", targetHttpsUrl],
				{ env: readEnv, timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS, rawStdout: true },
			)
			: Promise.resolve(null),
	]);
	const hooksPath = hooksRes.code === 0 ? hooksRes.stdout.trim() || null : null;
	const httpProxy = proxyRes && proxyRes.code === 0 ? proxyRes.stdout.trim() || null : null;
	return { hooksPath, httpProxy };
}

async function executeConstrainedNetworkGit(
	cwd: string,
	parsed: ParsedLsRemoteArgs | ParsedFetchArgs | ParsedPushArgs,
	options?: RunGitCommandOptions,
): Promise<ProcessResult> {
	const resolved = await resolveAndValidateNetworkTarget(cwd, parsed.target, options);

	if (resolved.kind === "local") {
		// Real local fixture remotes execute without GitHub credentials, with network env scrubbed.
		const trusted = await readTrustedGlobalNetworkSettings(cwd);
		const configEnvFlags: string[] = [];
		const extraEnv: Record<string, string> = {};
		if (trusted.hooksPath) {
			configEnvFlags.push(`--config-env=core.hooksPath=OMP_FF_GIT_HOOKS_PATH`);
			extraEnv.OMP_FF_GIT_HOOKS_PATH = trusted.hooksPath;
		}
		const localTargetArgs: string[] = [];
		if (parsed.kind === "ls-remote") {
			localTargetArgs.push("ls-remote", ...parsed.flags, "--", resolved.effectiveTarget, ...parsed.patterns);
		} else if (parsed.kind === "fetch") {
			localTargetArgs.push("fetch", ...parsed.flags, "--", resolved.effectiveTarget, ...parsed.refspecs);
		} else {
			if (parsed.setUpstream && resolved.namedRemote) {
				localTargetArgs.push("push", ...parsed.flags, "-u", "--", resolved.effectiveTarget, ...parsed.refspecs);
			} else {
				localTargetArgs.push("push", ...parsed.flags, "--", resolved.effectiveTarget, ...parsed.refspecs);
			}
		}
		return await spawnProcess(
			["git", "-C", cwd, ...configEnvFlags, ...localTargetArgs],
			{ env: buildGitNetworkEnv(extraEnv), timeoutMs: GIT_NETWORK_COMMAND_TIMEOUT_MS },
		);
	}

	// Remote HTTPS/SSH target: validate identity + local config conflicts BEFORE resolving any token!
	const parsedId = normalizeIdentityInput(options?.identity);
	const identityHost = await resolveGhHost(parsedId.host);
	if (identityHost !== resolved.host) {
		throw new Error(`Bound GitHub identity host '${identityHost}' does not match remote target host '${resolved.host}'.`);
	}

	const { extraClearHelperKeys } = await inspectAndCollectLocalGitConfigConflicts(
		cwd,
		resolved.httpsUrl,
		resolved.host,
		resolved.repository,
	);

	// Read minimal trusted non-auth global/effective settings (core.hooksPath, http.proxy) BEFORE token lookup.
	const trusted = await readTrustedGlobalNetworkSettings(cwd, resolved.httpsUrl);

	const requiredAccess: "read" | "write" = parsed.kind === "push" ? "write" : "read";
	const verified = await verifyAndResolveToken(parsedId, resolved.repository, requiredAccess);

	const gitConfigFlags = [
		...NETWORK_PROTECTION_FLAGS,
		...extraClearHelperKeys.flatMap((key) => ["-c", `${key}=`]),
		"-c", "credential.helper=",
		"-c", `credential.helper=${FIXED_CREDENTIAL_HELPER}`,
	];
	const extraEnv: Record<string, string> = {
		GIT_ALLOW_PROTOCOL: "https",
		OMP_FF_CRED_HOST: verified.host,
		OMP_FF_CRED_PATH: `${resolved.repository}.git`,
		OMP_FF_CRED_USER: verified.login,
		OMP_FF_CRED_TOKEN: verified.token,
		...(verified.host === "github.com" || verified.host.endsWith(".ghe.com")
			? { GH_TOKEN: verified.token }
			: { GH_ENTERPRISE_TOKEN: verified.token }),
		GH_HOST: verified.host,
		GH_REPO: `${verified.host}/${resolved.repository}`,
	};
	if (trusted.hooksPath) {
		gitConfigFlags.push("--config-env=core.hooksPath=OMP_FF_GIT_HOOKS_PATH");
		extraEnv.OMP_FF_GIT_HOOKS_PATH = trusted.hooksPath;
	}
	if (trusted.httpProxy) {
		gitConfigFlags.push("--config-env=http.proxy=OMP_FF_GIT_HTTP_PROXY");
		extraEnv.OMP_FF_GIT_HTTP_PROXY = trusted.httpProxy;
	}

	const gitCmdArgs: string[] = [];
	if (parsed.kind === "ls-remote") {
		gitCmdArgs.push("ls-remote", ...parsed.flags, "--", resolved.httpsUrl, ...parsed.patterns);
	} else if (parsed.kind === "fetch") {
		if (parsed.refspecs.length === 0) {
			gitCmdArgs.push("fetch", ...parsed.flags, "--", resolved.httpsUrl, ...resolved.configuredFetchRefspecs);
		} else {
			const refmapFlags = resolved.configuredFetchRefspecs.map((spec) => `--refmap=${spec}`);
			gitCmdArgs.push("fetch", ...parsed.flags, ...refmapFlags, "--", resolved.httpsUrl, ...parsed.refspecs);
		}
	} else {
		// Strip -u / --set-upstream from URL push so Git never stores the explicit HTTPS URL in branch.*.remote.
		gitCmdArgs.push("push", ...parsed.flags, "--", resolved.httpsUrl, ...parsed.refspecs);
	}

	const secret = { token: verified.token, login: verified.login, extraSecrets: extractProxySecrets(trusted.httpProxy) };
	const networkEnv = buildGitNetworkEnv(extraEnv);

	const res = await spawnProcess(
		["git", "-C", cwd, ...gitConfigFlags, ...gitCmdArgs],
		{ env: networkEnv, timeoutMs: GIT_NETWORK_COMMAND_TIMEOUT_MS },
		secret,
	);

	if (parsed.kind === "push" && parsed.setUpstream && resolved.namedRemote && !parsed.dryRun && res.code === 0) {
		const upstreamTargets = await resolvePushUpstreamTargets(cwd, parsed.refspecs);
		for (const item of upstreamTargets) {
			await setBranchUpstream(cwd, item.localBranch, resolved.namedRemote, item.remoteBranch, item.commitSha);
		}
	}

	return res;
}
/**
 * Runs a local Git command directly, or dispatches `fetch`, `ls-remote`, and `push`
 * through constrained, identity-pinned HTTPS transport with isolated credentials.
 */
export async function runGitCommand(
	cwd: string,
	args: string[],
	options?: RunGitCommandOptions,
): Promise<ProcessResult> {
	for (const arg of args) {
		if (typeof arg !== "string" || arg.includes("\0")) {
			throw new Error("Invalid git argument.");
		}
	}

	const { prefixArgs, subcommand, restArgs, hasConfigOverride } = splitLeadingGitGlobalFlags(args);

	if (subcommand === "fetch" || subcommand === "ls-remote" || subcommand === "push") {
		if (hasConfigOverride) {
			throw new Error(`Leading git -c/-C flags are disallowed for network command '${subcommand}'.`);
		}
		const fullCmd = [subcommand, ...restArgs];
		const parsed = subcommand === "ls-remote"
			? parseLsRemoteArgs(fullCmd)
			: subcommand === "fetch"
				? parseFetchArgs(fullCmd)
				: parsePushArgs(fullCmd);
		return await executeConstrainedNetworkGit(cwd, parsed, options);
	}

	if (!SAFE_LOCAL_GIT_COMMANDS[subcommand]) {
		throw new Error(`Unsupported or disallowed git subcommand '${subcommand}'.`);
	}
	if (subcommand === "remote") {
		validateRemoteSubcommand(restArgs);
	}
	if (subcommand === "config") {
		validateConfigSubcommand(restArgs);
	}

	return await spawnProcess(
		["git", "-C", cwd, ...prefixArgs, ...(subcommand === "version" && args[args.length - 1] !== "version" ? ["--version"] : [subcommand, ...restArgs])],
		{ env: buildGitLocalEnv(), timeoutMs: GIT_LOCAL_COMMAND_TIMEOUT_MS },
	);
}
