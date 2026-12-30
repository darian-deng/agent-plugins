import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isFileLockHeld } from "@oh-my-pi/pi-utils/file-lock";
import {
	activeKernel,
	effectOf,
	effectiveLinearMode,
	isActionLockHeld,
	READ_ONLY_SUBAGENTS,
	resolveContainedWorktreePath,
	type FlowRuntime,
	type NativeToolAttempt,
} from "./flow-context";
import { CONTEXT_HARD_CUTOFF_PCT } from "./config";
import type { Admission, RequestIntent } from "./run";
import { buildGitLocalEnv } from "./github-auth";
import { buildCheckProofDetail } from "./verification-receipts";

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
const NAMESPACED_MCP_TOOL_HEAD_RE = /^mcp-[a-z0-9_]+$/;
const MCP_BASH_COMMAND_HEAD_RE = /^(?:mcp__[A-Za-z0-9_.-]+|mcp-[A-Za-z0-9][A-Za-z0-9_.-]*)$/;
const MCP_BASH_HINT_RE = /mcp(?:__|-)[A-Za-z0-9]/;
const MCP_BASH_UNEXTRACTABLE_RE = /(?:^|[\s;|&`(])mcp(?:__[A-Za-z0-9_.-]+|-[A-Za-z0-9][A-Za-z0-9_.-]*)(?=$|[\s;|&`)'"])/;

export interface McpToolInfoLike {
	name: string;
	mcpServerName?: string;
	mcpToolName?: string;
	mcpReadOnlyHint?: boolean;
}

// Mirrors OMP's sanitizeMCPToolNamePart / mcpToolNameParts (`packages/coding-agent/src/mcp/tool-names.ts`).
function sanitizeMcpToolNamePart(raw: string, fallback: string): string {
	const cleaned = raw.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
	return cleaned.length > 0 ? cleaned : fallback;
}

function mcpToolNameParts(server: string, tool: string): { server: string; tool: string } {
	const s = sanitizeMcpToolNamePart(server, "server");
	const t = sanitizeMcpToolNamePart(tool, "tool");
	const prefix = `${s}_`;
	return { server: s, tool: t.startsWith(prefix) ? t.slice(prefix.length) : t };
}

// Mirrors OMP's `Aze(argv)` help short-circuit: exact `-h` / `--help` token strictly before `--`,
// with no preceding dynamic shell token that could expand to `--` at runtime.
function hasHelpFlagBeforeDoubleDash(argv: readonly string[]): boolean {
	for (const tok of argv) {
		if (hasDynamicToken(tok)) return false;
		if (tok === "--") return false;
		if (tok === "-h" || tok === "--help") return true;
	}
	return false;
}

/**
 * Authoritatively checks whether an OMP bash MCP invocation (`mcp__*` or `mcp-<server> <subcommand>`)
 * is read-only using OMP's `pi.getAllTools()` metadata (`mcpServerName`, `mcpToolName`, `mcpReadOnlyHint`)
 * and OMP's exact `o5t`/`Aze` help short-circuit semantics.
 */
export function resolveMcpBashReadonlyFromTools(
	head: string,
	argv: readonly string[],
	tools: readonly McpToolInfoLike[],
): boolean {
	if (STRICT_MCP_TOOL_HEAD_RE.test(head)) {
		if (hasHelpFlagBeforeDoubleDash(argv)) return true;
		const found = tools.find(t => t.name === head);
		return found?.mcpReadOnlyHint === true;
	}
	if (NAMESPACED_MCP_TOOL_HEAD_RE.test(head)) {
		if (argv.length === 0) return true;
		if (hasHelpFlagBeforeDoubleDash(argv)) return true;
		const rawSub = argv[0]!;
		if (hasDynamicToken(rawSub) || rawSub.startsWith("-")) return false;
		const sub = rawSub.replaceAll("-", "_");
		const candidates = new Set<string>([sub]);
		if (argv.length > 1) {
			const rawSecond = argv[1]!;
			if (!rawSecond.startsWith("-")) {
				if (hasDynamicToken(rawSecond)) return false;
				candidates.add(`${sub}_${rawSecond.replaceAll("-", "_")}`);
			}
		}
		const matched: McpToolInfoLike[] = [];
		for (const tool of tools) {
			if (typeof tool.mcpServerName !== "string" || typeof tool.mcpToolName !== "string") continue;
			const parts = mcpToolNameParts(tool.mcpServerName, tool.mcpToolName);
			if (`mcp-${parts.server}` === head && candidates.has(parts.tool)) {
				matched.push(tool);
			}
		}
		return matched.length > 0 && matched.every(t => t.mcpReadOnlyHint === true);
	}
	return false;
}

function isMcpCommandReadOnly(head: string, argv: readonly string[], rt: FlowRuntime): boolean {
	if (rt.host.resolveMcpBashReadonly) {
		return rt.host.resolveMcpBashReadonly(head, argv) === true;
	}
	if (STRICT_MCP_TOOL_HEAD_RE.test(head)) {
		return hasHelpFlagBeforeDoubleDash(argv) || rt.host.isReadOnlyMcpTool?.(head) === true;
	}
	if (NAMESPACED_MCP_TOOL_HEAD_RE.test(head)) {
		return argv.length === 0 || hasHelpFlagBeforeDoubleDash(argv);
	}
	return false;
}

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
	if (ENV_ASSIGN_RE.test(head) || (!STRICT_MCP_TOOL_HEAD_RE.test(head) && !NAMESPACED_MCP_TOOL_HEAD_RE.test(head))) return false;
	const isReadOnly = isMcpCommandReadOnly(head, first.slice(1), rt);
	let isDeliveredLinear = false;
	const linearPendingInDisabled = Boolean(
		view.issue
		&& (
			(view.deliveryReceipt?.pendingLinearFollowUps?.length ?? 0) > 0
			|| view.deliveryReceipt?.steps.linearState !== "settled"
			|| view.deliveryReceipt?.steps.linearComment !== "settled"
		),
	);
	const linearAllowedForDelivered = effectiveLinearMode(view.project?.config) !== "disabled" || linearPendingInDisabled;
	if (
		!isReadOnly
		&& view.phase === "delivered"
		&& !view.pendingGate
		&& view.readiness === "ready"
		&& Boolean(view.issue)
		&& linearAllowedForDelivered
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
const ORCA_CHAT_VISUAL_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.html$/;

function canonicalizeExistingOrPendingDir(dirPath: string): string | null {
	const abs = resolve(dirPath);
	const tail: string[] = [];
	let probe = abs;
	while (true) {
		try {
			const st = lstatSync(probe);
			const real = realpathSync(probe);
			if (!st.isSymbolicLink() && !st.isDirectory()) return null;
			const realStat = lstatSync(real);
			if (!realStat.isDirectory()) return null;
			return tail.length > 0 ? join(real, ...tail.reverse()) : real;
		} catch (err) {
			if (err !== null && typeof err === "object" && "code" in err && err.code === "ENOENT") {
				const parent = dirname(probe);
				if (parent === probe) return null;
				tail.push(basename(probe));
				probe = parent;
				continue;
			}
			return null;
		}
	}
}

/**
 * Allows single-level `.html` visuals directly under Orca's `ORCA_CHAT_SCRATCH_DIR`
 * (used by `skill://orca-chat-visuals`), strictly outside the bound git worktree and
 * rejecting subdirectories, traversal, non-HTML files, and existing symlinks.
 */
function isValidOrcaChatScratchVisual(target: string, baseDir: string, worktree: string): boolean {
	const rawScratchDir = process.env.ORCA_CHAT_SCRATCH_DIR?.trim();
	if (!rawScratchDir || !isAbsolute(rawScratchDir)) return false;
	const scratchRoot = canonicalizeExistingOrPendingDir(rawScratchDir);
	if (!scratchRoot) return false;
	// Never allow an env override pointing inside the repository worktree to bypass Gate 1.
	if (resolveContainedWorktreePath(worktree, scratchRoot, worktree) !== null) return false;
	const resolvedTarget = resolve(baseDir, target);
	const fileName = basename(resolvedTarget);
	if (!ORCA_CHAT_VISUAL_BASENAME_RE.test(fileName)) return false;
	const targetParent = canonicalizeExistingOrPendingDir(dirname(resolvedTarget));
	if (!targetParent || targetParent !== scratchRoot) return false;
	try {
		const st = lstatSync(resolvedTarget);
		if (st.isSymbolicLink() || st.isDirectory()) return false;
	} catch (err) {
		if (!(err !== null && typeof err === "object" && "code" in err && err.code === "ENOENT")) {
			return false;
		}
	}
	return true;
}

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

type EditOpenPathResult = { ok: true; path: string } | { ok: false };

// Mirrors OMP's decodePath for @@:open headers: double-quoted values are JSON-decoded (preserving spaces);
// malformed/empty quoted headers fail closed instead of being silently skipped.
function decodeEditOpenPath(raw: string): EditOpenPathResult {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return { ok: false };
	if (trimmed.startsWith('"')) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (typeof parsed !== "string" || parsed.length === 0 || /[\x00-\x1f]/.test(parsed)) return { ok: false };
			return { ok: true, path: parsed };
		} catch {
			return { ok: false };
		}
	}
	return { ok: true, path: trimmed };
}

const EDIT_OPEN_HEADER_RE = /^@@:open(?:[ \t]+(.*)|[ \t]*)$/;

function extractEditPatchTargets(patchText: string): { paths: string[]; invalidEditHeader: boolean } {
	const out: string[] = [];
	let invalidEditHeader = false;
	const content = patchText.startsWith("\uFEFF") ? patchText.slice(1) : patchText;
	for (const rawLine of content.split("\n")) {
		const line = rawLine.replace(/\r$/, "");
		const openMatch = EDIT_OPEN_HEADER_RE.exec(line);
		if (openMatch) {
			const decoded = decodeEditOpenPath(openMatch[1] ?? "");
			if (decoded.ok) out.push(decoded.path);
			else invalidEditHeader = true;
			continue;
		}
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
	return { paths: out, invalidEditHeader };
}

function targetPathsOf(toolName: string, input?: Record<string, unknown>): { paths: string[]; invalidEditHeader: boolean } {
	if (!input) return { paths: [], invalidEditHeader: false };
	const paths: string[] = [];
	let invalidEditHeader = false;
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
		if (typeof input.input === "string") {
			const extracted = extractEditPatchTargets(input.input);
			paths.push(...extracted.paths);
			invalidEditHeader = invalidEditHeader || extracted.invalidEditHeader;
		}
		if (typeof input._input === "string") {
			const extracted = extractEditPatchTargets(input._input);
			paths.push(...extracted.paths);
			invalidEditHeader = invalidEditHeader || extracted.invalidEditHeader;
		}
	}
	if (toolName === "lsp") {
		const action = typeof input.action === "string" ? input.action : "";
		if (action === "rename" || action === "rename_file") {
			pushNonEmpty(input.file);
			pushNonEmpty(input.new_name);
		}
	}
	return { paths: [...new Set(paths)], invalidEditHeader };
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
const GH_PR_READ_ONLY_SUBCOMMANDS: Record<string, true> = { list: true, ls: true, view: true, diff: true, status: true, checks: true };
const MUTATING_HTTP_METHODS: Record<string, true> = { POST: true, PUT: true, PATCH: true, DELETE: true };
const BLOCKED_GIT_REMOTE_SUBCOMMANDS: Record<string, true> = { add: true, "set-url": true, rename: true, remove: true, rm: true };
const SHELL_WRAPPERS: Record<string, true> = {
	sh: true, bash: true, zsh: true, dash: true, ksh: true, env: true, command: true,
	builtin: true, nohup: true, eval: true, exec: true, xargs: true, sudo: true, time: true,
	nice: true, ionice: true, setsid: true, timeout: true, stdbuf: true, watch: true, coproc: true, "!": true,
};
const HEREDOC_SHELL_SINKS: Record<string, true> = { sh: true, bash: true, zsh: true, dash: true, ksh: true, eval: true };
const HEREDOC_CREDENTIAL_HINT_RE = /\b(?:GH_TOKEN|GH_HOST|GH_REPO|GH_ENTERPRISE_TOKEN|GITHUB_TOKEN|GITHUB_ENTERPRISE_TOKEN|GIT_SSH_COMMAND|GIT_ASKPASS|GIT_CONFIG_PARAMETERS|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CREDENTIAL)\b/i;
const REMOTE_MUTATION_HINT_RE = /\b(?:git\b[^;&|\n]*\bpush|send-pack|gh\b)\b/i;
const DELIVERED_REMOTE_HINT_RE = /\b(?:git\b[^;&|\n]*(?:push|send-pack|remote|config|\$)|gh\s+\S+)/i;
// Raw-text fallback and quoted-heredoc body scan used when the shell tokenizer cannot trust a text region.
const RAW_REMOTE_HINT_RE = /\b(?:git\b[^;&|\n]*(?:push|send-pack|remote|config|\$)|gh\b)/i;
// A heredoc operator (`<<`) anywhere inside a token, excluding here-strings (`<<<`).
const HEREDOC_OPERATOR_RE = /(?<!<)<<(?!<)/;
const DELIVERED_SAFE_GH_TOP_LEVEL: Record<string, true> = {
	workflow: true, run: true, issue: true, release: true, cache: true, secret: true,
	variable: true, auth: true, gist: true, label: true, config: true, status: true,
	search: true, browse: true, help: true, completion: true, license: true, version: true,
	repo: true,
};
const DELIVERED_SAFE_GH_REPO_SUBS: Record<string, true> = {
	view: true, list: true, ls: true, clone: true, gitignore: true, license: true, credits: true,
};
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
const TIMEOUT_VALUE_FLAGS: Record<string, true> = { "-k": true, "--kill-after": true, "-s": true, "--signal": true };
const TIMEOUT_BOOL_FLAGS: Record<string, true> = { "--preserve-status": true, "-v": true, "--verbose": true, "--foreground": true };
const NICE_VALUE_FLAGS: Record<string, true> = { "-n": true, "--adjustment": true };
const IONICE_VALUE_FLAGS: Record<string, true> = { "-c": true, "--class": true, "-n": true, "--classdata": true, "-p": true, "--pid": true, "-P": true, "--pgid": true, "-u": true, "--uid": true };
const STDBUF_VALUE_FLAGS: Record<string, true> = { "-i": true, "--input": true, "-o": true, "--output": true, "-e": true, "--error": true };
const WATCH_VALUE_FLAGS: Record<string, true> = { "-n": true, "--interval": true, "-d": true, "--differences": true };
const WATCH_BOOL_FLAGS: Record<string, true> = { "-b": true, "--beep": true, "-c": true, "--color": true, "-e": true, "--errexit": true, "-g": true, "--chgexit": true, "-p": true, "--precise": true, "-t": true, "--no-title": true, "-x": true, "--exec": true };
const DELIVERED_GH_API_TARGET_RE = /(?:^|\/)(?:pulls|git\/|merges|merge-updates|contents|branches|tags|releases|graphql)(?:[/?#]|$)/i;
const SHELL_GROUPING_HEADS: Record<string, true> = {
	"{": true, "}": true, "(": true, ")": true,
	if: true, then: true, elif: true, else: true, fi: true,
	while: true, until: true, do: true, done: true,
	for: true, case: true, in: true, esac: true,
};
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DANGEROUS_ENV_ASSIGN_RE = /^(?:GIT_(?:[A-Z0-9_]*(?:EDITOR|PAGER|DIFF|SSH_COMMAND|CONFIG|CREDENTIAL)[A-Z0-9_]*|SSH|EXEC_PATH|TEMPLATE_DIR|ASKPASS)|GH_(?:TOKEN|HOST|REPO|ENTERPRISE_TOKEN)|GITHUB_(?:TOKEN|ENTERPRISE_TOKEN)|SSH_ASKPASS|EDITOR|VISUAL|PAGER|BASH_ENV)=/i;
const SAFE_GIT_EDITOR_ASSIGN_RE = /^GIT_EDITOR=(?:true|:)$/i;
const isDangerousEnvAssign = (tok: string): boolean => DANGEROUS_ENV_ASSIGN_RE.test(tok) && !SAFE_GIT_EDITOR_ASSIGN_RE.test(tok);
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
	auth: { status: true },
};
const ALLOWED_GIT_SUBCOMMANDS: Record<string, true> = {
	add: true,
	am: true,
	apply: true,
	bisect: true,
	blame: true,
	branch: true,
	"cat-file": true,
	"check-attr": true,
	"check-ignore": true,
	"check-mailmap": true,
	"check-ref-format": true,
	checkout: true,
	cherry: true,
	"cherry-pick": true,
	clean: true,
	column: true,
	commit: true,
	"commit-tree": true,
	"count-objects": true,
	describe: true,
	diff: true,
	"diff-files": true,
	"diff-index": true,
	"diff-tree": true,
	fetch: true,
	"fmt-merge-msg": true,
	"for-each-ref": true,
	"format-patch": true,
	fsck: true,
	gc: true,
	grep: true,
	"hash-object": true,
	help: true,
	init: true,
	"interpret-trailers": true,
	log: true,
	"ls-files": true,
	"ls-remote": true,
	"ls-tree": true,
	merge: true,
	"merge-base": true,
	mktree: true,
	mktag: true,
	mv: true,
	"name-rev": true,
	notes: true,
	"pack-refs": true,
	prune: true,
	pull: true,
	"range-diff": true,
	"read-tree": true,
	rebase: true,
	reflog: true,
	repack: true,
	replace: true,
	rerere: true,
	reset: true,
	restore: true,
	"rev-list": true,
	"rev-parse": true,
	revert: true,
	rm: true,
	shortlog: true,
	show: true,
	"show-ref": true,
	"sparse-checkout": true,
	stash: true,
	status: true,
	stripspace: true,
	switch: true,
	"symbolic-ref": true,
	tag: true,
	"update-index": true,
	"update-ref": true,
	var: true,
	"verify-commit": true,
	"verify-pack": true,
	"verify-tag": true,
	version: true,
	whatchanged: true,
	worktree: true,
	"write-tree": true,
};


function commandBase(raw: string): string {
	const lower = raw.toLowerCase();
	const slash = lower.lastIndexOf("/");
	return slash >= 0 ? lower.slice(slash + 1) : lower;
}

function segmentHasDisallowedGitOrGhMutation(tokens: string[], depth = 0, mode: "full" | "delivered" = "full"): boolean {
	if (tokens.length === 0) return false;
	const hintRe = mode === "delivered" ? DELIVERED_REMOTE_HINT_RE : REMOTE_MUTATION_HINT_RE;
	let idx = 0;
	while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!)) {
		if (isDangerousEnvAssign(tokens[idx]!)) return true;
		idx += 1;
	}
	while (idx < tokens.length && SHELL_WRAPPERS[commandBase(tokens[idx]!)] === true) {
		const wrapper = commandBase(tokens[idx]!);
		if (wrapper === "eval") {
			const script = tokens.slice(idx + 1).join(" ").replace(/["'`\\]/g, "");
			if (hintRe.test(script) || isRemoteGitOrGhCommand(script, depth + 1, mode)) return true;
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
				if (!script || isRemoteGitOrGhCommand(script, depth + 1, mode)) return true;
			} else {
				// No -c: the wrapper runs a file, stdin, or an env assignment; keep the raw hint scan.
				const restText = args.join(" ").replace(/["'`\\]/g, "");
				if (hintRe.test(restText)) return true;
			}
		}
		if (wrapper === "coproc") {
			const coprocArgs = tokens.slice(idx + 1);
			const coprocText = coprocArgs.join(" ");
			if (hintRe.test(coprocText.replace(/["'`\\]/g, "")) || isRemoteGitOrGhCommand(coprocText, depth + 1, mode)) {
				return true;
			}
			idx += 1;
			if (tokens[idx] && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[idx]!) && tokens[idx + 1] && SHELL_GROUPING_HEADS[tokens[idx + 1]!] === true) {
				idx += 1;
			}
			continue;
		}
		idx += 1;
		if (wrapper === "!" || wrapper === "builtin") continue;
		let skippedTimeoutDuration = false;
		while (idx < tokens.length) {
			const cur = tokens[idx]!;
			if (isDangerousEnvAssign(cur) || hasUnquotedDynamicToken(cur)) return true;
			if (ENV_ASSIGN_RE.test(cur)) { idx += 1; continue; }
			if (wrapper === "timeout" && !skippedTimeoutDuration && !cur.startsWith("-") && /^[0-9]+(?:\.[0-9]+)?[smhd]?$/i.test(cur)) {
				skippedTimeoutDuration = true;
				idx += 1;
				break;
			}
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
			if (wrapper === "timeout") {
				if (TIMEOUT_VALUE_FLAGS[cur] === true) { idx += 2; continue; }
				if (TIMEOUT_BOOL_FLAGS[cur] === true || cur.startsWith("--kill-after=") || cur.startsWith("--signal=")) { idx += 1; continue; }
				return true;
			}
			if (wrapper === "nice") {
				if (NICE_VALUE_FLAGS[cur] === true) { idx += 2; continue; }
				if (/^-[0-9]+$/.test(cur) || cur.startsWith("--adjustment=") || /^-[n][0-9]+$/.test(cur)) { idx += 1; continue; }
				return true;
			}
			if (wrapper === "ionice") {
				if (IONICE_VALUE_FLAGS[cur] === true) { idx += 2; continue; }
				if (cur === "-t" || cur === "--ignore" || /^--(?:class|classdata|pid|pgid|uid)=/.test(cur)) { idx += 1; continue; }
				return true;
			}
			if (wrapper === "stdbuf") {
				if (STDBUF_VALUE_FLAGS[cur] === true) { idx += 2; continue; }
				if (/^-[ioe].+/.test(cur) || /^--(?:input|output|error)=/.test(cur)) { idx += 1; continue; }
				return true;
			}
			if (wrapper === "watch") {
				if (WATCH_VALUE_FLAGS[cur] === true) { idx += 2; continue; }
				if (WATCH_BOOL_FLAGS[cur] === true || /^--(?:interval|differences)=/.test(cur)) { idx += 1; continue; }
				return true;
			}
			if (wrapper === "setsid") {
				if (cur === "-w" || cur === "--wait" || cur === "-c" || cur === "--ctty" || cur === "-f" || cur === "--fork") { idx += 1; continue; }
				return true;
			}
			idx += 1;
		}
		if (wrapper === "watch") {
			const watchArgs = tokens.slice(idx).join(" ");
			const restText = watchArgs.replace(/["'`\\]/g, "");
			if (hintRe.test(restText) || isRemoteGitOrGhCommand(watchArgs, depth + 1, mode)) return true;
		}
		if (wrapper === "xargs") {
			const tailHead = commandBase(tokens[idx] ?? "");
			if (!tailHead || hasDynamicToken(tailHead) || XARGS_SAFE_TAIL_COMMANDS[tailHead] !== true) return true;
		}
	}
	if (idx >= tokens.length) return false;
	const head = commandBase(tokens[idx]!);
	if (hasDynamicToken(head)) return true;
	if (SHELL_GROUPING_HEADS[head] === true && hintRe.test(tokens.join(" "))) return true;

	if (head === "git") {
		let j = idx + 1;
		while (j < tokens.length) {
			const t = tokens[j]!;
			if (hasDynamicToken(t)) return true;
			if (t === "-c" || t === "--config-env") {
				const val = tokens[j + 1] ?? "";
				const lowerVal = val.toLowerCase();
				const key = lowerVal.slice(0, Math.max(0, lowerVal.indexOf("=")));
				const isSafeLiteralConfig = t === "-c"
					&& (lowerVal === "core.editor=true" || lowerVal === "core.editor=:" || lowerVal === "core.fsmonitor=false");
				if (!val || hasDynamicToken(val) || (!isSafeLiteralConfig && GIT_SAFE_CONFIG_KEYS[key] !== true)) return true;
				j += 2;
				continue;
			}
			if ((t.startsWith("-c") && t.length > 2) || t.startsWith("--config-env=")) {
				const val = t.startsWith("-c") ? t.slice(2) : t.slice("--config-env=".length);
				const lowerVal = val.toLowerCase();
				const key = lowerVal.slice(0, Math.max(0, lowerVal.indexOf("=")));
				const isSafeLiteralConfig = t.startsWith("-c")
					&& (lowerVal === "core.editor=true" || lowerVal === "core.editor=:" || lowerVal === "core.fsmonitor=false");
				if (!val || hasDynamicToken(val) || (!isSafeLiteralConfig && GIT_SAFE_CONFIG_KEYS[key] !== true)) return true;
				j += 1;
				continue;
			}
			if (t === "-C" || t === "--git-dir" || t === "--work-tree" || t === "--namespace" || t === "--super-prefix") {
				const val = tokens[j + 1] ?? "";
				if (hasDynamicToken(val)) return true;
				j += 2;
				continue;
			}
			if (t === "--exec-path" || t.startsWith("--exec-path=")) return true;
			if (t.startsWith("-")) {
				j += 1;
				continue;
			}
			const sub = t.toLowerCase();
			if (sub === "push" || sub === "send-pack") return true;
			if (sub === "remote") {
				const remoteSub = tokens.slice(j + 1).find(a => !a.startsWith("-"))?.toLowerCase() ?? "";
				if (remoteSub && (hasDynamicToken(remoteSub) || BLOCKED_GIT_REMOTE_SUBCOMMANDS[remoteSub] === true)) return true;
				break;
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
					if (cfgSlice.some(a => a === "--global" || a === "--system")) return true;
					const key = (nonFlags[0] === "set" || nonFlags[0] === "unset" ? nonFlags[1] : nonFlags[0])?.toLowerCase() ?? "";
					if (GIT_SAFE_CONFIG_KEYS[key] !== true) return true;
				}
				break;
			}
			if ((sub === "fetch" || sub === "pull" || sub === "ls-remote")
				&& tokens.slice(j + 1).some(a => a === "--upload-pack" || a.startsWith("--upload-pack="))) {
				return true;
			}
			if (ALLOWED_GIT_SUBCOMMANDS[sub] !== true) return true;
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
			let sawMutatingMethod = false;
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
					if (MUTATING_HTTP_METHODS[m] === true) {
						if (mode === "full") return true;
						sawMutatingMethod = true;
					}
					if (m === "GET") sawGetMethod = true;
					k += 1;
					continue;
				}
				if (t.startsWith("-X") && t.length > 2) {
					const rawX = t[2] === "=" ? t.slice(3) : t.slice(2);
					if (hasDynamicToken(rawX)) return true;
					const m = rawX.toUpperCase();
					if (MUTATING_HTTP_METHODS[m] === true) {
						if (mode === "full") return true;
						sawMutatingMethod = true;
					}
					if (m === "GET") sawGetMethod = true;
					continue;
				}
				if (t.startsWith("--method=")) {
					const rawMethod = t.slice("--method=".length);
					if (hasDynamicToken(rawMethod)) return true;
					const m = rawMethod.toUpperCase();
					if (MUTATING_HTTP_METHODS[m] === true) {
						if (mode === "full") return true;
						sawMutatingMethod = true;
					}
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
			const isMutatingApi = sawMutatingMethod || (!sawGetMethod && sawField);
			if (mode === "delivered") {
				if (positionals.some(ep => /(?:^|\/)graphql(?:[/?#]|$)/i.test(ep))) return true;
				if (!isMutatingApi) return false;
				if (dynamicPos.length > 0) return true;
				return positionals.some(ep => DELIVERED_GH_API_TARGET_RE.test(ep));
			}
			if (isMutatingApi) return true;
			return false;
		}
		if (mode === "delivered") {
			if (DELIVERED_SAFE_GH_TOP_LEVEL[subCmd] !== true) return true;
			if (subCmd === "repo") {
				const repoSub = pos[1] ?? "";
				return !repoSub || hasDynamicToken(repoSub) || DELIVERED_SAFE_GH_REPO_SUBS[repoSub] !== true;
			}
			if (subCmd === "auth") {
				const authSub = pos[1] ?? "";
				return !authSub || hasDynamicToken(authSub) || authSub !== "status";
			}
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
 * Workflow guardrail (not an OS sandbox): blocks bound sessions from running raw bash
 * remote git/gh mutations (`push`, `send-pack`, `remote` writes, executable `git -c`/`config`,
 * `gh` mutations, shell-wrapper/`xargs`/`$()`/`$var` spoofing, and piped shell sinks) while
 * keeping read-only queries and local dev commands open. Arbitrary shell scripts are not OS-sandboxed;
 * remote pushes and PR creation must go through host-controlled `feat_flow_request({ push: true })` or `/feat-flow-finish`.
 */
type QuotedHeredocResult =
	| { ok: true; shellCmd: string; bodies: string[]; hasQuotedHeredoc: boolean }
	| { ok: false };

/**
 * Extracts strictly quoted heredoc bodies (`<<'DELIM'`, `<<"DELIM"`, `<<\DELIM`) using a
 * quote-aware header scan so bash-literal JS/TS template backticks inside `node <<'NODE'`
 * do not trip unquoted-backtick fallback, while unquoted/unclosed/malformed heredocs fail closed.
 */
function extractQuotedHeredocs(cmd: string): QuotedHeredocResult {
	const lines = cmd.split("\n");
	const shellLines: string[] = [];
	const bodies: string[] = [];
	const pendingDelims: Array<{ delim: string; stripTabs: boolean }> = [];
	let hasQuotedHeredoc = false;

	for (const line of lines) {
		if (pendingDelims.length > 0) {
			const active = pendingDelims[0]!;
			const candidate = active.stripTabs ? line.replace(/^\t+/, "") : line;
			if (candidate.replace(/\r$/, "") === active.delim) {
				pendingDelims.shift();
			} else {
				bodies.push(line);
			}
			continue;
		}
		shellLines.push(line);
		let inSingle = false;
		let inDouble = false;
		for (let i = 0; i < line.length; i += 1) {
			const ch = line[i]!;
			if (inSingle) {
				if (ch === "'") inSingle = false;
				continue;
			}
			if (inDouble) {
				if (ch === "\\") { i += 1; continue; }
				if (ch === '"') inDouble = false;
				continue;
			}
			if (ch === "\\") {
				if (i + 1 >= line.length) return { ok: false };
				i += 1;
				continue;
			}
			if (ch === "'") { inSingle = true; continue; }
			if (ch === '"') { inDouble = true; continue; }
			if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) break;
			if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
				let j = i + 2;
				const stripTabs = line[j] === "-";
				if (stripTabs) j += 1;
				while (j < line.length && (line[j] === " " || line[j] === "\t")) j += 1;
				if (j >= line.length) return { ok: false };
				let quoted = false;
				let delim = "";
				while (j < line.length && !/[\s;&|<>()]/.test(line[j]!)) {
					const dc = line[j]!;
					if (dc === "'") {
						quoted = true;
						j += 1;
						const closeIdx = line.indexOf("'", j);
						if (closeIdx === -1) return { ok: false };
						delim += line.slice(j, closeIdx);
						j = closeIdx + 1;
					} else if (dc === '"') {
						quoted = true;
						j += 1;
						let closed = false;
						while (j < line.length) {
 							if (line[j] === "\\" && j + 1 < line.length) {
 								// Backslash escaping inside double quotes is context-dependent in bash; do not guess the delimiter.
 								return { ok: false };
 							}
							if (line[j] === '"') { closed = true; j += 1; break; }
							delim += line[j]!;
							j += 1;
						}
 						if (!closed) return { ok: false };
 					} else if (dc === "$") {
 						// `$'DELIM'` (ANSI-C) and `'A'$VAR` delimiters do not equal their scanned spelling; fail closed.
 						return { ok: false };
 					} else if (dc === "\\" && j + 1 < line.length) {
						quoted = true;
						delim += line[j + 1]!;
						j += 2;
					} else {
						delim += dc;
						j += 1;
					}
				}
				if (!quoted || delim.length === 0) return { ok: false };
				hasQuotedHeredoc = true;
				pendingDelims.push({ delim, stripTabs });
				i = j - 1;
			}
		}
		if (inSingle || inDouble) return { ok: false };
	}
	if (pendingDelims.length > 0) return { ok: false };
	return { ok: true, shellCmd: shellLines.join("\n"), bodies, hasQuotedHeredoc };
}

function isRemoteGitOrGhCommand(
	cmd: string,
	depth = 0,
	mode: "full" | "delivered" = "full",
): boolean {
	if (depth >= 3) return true;
	if (mode === "full" && /api\.linear\.app\/graphql/i.test(cmd)) return true;
	const heredoc = extractQuotedHeredocs(cmd);
	let cmdToParse = cmd;
	let usedQuotedHeredoc = false;
	if (heredoc.ok && heredoc.hasQuotedHeredoc) {
		const bodyText = heredoc.bodies.join("\n");
		if (mode === "delivered") {
			if (DELIVERED_REMOTE_HINT_RE.test(bodyText)) return true;
		} else if (
			REMOTE_MUTATION_HINT_RE.test(bodyText)
			|| HEREDOC_CREDENTIAL_HINT_RE.test(bodyText)
			|| RAW_REMOTE_HINT_RE.test(bodyText)
		) {
			return true;
		}
		cmdToParse = heredoc.shellCmd;
		usedQuotedHeredoc = true;
	}
	const split = splitShellSegmentsAndSubstitutions(cmdToParse);
	if (split.unextractable) {
		if (mode === "delivered") {
			return DELIVERED_REMOTE_HINT_RE.test(cmd) || split.unquotedBacktick;
		}
		return REMOTE_MUTATION_HINT_RE.test(cmd)
			|| split.unquotedBacktick
			|| RAW_REMOTE_HINT_RE.test(cmd);
	}
	for (const seg of split.segments) {
		// `bash<<'EOF'` / `bash -s<<'EOF'` attach the operator to the preceding word, so match anywhere in the token.
		if (usedQuotedHeredoc && seg.tokens.some(t => HEREDOC_OPERATOR_RE.test(t))) {
			const hasShellSink = seg.tokens.some(t => {
				const op = HEREDOC_OPERATOR_RE.exec(t);
				const head = op ? t.slice(0, op.index) : t;
				return HEREDOC_SHELL_SINKS[commandBase(head)] === true;
			});
			if (hasShellSink) return true;
		}
		if (seg.pipedFromPrev) {
			let q = 0;
			while (q < seg.tokens.length && ENV_ASSIGN_RE.test(seg.tokens[q]!)) {
				if (isDangerousEnvAssign(seg.tokens[q]!)) return true;
				q += 1;
			}
			const sinkHead = commandBase(seg.tokens[q] ?? "");
			// Piped shell sinks read scripts from stdin; xargs enforces XARGS_SAFE_TAIL_COMMANDS below.
			if (sinkHead !== "xargs" && SHELL_WRAPPERS[sinkHead] === true && !seg.tokens.slice(q + 1).some(t => t === "-c" || t === "--command" || t.startsWith("-c") || t.startsWith("--command="))) {
				return true;
			}
		}
		if (segmentHasDisallowedGitOrGhMutation(seg.tokens, depth, mode)) return true;
	}
	for (const sub of split.substitutions) {
		if (isRemoteGitOrGhCommand(sub, depth + 1, mode)) return true;
	}
	return false;
}

function stripHeredocBodies(cmd: string): string {
	const lines = cmd.split("\n");
	const out: string[] = [];
	const pendingDelims: Array<{ delim: string; stripTabs: boolean }> = [];
	for (const line of lines) {
		if (pendingDelims.length > 0) {
			const active = pendingDelims[0]!;
			const candidate = active.stripTabs ? line.replace(/^\t+/, "") : line;
			if (candidate.replace(/\r$/, "") === active.delim) {
				pendingDelims.shift();
			}
			continue;
		}
		out.push(line);
		const re = /<<(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z0-9_.-]+))/g;
		let match: RegExpExecArray | null;
		while ((match = re.exec(line)) !== null) {
			const delim = match[2] ?? match[3] ?? match[4];
			if (delim) pendingDelims.push({ delim, stripTabs: match[1] === "-" });
		}
	}
	return out.join("\n");
}

function segmentHasMcpCommand(tokens: string[], depth = 0): boolean {
	if (depth >= 3 || tokens.length === 0) return false;
	let i = 0;
	while (i < tokens.length && (ENV_ASSIGN_RE.test(tokens[i]!) || SHELL_GROUPING_HEADS[tokens[i]!] === true)) {
		i += 1;
	}
	if (i >= tokens.length) return false;
	const rawHead = tokens[i]!;
	// OMP never dispatches slash-qualified paths (e.g. ./scripts/mcp-sync.sh) as built-in MCP tool commands.
	if (!rawHead.includes("/") && MCP_BASH_COMMAND_HEAD_RE.test(rawHead)) return true;
	const head = commandBase(rawHead);
	if (head === "eval") {
		const rest = tokens.slice(i + 1).filter((tok, idx) => !(idx === 0 && tok === "--"));
		return rest.length > 0 && hasMcpBashInvocation(rest.join(" "), depth + 1);
	}
	if (head === "timeout") {
		let j = i + 1;
		while (j < tokens.length) {
			const tok = tokens[j]!;
			if (tok === "--") { j += 1; break; }
			if (TIMEOUT_VALUE_FLAGS[tok] === true) { j += 2; continue; }
			if (tok.startsWith("-")) { j += 1; continue; }
			break;
		}
		// Skip the duration positional argument of `timeout <duration> <cmd...>`.
		if (j < tokens.length) j += 1;
		return j < tokens.length && segmentHasMcpCommand(tokens.slice(j), depth + 1);
	}
	if (head === "env" || head === "command" || head === "builtin" || head === "nohup" || head === "exec" || head === "time" || head === "setsid") {
		let j = i + 1;
		while (j < tokens.length) {
			const tok = tokens[j]!;
			if (tok === "--") { j += 1; break; }
			if (head === "env" && ENV_ASSIGN_RE.test(tok)) { j += 1; continue; }
			if (head === "env" && ENV_VALUE_FLAGS[tok] === true) { j += 2; continue; }
			if (tok.startsWith("-")) { j += 1; continue; }
			break;
		}
		return j < tokens.length && segmentHasMcpCommand(tokens.slice(j), depth + 1);
	}
	if (head === "sh" || head === "bash" || head === "zsh" || head === "dash" || head === "ksh") {
		for (let j = i + 1; j < tokens.length; j += 1) {
			const tok = tokens[j]!;
			if (tok === "-c" || tok === "--command") {
				const script = tokens[j + 1];
				return typeof script === "string" && hasMcpBashInvocation(script, depth + 1);
			}
			if (tok.startsWith("--command=")) {
				return hasMcpBashInvocation(tok.slice("--command=".length), depth + 1);
			}
		}
	}
	return false;
}

function hasMcpBashInvocation(cmd: string, depth = 0): boolean {
	if (depth >= 3 || !MCP_BASH_HINT_RE.test(cmd)) return false;
	const stripped = stripHeredocBodies(cmd);
	if (!MCP_BASH_HINT_RE.test(stripped)) return false;
	const split = splitShellSegmentsAndSubstitutions(stripped);
	if (split.unextractable) {
		return MCP_BASH_UNEXTRACTABLE_RE.test(stripped);
	}
	for (const seg of split.segments) {
		if (segmentHasMcpCommand(seg.tokens, depth)) return true;
	}
	for (const sub of split.substitutions) {
		if (hasMcpBashInvocation(sub, depth + 1)) return true;
	}
	return false;
}

type McpBashClass = "none" | "readonly" | "non-readonly" | "opaque";

function combineMcpClass(a: McpBashClass, b: McpBashClass): McpBashClass {
	if (a === "opaque" || b === "opaque") return "opaque";
	if (a === "non-readonly" || b === "non-readonly") return "non-readonly";
	if (a === "readonly" || b === "readonly") return "readonly";
	return "none";
}

function classifyMcpSegment(tokens: string[], rt: FlowRuntime, depth = 0): McpBashClass {
	if (tokens.length === 0) return "none";
	if (depth >= 3) return MCP_BASH_HINT_RE.test(tokens.join(" ")) ? "opaque" : "none";
	let i = 0;
	while (i < tokens.length && (ENV_ASSIGN_RE.test(tokens[i]!) || SHELL_GROUPING_HEADS[tokens[i]!] === true)) {
		i += 1;
	}
	if (i >= tokens.length) return "none";
	const rawHead = tokens[i]!;
	if (hasDynamicToken(rawHead)) {
		return MCP_BASH_HINT_RE.test(tokens.slice(i).join(" ")) ? "opaque" : "none";
	}
	if (!rawHead.includes("/") && MCP_BASH_COMMAND_HEAD_RE.test(rawHead)) {
		const argv = tokens.slice(i + 1);
		if (NAMESPACED_MCP_TOOL_HEAD_RE.test(rawHead) && argv.length > 0 && !hasHelpFlagBeforeDoubleDash(argv)) {
			if (hasDynamicToken(argv[0]!) || (argv.length > 1 && !argv[1]!.startsWith("-") && hasDynamicToken(argv[1]!))) {
				return "opaque";
			}
		}
		return isMcpCommandReadOnly(rawHead, argv, rt) ? "readonly" : "non-readonly";
	}
	const head = commandBase(rawHead);
	if (head === "eval" || head === "sh" || head === "bash" || head === "zsh" || head === "dash" || head === "ksh" || head === "xargs") {
		return MCP_BASH_HINT_RE.test(tokens.slice(i + 1).join(" ")) ? "opaque" : "none";
	}
	if (head === "timeout") {
		let j = i + 1;
		while (j < tokens.length) {
			const tok = tokens[j]!;
			if (hasDynamicToken(tok)) return MCP_BASH_HINT_RE.test(tokens.slice(i + 1).join(" ")) ? "opaque" : "none";
			if (tok === "--") { j += 1; break; }
			if (TIMEOUT_VALUE_FLAGS[tok] === true) { j += 2; continue; }
			if (tok.startsWith("-")) { j += 1; continue; }
			break;
		}
		if (j < tokens.length) {
			if (hasDynamicToken(tokens[j]!)) return MCP_BASH_HINT_RE.test(tokens.slice(j).join(" ")) ? "opaque" : "none";
			j += 1;
		}
		return j < tokens.length ? classifyMcpSegment(tokens.slice(j), rt, depth + 1) : "none";
	}
	if (head === "env" || head === "command" || head === "builtin" || head === "nohup" || head === "exec" || head === "time" || head === "setsid") {
		let j = i + 1;
		while (j < tokens.length) {
			const tok = tokens[j]!;
			if (tok === "--") { j += 1; break; }
			if (head === "env" && ENV_ASSIGN_RE.test(tok)) { j += 1; continue; }
			if (head === "env" && ENV_VALUE_FLAGS[tok] === true) {
				if (hasDynamicToken(tokens[j + 1] ?? "")) return MCP_BASH_HINT_RE.test(tokens.slice(j).join(" ")) ? "opaque" : "none";
				j += 2;
				continue;
			}
			if (tok.startsWith("-")) { j += 1; continue; }
			break;
		}
		return j < tokens.length ? classifyMcpSegment(tokens.slice(j), rt, depth + 1) : "none";
	}
	return "none";
}

function classifyMcpBashCommand(cmd: string, rt: FlowRuntime, depth = 0): McpBashClass {
	if (!MCP_BASH_HINT_RE.test(cmd)) return "none";
	if (depth >= 3) return "opaque";
	const stripped = stripHeredocBodies(cmd);
	if (!MCP_BASH_HINT_RE.test(stripped)) return "none";
	const split = splitShellSegmentsAndSubstitutions(stripped);
	if (split.unextractable) {
		return MCP_BASH_UNEXTRACTABLE_RE.test(stripped) ? "opaque" : "none";
	}
	let result: McpBashClass = "none";
	for (const seg of split.segments) {
		result = combineMcpClass(result, classifyMcpSegment(seg.tokens, rt, depth));
		if (result === "opaque") return "opaque";
	}
	for (const sub of split.substitutions) {
		result = combineMcpClass(result, classifyMcpBashCommand(sub, rt, depth + 1));
		if (result === "opaque") return "opaque";
	}
	return result;
}

export function isMcpBashToolCall(toolName: string, input?: Record<string, unknown>): boolean {
	if (toolName !== "bash") return false;
	const cmd = typeof input?.command === "string" ? input.command : "";
	return Boolean(cmd && hasMcpBashInvocation(cmd) && !isRemoteGitOrGhCommand(cmd));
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


export function admitToolCall(rt: FlowRuntime, call: NativeToolAttempt): Admission {
	if (process.env.OMP_FEAT_FLOW_OFF === "1") {
		return { allow: true, reason: "disabled", runId: rt.live?.runId ?? "", revision: null, ownerEpoch: null };
	}
	const effect = effectOf(call.toolName, call.input);
	if (!rt.isMainAgent()) {
		if (rt.subagentInFeatFlow === null) {
			// Synchronous fallback when tool_call fires before async session_start finishes.
			void rt.checkSubagentWorkspace();
		}
		if (rt.subagentInFeatFlow === false) {
			return { allow: true, reason: "subagent-outside-feat-flow", runId: "", revision: null, ownerEpoch: null };
		}
		if (call.toolName === "feat_flow_request") {
			return rt.deny("subagent-read-only");
		}
		if (rt.subagentRunPhase === "delivered" && rt.subagentRunReadiness === "ready") {
			if (rt.subagentRunDir && isFileLockHeld(join(rt.subagentRunDir, "action"))) {
				return rt.deny("delivery-or-sync-in-flight");
			}
			if (call.toolName === "bash") {
				const cmd = typeof call.input?.command === "string" ? call.input.command : "";
				if (cmd && isRemoteGitOrGhCommand(cmd, 0, "delivered")) {
					return { allow: false, reason: "delivered-remote-mutation-blocked", runId: "", revision: null, ownerEpoch: null };
				}
			}
			return { allow: true, reason: "subagent-post-delivery", runId: "", revision: null, ownerEpoch: null };
		}
		if (effect === "read") {
			return { allow: true, reason: "subagent-read", runId: "", revision: null, ownerEpoch: null };
		}
		return rt.deny("subagent-read-only");
	}

	if (call.toolName === "feat_flow_request") {
		const live = activeKernel(rt)?.inspect();
		if (live?.contextWrapUp?.checkpointed) return rt.deny("checkpoint-saved-awaiting-clear");
		const usage = rt.host.contextUsage?.();
		const hasValidUsage = Boolean(usage && usage.contextWindow > 0 && Number.isFinite(usage.percent));
		if (hasValidUsage && usage!.percent >= CONTEXT_HARD_CUTOFF_PCT) {
			if (call.input?.readyForDelivery !== undefined && call.input?.readyForDelivery !== null) {
				return rt.deny("context-hard-cutoff-checkpoint-required");
			}
			if (call.input?.push !== undefined && call.input?.push !== null) {
				return rt.deny("context-hard-cutoff-checkpoint-required");
			}
			const protoInput = call.input?.prototype;
			if (protoInput !== undefined && protoInput !== null && typeof protoInput === "object") {
				const protoAction = "action" in protoInput ? protoInput.action : undefined;
				if (protoAction !== "stop" && protoAction !== "status") {
					return rt.deny("context-hard-cutoff-checkpoint-required");
				}
			}
		}
	}
	if (effect === "read") {
		return { allow: true, reason: "allowed", runId: rt.live?.runId ?? "", revision: null, ownerEpoch: null };
	}
	if (!call.toolCallId) return rt.deny("unattributed-tool-call");
	const kernel = activeKernel(rt);
	if (!kernel) {
		if (!rt.known && (rt.unavailable === "run-not-initialized" || rt.unavailable === "not-in-git-repository")) {
			return { allow: true, reason: rt.unavailable, runId: "", revision: null, ownerEpoch: null };
		}
		rt.ensureLoaded();
		return rt.deny(rt.unavailable ?? "run-loading");
	}

	const initialView = kernel.inspect();
	if (!rt.live) {
		if (initialView.phase === "delivered" && initialView.readiness === "ready") {
			if (rt.syncOrFinishHoldingLock || isActionLockHeld(initialView)) {
				return rt.deny("delivery-or-sync-in-flight");
			}
			if (call.toolName === "bash") {
				const cmd = typeof call.input?.command === "string" ? call.input.command : "";
				if (cmd && isRemoteGitOrGhCommand(cmd, 0, "delivered")) {
					return {
						allow: false,
						reason: "delivered-remote-mutation-blocked",
						runId: initialView.runId,
						revision: initialView.revision,
						ownerEpoch: initialView.ownerEpoch,
					};
				}
			}
			return {
				allow: true,
				reason: "allowed-post-delivery-observer",
				runId: initialView.runId,
				revision: initialView.revision,
				ownerEpoch: initialView.ownerEpoch,
			};
		}
		if (call.toolName.startsWith("mcp__") && rt.host.isReadOnlyMcpTool?.(call.toolName)) {
			return { allow: true, reason: "allowed-readonly-mcp", runId: initialView.runId, revision: null, ownerEpoch: null };
		}
		if (effect === "spawn" && isReadOnlySubagentSpawn(call.input)) {
			const reason = isStrictlyScoutSpawn(call.input) ? "allowed-scout" : "allowed-readonly-subagent";
			return { allow: true, reason, runId: initialView.runId, revision: initialView.revision, ownerEpoch: initialView.ownerEpoch };
		}
		return rt.deny(initialView.phase === "delivered" ? (initialView.waitingReason ?? "recovery-not-ready") : "run-owned-elsewhere-readonly");
	}

	if (initialView.phase === "delivered") {
		if (rt.syncOrFinishHoldingLock || isActionLockHeld(initialView)) {
			return rt.deny("delivery-or-sync-in-flight");
		}
		if (initialView.readiness !== "ready") {
			return rt.deny(initialView.waitingReason ?? "recovery-not-ready");
		}
		if (call.toolName === "bash") {
			const cmd = typeof call.input?.command === "string" ? call.input.command : "";
			if (cmd && isRemoteGitOrGhCommand(cmd, 0, "delivered")) {
				return {
					allow: false,
					reason: "delivered-remote-mutation-blocked",
					runId: initialView.runId,
					revision: initialView.revision,
					ownerEpoch: initialView.ownerEpoch,
				};
			}
		}
		return {
			allow: true,
			reason: "allowed-post-delivery",
			runId: initialView.runId,
			revision: initialView.revision,
			ownerEpoch: initialView.ownerEpoch,
		};
	}

	if (call.toolName.startsWith("mcp__")) {
		if (rt.host.isReadOnlyMcpTool?.(call.toolName)) {
			return { allow: true, reason: "allowed-readonly-mcp", runId: rt.live.runId, revision: null, ownerEpoch: null };
		}
		const mcpView = initialView;
		if (rt.syncOrFinishHoldingLock || isActionLockHeld(mcpView)) return rt.deny("delivery-or-sync-in-flight");
		if (mcpView.contextWrapUp?.checkpointed) return rt.deny("checkpoint-saved-awaiting-clear");
		const mcpUsage = rt.host.contextUsage?.();
		if (mcpUsage && mcpUsage.contextWindow > 0 && Number.isFinite(mcpUsage.percent) && mcpUsage.percent >= CONTEXT_HARD_CUTOFF_PCT) {
			return rt.deny("context-wrap-up");
		}
		if (mcpView.readiness !== "ready") return rt.deny(mcpView.waitingReason ?? "recovery-not-ready");
		if (
			mcpView.phase === "implementation"
			&& !mcpView.pendingGate
			&& effectiveLinearMode(mcpView.project?.config) !== "disabled"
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
			const reason = isStrictlyScoutSpawn(call.input) ? "allowed-scout" : "allowed-readonly-subagent";
			return { allow: true, reason, runId: initialView.runId, revision: initialView.revision, ownerEpoch: initialView.ownerEpoch };
		}
		return rt.deny(initialView.phase === "implementation" ? "subagent-not-readonly" : "scope-not-approved");
	}

	const view = initialView;
	if (rt.syncOrFinishHoldingLock) {
		return rt.deny("delivery-or-sync-in-flight");
	}
	if (call.toolName === "bash") {
		const cmd = typeof call.input?.command === "string" ? call.input.command : "";
		if (view.phase === "implementation" && cmd && isRemoteGitOrGhCommand(cmd)) {
			return rt.deny("workflow-guard");
		}
	}
	// LSP code_actions with apply: true applies an arbitrary multi-file WorkspaceEdit unknown pre-call; fail closed while bound.
	if (call.toolName === "lsp" && call.input?.action === "code_actions" && call.input?.apply === true) {
		return rt.deny("lsp-apply-uncontained");
	}
	// Validate EVERY target path across path/file_path/paths[]/edit patch headers/ast_edit/lsp rename; resolve relative paths from session cwd (monorepo workSubdir) within worktree containment.
	const extractedTargets = (
		call.toolName === "write"
		|| call.toolName === "edit"
		|| call.toolName === "ast_edit"
		|| call.toolName === "lsp"
	) ? targetPathsOf(call.toolName, call.input) : { paths: [], invalidEditHeader: false };
	if (extractedTargets.invalidEditHeader) {
		return rt.deny("invalid-edit-header");
	}
	const writeTargets = extractedTargets.paths;
	const writeBaseDir = writeTargets.length > 0 ? effectiveWriteBaseDir(rt, view.worktree, view.workSubdir) : view.worktree;
	const isScratchWriteTool = call.toolName === "write" || call.toolName === "edit";
	let hasLocalScratch = false;
	let hasRepoWrite = false;
	for (const target of writeTargets) {
		if (isLocalScheme(target)) {
			if (!isValidLocalScratchDoc(target)) return rt.deny("invalid-local-doc-path");
			hasLocalScratch = true;
		} else if (isScratchWriteTool && isValidOrcaChatScratchVisual(target, writeBaseDir, view.worktree)) {
			hasLocalScratch = true;
		} else {
			if (!resolveContainedWorktreePath(view.worktree, target, writeBaseDir)) {
				return rt.deny("path-outside-worktree");
			}
			hasRepoWrite = true;
		}
	}
	const allowedLocalScratchWrite = isScratchWriteTool && hasLocalScratch && !hasRepoWrite;
	const usage = rt.host.contextUsage?.();
	const hasValidUsage = Boolean(usage && usage.contextWindow > 0 && Number.isFinite(usage.percent));
	const hardCutoffPct = CONTEXT_HARD_CUTOFF_PCT;
	const hardCutoffReached = hasValidUsage && usage!.percent >= hardCutoffPct;
	const wrapCheckpointed = Boolean(view.contextWrapUp?.checkpointed);

	if (allowedLocalScratchWrite) {
		if (wrapCheckpointed) return rt.deny("checkpoint-saved-awaiting-clear");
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
	if (wrapCheckpointed) {
		return rt.deny("checkpoint-saved-awaiting-clear");
	}
	if (hardCutoffReached) {
		return rt.deny("context-wrap-up");
	}
	if (call.toolName === "bash") {
		const cmd = typeof call.input?.command === "string" ? call.input.command : "";
		if (cmd && hasMcpBashInvocation(cmd)) {
			if (view.readiness !== "ready") {
				return rt.deny(view.waitingReason ?? "recovery-not-ready");
			}
			if (isAllowedMcpBashWrapper(cmd, rt, view)) {
				return {
					allow: true,
					reason: "allowed-mcp-bash",
					runId: view.runId,
					revision: view.revision,
					ownerEpoch: view.ownerEpoch,
				};
			}
			if (view.phase === "implementation" && !view.pendingGate && classifyMcpBashCommand(cmd, rt) === "readonly") {
				// All MCP segments are authoritatively read-only/help; fall through to kernel.admit for standard bash admission.
			} else {
				return rt.deny("workflow-guard");
			}
		}
	}
	return rt.live.kernel.admit({
		toolCallId: call.toolCallId,
		effect,
		...(call.toolName === "bash" ? { allowDuringDeliveryGate: true } : {}),
	}, rt.live.binding);
}

export function reconcileAsyncWriteJobs(
	rt: FlowRuntime,
	snapshotArg?: ReturnType<NonNullable<FlowRuntime["host"]["asyncJobSnapshot"]>> | null,
): { blocked: boolean; reason?: string } {
	const snapshot = snapshotArg !== undefined ? snapshotArg : rt.host.asyncJobSnapshot?.() ?? null;
	if (snapshot) {
		const runningIds = new Set(snapshot.running.map(j => j.id));
		const recentById = new Map(snapshot.recent.map(j => [j.id, j]));
		for (const trackedId of [...rt.activeAsyncWriteJobs]) {
			if (runningIds.has(trackedId)) continue;
			const recentEntry = recentById.get(trackedId);
			if (recentEntry) {
				if (typeof recentEntry.endTime === "number" && Number.isFinite(recentEntry.endTime)) {
					rt.activeAsyncWriteJobs.delete(trackedId);
				}
				continue;
			}
			// Narrow eviction safety: when recent.length < 5, the job could not have been pushed out
			// by newer jobs — it could only leave running+recent via post-settlement eviction.
			if (snapshot.recent.length < 5) {
				rt.activeAsyncWriteJobs.delete(trackedId);
			}
		}
		const runningBash = snapshot.running.find(j => j.type === "bash");
		if (runningBash) {
			return { blocked: true, reason: `Background bash job ${runningBash.id} is still running; wait for it to finish or stop it before syncing/finishing.` };
		}
		const tearingDownBash = snapshot.recent.find(j => j.type === "bash" && typeof j.endTime !== "number");
		if (tearingDownBash) {
			return { blocked: true, reason: `Background bash job ${tearingDownBash.id} is still shutting down; wait for settlement.` };
		}
	}
	if (rt.activeAsyncWriteJobs.size > 0) {
		const ids = [...rt.activeAsyncWriteJobs].join(", ");
		return { blocked: true, reason: `Background bash job(s) (${ids}) have not confirmed exit; wait for settlement.` };
	}
	if (rt.activeWriteToolsInFlight.size > 0) {
		return { blocked: true, reason: "A write tool call is currently in flight; wait for it to finish." };
	}
	return { blocked: false };
}

export function recordToolOutcome(
	rt: FlowRuntime,
	toolCallId: string,
	toolName: string,
	input: Record<string, unknown> | undefined,
	_isError: boolean,
	details?: unknown,
): void {
	if (!rt.isMainAgent() || !rt.live) return;
	if (toolCallId) rt.activeWriteToolsInFlight.delete(toolCallId);
	if (toolName === "bash") {
		const asyncObj = details && typeof details === "object"
			? (details as { async?: { state?: unknown; jobId?: unknown } }).async
			: undefined;
		if (asyncObj && typeof asyncObj === "object" && asyncObj.state === "running" && typeof asyncObj.jobId === "string" && asyncObj.jobId.length > 0) {
			rt.activeAsyncWriteJobs.add(asyncObj.jobId);
		}
		reconcileAsyncWriteJobs(rt);
		return;
	}
	if (toolName === "wait") {
		const snapshot = rt.host.asyncJobSnapshot?.() ?? null;
		if (!snapshot) {
			const waitDetails = details && typeof details === "object"
				? details as { op?: unknown; jobs?: unknown }
				: undefined;
			if (waitDetails?.op === "wait" && Array.isArray(waitDetails.jobs)) {
				for (const entry of waitDetails.jobs) {
					if (!entry || typeof entry !== "object") continue;
					const job = entry as { id?: unknown; status?: unknown };
					if (typeof job.id !== "string" || job.id.length === 0) continue;
					// Never clear on "cancelled" without host endTime confirmation.
					if (job.status === "completed" || job.status === "failed" || job.status === "error") {
						rt.activeAsyncWriteJobs.delete(job.id);
					}
				}
			}
		} else {
			reconcileAsyncWriteJobs(rt, snapshot);
		}
		return;
	}
	void input;
}

export async function verifySliceDone(rt: FlowRuntime, intent: Extract<RequestIntent, { kind: "slice.update" }>): Promise<string> {
	if (!rt.live || intent.status !== "done") return "";
	const currentView = rt.live.kernel.inspect();
	const dirty = (await rt.gitText(currentView.worktree, ["status", "--porcelain=v1", "-uall"])).trim();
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
			env: buildGitLocalEnv(),
		});
		if (rev.exitCode !== 0) {
			throw new Error(`Slice commitSha ${trimmed} does not resolve to a commit in ${currentView.worktree}.`);
		}
		targetSha = rev.stdout.toString().trim().toLowerCase();
	}
	const descendsBase = (await Bun.spawn(["git", "-C", currentView.worktree, "merge-base", "--is-ancestor", currentView.currentIntegrationSha, targetSha],
		{ stdout: "ignore", stderr: "ignore", env: buildGitLocalEnv() }).exited) === 0;
	if (!descendsBase || targetSha === currentView.currentIntegrationSha.toLowerCase()) {
		throw new Error("Slice completion requires a new commit descending from the current integration base.");
	}
	const ancestorOfHead = targetSha === head
		|| (await Bun.spawn(["git", "-C", currentView.worktree, "merge-base", "--is-ancestor", targetSha, head],
			{ stdout: "ignore", stderr: "ignore", env: buildGitLocalEnv() }).exited) === 0;
	if (!ancestorOfHead) {
		throw new Error(`Slice commitSha ${targetSha.slice(0, 12)} is not an ancestor of worktree HEAD ${head.slice(0, 12)}.`);
	}
	// D7: Record host-observed check proof bound accurately to the commit where the clean check actually ran (prefer exact slice commitSha, else current clean HEAD).
	const cleanWorktreeChecks = (currentView.verifiedChecks ?? []).filter(
		c => c.exitCode === 0 && !c.dirty && c.worktree === currentView.worktree,
	);
	const exactTargetChecks = cleanWorktreeChecks.filter(c => c.head.toLowerCase() === targetSha);
	const currentHeadChecks = targetSha === head ? [] : cleanWorktreeChecks.filter(c => c.head.toLowerCase() === head);
	const proofHead = exactTargetChecks.length > 0 ? targetSha : (currentHeadChecks.length > 0 ? head : null);
	const headChecks = exactTargetChecks.length > 0 ? exactTargetChecks : currentHeadChecks;
	if (proofHead && headChecks.length > 0 && currentView.approvedScope) {
		const alreadyHasCheck = currentView.proofs.some(
			p => p.kind === "check" && p.name === `slice:${intent.sliceId}` && p.head.toLowerCase() === proofHead
				&& p.base === currentView.currentIntegrationSha && p.candidateDigest === currentView.approvedScope!.digest,
		);
		if (!alreadyHasCheck) {
			await rt.live.kernel.apply({
				kind: "proof.record",
				proof: {
					kind: "check",
					name: `slice:${intent.sliceId}`,
					worktree: currentView.worktree,
					base: currentView.currentIntegrationSha,
					head: proofHead,
					candidateDigest: currentView.approvedScope.digest,
					configDigest: currentView.scopePolicyDigest,
					inputRevision: currentView.inputRevision,
					detail: buildCheckProofDetail(headChecks),
				},
			}, rt.live.binding);
		}
	} else if (intent.testProof) {
		rt.host.notify(
			`⚠️ 切片 ${intent.sliceId} 声明了 testProof，但宿主未在干净提交 ${targetSha.slice(0, 8)} 上观察到退出码为 0 的验证命令回执；建议提交后补跑一次验证，交付前独立测试审查也会核验测试充分性。`,
			"warning",
		);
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
	return targetSha;
}
