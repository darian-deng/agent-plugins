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

const FORBIDDEN_LINEAR_COMMENT_KEYS = new Set([
	"id",
	"parentId",
	"projectId",
	"initiativeId",
	"documentId",
	"milestoneId",
	"statusUpdateId",
	"statusUpdateType",
]);
const JQ_SAFE_LONG_FLAGS: Record<string, true> = {
	"--compact-output": true,
	"--raw-output": true,
	"--raw-input": true,
	"--slurp": true,
	"--sort-keys": true,
	"--exit-status": true,
	"--null-input": true,
	"--join-output": true,
	"--ascii-output": true,
	"--monochrome-output": true,
	"--tab": true,
};
const JQ_SAFE_SHORT_RE = /^-[crRsSenjaM]+$/;
const STRICT_MCP_TOOL_HEAD_RE = /^mcp__[A-Za-z0-9_]+$/;

function isSafeMcpPipeFormatter(cmdName: string, args: string[]): boolean {
	if (cmdName === "jq") {
		let positionals = 0;
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i]!;
			if (arg === "--arg" || arg === "--argjson") {
				if (i + 2 >= args.length) return false;
				i += 2;
				continue;
			}
			if (arg.startsWith("-")) {
				if (JQ_SAFE_LONG_FLAGS[arg] === true || JQ_SAFE_SHORT_RE.test(arg)) continue;
				return false;
			}
			positionals += 1;
			if (positionals > 1) return false;
		}
		return true;
	}
	if (cmdName === "head" || cmdName === "tail") {
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i]!;
			if (arg === "-n" || arg === "-c") {
				const val = args[i + 1] ?? "";
				if (!/^\+?\d+[bkmKM]?$/.test(val)) return false;
				i += 1;
				continue;
			}
			if (
				/^-[nc]\+?\d+[bkmKM]?$/.test(arg)
				|| /^--(?:lines|bytes)=\+?\d+[bkmKM]?$/.test(arg)
				|| arg === "-q" || arg === "-v" || arg === "--quiet" || arg === "--silent" || arg === "--verbose"
			) {
				continue;
			}
			return false;
		}
		return true;
	}
	if (cmdName === "wc") {
		return args.every(arg =>
			/^-[lwcLm]+$/.test(arg)
			|| arg === "--lines" || arg === "--words" || arg === "--bytes" || arg === "--chars" || arg === "--max-line-length",
		);
	}
	if (cmdName === "cut") {
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i]!;
			if (arg === "-d" || arg === "-f" || arg === "-c" || arg === "-b") {
				if (i + 1 >= args.length) return false;
				i += 1;
				continue;
			}
			if (
				/^-[dfcb].+/.test(arg)
				|| arg.startsWith("--delimiter=")
				|| arg.startsWith("--fields=")
				|| arg.startsWith("--characters=")
				|| arg.startsWith("--bytes=")
				|| arg === "-s" || arg === "--only-delimited" || arg === "-n"
			) {
				continue;
			}
			return false;
		}
		return true;
	}
	if (cmdName === "uniq") {
		return args.every(arg =>
			/^-[cdui]+$/.test(arg)
			|| arg === "--count" || arg === "--repeated" || arg === "--unique" || arg === "--ignore-case",
		);
	}
	if (cmdName === "tr") {
		let charsets = 0;
		for (const arg of args) {
			if (arg.startsWith("-")) {
				if (/^-[cdsCt]+$/.test(arg) || arg === "--delete" || arg === "--squeeze-repeats" || arg === "--complement" || arg === "--truncate-set1") {
					continue;
				}
				return false;
			}
			charsets += 1;
			if (charsets > 2) return false;
		}
		return charsets >= 1;
	}
	return false;
}

function parseStrictMcpBashPipeline(raw: string): string[][] | null {
	const cmd = raw.trim();
	if (!cmd) return null;
	const segments: string[][] = [];
	let curTokens: string[] = [];
	let curTok = "";
	let hasTok = false;
	let inSingle = false;
	let inDouble = false;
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
				if (!next || next === "\n" || next === "\r") return null;
				curTok += next;
				hasTok = true;
				i += 1;
				continue;
			}
			if (ch === "$" || ch === "`") return null;
			if (ch === '"') inDouble = false;
			else { curTok += ch; hasTok = true; }
			continue;
		}
		if (ch === "\\") {
			if (!next || next === "\n" || next === "\r") return null;
			curTok += next;
			hasTok = true;
			i += 1;
			continue;
		}
		if (ch === "'") { inSingle = true; hasTok = true; continue; }
		if (ch === '"') { inDouble = true; hasTok = true; continue; }
		if (
			ch === "$" || ch === "`" || ch === "(" || ch === ")" || ch === "{" || ch === "}"
			|| ch === "*" || ch === "?" || ch === "[" || ch === "]"
			|| ch === ";" || ch === "\n" || ch === "\r" || ch === "<" || ch === ">" || ch === "&"
		) {
			return null;
		}
		if (ch === "|") {
			if (next === "|" || next === "&") return null;
			pushTok();
			if (curTokens.length === 0) return null;
			segments.push(curTokens);
			curTokens = [];
			continue;
		}
		if (/\s/.test(ch)) {
			pushTok();
			continue;
		}
		curTok += ch;
		hasTok = true;
	}
	if (inSingle || inDouble) return null;
	pushTok();
	if (curTokens.length === 0) return null;
	segments.push(curTokens);
	if (segments.length > 3) return null;
	return segments;
}

function parseLinearCliFlagsToInput(args: string[]): Record<string, unknown> | null {
	const out: Record<string, unknown> = {};
	for (let i = 0; i < args.length; i += 1) {
		const tok = args[i]!;
		if (!tok.startsWith("--") || tok === "--") return null;
		const eqIdx = tok.indexOf("=");
		let key: string;
		let rawVal: string;
		if (eqIdx > 2) {
			key = tok.slice(2, eqIdx);
			rawVal = tok.slice(eqIdx + 1);
		} else {
			key = tok.slice(2);
			if (i + 1 >= args.length) return null;
			rawVal = args[i + 1]!;
			i += 1;
		}
		if (!key || Object.prototype.hasOwnProperty.call(out, key)) return null;
		if (key === "links") {
			try {
				const parsed = JSON.parse(rawVal) as unknown;
				if (!Array.isArray(parsed)) return null;
				out[key] = parsed;
			} catch {
				return null;
			}
		} else {
			out[key] = rawVal;
		}
	}
	return out;
}

function isAllowedMcpBashWrapper(cmd: string, rt: FlowRuntime, view: ReturnType<NonNullable<FlowRuntime["live"]>["kernel"]["inspect"]>): boolean {
	const segments = parseStrictMcpBashPipeline(cmd);
	if (!segments) return false;
	const first = segments[0]!;
	const head = first[0] ?? "";
	if (ENV_ASSIGN_RE.test(head) || !STRICT_MCP_TOOL_HEAD_RE.test(head)) return false;
	const isReadOnly = rt.host.isReadOnlyMcpTool?.(head) === true;
	let isDeliveredLinear = false;
	if (
		!isReadOnly
		&& view.phase === "delivered"
		&& !view.pendingGate
		&& view.readiness === "ready"
		&& Boolean(view.issue)
		&& rt.host.hasLinearMcp?.() === true
		&& (head === "mcp__linear_save_comment" || head === "mcp__linear_save_issue")
	) {
		const parsedArgs = parseLinearCliFlagsToInput(first.slice(1));
		isDeliveredLinear = parsedArgs !== null && isAllowedPostDeliveryLinearCall(head, parsedArgs, view.issue!, view.issueId);
	}
	if (!isReadOnly && !isDeliveredLinear) return false;
	for (let s = 1; s < segments.length; s += 1) {
		const seg = segments[s]!;
		const segHead = seg[0] ?? "";
		if (ENV_ASSIGN_RE.test(segHead) || !isSafeMcpPipeFormatter(segHead, seg.slice(1))) return false;
	}
	return true;
}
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
		for (const key of FORBIDDEN_LINEAR_COMMENT_KEYS) {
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
const ALLOWED_FEATURE_PUSH_FLAGS: Record<string, true> = { "-u": true, "--set-upstream": true, "-v": true, "--verbose": true, "-q": true, "--quiet": true, "--porcelain": true, "-n": true, "--dry-run": true, "--atomic": true };
const GH_PR_READ_ONLY_SUBCOMMANDS: Record<string, true> = { list: true, ls: true, view: true, diff: true, status: true, checks: true };
const MUTATING_HTTP_METHODS: Record<string, true> = { POST: true, PUT: true, PATCH: true, DELETE: true };
const BLOCKED_GIT_REMOTE_SUBCOMMANDS: Record<string, true> = { add: true, "set-url": true, rename: true, remove: true, rm: true };
const SHELL_WRAPPERS: Record<string, true> = { sh: true, bash: true, zsh: true, dash: true, ksh: true, env: true, command: true, nohup: true, eval: true, exec: true, xargs: true, sudo: true, time: true };
const REMOTE_MUTATION_HINT_RE = /\b(?:git\b[^;&|\n]*\bpush|send-pack|gh\b)\b/i;
const GH_GLOBAL_VALUE_FLAGS: Record<string, true> = { "-R": true, "--repo": true, "--hostname": true, "-H": true };
const SUB_SENTINEL = "\u0000sub\u0000";
const DYN_SENTINEL = "\u0000dyn\u0000";
const UNQUOTED_SUB_SENTINEL = "\u0000usub\u0000";
const UNQUOTED_DYN_SENTINEL = "\u0000udyn\u0000";
const hasDynamicToken = (token: string): boolean => token.includes(SUB_SENTINEL)
	|| token.includes(DYN_SENTINEL)
	|| token.includes(UNQUOTED_SUB_SENTINEL)
	|| token.includes(UNQUOTED_DYN_SENTINEL);
const hasUnquotedDynamicToken = (token: string): boolean => token.includes(UNQUOTED_SUB_SENTINEL) || token.includes(UNQUOTED_DYN_SENTINEL);
const ENV_VALUE_FLAGS: Record<string, true> = { "-u": true, "--unset": true, "-C": true, "--chdir": true, "-a": true, "--argv0": true };
const ENV_BOOL_FLAGS: Record<string, true> = { "-i": true, "--ignore-environment": true, "-0": true, "--null": true, "-v": true, "--debug": true };
const SUDO_VALUE_FLAGS: Record<string, true> = { "-u": true, "--user": true, "-g": true, "--group": true, "-h": true, "--host": true, "-p": true, "--prompt": true, "-r": true, "--role": true, "-t": true, "--type": true, "-C": true, "--close-from": true, "-D": true, "--chdir": true };
const SUDO_BOOL_FLAGS: Record<string, true> = { "-n": true, "--non-interactive": true, "-E": true, "--preserve-env": true, "-H": true, "--set-home": true, "-P": true, "--preserve-groups": true, "-k": true, "--reset-timestamp": true, "-K": true, "-b": true, "--background": true, "-s": true, "--shell": true, "-i": true, "--login": true };
const XARGS_VALUE_FLAGS: Record<string, true> = { "-I": true, "-L": true, "-n": true, "-P": true, "-s": true, "-E": true, "-d": true, "-a": true, "--arg-file": true };
const XARGS_BOOL_FLAGS: Record<string, true> = { "-0": true, "--null": true, "-r": true, "--no-run-if-empty": true, "-t": true, "--verbose": true, "-p": true, "--interactive": true, "-x": true, "--exit": true };
const XARGS_SAFE_TAIL_COMMANDS: Record<string, true> = {
	grep: true, rg: true, egrep: true, fgrep: true, wc: true, head: true, tail: true, cat: true,
	sort: true, uniq: true, cut: true, tr: true, ls: true, stat: true, file: true, basename: true,
	dirname: true, realpath: true, readlink: true, md5: true, md5sum: true, shasum: true, sha256sum: true,
	echo: true, printf: true, test: true, "[": true,
};
const EXEC_VALUE_FLAGS: Record<string, true> = { "-a": true };
const EXEC_BOOL_FLAGS: Record<string, true> = { "-c": true, "-l": true };
const SHELL_GROUPING_HEADS: Record<string, true> = {
	"{": true, "}": true, "(": true, ")": true,
	if: true, then: true, elif: true, else: true, fi: true,
	while: true, until: true, do: true, done: true,
	for: true, case: true, in: true, esac: true,
};
const DANGEROUS_ENV_ASSIGN_RE = /^(?:GIT_(?:[A-Z0-9_]*(?:EDITOR|PAGER|DIFF|SSH_COMMAND|CONFIG)[A-Z0-9_]*|SSH|EXEC_PATH|TEMPLATE_DIR|ASKPASS)|SSH_ASKPASS|EDITOR|VISUAL|PAGER|BASH_ENV)=/i;
const GIT_CONFIG_VALUE_FLAGS: Record<string, true> = { "-f": true, "--file": true, "--blob": true, "--type": true };
const GIT_SAFE_CONFIG_KEYS: Record<string, true> = {
	"user.name": true, "user.email": true, "commit.gpgsign": true, "tag.gpgsign": true,
	"core.autocrlf": true, "core.filemode": true, "core.ignorecase": true, "core.quotepath": true,
	"advice.detachedhead": true, "color.ui": true, "merge.ff": true, "pull.rebase": true,
	"push.autosetupremote": true, "rerere.enabled": true,
};
const GH_READ_ONLY_TOP_LEVEL: Record<string, true> = {
	api: true, pr: true, run: true, issue: true, release: true, repo: true, search: true,
	status: true, auth: true, browse: true, config: true, gist: true, label: true,
	workflow: true, cache: true, secret: true, variable: true, help: true, completion: true,
	license: true, version: true,
};
const GH_READ_ONLY_FAMILY_SUBCOMMANDS: Record<string, Record<string, true> | undefined> = {
	run: { list: true, view: true, watch: true },
	issue: { list: true, view: true, status: true },
	release: { list: true, view: true },
	repo: { list: true, view: true, browse: true },
	gist: { list: true, view: true },
	label: { list: true },
	config: { get: true, list: true },
	workflow: { list: true, view: true },
	cache: { list: true },
	secret: { list: true },
	variable: { list: true },
	auth: { status: true, token: true },
};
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

function segmentHasDisallowedGitOrGhMutation(tokens: string[], depth = 0): boolean {
	if (tokens.length === 0) return false;
	let idx = 0;
	while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!)) {
		if (DANGEROUS_ENV_ASSIGN_RE.test(tokens[idx]!)) return true;
		idx += 1;
	}
	while (idx < tokens.length && SHELL_WRAPPERS[commandBase(tokens[idx]!)] === true) {
		const wrapper = commandBase(tokens[idx]!);
		if (wrapper === "eval") {
			const script = tokens.slice(idx + 1).join(" ").replace(/["'`\\]/g, "");
			if (REMOTE_MUTATION_HINT_RE.test(script) || isRemoteGitOrGhCommand(script, undefined, depth + 1)) return true;
		} else if (wrapper === "sh" || wrapper === "bash" || wrapper === "zsh" || wrapper === "dash" || wrapper === "ksh") {
			const args = tokens.slice(idx + 1);
			let script: string | undefined;
			for (let a = 0; a < args.length; a += 1) {
				const arg = args[a]!;
				if (arg === "-c" || arg === "--command") { script = args[a + 1] ?? ""; break; }
				if (arg.startsWith("--command=")) { script = arg.slice("--command=".length); break; }
				if (arg.startsWith("-c") && arg.length > 2) { script = arg[2] === "=" ? arg.slice(3) : arg.slice(2); break; }
			}
			if (script !== undefined) {
				if (!script || isRemoteGitOrGhCommand(script, undefined, depth + 1)) return true;
			} else {
				// No -c: the wrapper runs a file, stdin, or an env assignment; keep the raw hint scan.
				const restText = args.join(" ").replace(/["'`\\]/g, "");
				if (REMOTE_MUTATION_HINT_RE.test(restText)) return true;
			}
		}
		idx += 1;
		while (idx < tokens.length) {
			const cur = tokens[idx]!;
			if (DANGEROUS_ENV_ASSIGN_RE.test(cur) || hasUnquotedDynamicToken(cur)) return true;
			if (ENV_ASSIGN_RE.test(cur)) { idx += 1; continue; }
			if (!cur.startsWith("-") || cur === "-") break;
			if (cur === "--") { idx += 1; continue; }
			if (wrapper === "env") {
				if (ENV_VALUE_FLAGS[cur] === true) {
					if (hasUnquotedDynamicToken(tokens[idx + 1] ?? "")) return true;
					idx += 2;
					continue;
				}
				if (ENV_BOOL_FLAGS[cur] === true || cur.startsWith("--unset=") || cur.startsWith("--chdir=") || cur.startsWith("--argv0=")) { idx += 1; continue; }
				return true;
			}
			if (wrapper === "sudo") {
				if (SUDO_VALUE_FLAGS[cur] === true) {
					if (hasUnquotedDynamicToken(tokens[idx + 1] ?? "")) return true;
					idx += 2;
					continue;
				}
				if (SUDO_BOOL_FLAGS[cur] === true || cur.startsWith("--user=") || cur.startsWith("--group=")) { idx += 1; continue; }
				return true;
			}
			if (wrapper === "exec") {
				if (EXEC_VALUE_FLAGS[cur] === true) {
					if (hasUnquotedDynamicToken(tokens[idx + 1] ?? "")) return true;
					idx += 2;
					continue;
				}
				if (EXEC_BOOL_FLAGS[cur] === true) { idx += 1; continue; }
				return true;
			}
			if (wrapper === "xargs") {
				if (XARGS_VALUE_FLAGS[cur] === true) {
					if (hasUnquotedDynamicToken(tokens[idx + 1] ?? "")) return true;
					idx += 2;
					continue;
				}
				if (XARGS_BOOL_FLAGS[cur] === true || cur.startsWith("--arg-file=") || /^-[ILnPsEda].+/.test(cur)) {
					idx += 1;
					continue;
				}
				return true;
			}
			idx += 1;
		}
		if (wrapper === "xargs") {
			const tailHead = commandBase(tokens[idx] ?? "");
			if (!tailHead || hasDynamicToken(tailHead) || XARGS_SAFE_TAIL_COMMANDS[tailHead] !== true) return true;
		}
	}
	if (idx >= tokens.length) return false;
	const head = commandBase(tokens[idx]!);
	if (hasDynamicToken(head)) return true;
	if (SHELL_GROUPING_HEADS[head] === true && REMOTE_MUTATION_HINT_RE.test(tokens.join(" "))) return true;

	if (head === "git") {
		let j = idx + 1;
		while (j < tokens.length) {
			const t = tokens[j]!;
			if (hasDynamicToken(t)) return true;
			if (t === "-c" || t === "--config-env") {
				const val = tokens[j + 1] ?? "";
				const key = val.slice(0, Math.max(0, val.indexOf("="))).toLowerCase();
				if (!val || hasDynamicToken(val) || GIT_SAFE_CONFIG_KEYS[key] !== true) return true;
				j += 2;
				continue;
			}
			if ((t.startsWith("-c") && t.length > 2) || t.startsWith("--config-env=")) {
				const val = t.startsWith("-c") ? t.slice(2) : t.slice("--config-env=".length);
				const key = val.slice(0, Math.max(0, val.indexOf("="))).toLowerCase();
				if (!val || hasDynamicToken(val) || GIT_SAFE_CONFIG_KEYS[key] !== true) return true;
				j += 1;
				continue;
			}
			if (t === "-C" || t === "--git-dir" || t === "--work-tree" || t === "--namespace" || t === "--super-prefix") {
				const val = tokens[j + 1] ?? "";
				if (hasDynamicToken(val)) return true;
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
				if (remoteSub && (hasDynamicToken(remoteSub) || BLOCKED_GIT_REMOTE_SUBCOMMANDS[remoteSub] === true)) return true;
			}
			if (sub === "config") {
				const cfgSlice = tokens.slice(j + 1);
				if (cfgSlice.some(hasDynamicToken)) return true;
				const nonFlags: string[] = [];
				for (let k = 0; k < cfgSlice.length; k += 1) {
					const a = cfgSlice[k]!;
					if (GIT_CONFIG_VALUE_FLAGS[a] === true) {
						k += 1;
						continue;
					}
					if (a.startsWith("-")) continue;
					nonFlags.push(a);
				}
				const hasWriteFlag = cfgSlice.some(a => a === "--add" || a === "--set" || a === "--replace-all" || a === "--unset" || a === "--unset-all" || a === "--rename-section" || a === "--remove-section" || a === "--edit" || a === "-e")
					|| nonFlags[0] === "edit";
				const readOnly = !hasWriteFlag && (
					cfgSlice.some(a => a === "--get" || a === "--get-all" || a === "--get-regexp" || a === "--list" || a === "-l")
					|| nonFlags.length <= 1
					|| nonFlags[0] === "get"
					|| nonFlags[0] === "list"
				);
				if (!readOnly) {
					const key = (nonFlags[0] === "set" || nonFlags[0] === "unset" ? nonFlags[1] : nonFlags[0])?.toLowerCase() ?? "";
					if (GIT_SAFE_CONFIG_KEYS[key] !== true) return true;
				}
			}
			break;
		}
		return false;
	}

	if (head === "gh") {
		const args = tokens.slice(idx + 1);
		const pos: string[] = [];
		for (let k = 0; k < args.length; k += 1) {
			const a = args[k]!;
			if (GH_GLOBAL_VALUE_FLAGS[a] === true) {
				k += 1;
				continue;
			}
			if (a.startsWith("-")) continue;
			pos.push(a);
		}
		const wantsHelp = args.some(a => a === "--help" || a === "-h");
		const wantsVersion = pos.length === 0 && args.some(a => a === "--version" || a === "-v");
		if ((wantsHelp || wantsVersion) && args.every(a => !hasDynamicToken(a))) return false;
		// Unquoted expansion anywhere in a gh invocation is word-split by the shell and can inject
		// options into any slot, including --jq/--field/--repo values. Fail closed before parsing.
		if (args.some(hasUnquotedDynamicToken)) return true;
		const subCmd = pos[0] ?? "";
		if (!subCmd || hasDynamicToken(subCmd)) return true;
		if (subCmd === "pr") {
			const prIdx = args.indexOf("pr");
			let prSub = "";
			for (let k = prIdx + 1; k < args.length; k += 1) {
				const a = args[k]!;
				if (GH_GLOBAL_VALUE_FLAGS[a] === true) {
					k += 1;
					continue;
				}
				if (a.startsWith("-")) continue;
				prSub = a;
				break;
			}
			return !prSub || hasDynamicToken(prSub) || GH_PR_READ_ONLY_SUBCOMMANDS[prSub] !== true;
		}
		if (subCmd === "api") {
			const apiIdx = args.indexOf("api");
			const rest = args.slice(apiIdx + 1);
			const positionals: string[] = [];
			let sawGetMethod = false;
			let sawField = false;
			for (let k = 0; k < rest.length; k += 1) {
				const t = rest[k]!;
				if (t === "--jq" || t === "-q") {
					k += 1;
					continue;
				}
				if (t.startsWith("--jq=") || t.startsWith("-q=")) continue;
				if (t === "-X" || t === "--method") {
					const rawMethod = rest[k + 1] ?? "";
					if (hasDynamicToken(rawMethod)) return true;
					const m = rawMethod.toUpperCase();
					if (MUTATING_HTTP_METHODS[m] === true) return true;
					if (m === "GET") sawGetMethod = true;
					k += 1;
					continue;
				}
				if (t.startsWith("-X") && t.length > 2) {
					const rawX = t[2] === "=" ? t.slice(3) : t.slice(2);
					if (hasDynamicToken(rawX)) return true;
					const m = rawX.toUpperCase();
					if (MUTATING_HTTP_METHODS[m] === true) return true;
					if (m === "GET") sawGetMethod = true;
					continue;
				}
				if (t.startsWith("--method=")) {
					const rawMethod = t.slice("--method=".length);
					if (hasDynamicToken(rawMethod)) return true;
					const m = rawMethod.toUpperCase();
					if (MUTATING_HTTP_METHODS[m] === true) return true;
					if (m === "GET") sawGetMethod = true;
					continue;
				}
				if (t === "-f" || t === "-F" || t === "--field" || t === "--raw-field" || t === "--input" || t.startsWith("--field=") || t.startsWith("--raw-field=") || t.startsWith("--input=") || ((t.startsWith("-f") || t.startsWith("-F")) && t.length > 2)) {
					sawField = true;
					continue;
				}
				if (t.startsWith("-")) {
					if (hasDynamicToken(t)) return true;
					continue;
				}
				positionals.push(t);
			}
			// A dynamic endpoint is only safe as the sole quoted positional: unquoted expansion is
			// word-split by the shell and can inject -X/-f/--method as separate arguments.
			const dynamicPos = positionals.filter(hasDynamicToken);
			if (dynamicPos.length > 0 && (positionals.length !== 1 || dynamicPos.length !== 1)) return true;
			if (!sawGetMethod && sawField) return true;
			return false;
		}
		if (GH_READ_ONLY_TOP_LEVEL[subCmd] !== true) return true;
		const family = GH_READ_ONLY_FAMILY_SUBCOMMANDS[subCmd];
		if (family) {
			const familySub = pos[1] ?? "";
			if (!familySub || hasDynamicToken(familySub) || family[familySub] !== true) return true;
		}
		return false;
	}
	return false;
}

interface ParsedShellSegment {
	tokens: string[];
	pipedFromPrev: boolean;
}

function splitShellSegmentsAndSubstitutions(raw: string): { unextractable: boolean; unquotedBacktick: boolean; segments: ParsedShellSegment[]; substitutions: string[] } {
	const segments: ParsedShellSegment[] = [];
	const substitutions: string[] = [];
	let curTokens: string[] = [];
	let curTok = "";
	let hasTok = false;
	let inSingle = false;
	let inDouble = false;
	let unextractable = false;
	let unquotedBacktick = false;
	let nextSegPiped = false;

	const pushTok = () => {
		if (hasTok) {
			curTokens.push(curTok);
			curTok = "";
			hasTok = false;
		}
	};
	const pushSeg = (nextPiped: boolean) => {
		pushTok();
		if (curTokens.length > 0) {
			segments.push({ tokens: curTokens, pipedFromPrev: nextSegPiped });
			curTokens = [];
		}
		nextSegPiped = nextPiped;
	};

	const readCommandSubstitution = (startIdx: number): { body: string; endIdx: number } | null => {
		let depth = 1;
		let subSingle = false;
		let subDouble = false;
		let i = startIdx + 1;
		while (i < raw.length) {
			const ch = raw[i]!;
			const next = raw[i + 1] ?? "";
			if (subSingle) {
				if (ch === "'") subSingle = false;
				i += 1;
				continue;
			}
			if (subDouble) {
				if (ch === "\\") { i += 2; continue; }
				if (ch === "$" && next === "(") return null;
				if (ch === "`") return null;
				if (ch === '"') subDouble = false;
				i += 1;
				continue;
			}
			if (ch === "\\") { i += 2; continue; }
			if (ch === "'") { subSingle = true; i += 1; continue; }
			if (ch === '"') { subDouble = true; i += 1; continue; }
			if (ch === "`") return null;
			if (ch === "$" && next === "(") return null;
			if (ch === "(") { depth += 1; i += 1; continue; }
			if (ch === ")") {
				depth -= 1;
				if (depth === 0) return { body: raw.slice(startIdx + 1, i), endIdx: i };
				i += 1;
				continue;
			}
			i += 1;
		}
		return null;
	};

	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i]!;
		const next = raw[i + 1] ?? "";
		if (inSingle) {
			if (ch === "'") inSingle = false;
			else { curTok += ch; hasTok = true; }
			continue;
		}
		if (inDouble) {
			if (ch === "\\") {
				if (next) { curTok += next; hasTok = true; i += 1; }
				continue;
			}
			if (ch === "$" && next === "(") {
				const sub = readCommandSubstitution(i + 1);
				if (!sub) { unextractable = true; break; }
				substitutions.push(sub.body);
				curTok += SUB_SENTINEL;
				hasTok = true;
				i = sub.endIdx;
				continue;
			}
			if (ch === "`") { unquotedBacktick = true; unextractable = true; break; }
			if (ch === '"') inDouble = false;
			else {
				if (ch === "$") curTok += DYN_SENTINEL;
				curTok += ch;
				hasTok = true;
			}
			continue;
		}
		if (ch === "\\") {
			if (next) { curTok += next; hasTok = true; i += 1; }
			continue;
		}
		if (ch === "'") { inSingle = true; hasTok = true; continue; }
		if (ch === '"') { inDouble = true; hasTok = true; continue; }
		if (ch === "$" && next === "(") {
			const sub = readCommandSubstitution(i + 1);
			if (!sub) { unextractable = true; break; }
			substitutions.push(sub.body);
			curTok += UNQUOTED_SUB_SENTINEL;
			hasTok = true;
			i = sub.endIdx;
			continue;
		}
		if (ch === "`") {
			unquotedBacktick = true;
			unextractable = true;
			break;
		}
		if (ch === "(" || ch === ")") {
			unextractable = true;
			break;
		}
		if (ch === ";" || ch === "\n" || ch === "\r") {
			pushSeg(false);
			continue;
		}
		if (ch === "|") {
			if (next === "|") {
				pushSeg(false);
				i += 1;
			} else if (next === "&") {
				pushSeg(true);
				i += 1;
			} else {
				pushSeg(true);
			}
			continue;
		}
		if (ch === "&") {
			pushSeg(false);
			if (next === "&") i += 1;
			continue;
		}
		if (/\s/.test(ch)) {
			pushTok();
			continue;
		}
		if (ch === "$") curTok += UNQUOTED_DYN_SENTINEL;
		curTok += ch;
		hasTok = true;
	}
	if (inSingle || inDouble || unextractable) {
		return { unextractable: true, unquotedBacktick, segments: [], substitutions: [] };
	}
	pushSeg(false);
	return { unextractable: false, unquotedBacktick, segments, substitutions };
}

/**
 * Workflow guardrail (not an OS sandbox): blocks autonomous implementation turns from running
 * remote git/gh mutations (`push`, `send-pack`, `remote` writes, executable `git -c`/`config`,
 * `gh` mutations, shell-wrapper/`xargs`/`$()`/`$var` spoofing, and piped shell sinks) while
 * keeping read-only queries, local dev commands, and single-branch feature pushes open.
 */
function isRemoteGitOrGhCommand(cmd: string, allowedFeaturePush?: AllowedFeaturePushScope, depth = 0): boolean {
	if (depth >= 3) return true;
	if (/api\.linear\.app\/graphql/i.test(cmd)) return true;
	const split = splitShellSegmentsAndSubstitutions(cmd);
	if (split.unextractable) {
		return REMOTE_MUTATION_HINT_RE.test(cmd)
			|| split.unquotedBacktick
			|| /\b(?:git\b[^;&|\n]*(?:push|send-pack|remote|config|\$)|gh\b)/i.test(cmd);
	}
	if (depth === 0 && split.segments.length === 1 && isAllowedSingleFeaturePushSegment(split.segments[0]!.tokens, allowedFeaturePush)) {
		return false;
	}
	for (const seg of split.segments) {
		if (seg.pipedFromPrev) {
			let q = 0;
			while (q < seg.tokens.length && ENV_ASSIGN_RE.test(seg.tokens[q]!)) {
				if (DANGEROUS_ENV_ASSIGN_RE.test(seg.tokens[q]!)) return true;
				q += 1;
			}
			const sinkHead = commandBase(seg.tokens[q] ?? "");
			// Piped shell sinks read scripts from stdin; xargs enforces XARGS_SAFE_TAIL_COMMANDS below.
			if (sinkHead !== "xargs" && SHELL_WRAPPERS[sinkHead] === true && !seg.tokens.slice(q + 1).some(t => t === "-c" || t === "--command" || t.startsWith("-c") || t.startsWith("--command="))) {
				return true;
			}
		}
		if (segmentHasDisallowedGitOrGhMutation(seg.tokens, depth)) return true;
	}
	for (const sub of split.substitutions) {
		if (isRemoteGitOrGhCommand(sub, undefined, depth + 1)) return true;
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

	if (call.toolName === "feat_flow_request") {
		const live = rt.live?.kernel.inspect();
		if (live?.contextWrapUp?.checkpointed) return rt.deny("checkpoint-saved-awaiting-clear");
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
		if (rt.host.isReadOnlyMcpTool?.(call.toolName)) {
			return { allow: true, reason: "allowed-readonly-mcp", runId: rt.live.runId, revision: null, ownerEpoch: null };
		}
		const mcpView = rt.live.kernel.inspect();
		if (mcpView.contextWrapUp?.checkpointed) return rt.deny("checkpoint-saved-awaiting-clear");
		if (
			mcpView.phase === "delivered"
			&& mcpView.readiness === "ready"
			&& mcpView.issue
			&& isAllowedPostDeliveryLinearCall(call.toolName, call.input, mcpView.issue, mcpView.issueId)
		) {
			return {
				allow: true,
				reason: "allowed-post-delivery-linear",
				runId: mcpView.runId,
				revision: mcpView.revision,
				ownerEpoch: mcpView.ownerEpoch,
			};
		}
		if (
			mcpView.phase === "implementation"
			&& mcpView.readiness === "ready"
			&& !mcpView.pendingGate
			&& mcpView.issue
			&& call.toolName === "mcp__linear_save_comment"
			&& isAllowedPostDeliveryLinearCall(call.toolName, call.input, mcpView.issue, mcpView.issueId)
		) {
			return {
				allow: true,
				reason: "allowed-implementation-linear-comment",
				runId: mcpView.runId,
				revision: mcpView.revision,
				ownerEpoch: mcpView.ownerEpoch,
			};
		}
		return rt.deny("workflow-guard");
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
			if (
				call.toolName === "bash"
				&& view.readiness === "ready"
				&& (view.phase === "alignment" || view.pendingGate !== null || view.phase === "delivered")
				&& isAllowedMcpBashWrapper(typeof call.input?.command === "string" ? call.input.command : "", rt, view)
			) {
				return { allow: true, reason: "allowed-mcp-bash", runId: view.runId, revision: view.revision, ownerEpoch: view.ownerEpoch };
			}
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
	if (
		call.toolName === "bash"
		&& view.readiness === "ready"
		&& (view.phase === "alignment" || view.pendingGate !== null || view.phase === "delivered")
		&& isAllowedMcpBashWrapper(typeof call.input?.command === "string" ? call.input.command : "", rt, view)
	) {
		return {
			allow: true,
			reason: "allowed-mcp-bash",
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
	if (toolName.startsWith("mcp__")) return;
	const writtenTargets = (toolName === "write" || toolName === "edit") ? targetPathsOf(toolName, input) : [];
	const isPureValidLocalScratch = (toolName === "write" || toolName === "edit")
		&& writtenTargets.length > 0
		&& writtenTargets.every(p => isLocalScheme(p) && isValidLocalScratchDoc(p));
	if (effect === "write" && !isPureValidLocalScratch) {
		rt.sawPassingCheck = false;
		rt.pendingAsyncVerifiers.clear();
	}
}

function shaPrefixOrEqual(a: string, b: string): boolean {
	const la = a.trim().toLowerCase();
	const lb = b.trim().toLowerCase();
	if (la === lb) return true;
	if (la.length < 7 || lb.length < 7) return false;
	return la.startsWith(lb) || lb.startsWith(la);
}

export async function verifySliceDone(rt: FlowRuntime, intent: Extract<RequestIntent, { kind: "slice.update" }>): Promise<string> {
	if (!rt.live || intent.status !== "done") return "";
	const currentView = rt.live.kernel.inspect();
	const dirty = (await rt.gitText(currentView.worktree, ["status", "--porcelain"])).trim();
	if (dirty) {
		throw new Error("Cannot mark slice done while worktree has uncommitted changes; commit cleanly first.");
	}
	const head = rt.gitHead(currentView.worktree).toLowerCase();
	let targetSha = head;
	if (intent.commitSha !== undefined && intent.commitSha !== null) {
		const trimmed = intent.commitSha.trim();
		if (!/^[a-f0-9]{7,64}$/i.test(trimmed)) {
			throw new Error(`Slice commitSha ${intent.commitSha || "(empty)"} is not a valid commit SHA.`);
		}
		const rev = Bun.spawnSync(["git", "-C", currentView.worktree, "rev-parse", "--verify", "--end-of-options", `${trimmed}^{commit}`], {
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		if (rev.exitCode !== 0) {
			throw new Error(`Slice commitSha ${trimmed} does not resolve to a commit in ${currentView.worktree}.`);
		}
		targetSha = rev.stdout.toString().trim().toLowerCase();
	}
	const descendsBase = (await Bun.spawn(["git", "-C", currentView.worktree, "merge-base", "--is-ancestor", currentView.currentIntegrationSha, targetSha],
		{ stdout: "ignore", stderr: "ignore" }).exited) === 0;
	if (!descendsBase || targetSha === currentView.currentIntegrationSha.toLowerCase()) {
		throw new Error("Slice completion requires a new commit descending from the current integration base.");
	}
	const ancestorOfHead = targetSha === head
		|| (await Bun.spawn(["git", "-C", currentView.worktree, "merge-base", "--is-ancestor", targetSha, head],
			{ stdout: "ignore", stderr: "ignore" }).exited) === 0;
	if (!ancestorOfHead) {
		throw new Error(`Slice commitSha ${targetSha.slice(0, 12)} is not an ancestor of worktree HEAD ${head.slice(0, 12)}.`);
	}
	if (currentView.plan?.slices.some(s => s.id !== intent.sliceId && s.status === "done" && s.commitSha && shaPrefixOrEqual(s.commitSha, targetSha))) {
		throw new Error(`Slice ${intent.sliceId} requires a distinct commit beyond the previous completed slice (${targetSha.slice(0, 12)}).`);
	}
	const explicitNoTests = typeof intent.testProof === "string" && /^no-tests:\s*\S+/i.test(intent.testProof.trim());
	if (explicitNoTests && repoHasTests(currentView.worktree)) {
		throw new Error("Repository has tests; cannot bypass verification with no-tests:.");
	}
	const trivialScripts = trivialVerificationScripts(currentView.worktree, currentView.workSubdir);
	if (trivialScripts.length > 0 && !explicitNoTests) {
		throw new Error(`Repository package.json has trivial verification script(s) (${trivialScripts.join(", ")}); run real tests instead.`);
	}
	const verifiedOnHead = rt.sawPassingCheck || currentView.lastVerifiedCheckHead?.toLowerCase() === head;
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
	return targetSha;
}
