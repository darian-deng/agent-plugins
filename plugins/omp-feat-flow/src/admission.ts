import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	effectOf,
	READ_ONLY_SUBAGENTS,
	resolveContainedWorktreePath,
	type FlowRuntime,
	type NativeToolAttempt,
} from "./flow-context";
import type { Admission, RequestIntent } from "./run";

const REMOTE_DELIVERY_MCP_MUTATORS = new Set([
	"mcp__linear_save_issue",
	"mcp__linear_save_comment",
	"mcp__linear_save_status_update",
	"mcp__linear_merge_diff",
	"mcp__linear_submit_diff_review",
]);
const FORBIDDEN_POST_DELIVERY_COMMENT_KEYS = new Set([
	"id",
	"parentId",
	"projectId",
	"initiativeId",
	"documentId",
	"milestoneId",
	"statusUpdateId",
	"statusUpdateType",
]);
const ALLOWED_POST_DELIVERY_ISSUE_KEYS = new Set(["id", "state", "links"]);
const LOCAL_SCRATCH_DOC_RE = /^local:\/\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md$/;

const HASHLINE_TAG_RE = /#[0-9a-fA-F]{4}$/u;

function normalizeHashlineHeaderPath(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;
	const tagMatch = HASHLINE_TAG_RE.exec(trimmed);
	const withoutTag = tagMatch ? trimmed.slice(0, tagMatch.index) : trimmed;
	if (withoutTag.length >= 2) {
		const first = withoutTag[0];
		const last = withoutTag[withoutTag.length - 1];
		if ((first === '"' || first === "'") && first === last) {
			const inner = withoutTag.slice(1, -1).trim();
			return inner.length > 0 ? inner : undefined;
		}
	}
	return withoutTag.length > 0 ? withoutTag : undefined;
}

function extractEditPatchPaths(patchText: string): string[] {
	const out: string[] = [];
	const content = patchText.startsWith("\uFEFF") ? patchText.slice(1) : patchText;
	for (const rawLine of content.split("\n")) {
		const line = rawLine.replace(/\r$/, "");
		let headerInner: string;
		if (line.startsWith("[") && line.endsWith("]")) {
			headerInner = line.slice(1, -1);
		} else {
			const trimmedStart = line.trimStart();
			if (!trimmedStart.startsWith("¶")) continue;
			let idx = 0;
			while (idx < trimmedStart.length && trimmedStart[idx] === "¶") idx += 1;
			headerInner = trimmedStart.slice(idx);
		}
		const parsed = normalizeHashlineHeaderPath(headerInner);
		if (parsed) out.push(parsed);
	}
	return out;
}

function targetPathsOf(toolName: string, input?: Record<string, unknown>): string[] {
	if (!input) return [];
	const paths: string[] = [];
	const pushNonEmpty = (val: unknown) => {
		if (typeof val === "string") {
			const trimmed = val.trim();
			if (trimmed.length > 0) paths.push(trimmed);
		}
	};
	pushNonEmpty(input.path);
	pushNonEmpty(input.file_path);
	if (Array.isArray(input.paths)) {
		for (const item of input.paths) pushNonEmpty(item);
	}
	if (toolName === "edit") {
		if (typeof input.input === "string") paths.push(...extractEditPatchPaths(input.input));
		if (typeof input._input === "string") paths.push(...extractEditPatchPaths(input._input));
	}
	return [...new Set(paths)];
}

function effectiveWriteBaseDir(rt: FlowRuntime, worktree: string, workSubdir?: string | null): string {
	const rawCwd = rt.host.cwd?.();
	if (rawCwd) {
		const contained = resolveContainedWorktreePath(worktree, rawCwd);
		if (contained) return contained;
	}
	if (workSubdir) {
		const subContained = resolveContainedWorktreePath(worktree, workSubdir);
		if (subContained) return subContained;
	}
	return worktree;
}

function isLocalScheme(rawPath: string): boolean {
	return rawPath.trim().toLowerCase().startsWith("local:");
}

function isValidLocalScratchDoc(rawPath: string): boolean {
	if (rawPath.includes("..") || rawPath.includes("\\") || rawPath.includes("%")) return false;
	return LOCAL_SCRATCH_DOC_RE.test(rawPath);
}

function matchesBoundLinearIssue(candidate: unknown, boundIdentifier: string, boundUuid: string | null): boolean {
	if (typeof candidate !== "string") return false;
	const trimmed = candidate.trim();
	if (!trimmed) return false;
	if (trimmed === boundIdentifier) return true;
	return boundUuid !== null && trimmed === boundUuid;
}

function isAllowedPostDeliveryLinearCall(
	toolName: string,
	input: Record<string, unknown> | undefined,
	boundIdentifier: string,
	boundUuid: string | null,
): boolean {
	if (!input) return false;
	if (toolName === "mcp__linear_save_comment") {
		for (const key of FORBIDDEN_POST_DELIVERY_COMMENT_KEYS) {
			if (input[key] !== undefined && input[key] !== null) return false;
		}
		if (!matchesBoundLinearIssue(input.issueId, boundIdentifier, boundUuid)) return false;
		return typeof input.body === "string" && input.body.trim().length > 0;
	}
	if (toolName === "mcp__linear_save_issue") {
		if (!matchesBoundLinearIssue(input.id, boundIdentifier, boundUuid)) return false;
		let hasMutation = false;
		for (const [key, val] of Object.entries(input)) {
			if (val === undefined) continue;
			if (!ALLOWED_POST_DELIVERY_ISSUE_KEYS.has(key)) return false;
			if (key === "state" || key === "links") hasMutation = true;
		}
		return hasMutation;
	}
	return false;
}
const ALLOWED_FEATURE_PUSH_FLAGS: Record<string, true> = { "-u": true, "--set-upstream": true, "-v": true, "--verbose": true, "-q": true, "--quiet": true, "--porcelain": true };
const GH_PR_READ_ONLY_SUBCOMMANDS: Record<string, true> = { list: true, ls: true, view: true, diff: true, status: true, checks: true };
const MUTATING_HTTP_METHODS: Record<string, true> = { POST: true, PUT: true, PATCH: true, DELETE: true };
const BLOCKED_GIT_REMOTE_SUBCOMMANDS: Record<string, true> = { add: true, "set-url": true, rename: true, remove: true, rm: true };
const SHELL_WRAPPERS: Record<string, true> = { sh: true, bash: true, zsh: true, dash: true, ksh: true, env: true, command: true, nohup: true, eval: true, exec: true, xargs: true, sudo: true };
const REMOTE_MUTATION_HINT_RE = /\b(?:git\b[^;&|\n]*\bpush|send-pack|gh\s+(?:pr|api))\b/i;

interface AllowedFeaturePushScope {
	remote: string;
	branch: string;
	prBase: string;
	worktree: string;
	writeBaseDir: string;
}

function commandBase(raw: string): string {
	const lower = raw.toLowerCase();
	return lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
}

function hasNestedGitRepo(worktree: string, targetDir: string): boolean {
	try {
		const root = realpathSync(resolve(worktree));
		let probe = realpathSync(resolve(targetDir));
		while (probe !== root && probe !== dirname(probe)) {
			if (existsSync(join(probe, ".git"))) return true;
			probe = dirname(probe);
		}
	} catch {
		return true;
	}
	return false;
}

function isAllowedSingleFeaturePushSegment(tokens: string[], allowed?: AllowedFeaturePushScope): boolean {
	if (!allowed || !allowed.branch || !allowed.remote) return false;
	if (allowed.branch === allowed.prBase || allowed.branch === "main" || allowed.branch === "master" || allowed.branch === "HEAD") {
		return false;
	}
	if (tokens.length === 0 || commandBase(tokens[0]!) !== "git") return false;

	let i = 1;
	while (i < tokens.length) {
		const t = tokens[i]!;
		if (t === "-C") {
			const dir = tokens[i + 1];
			if (!dir) return false;
			const contained = resolveContainedWorktreePath(allowed.worktree, dir, allowed.writeBaseDir);
			if (!contained || hasNestedGitRepo(allowed.worktree, contained)) return false;
			i += 2;
			continue;
		}
		if (t.startsWith("-")) return false;
		break;
	}

	const sub = tokens[i]?.toLowerCase();
	if (sub !== "push") return false;

	const positionals: string[] = [];
	for (let j = i + 1; j < tokens.length; j += 1) {
		const arg = tokens[j]!;
		if (arg === "--" || arg.startsWith("-")) {
			if (ALLOWED_FEATURE_PUSH_FLAGS[arg] !== true) return false;
			continue;
		}
		positionals.push(arg);
	}
	if (positionals.length !== 2) return false;
	const [remote, refspec] = positionals as [string, string];
	if (remote !== allowed.remote) return false;
	const branch = allowed.branch;
	const allowedRefspecs = new Set([
		branch,
		`refs/heads/${branch}`,
		`HEAD:${branch}`,
		`HEAD:refs/heads/${branch}`,
		`${branch}:${branch}`,
		`${branch}:refs/heads/${branch}`,
	]);
	return allowedRefspecs.has(refspec);
}

function segmentHasDisallowedGitOrGhMutation(tokens: string[]): boolean {
	if (tokens.length === 0) return false;
	let idx = 0;
	while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!)) idx += 1;
	while (idx < tokens.length && SHELL_WRAPPERS[commandBase(tokens[idx]!)] === true) {
		const wrapper = commandBase(tokens[idx]!);
		if (wrapper === "sh" || wrapper === "bash" || wrapper === "zsh" || wrapper === "dash" || wrapper === "ksh" || wrapper === "eval") {
			const restText = tokens.slice(idx + 1).join(" ").replace(/["'`\\]/g, "");
			if (REMOTE_MUTATION_HINT_RE.test(restText)) return true;
		}
		idx += 1;
		while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!)) idx += 1;
		while (idx < tokens.length && (wrapper === "env" || wrapper === "command" || wrapper === "nohup" || wrapper === "xargs" || wrapper === "sudo") && tokens[idx]!.startsWith("-")) {
			idx += 1;
		}
	}
	if (idx >= tokens.length) return false;
	const head = commandBase(tokens[idx]!);

	if (head === "git") {
		let j = idx + 1;
		while (j < tokens.length) {
			const t = tokens[j]!;
			if (t === "-C" || t === "-c" || t === "--git-dir" || t === "--work-tree" || t === "--namespace" || t === "--super-prefix" || t === "--config-env") {
				j += 2;
				continue;
			}
			if (t.startsWith("-")) {
				j += 1;
				continue;
			}
			const sub = t.toLowerCase();
			if (sub === "push" || sub === "send-pack") return true;
			if (sub === "remote") {
				const remoteSub = tokens.slice(j + 1).find(a => !a.startsWith("-"))?.toLowerCase() ?? "";
				if (BLOCKED_GIT_REMOTE_SUBCOMMANDS[remoteSub] === true) return true;
			}
			if (sub === "config") {
				const cfgArgs = tokens.slice(j + 1).join(" ").toLowerCase();
				if (/\bremote\.|\burl\.|pushurl|sshcommand|\balias\./.test(cfgArgs)) return true;
			}
			break;
		}
		return false;
	}

	if (head === "gh") {
		const args = tokens.slice(idx + 1);
		const pos = args.filter(t => !t.startsWith("-"));
		if (pos[0] === "pr") {
			const rest = pos.slice(1);
			if (rest.length > 0 && !rest.some(p => GH_PR_READ_ONLY_SUBCOMMANDS[p] === true)) return true;
		}
		if (pos[0] === "api") {
			let sawGetMethod = false;
			for (let k = 1; k < tokens.length; k += 1) {
				const t = tokens[k]!;
				const upper = t.toUpperCase();
				if (t === "-X" || t === "--method") {
					const m = (tokens[k + 1] ?? "").toUpperCase();
					if (MUTATING_HTTP_METHODS[m] === true) return true;
					if (m === "GET") sawGetMethod = true;
					k += 1;
					continue;
				}
				if (t.startsWith("-X") && MUTATING_HTTP_METHODS[upper.slice(2)] === true) return true;
				if (t.startsWith("--method=")) {
					const m = t.slice("--method=".length).toUpperCase();
					if (MUTATING_HTTP_METHODS[m] === true) return true;
					if (m === "GET") sawGetMethod = true;
					continue;
				}
			}
			if (!sawGetMethod) {
				for (let k = 1; k < tokens.length; k += 1) {
					const t = tokens[k]!;
					if (t === "-f" || t === "-F" || t === "--field" || t === "--raw-field" || t === "--input" || t.startsWith("--field=") || t.startsWith("--raw-field=") || t.startsWith("--input=")) {
						return true;
					}
				}
			}
		}
		return false;
	}
	return false;
}

function isRemoteGitOrGhCommand(cmd: string, allowedFeaturePush?: AllowedFeaturePushScope): boolean {
	if (/api\.linear\.app\/graphql/i.test(cmd)) return true;
	const parsed = tokenizeAndSplitAndSegments(cmd);
	if (parsed.ok) {
		if (parsed.segments.length === 1 && isAllowedSingleFeaturePushSegment(parsed.segments[0]!, allowedFeaturePush)) {
			return false;
		}
		return parsed.segments.some(seg => segmentHasDisallowedGitOrGhMutation(seg));
	}
	// Unparsed shell syntax (pipes, subshells, semicolons, redirects): fail-closed on any remote/push/config mutation.
	// Piping into a shell/runner hides the command head from token checks: raw-scan when a runner receives stdin.
	for (const pipePart of cmd.split("|").slice(1)) {
		const head = (pipePart.trim().split(/\s+/)[0] ?? "").replace(/^["']|["']$/g, "");
		if (SHELL_WRAPPERS[commandBase(head)] === true && REMOTE_MUTATION_HINT_RE.test(cmd)) return true;
	}
	const fallbackSegments = cmd.split(/&&|\|\||;|\n|\|/);
	for (const seg of fallbackSegments) {
		// Subshells, command substitution, and process substitution hide the command head from token checks: raw-scan those segments.
		if ((seg.includes("(") || seg.includes("`")) && REMOTE_MUTATION_HINT_RE.test(seg)) return true;
		const tokens = seg.trim().split(/\s+/).map(t => t.replace(/^["']|["']$/g, "")).filter(Boolean);
		if (segmentHasDisallowedGitOrGhMutation(tokens)) return true;
	}
	return false;
}

function isStrictlyScoutSpawn(input?: Record<string, unknown>): boolean {
	if (!input) return false;
	if (input.agent === "scout") return true;
	if (Array.isArray(input.tasks) && input.tasks.length > 0) {
		return input.tasks.every(item =>
			item !== null && typeof item === "object" && (item as { agent?: unknown }).agent === "scout",
		);
	}
	return false;
}

function isReadOnlySubagentSpawn(input?: Record<string, unknown>): boolean {
	if (!input) return false;
	if (typeof input.agent === "string" && READ_ONLY_SUBAGENTS.has(input.agent)) return true;
	if (Array.isArray(input.tasks) && input.tasks.length > 0) {
		return input.tasks.every(item =>
			item !== null
			&& typeof item === "object"
			&& typeof (item as { agent?: unknown }).agent === "string"
			&& READ_ONLY_SUBAGENTS.has((item as { agent: string }).agent),
		);
	}
	return false;
}

export type BashCommandClass = "verifier" | "mutator" | "other";

const MUTATING_BINARIES = new Set(["touch", "rm", "mv", "cp", "tee", "chmod", "chown", "ln", "mkdir", "truncate"]);
const DIRECT_VERIFIERS = new Set(["vitest", "jest", "pytest", "unittest", "mocha", "ava", "tap", "tsc", "eslint", "oxlint", "biome"]);
const PM_BINARIES = new Set(["npm", "pnpm", "bun", "yarn"]);
const PM_VALUE_FLAGS = new Set(["--filter", "--cwd", "-C", "--prefix", "--workspace", "-w"]);
const PM_BOOL_FLAGS = new Set(["-r", "--recursive", "--silent", "-s", "--if-present", "--parallel", "--stream"]);
const VERIFIER_SCRIPT_RE = /^(?:test|typecheck|lint|build|check|verify)(?:[:_-][a-z0-9_-]+)*$/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function tokenizeAndSplitAndSegments(raw: string): { ok: boolean; hasMutatorRedirect: boolean; segments: string[][] } {
	const cmd = raw.trim();
	if (!cmd) return { ok: false, hasMutatorRedirect: false, segments: [] };
	const segments: string[][] = [];
	let curTokens: string[] = [];
	let curTok = "";
	let hasTok = false;
	let inSingle = false;
	let inDouble = false;
	let hasMutatorRedirect = false;
	let invalidSyntax = false;

	const pushTok = () => {
		if (hasTok) {
			curTokens.push(curTok);
			curTok = "";
			hasTok = false;
		}
	};

	for (let i = 0; i < cmd.length; i += 1) {
		const ch = cmd[i]!;
		const next = cmd[i + 1] ?? "";
		if (inSingle) {
			if (ch === "'") inSingle = false;
			else { curTok += ch; hasTok = true; }
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				if (next === "\n" || next === "\r") { invalidSyntax = true; break; }
				if (next) { curTok += next; hasTok = true; i += 1; }
				continue;
			}
			if (ch === "$" && next === "(") { invalidSyntax = true; break; }
			if (ch === "`") { invalidSyntax = true; break; }
			if (ch === '"') inDouble = false;
			else { curTok += ch; hasTok = true; }
			continue;
		}
		if (ch === "\\") {
			if (next === "\n" || next === "\r" || !next) { invalidSyntax = true; break; }
			curTok += next;
			hasTok = true;
			i += 1;
			continue;
		}
		if (ch === "'") { inSingle = true; hasTok = true; continue; }
		if (ch === '"') { inDouble = true; hasTok = true; continue; }
		if (ch === "`" || (ch === "$" && next === "(") || ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === ";" || ch === "\n" || ch === "\r" || ch === "|") {
			invalidSyntax = true;
			continue;
		}
		if (ch === "<" && next === "(") {
			invalidSyntax = true;
			continue;
		}
		if (ch === ">") {
			pushTok();
			const rest = cmd.slice(i);
			if (/^>>?\s*\/dev\/null(?=\s|$|&&)/.test(rest)) {
				const m = /^>>?\s*\/dev\/null/.exec(rest)!;
				i += m[0].length - 1;
				continue;
			}
			if (/^>&[12](?=\s|$|&&)/.test(rest)) {
				i += 2;
				continue;
			}
			hasMutatorRedirect = true;
			invalidSyntax = true;
			continue;
		}
		if ((ch === "1" || ch === "2") && !hasTok && next === ">") {
			const rest = cmd.slice(i);
			if (/^[12]>&[12](?=\s|$|&&)/.test(rest)) {
				i += 3;
				continue;
			}
			if (/^[12]>>?\s*\/dev\/null(?=\s|$|&&)/.test(rest)) {
				const m = /^[12]>>?\s*\/dev\/null/.exec(rest)!;
				i += m[0].length - 1;
				continue;
			}
		}
		if (ch === "&") {
			if (next === "&") {
				pushTok();
				if (curTokens.length === 0) return { ok: false, hasMutatorRedirect, segments: [] };
				segments.push(curTokens);
				curTokens = [];
				i += 1;
				continue;
			}
			invalidSyntax = true;
			continue;
		}
		if (/\s/.test(ch)) {
			pushTok();
			continue;
		}
		curTok += ch;
		hasTok = true;
	}

	if (inSingle || inDouble || invalidSyntax) {
		return { ok: false, hasMutatorRedirect, segments: [] };
	}
	pushTok();
	if (curTokens.length > 0) segments.push(curTokens);
	return { ok: segments.length > 0, hasMutatorRedirect, segments };
}

function segmentHasMutator(tokens: string[]): boolean {
	let i = 0;
	while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i]!)) i += 1;
	const head = (tokens[i] ?? "").toLowerCase();
	const base = head.includes("/") ? head.slice(head.lastIndexOf("/") + 1) : head;
	if (!base) return false;
	if (MUTATING_BINARIES.has(base)) return true;
	if (base === "sed" && tokens.slice(i + 1).some(a => a === "-i" || a.startsWith("-i") || a === "--in-place")) return true;
	if (PM_BINARIES.has(base)) {
		const sub = (tokens[i + 1] ?? "").toLowerCase();
		if (new Set(["install", "i", "add", "remove", "rm", "update", "up", "uninstall", "un", "ci"]).has(sub)) return true;
	}
	return false;
}

function classifySegment(tokens: string[]): "verifier" | "prep" | "other" {
	let i = 0;
	while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i]!)) i += 1;
	const rawHead = tokens[i];
	if (!rawHead) return "other";
	const base = (rawHead.includes("/") ? rawHead.slice(rawHead.lastIndexOf("/") + 1) : rawHead).toLowerCase();
	const args = tokens.slice(i + 1);

	if (base === "cd" || base === "echo" || base === "printf" || base === "true") return "prep";
	if (base === "git") {
		const sub = (args[0] ?? "").toLowerCase();
		if (sub === "add" || sub === "commit" || sub === "status" || sub === "diff" || sub === "log" || sub === "rev-parse") {
			return "prep";
		}
		return "other";
	}
	if (DIRECT_VERIFIERS.has(base)) return "verifier";
	if (base === "cargo") {
		const sub = (args[0] ?? "").toLowerCase();
		return sub === "test" || sub === "check" || sub === "clippy" ? "verifier" : "other";
	}
	if (base === "go") {
		return (args[0] ?? "").toLowerCase() === "test" ? "verifier" : "other";
	}
	if (PM_BINARIES.has(base)) {
		let j = 0;
		while (j < args.length) {
			const a = args[j]!;
			if (PM_VALUE_FLAGS.has(a)) { j += 2; continue; }
			if (a.startsWith("--filter=") || a.startsWith("--cwd=") || a.startsWith("--prefix=") || a.startsWith("--workspace=")) {
				j += 1;
				continue;
			}
			if (PM_BOOL_FLAGS.has(a)) { j += 1; continue; }
			if (a.startsWith("-")) return "other";
			break;
		}
		const first = (args[j] ?? "").toLowerCase();
		if (first === "workspace" && base === "yarn") {
			const script = (args[j + 2] ?? "").toLowerCase();
			return VERIFIER_SCRIPT_RE.test(script) ? "verifier" : "other";
		}
		if (first === "run") {
			const script = (args[j + 1] ?? "").toLowerCase();
			return VERIFIER_SCRIPT_RE.test(script) ? "verifier" : "other";
		}
		if (base === "bun" && first === "test") return "verifier";
		if (first === "exec" || first === "x") {
			const execBin = (args[j + 1] ?? "").toLowerCase();
			const execBase = execBin.includes("/") ? execBin.slice(execBin.lastIndexOf("/") + 1) : execBin;
			const execSub = (args[j + 2] ?? "").toLowerCase();
			if (DIRECT_VERIFIERS.has(execBase)) return "verifier";
			if (execBase === "cargo") return execSub === "test" || execSub === "check" || execSub === "clippy" ? "verifier" : "other";
			if (execBase === "go") return execSub === "test" ? "verifier" : "other";
			return "other";
		}
		return VERIFIER_SCRIPT_RE.test(first) ? "verifier" : "other";
	}
	if (base === "turbo" || base === "nx") {
		const sub = (args[0] ?? "").toLowerCase();
		if (sub === "run" && args[1]) {
			const target = args[1]!.includes(":") ? args[1]!.split(":").pop()! : args[1]!;
			return VERIFIER_SCRIPT_RE.test(target) ? "verifier" : "other";
		}
		return VERIFIER_SCRIPT_RE.test(sub) ? "verifier" : "other";
	}
	return "other";
}

export function classifyVerificationCommand(cmd: string): BashCommandClass {
	const parsed = tokenizeAndSplitAndSegments(cmd);
	if (!parsed.ok) {
		if (parsed.hasMutatorRedirect || /\b(touch|rm|mv|cp|sed\s+-i|tee)\b|\b(npm|pnpm|bun|yarn)\s+(install|i|add|remove|rm|update|up|uninstall|un|ci)\b/i.test(cmd)) {
			return "mutator";
		}
		return "other";
	}
	let sawVerifier = false;
	for (const seg of parsed.segments) {
		if (segmentHasMutator(seg)) return "mutator";
		const cls = classifySegment(seg);
		if (cls === "other") return "other";
		if (cls === "verifier") sawVerifier = true;
	}
	return sawVerifier ? "verifier" : "other";
}

function repoHasTests(worktree: string): boolean {
	try {
		const pkgPath = join(worktree, "package.json");
		if (existsSync(pkgPath)) {
			const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
			const testScript = parsed.scripts?.test ?? "";
			if (testScript && !/no test specified/i.test(testScript)) return true;
		}
		for (const candidate of ["tests", "test", "__tests__"]) {
			if (existsSync(join(worktree, candidate))) return true;
		}
	} catch { /* ignore */ }
	return false;
}

function trivialVerificationScripts(worktree: string, workSubdir?: string | null): string[] {
	const candidates = workSubdir
		? [join(worktree, workSubdir, "package.json"), ...(existsSync(join(worktree, workSubdir, "package.json")) ? [] : [join(worktree, "package.json")])]
		: [join(worktree, "package.json")];
	for (const pkgPath of candidates) {
		try {
			if (!existsSync(pkgPath)) continue;
			const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
			const trivialRe = /^\s*(?:(?:true|:|exit\s+0)(?:\s+#.*)?|(?:echo|printf)\b[^;\n|&]*)\s*$/i;
			const bad: string[] = [];
			for (const [name, body] of Object.entries(parsed.scripts ?? {})) {
				if (VERIFIER_SCRIPT_RE.test(name) && typeof body === "string" && trivialRe.test(body)) {
					bad.push(name);
				}
			}
			return bad;
		} catch {
			return [];
		}
	}
	return [];
}

export function admitToolCall(rt: FlowRuntime, call: NativeToolAttempt): Admission {
	if (process.env.OMP_FEAT_FLOW_OFF === "1") {
		return { allow: true, reason: "disabled", runId: rt.live?.runId ?? "", revision: null, ownerEpoch: null };
	}
	const effect = effectOf(call.toolName, call.input);
	if (!rt.isMainAgent()) {
		if (rt.subagentInFeatFlow === false) {
			return { allow: true, reason: "subagent-outside-feat-flow", runId: "", revision: null, ownerEpoch: null };
		}
		if (rt.subagentInFeatFlow === null) {
			// Synchronous fallback when tool_call fires before async session_start finishes.
			void rt.checkSubagentWorkspace();
		}
		if (call.toolName === "feat_flow_request") {
			return rt.deny("subagent-read-only");
		}
		if (effect === "read") {
			return { allow: true, reason: "subagent-read", runId: "", revision: null, ownerEpoch: null };
		}
		return rt.deny("subagent-read-only");
	}

	if (effect === "read") {
		return { allow: true, reason: "allowed", runId: rt.live?.runId ?? "", revision: null, ownerEpoch: null };
	}
	if (!call.toolCallId) return rt.deny("unattributed-tool-call");
	if (!rt.live) {
		if (!rt.known && (rt.unavailable === "run-not-initialized" || rt.unavailable === "not-in-git-repository")) {
			return { allow: true, reason: rt.unavailable, runId: "", revision: null, ownerEpoch: null };
		}
		rt.ensureLoaded();
		return rt.deny(rt.unavailable ?? "run-loading");
	}

	if (call.toolName.startsWith("mcp__")) {
		if (REMOTE_DELIVERY_MCP_MUTATORS.has(call.toolName)) {
			const deliveredView = rt.live.kernel.inspect();
			if (
				deliveredView.phase === "delivered"
				&& deliveredView.readiness === "ready"
				&& deliveredView.issue
				&& isAllowedPostDeliveryLinearCall(call.toolName, call.input, deliveredView.issue, deliveredView.issueId)
			) {
				return {
					allow: true,
					reason: "allowed-post-delivery-linear",
					runId: deliveredView.runId,
					revision: deliveredView.revision,
					ownerEpoch: deliveredView.ownerEpoch,
				};
			}
			return rt.deny("workflow-guard");
		}
		if (rt.host.isReadOnlyMcpTool?.(call.toolName)) {
			return { allow: true, reason: "allowed-readonly-mcp", runId: rt.live.runId, revision: null, ownerEpoch: null };
		}
	}

	// Allow read-only/review/vision subagents (runtime subagent hook enforces read-only inside them).
	if (effect === "spawn") {
		if (isReadOnlySubagentSpawn(call.input)) {
			const view = rt.live.kernel.inspect();
			const reason = isStrictlyScoutSpawn(call.input) ? "allowed-scout" : "allowed-readonly-subagent";
			return { allow: true, reason, runId: view.runId, revision: view.revision, ownerEpoch: view.ownerEpoch };
		}
		return rt.deny("scope-not-approved");
	}

	const view = rt.live.kernel.inspect();
	if (view.phase === "implementation" && call.toolName === "bash") {
		const cmd = typeof call.input?.command === "string" ? call.input.command : "";
		if (cmd) {
			const writeBaseDir = effectiveWriteBaseDir(rt, view.worktree, view.workSubdir);
			const allowedPush: AllowedFeaturePushScope = {
				remote: view.git.remote,
				branch: view.branch,
				prBase: view.git.prBase,
				worktree: view.worktree,
				writeBaseDir,
			};
			if (isRemoteGitOrGhCommand(cmd, allowedPush)) return rt.deny("workflow-guard");
		}
	}

	// Validate EVERY target path across path/file_path/paths[]/edit patch headers; resolve relative paths from session cwd (monorepo workSubdir) within worktree containment.
	const writeTargets = (call.toolName === "write" || call.toolName === "edit") ? targetPathsOf(call.toolName, call.input) : [];
	const writeBaseDir = writeTargets.length > 0 ? effectiveWriteBaseDir(rt, view.worktree, view.workSubdir) : view.worktree;
	let hasLocalScratch = false;
	let hasRepoWrite = false;
	for (const target of writeTargets) {
		if (isLocalScheme(target)) {
			if (!isValidLocalScratchDoc(target)) return rt.deny("invalid-local-doc-path");
			hasLocalScratch = true;
		} else {
			if (!resolveContainedWorktreePath(view.worktree, target, writeBaseDir)) {
				return rt.deny("path-outside-worktree");
			}
			hasRepoWrite = true;
		}
	}
	const allowedLocalScratchWrite = hasLocalScratch && !hasRepoWrite;
	const wrapMode = view.contextWrapUp?.mode ?? rt.pendingWrapUpMode;
	if (wrapMode) {
		const usage = rt.host.contextUsage?.();
		const hasValidUsage = Boolean(usage && usage.contextWindow > 0 && Number.isFinite(usage.percent));
		const hardCutoffPct = 75;
		const bashFinalizingCutoffPct = 85;
		const softWrapOpen = Boolean(view.contextWrapUp)
			&& !view.contextWrapUp!.checkpointed
			&& hasValidUsage
			&& usage!.percent < hardCutoffPct;
		if (softWrapOpen) {
			return rt.live.kernel.admit({ toolCallId: call.toolCallId, effect }, rt.live.binding);
		}
		if (
			wrapMode === "finalizing_slice"
			&& !view.contextWrapUp?.checkpointed
			&& call.toolName === "bash"
			&& (!hasValidUsage || usage!.percent < bashFinalizingCutoffPct)
		) {
			return rt.live.kernel.admit({ toolCallId: call.toolCallId, effect }, rt.live.binding);
		}
		const denyReason = view.contextWrapUp?.checkpointed
			? "checkpoint-saved-awaiting-clear"
			: wrapMode === "finalizing_slice"
				? "finalizing-slice"
				: "context-wrap-up";
		return rt.deny(denyReason);
	}

	if (allowedLocalScratchWrite) {
		if (view.readiness !== "ready") {
			return rt.deny(view.waitingReason ?? "recovery-not-ready");
		}
		return {
			allow: true,
			reason: "allowed-local-scratch-doc",
			runId: view.runId,
			revision: view.revision,
			ownerEpoch: view.ownerEpoch,
		};
	}
	return rt.live.kernel.admit({ toolCallId: call.toolCallId, effect }, rt.live.binding);
}

function recordVerifiedHead(rt: FlowRuntime): void {
	if (!rt.live) return;
	rt.sawPassingCheck = true;
	const view = rt.live.kernel.inspect();
	try {
		const head = rt.gitHead(view.worktree);
		const p = rt.live.kernel.apply({ kind: "check.record", head }, rt.live.binding)
			.then(() => {})
			.catch(() => {})
			.finally(() => {
				if (rt.pendingCheckPersist === p) rt.pendingCheckPersist = null;
			});
		rt.pendingCheckPersist = p;
	} catch { /* ignore */ }
}

function isNonTerminalAsyncResult(details: unknown): boolean {
	if (!details || typeof details !== "object") return false;
	const d = details as { async?: { state?: unknown }; exitCode?: unknown };
	if (d.async && typeof d.async === "object" && d.async.state === "running") return true;
	if (typeof d.exitCode === "number" && d.exitCode !== 0) return true;
	return false;
}

export function recordToolOutcome(
	rt: FlowRuntime,
	_toolCallId: string,
	toolName: string,
	input: Record<string, unknown> | undefined,
	isError: boolean,
	details?: unknown,
): void {
	if (!rt.isMainAgent() || !rt.live) return;
	const effect = effectOf(toolName, input);
	if (toolName === "bash") {
		const cmd = typeof input?.command === "string" ? input.command : "";
		const cls = classifyVerificationCommand(cmd);
		const asyncObj = details && typeof details === "object"
			? (details as { async?: { state?: unknown; jobId?: unknown } }).async
			: undefined;
		if (asyncObj && typeof asyncObj === "object" && asyncObj.state === "running") {
			if (cls === "mutator") {
				rt.sawPassingCheck = false;
				rt.pendingAsyncVerifiers.clear();
			} else if (cls === "verifier" && typeof asyncObj.jobId === "string" && asyncObj.jobId.length > 0) {
				rt.pendingAsyncVerifiers.set(asyncObj.jobId, cmd);
			}
			return;
		}
		if (isNonTerminalAsyncResult(details)) return;
		if (isError) {
			rt.sawPassingCheck = false;
			rt.pendingAsyncVerifiers.clear();
			return;
		}
		if (cls === "mutator") {
			rt.sawPassingCheck = false;
			rt.pendingAsyncVerifiers.clear();
			return;
		}
		if (cls === "verifier") {
			recordVerifiedHead(rt);
		}
		return;
	}
	if (toolName === "wait") {
		const waitDetails = details && typeof details === "object"
			? details as { op?: unknown; jobs?: unknown }
			: undefined;
		if (waitDetails?.op === "wait" && Array.isArray(waitDetails.jobs) && waitDetails.jobs.length > 0) {
			let anyFailed = isError;
			let settledPassing = false;
			for (const entry of waitDetails.jobs) {
				if (!entry || typeof entry !== "object") continue;
				const job = entry as { id?: unknown; type?: unknown; status?: unknown; exitCode?: unknown };
				if (typeof job.id !== "string" || job.id.length === 0) continue;
				if (job.status === "running") continue;
				if (
					job.status === "failed"
					|| job.status === "error"
					|| job.status === "cancelled"
					|| (typeof job.exitCode === "number" && job.exitCode !== 0)
				) {
					rt.pendingAsyncVerifiers.delete(job.id);
					anyFailed = true;
				} else if (
					job.status === "completed"
					&& (job.exitCode === undefined || job.exitCode === 0)
				) {
					if (job.type === "bash" && rt.pendingAsyncVerifiers.has(job.id)) {
						rt.pendingAsyncVerifiers.delete(job.id);
						settledPassing = true;
					}
				}
			}
			if (anyFailed) {
				rt.sawPassingCheck = false;
			} else if (settledPassing) {
				recordVerifiedHead(rt);
			}
		}
		return;
	}
	const writtenTargets = (toolName === "write" || toolName === "edit") ? targetPathsOf(toolName, input) : [];
	const isPureValidLocalScratch = (toolName === "write" || toolName === "edit")
		&& writtenTargets.length > 0
		&& writtenTargets.every(p => isLocalScheme(p) && isValidLocalScratchDoc(p));
	if (effect === "write" && !isPureValidLocalScratch) {
		rt.sawPassingCheck = false;
		rt.pendingAsyncVerifiers.clear();
	}
}

export async function verifySliceDone(rt: FlowRuntime, intent: Extract<RequestIntent, { kind: "slice.update" }>): Promise<void> {
	if (!rt.live || intent.status !== "done") return;
	const currentView = rt.live.kernel.inspect();
	const dirty = (await rt.gitText(currentView.worktree, ["status", "--porcelain"])).trim();
	if (dirty) {
		throw new Error("Cannot mark slice done while worktree has uncommitted changes; commit cleanly first.");
	}
	const head = rt.gitHead(currentView.worktree);
	if (intent.commitSha !== undefined && intent.commitSha !== null) {
		const trimmed = intent.commitSha.trim();
		if (!/^[a-f0-9]{7,64}$/i.test(trimmed) || !head.startsWith(trimmed)) {
			throw new Error(`Slice commitSha ${intent.commitSha || "(empty)"} does not match worktree HEAD ${head.slice(0, 12)}.`);
		}
	}
	const descends = (await Bun.spawn(["git", "-C", currentView.worktree, "merge-base", "--is-ancestor", currentView.currentIntegrationSha, head],
		{ stdout: "ignore", stderr: "ignore" }).exited) === 0;
	if (!descends || head === currentView.currentIntegrationSha) {
		throw new Error("Slice completion requires a new commit descending from the current integration base.");
	}
	if (currentView.plan?.slices.some(s => s.id !== intent.sliceId && s.status === "done" && s.commitSha === head)) {
		throw new Error(`Slice ${intent.sliceId} requires a distinct commit beyond the previous completed slice (${head.slice(0, 12)}).`);
	}
	const explicitNoTests = typeof intent.testProof === "string" && /^no-tests:\s*\S+/i.test(intent.testProof.trim());
	if (explicitNoTests && repoHasTests(currentView.worktree)) {
		throw new Error("Repository has tests; cannot bypass verification with no-tests:.");
	}
	const trivialScripts = trivialVerificationScripts(currentView.worktree, currentView.workSubdir);
	if (trivialScripts.length > 0 && !explicitNoTests) {
		throw new Error(`Repository package.json has trivial verification script(s) (${trivialScripts.join(", ")}); run real tests instead.`);
	}
	const verifiedOnHead = rt.sawPassingCheck || currentView.lastVerifiedCheckHead === head;
	if (!verifiedOnHead && !explicitNoTests) {
		throw new Error("Host did not observe a passing verification command (bash exit 0) after edits on this slice.");
	}
	if (currentView.autoDeliverGrant && !currentView.autoDeliverGrant.revoked) {
		const scopeCheck = await rt.checkChangedFilesWithinDeclared(currentView, head, currentView.autoDeliverGrant.declaredFiles);
		if (!scopeCheck.ok) {
			await rt.live.kernel.apply({ kind: "autoDeliver.revoke" }, rt.live.binding);
			rt.host.notify(
				`Changed files exceeded small-tier declared surface (${scopeCheck.extra.join(", ")}); Delivery Gate confirmation will be required.`,
				"warning",
			);
		}
	}
	rt.sawPassingCheck = false;
	rt.pendingAsyncVerifiers.clear();
}
