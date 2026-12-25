import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMcpBashToolCall } from "../../src/admission";
import { persistCheckpointReferences } from "../../src/checkpoint-artifacts";
import { saveProject } from "../../src/config";
import { createFlow, type FlowController } from "../../src/flow";
import { inspectRepository } from "../../src/git";
import { deriveRequirementProfile } from "../../src/profile";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";

const fixtures: GitFixture[] = [];
const flows: FlowController[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
	for (const f of flows.splice(0)) await f.dispose();
	for (const fx of fixtures.splice(0)) await fx.cleanup();
	await Promise.all(tempRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function makeHost(cwd: string, overrides: Record<string, unknown> = {}) {
	return {
		cwd: () => cwd,
		sessionId: () => "drift-sess",
		processInstanceId: "drift-proc",
		buildId: "drift-build",
		agentKind: () => "main" as const,
		notify: () => {},
		modelStatus: async () => ({ ready: true, reason: "ready" as const, provider: "p", model: "m", guidance: null }),
		confirm: async () => true,
		workspace: { kind: "none" as const },
		installedRelease: async () => null,
		activeTools: () => [],
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) as never },
			createAgentSession: async () => ({
				session: {
					model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never,
					prompt: async () => true,
					waitForIdle: async () => {},
					getLastAssistantText: () => '{"verdict":"ACCEPT","findings":[],"summary":"Clean."}',
					dispose: () => {},
				},
			}),
		}),
		modelRegistry: () => undefined,
		model: () => ({ provider: "openai-codex", id: "gpt-6.1-sol" }) as never,
		resolveRoleModel: () => ({ model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never, effort: "high" as const }),
		availableRoleModels: () => [{ provider: "openai-codex", id: "gpt-6.1-sol" } as never, { provider: "llm-proxy-v2", id: "glm-5.4" } as never],
		contextUsage: () => undefined,
		isReadOnlyMcpTool: (name: string) => name === "mcp__linear_get_issue",
		...overrides,
	};
}

async function setupImplementationFlow() {
	const fixture = await gitFixture();
	fixtures.push(fixture);
	await git(fixture.seed, ["push", "origin", "main:staging"]);
	await git(fixture.source, ["fetch", "origin"]);
	const loc = await inspectRepository(fixture.source);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "staging", remote: "origin", startRef: "origin/staging", worktreeRoot: "../wts" },
		github: { repository: "acme/app" },
		linear: { mode: "disabled" },
	}, 0);

	const launcher = createFlow(makeHost(fixture.source));
	flows.push(launcher);
	await launcher.lifecycle({ type: "session_start" });
	await launcher.command("start", "drift-case");
	const wt = join(fixture.source, "..", "wts", "drift-case");

	const flow = createFlow(makeHost(wt));
	flows.push(flow);
	await flow.lifecycle({ type: "session_start" });
	await flow.request({
		kind: "boundaries",
		decided: [
			{ category: "goals", answer: "g" },
			{ category: "non-goals", answer: "n" },
			{ category: "business-boundary", answer: "b" },
			{ category: "error-path", answer: "e" },
			{ category: "acceptance", answer: "a" },
		],
		open: [],
	}, "b1");
	await flow.request({
		kind: "plan",
		scope: "src/app.ts",
		summary: "drift check",
		profile: deriveRequirementProfile({
			signals: { expectedFiles: 1, distinctModules: 1, riskFlags: [], externalEffects: false, estimatedSlices: 1 },
		}),
		plan: {
			activities: [],
			slices: [{ id: "s1", behavior: "b", test: "bun test", dependsOn: [] }],
			invariant: "one failing behavioral slice, then minimal green, then review; no parallel writers",
		},
	}, "p1");
	await flow.command("approve", "");
	return { flow, wt };
}

test("edit @@:open containment blocks outside paths, checks multi-file scripts, and ignores backslash-escaped literal rows", async () => {
	const { flow } = await setupImplementationFlow();

	// Direct outside path via @@:open header is denied.
	expect(flow.beforeTool({
		toolCallId: "e-outside",
		toolName: "edit",
		input: { input: "@@:open /tmp/outside.ts\n@@:find\nold\n@@:rep\nnew\n" },
	})).toMatchObject({ allow: false, reason: "path-outside-worktree" });

	// Multi-file script with 1 inside + 1 outside worktree is denied.
	expect(flow.beforeTool({
		toolCallId: "e-multi-outside",
		toolName: "edit",
		input: {
			input: [
				"@@:open src/inside.ts",
				"@@:find",
				"a",
				"@@:rep",
				"b",
				"@@:open /tmp/outside.ts",
				"@@:find",
				"c",
				"@@:rep",
				"d",
			].join("\n"),
		},
	})).toMatchObject({ allow: false, reason: "path-outside-worktree" });

	// Backslash-escaped literal \@@:open inside find/rep body is NOT a file header and is allowed.
	expect(flow.beforeTool({
		toolCallId: "e-escaped-ok",
		toolName: "edit",
		input: {
			input: [
				"@@:open src/inside.ts",
				"@@:find",
				"\\@@:open /tmp/outside.ts",
				"@@:rep",
				"\\@@:open /tmp/other.ts",
			].join("\n"),
		},
	}).allow).toBe(true);

	// Double-quoted JSON-escaped paths mirror OMP's JSON.parse decoding so escaped traversals cannot bypass containment.
	expect(flow.beforeTool({
		toolCallId: "e-json-escape-outside",
		toolName: "edit",
		input: { input: '@@:open "..\\/..\\/etc\\/passwd"\n@@:find\na\n@@:rep\nb\n' },
	})).toMatchObject({ allow: false, reason: "path-outside-worktree" });

	expect(flow.beforeTool({
		toolCallId: "e-json-unicode-outside",
		toolName: "edit",
		input: { input: '@@:open "\\u002fetc\\u002fpasswd"\n@@:find\na\n@@:rep\nb\n' },
	})).toMatchObject({ allow: false, reason: "path-outside-worktree" });

	// Malformed or empty quoted @@:open headers fail closed with invalid-edit-header instead of skipping containment.
	for (const [id, header] of [
		["e-empty-quote", '@@:open ""'],
		["e-unclosed-quote", '@@:open "src/app.ts'],
		["e-bad-escape", '@@:open "src\\qapp.ts"'],
		["e-win-control-escape", '@@:open "C:\\bad\\file.ts"'],
		["e-win-invalid-escape", '@@:open "C:\\users\\file.ts"'],
		["e-bare-empty", "@@:open   "],
	] as const) {
		expect(flow.beforeTool({
			toolCallId: id,
			toolName: "edit",
			input: { input: `${header}\n@@:find\na\n@@:rep\nb\n` },
		})).toMatchObject({ allow: false, reason: "invalid-edit-header" });
	}

	// Single-quoted paths are literal in OMP (no quote stripping) and contained when relative inside worktree;
	// double-quoted paths preserve leading/trailing whitespace inside worktree.
	expect(flow.beforeTool({
		toolCallId: "e-single-quote-literal",
		toolName: "edit",
		input: { input: "@@:open 'src/inside.ts'\n@@:find\na\n@@:rep\nb\n" },
	}).allow).toBe(true);

	expect(flow.beforeTool({
		toolCallId: "e-json-spaced-inside",
		toolName: "edit",
		input: { input: '@@:open " src/inside.ts "\n@@:find\na\n@@:rep\nb\n' },
	}).allow).toBe(true);
});

test("ast_edit and lsp mutating actions enforce worktree containment and fail-closed on lsp code_actions apply", async () => {
	const { flow } = await setupImplementationFlow();

	expect(flow.beforeTool({
		toolCallId: "ast-outside",
		toolName: "ast_edit",
		input: { paths: ["/tmp/outside.ts"], ops: [{ pat: "foo()", out: "bar()" }] },
	})).toMatchObject({ allow: false, reason: "path-outside-worktree" });

	expect(flow.beforeTool({
		toolCallId: "ast-inside",
		toolName: "ast_edit",
		input: { paths: ["src/app.ts"], ops: [{ pat: "foo()", out: "bar()" }] },
	}).allow).toBe(true);

	expect(flow.beforeTool({
		toolCallId: "lsp-rename-file-outside",
		toolName: "lsp",
		input: { action: "rename_file", file: "src/app.ts", new_name: "/tmp/outside.ts" },
	})).toMatchObject({ allow: false, reason: "path-outside-worktree" });

	expect(flow.beforeTool({
		toolCallId: "lsp-rename-file-src-outside",
		toolName: "lsp",
		input: { action: "rename_file", file: "/tmp/outside.ts", new_name: "src/app.ts" },
	})).toMatchObject({ allow: false, reason: "path-outside-worktree" });

	expect(flow.beforeTool({
		toolCallId: "lsp-rename-inside",
		toolName: "lsp",
		input: { action: "rename", file: "src/app.ts", line: 1, symbol: "foo", new_name: "bar" },
	}).allow).toBe(true);

	expect(flow.beforeTool({
		toolCallId: "lsp-apply-denied",
		toolName: "lsp",
		input: { action: "code_actions", file: "src/app.ts", line: 1, apply: true, query: "fix" },
	})).toMatchObject({ allow: false, reason: "lsp-apply-uncontained" });

	// Previewing code_actions without apply: true remains allowed in implementation.
	expect(flow.beforeTool({
		toolCallId: "lsp-preview-ok",
		toolName: "lsp",
		input: { action: "code_actions", file: "src/app.ts", line: 1, apply: false },
	}).allow).toBe(true);
});

test("MCP-via-bash (mcp__* and mcp-*) fails closed in implementation and delivery gate while keeping readonly mcp__* allowed", async () => {
	const { flow, wt } = await setupImplementationFlow();

	// Implementation: non-readonly mcp__* and namespaced mcp-* are denied as workflow-guard (never silently allowed).
	expect(flow.beforeTool({
		toolCallId: "impl-mcp-write",
		toolName: "bash",
		input: { command: "mcp__linear_save_issue --id DESK-1 --state Done" },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });

	expect(flow.beforeTool({
		toolCallId: "impl-mcp-ns",
		toolName: "bash",
		input: { command: "mcp-linear save_issue --id DESK-1" },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });

	expect(flow.beforeTool({
		toolCallId: "impl-mcp-env-ns",
		toolName: "bash",
		input: { command: "FOO=1 mcp-notion create_page --title hi" },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });

	// Readonly mcp__* remains allowed.
	expect(flow.beforeTool({
		toolCallId: "impl-mcp-ro",
		toolName: "bash",
		input: { command: "mcp__linear_get_issue DESK-1 | jq ." },
	})).toMatchObject({ allow: true, reason: "allowed-mcp-bash" });

	// Wrappers (eval, timeout) around bare MCP tool commands are still caught fail-closed.
	expect(flow.beforeTool({
		toolCallId: "impl-eval-mcp",
		toolName: "bash",
		input: { command: 'eval "mcp-linear save_issue --id DESK-1"' },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });

	expect(flow.beforeTool({
		toolCallId: "impl-timeout-mcp",
		toolName: "bash",
		input: { command: "timeout -s TERM 5 mcp-linear save_issue --id DESK-1" },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });

	// Slash-qualified scripts (./scripts/mcp-sync.sh) and heredoc body lines mentioning mcp-linear are NOT OMP builtins.
	expect(flow.beforeTool({
		toolCallId: "impl-slash-script-ok",
		toolName: "bash",
		input: { command: "./scripts/mcp-sync.sh --all" },
	}).allow).toBe(true);

	expect(flow.beforeTool({
		toolCallId: "impl-heredoc-ok",
		toolName: "bash",
		input: { command: "cat <<'EOF'\nmcp-linear save_issue --id DESK-1\nEOF\n" },
	}).allow).toBe(true);

	// Normal commands merely mentioning mcp-linear as an argument are NOT treated as MCP invocations.
	expect(flow.beforeTool({
		toolCallId: "impl-grep-mcp",
		toolName: "bash",
		input: { command: 'rg "mcp-linear" src/' },
	}).allow).toBe(true);

	// Helper classification excludes combined remote git/gh mutations from MCP one-shot confirmation.
	expect(isMcpBashToolCall("bash", { command: "mcp-linear save_issue --id DESK-1" })).toBe(true);
	expect(isMcpBashToolCall("bash", { command: "mcp-linear get_issue && git push origin main" })).toBe(false);

	// Transition to delivery gate and verify MCP-via-bash stays denied there too.
	await mkdir(join(wt, "src"), { recursive: true });
	await writeFile(join(wt, "src", "app.ts"), "export const ok = true;\n");
	await git(wt, ["add", "src/app.ts"]);
	await git(wt, ["-c", "user.name=F", "-c", "user.email=f@e.invalid", "commit", "-m", "feat: app"]);
	flow.recordToolOutcome("bt-1", "bash", { command: "bun test" }, false);
	await flow.request({ kind: "slice.update", sliceId: "s1", status: "done" }, "s1-done");
	await flow.request({ kind: "ready_for_delivery" }, "rfd-1");
	expect(flow.context().view?.pendingGate?.kind).toBe("delivery");

	expect(flow.beforeTool({
		toolCallId: "gate-mcp-write",
		toolName: "bash",
		input: { command: "mcp__linear_save_issue --id DESK-1 --state Done" },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });

	expect(flow.beforeTool({
		toolCallId: "gate-mcp-ns",
		toolName: "bash",
		input: { command: "mcp-linear save_issue --id DESK-1" },
	})).toMatchObject({ allow: false, reason: "workflow-guard" });

	expect(flow.beforeTool({
		toolCallId: "gate-mcp-ro",
		toolName: "bash",
		input: { command: "mcp__linear_get_issue DESK-1" },
	})).toMatchObject({ allow: true, reason: "allowed-mcp-bash" });
});

test("checkpoint artifact persistence handles OMP read selectors and queries without throwing while blocking traversal", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-drift-ckpt-"));
	tempRoots.push(root);
	const runDir = join(root, "run");
	const artifactsDir = join(root, "artifacts");
	await mkdir(runDir, { recursive: true });
	await mkdir(join(artifactsDir, "local"), { recursive: true });
	await writeFile(join(artifactsDir, "local", "notes.md"), "a\nb\nc\n");

	const ok = await persistCheckpointReferences({
		runDir,
		artifactsDir,
		checkpoint: {
			currentState: "See local://notes.md:raw, local://notes.md:-5, local://notes.md:5+10, local://notes.md:5-16,960-973, and agent://peers?all.",
		},
	});
	expect(ok.checkpoint.currentState).not.toContain("local://");
	expect(ok.checkpoint.currentState).not.toContain("agent://");
	expect(ok.checkpoint.currentState).toContain("/local/notes.md:raw,");
	expect(ok.checkpoint.currentState).toContain("/local/notes.md:-5,");
	expect(ok.checkpoint.currentState).toContain("/local/notes.md:5+10,");
	expect(ok.checkpoint.currentState).toContain("/local/notes.md:5-16,960-973,");
	expect(ok.warnings).toHaveLength(1);
	expect(ok.warnings[0]).toContain("UNSAVED agent artifact peers?all");

	await expect(persistCheckpointReferences({
		runDir,
		artifactsDir,
		checkpoint: { currentState: "Escape local://../escape.md" },
	})).rejects.toThrow(/Unsafe checkpoint artifact reference/);
});
