import { describe, expect, test } from "bun:test";
import { ensureCrossFamilyModel, inferModelFamily, isSameModelFamily } from "../../src/model-family";
import {
	buildSecurityCompliancePrompt,
	formatSecurityScanForPrompt,
	isIrreversibleRiskFlag,
	runDeterministicSecurityScans,
	scanDiffRiskSurface,
	scanIrreversibleRiskText,
	scanPatchBuiltin,
	type SecurityScanReport,
} from "../../src/security-scan";

const author = { provider: "openai-codex", id: "gpt-6.1-sol" };
const independent = { provider: "llm-proxy-v2", id: "glm-5.4" };
const awsKey = "AKIA" + "9Z8Y7X6W5V4U3T2S";
const githubKey = "ghp_" + "9z8y7x6w5v4u3t2s1r0q";
const patch = (body: string, path = "src/service.ts") => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,20 @@\n${body}`;
const scanInput = { worktree: "/worktree", base: "base-sha", head: "head-sha", patch: "", changedFiles: [] as string[] };
const cleanReport: SecurityScanReport = {
	scanners: [{ name: "builtin", status: "clean", findings: [] }],
	hardBlockFindings: [], allFindings: [], summary: "builtin: clean",
};

describe("cross-family selection", () => {
	for (const [provider, id, family] of [
		["openai-codex", "gpt-6.1-sol:high", "openai"],
		["llm-proxy-v2", "glm-5.4:high", "glm"],
		["llm-proxy-v2", "kimi-k3.1-pro@moonshot:high", "kimi"],
		["llm-proxy-v2", "deepseek-v4.1-flash", "deepseek"],
		["llm-proxy-v1", "gemini-4-neon@google", "google"],
		["anthropic", "claude-opus-4", "anthropic"],
		["proxy", "anthropic/claude-sonnet-4:high@vendor", "anthropic"],
		["proxy", "qwen3-coder", "qwen"], ["proxy", "minimax-m3", "minimax"],
		["proxy", "mistral-large", "mistral"], ["proxy", "codestral-latest", "mistral"],
		["proxy", "llama-4", "meta"], ["proxy", "grok-4", "xai"],
		["proxy", "o1", "openai"], ["proxy", "o3-pro", "openai"],
		["proxy", "o4-mini", "openai"], ["proxy", "codex-mini", "openai"],
		["Custom-Provider", "bespoke-model", "custom-provider"], ["", "custom-model", "custom"],
	] as const) {
		test(`recognizes ${provider}/${id}`, () => expect(inferModelFamily({ provider, id })).toBe(family));
	}
	test("compares upstream families rather than proxy providers", () => {
		expect(isSameModelFamily(author, { provider: "proxy", id: "o3:high" })).toBe(true);
		expect(isSameModelFamily(independent, { provider: independent.provider, id: "kimi-k3" })).toBe(false);
	});
	test("keeps an independent preferred reviewer and fails closed when author is unknown", () => {
		expect(ensureCrossFamilyModel({ role: "security", author, preferred: independent })).toEqual({ model: independent, crossFamily: true });
		expect(() => ensureCrossFamilyModel({ role: "security", author: undefined, preferred: undefined }))
			.toThrow(/requires a known author model/);
	});
	test("switches same-family or missing preferred reviewer", () => {
		for (const preferred of [author, undefined]) {
			expect(ensureCrossFamilyModel({ role: "security", author, preferred, candidates: [author, independent] }))
				.toEqual({ model: independent, crossFamily: true, switchedFrom: "openai-codex/gpt-6.1-sol" });
		}
	});
	test("fails closed when no independent reviewer is available", () => {
		for (const preferred of [author, undefined]) {
			expect(() => ensureCrossFamilyModel({ role: "security", author, preferred, candidates: [author] }))
				.toThrow(/security.*cross-family.*openai-codex\/gpt-6.1-sol.*openai.*\/feat-flow-start config user/);
		}
	});
});

describe("diff risk surface", () => {
	test("detects security, dependency, IPC and irreversible surfaces without source disclosure", () => {
		const result = scanDiffRiskSurface(["src/auth/session.ts", "db/migrations/001.sql", "prisma/schema.prisma", "src/payments/stripe.ts", "bun.lock", "src/ipc/channel.ts"], patch(`+const apiKey = process.env.API_KEY;\n+ALTER TABLE users ADD role TEXT;`));
		for (const flag of ["auth", "secrets", "db-schema", "data-migration", "payment", "lockfile-change", "ipc"] as const) expect(result.riskFlags).toContain(flag);
		expect(result.addedLines).toBe(2);
		expect(result.deepSecurityRecommended).toBe(true);
		expect(isIrreversibleRiskFlag("data-migration")).toBe(true);
		expect(isIrreversibleRiskFlag("hot-path")).toBe(false);
	});
	test("recognizes remaining security and performance axes from added code", () => {
		const result = scanDiffRiskSurface([], patch("+crypto.createCipheriv();\n+request.body; fetch(url);\n+chmod(file, 0o777);\n+ipcRenderer.send('x');\n+// hot-path\n+Buffer.allocUnsafe(size);"));
		for (const flag of ["crypto", "untrusted-input", "network-protocol", "permissions", "ipc", "hot-path", "memory-sensitive"] as const) expect(result.riskFlags).toContain(flag);
	});
	test("ignores removed sensitive lines and benign README/UI edits", () => {
		expect(scanDiffRiskSurface(["README.md", "src/ui/Button.tsx"], patch("-const token = secret;\n+<button className='blue'>Continue</button>")))
			.toEqual({ riskFlags: [], reasons: [], deepSecurityRecommended: false, addedLines: 1 });
		expect(scanDiffRiskSurface([], "")).toEqual({ riskFlags: [], reasons: [], deepSecurityRecommended: false, addedLines: 0 });
	});
	test("uses strict file-count and added-line deep review thresholds", () => {
		expect(scanDiffRiskSurface(Array(8).fill("README.md"), "").deepSecurityRecommended).toBe(false);
		expect(scanDiffRiskSurface(Array(9).fill("README.md"), "").deepSecurityRecommended).toBe(true);
		expect(scanDiffRiskSurface([], patch("+text\n".repeat(300))).deepSecurityRecommended).toBe(false);
		expect(scanDiffRiskSurface([], patch("+text\n".repeat(301))).deepSecurityRecommended).toBe(true);
	});
});
describe("irreversible risk text", () => {
	test("flags irreversible surfaces named in prose and ignores ordinary adjustments", () => {
		expect(scanIrreversibleRiskText("Migrate DB schema for payments")).toEqual(["data-migration", "db-schema", "payment"]);
		expect(scanIrreversibleRiskText("Refine error messages")).toEqual([]);
	});
});

describe("builtin secret and dangerous-sink scan", () => {
	test("blocks secret signatures without including secret material, even in test files", () => {
		const result = scanPatchBuiltin(patch(`+const aws = '${awsKey}';\n+const pat = '${githubKey}';\n+-----BEGIN RSA PRIVATE KEY-----`, "src/service.test.ts"));
		expect(result.hardBlockFindings).toHaveLength(3);
		expect(result.hardBlockFindings.join("\n")).toContain("src/service.test.ts:1");
		expect(JSON.stringify(result)).not.toContain(awsKey);
		expect(JSON.stringify(result)).not.toContain(githubKey);
	});
	test("detects alternate PAT, Slack, and OpenAI/Anthropic key forms", () => {
		const tokens = ["github_pat_" + "1a".repeat(16), "gho_" + "2b".repeat(16), "xoxb-123456789-abcdef", "sk-proj-" + "3c".repeat(16), "sk-ant-" + "4d".repeat(16)];
		const result = scanPatchBuiltin(patch(tokens.map(token => `+const value = '${token}';`).join("\n")));
		expect(result.hardBlockFindings).toHaveLength(5);
		for (const token of tokens) expect(JSON.stringify(result)).not.toContain(token);
	});
	test("excludes removed secrets, placeholder values, and explicit mock fixtures", () => {
		expect(scanPatchBuiltin(patch(`-${awsKey}\n+const region = 'AKIAEXAMPLEEXAMPLEE';\n+const pat = 'ghp_EXAMPLEEXAMPLEEXAMPLEEXAMPLE';\n+const mockToken = 'ghp_${"x".repeat(24)}';`)).hardBlockFindings).toEqual([]);
	});
	test("blocks real secrets even when the same line mentions a placeholder word, mock variable name, starts with ++ inside a hunk, or embeds a placeholder substring", () => {
		const embeddedFake = "ghp_fake" + "9z8y7x6w5v4u3t2s1r0q";
		const hunkWithPlusPlus = `+++ b/src/service.ts\n@@ -1,0 +1,5 @@\n+${awsKey} // dummy\n+const token = '${githubKey}'; // example only\n+${githubKey} // REDACTED\n+const mock_token = '${githubKey}';\n+++${embeddedFake}`;
		const result = scanPatchBuiltin(hunkWithPlusPlus);
		expect(result.hardBlockFindings).toHaveLength(5);
		expect(JSON.stringify(result)).not.toContain(awsKey);
		expect(JSON.stringify(result)).not.toContain(githubKey);
		expect(JSON.stringify(result)).not.toContain(embeddedFake);
	});
	test("reports reachable dangerous constructs as advisory without copying source", () => {
		const result = scanPatchBuiltin(patch("+eval(input);\n+new Function(input);\n+child_process.exec(`run ${input}`);\n+<div dangerouslySetInnerHTML={html} />\n+{rejectUnauthorized: false}\n+server.listen(80, '0.0.0.0');\n+db.query(`SELECT * FROM users WHERE id=${id}`);"));
		expect(result.hardBlockFindings).toEqual([]);
		expect(result.advisoryFindings).toHaveLength(7);
		expect(result.advisoryFindings.join("\n")).toContain("src/service.ts:7");
		expect(scanPatchBuiltin(patch("+eval(input);", "src/service.spec.ts")).advisoryFindings).toEqual([]);
	});
	test("tracks new-side line numbers across context, removals, and hunks", () => {
		const result = scanPatchBuiltin(`+++ b/src/file.ts\n@@ -5,2 +10,3 @@\n context\n-deleted\n+eval(input);\n@@ -20 +40 @@\n+${awsKey}`);
		expect(result.advisoryFindings[0]).toContain("src/file.ts:11");
		expect(result.hardBlockFindings[0]).toContain("src/file.ts:40");
	});
});

describe("deterministic external scanner adapters", () => {
	test("reports missing tools without skipping builtin checks", async () => {
		const report = await runDeterministicSecurityScans({ ...scanInput, patch: patch(`+${awsKey}`), which: () => null });
		expect(report.scanners.map(scanner => [scanner.name, scanner.status])).toEqual([["builtin", "findings"], ["gitleaks", "unavailable"], ["semgrep", "unavailable"], ["osv-scanner", "skipped"]]);
		expect(report.hardBlockFindings).toHaveLength(1);
	});
	test("explicit skip bypasses external tools but preserves builtin", async () => {
		const report = await runDeterministicSecurityScans({ ...scanInput, skipExternalScanners: true, which: () => { throw new Error("must not probe"); } });
		expect(report.scanners[0]?.status).toBe("clean");
		expect(report.scanners.slice(1).every(scanner => scanner.status === "skipped")).toBe(true);
	});
	test("parses gitleaks metadata and redacts secrets echoed in metadata", async () => {
		const report = await runDeterministicSecurityScans({ ...scanInput, which: bin => bin === "gitleaks" ? "/bin/gitleaks" : null,
			exec: async (cmd, opts) => {
				expect(cmd).toEqual(["gitleaks", "stdin", "--no-banner", "--report-format", "json", "--report-path", "-"]);
				expect(opts.stdin).toBe("");
				expect(opts.timeoutMs).toBe(30_000);
				return { exitCode: 1, stderr: "", stdout: JSON.stringify([{ RuleID: "aws-access-token", File: "src/config.ts", StartLine: 12, Description: `AWS ${awsKey}`, Secret: awsKey, Match: `key=${awsKey}` }]) };
			} });
		expect(report.hardBlockFindings.join("\n")).toContain("src/config.ts:12");
		expect(report.hardBlockFindings.join("\n")).toContain("aws-access-token");
		expect(JSON.stringify(report)).not.toContain(awsKey);
	});
	test("redacts arbitrary secrets declared by an external rule, not just builtin signatures", async () => {
		const secret = "vendor-key-" + "7a9b2c4d".repeat(3);
		const report = await runDeterministicSecurityScans({ ...scanInput, which: bin => bin === "gitleaks" ? "/bin/gitleaks" : null,
			exec: async () => ({ exitCode: 1, stderr: "", stdout: JSON.stringify([{ RuleID: "vendor-key", File: "settings.ts", StartLine: 2, Description: `Credential ${secret}`, Secret: secret }]) }) });
		expect(report.hardBlockFindings).toHaveLength(1);
		expect(report.hardBlockFindings[0]).toContain("[REDACTED]");
		expect(JSON.stringify(report)).not.toContain(secret);
	});
	test("environment skip keeps builtin findings while bypassing probes", async () => {
		const previous = process.env.OMP_FEAT_FLOW_SKIP_EXTERNAL_SCANNERS;
		process.env.OMP_FEAT_FLOW_SKIP_EXTERNAL_SCANNERS = "1";
		try {
			const report = await runDeterministicSecurityScans({ ...scanInput, patch: patch(`+${awsKey}`), which: () => { throw new Error("must not probe"); } });
			expect(report.hardBlockFindings).toHaveLength(1);
			expect(report.scanners.slice(1).every(scanner => scanner.status === "skipped")).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.OMP_FEAT_FLOW_SKIP_EXTERNAL_SCANNERS;
			else process.env.OMP_FEAT_FLOW_SKIP_EXTERNAL_SCANNERS = previous;
		}
	});
	test("enabled OSV with lockfile changes reports unavailable when missing", async () => {
		const report = await runDeterministicSecurityScans({ ...scanInput, enableOsv: true, changedFiles: ["bun.lock"], which: () => null });
		expect(report.scanners.find(scanner => scanner.name === "osv-scanner")?.status).toBe("unavailable");
	});
	test("parses semgrep severity, rule, path, and line", async () => {
		const report = await runDeterministicSecurityScans({ ...scanInput, which: bin => bin === "semgrep" ? "/bin/semgrep" : null,
			exec: async (cmd, opts) => {
				expect(cmd).toEqual(["semgrep", "scan", "--config", "auto", "--baseline-commit", "base-sha", "--json", "--quiet"]);
				expect(opts.env?.SEMGREP_ENABLE_VERSION_CHECK).toBe("0");
				return { exitCode: 0, stderr: "", stdout: JSON.stringify({ results: [{ check_id: "js.command-injection", path: "src/run.ts", start: { line: 7 }, extra: { severity: "ERROR", message: "Untrusted command" } }], errors: [] }) };
			} });
		expect(report.allFindings).toContain("[ERROR/js.command-injection] src/run.ts:7: Untrusted command");
		expect(report.hardBlockFindings).toEqual([]);
	});
	test("gitleaks clean and empty semgrep/OSV reports remain clean", async () => {
		const report = await runDeterministicSecurityScans({ ...scanInput, enableOsv: true, changedFiles: ["yarn.lock"], which: () => "/bin/tool",
			exec: async cmd => ({ exitCode: 0, stderr: "", stdout: cmd[0] === "gitleaks" ? "" : JSON.stringify({ results: [], errors: [] }) }) });
		expect(report.scanners.every(scanner => scanner.status === "clean")).toBe(true);
		expect(report.allFindings).toEqual([]);
		expect(report.hardBlockFindings).toEqual([]);
	});
	test("partial semgrep errors are coverage gaps, not a clean scan", async () => {
		const report = await runDeterministicSecurityScans({ ...scanInput, which: bin => bin === "semgrep" ? "/bin/semgrep" : null,
			exec: async () => ({ exitCode: 0, stderr: "", stdout: JSON.stringify({ results: [], errors: [{ message: "rule unavailable" }] }) }) });
		expect(report.scanners.find(scanner => scanner.name === "semgrep")?.status).toBe("error");
		expect(report.hardBlockFindings).toEqual([]);
	});
	test("degrades malformed and failed scanners without exposing output", async () => {
		const report = await runDeterministicSecurityScans({ ...scanInput, which: () => "/bin/tool", exec: async cmd => ({ exitCode: cmd[0] === "gitleaks" ? 1 : 2, stdout: awsKey, stderr: githubKey }) });
		expect(report.scanners.find(scanner => scanner.name === "gitleaks")?.status).toBe("error");
		expect(report.scanners.find(scanner => scanner.name === "semgrep")?.status).toBe("error");
		expect(JSON.stringify(report)).not.toContain(awsKey);
		expect(JSON.stringify(report)).not.toContain(githubKey);
	});
	test("gracefully reports execution and probe failures", async () => {
		for (const failProbe of [false, true]) {
			const report = await runDeterministicSecurityScans({ ...scanInput,
				which: () => { if (failProbe) throw new Error(awsKey); return "/bin/tool"; },
				exec: async () => { throw new Error(awsKey); } });
			expect(report.scanners.find(scanner => scanner.name === "gitleaks")?.status).toBe("error");
			expect(JSON.stringify(report)).not.toContain(awsKey);
		}
	});
	test("OSV requires both opt-in and lockfile changes, and surfaces vulnerability IDs", async () => {
		for (const [enableOsv, changedFiles, detail] of [
			[false, ["bun.lock"], "opt-in required (queries api.osv.dev)"],
			[true, ["src/app.ts"], "no lockfile changes"],
		] as const) {
			const report = await runDeterministicSecurityScans({ ...scanInput, enableOsv, changedFiles, which: () => null });
			expect(report.scanners.find(scanner => scanner.name === "osv-scanner")).toMatchObject({ status: "skipped", detail });
		}
		const report = await runDeterministicSecurityScans({ ...scanInput, enableOsv: true, changedFiles: ["packages/app/package-lock.json"], which: bin => bin === "osv-scanner" ? "/bin/osv-scanner" : null,
			exec: async (cmd, opts) => {
				expect(cmd).toEqual(["osv-scanner", "scan", "source", "--format", "json", "."]);
				expect(opts.timeoutMs).toBe(45_000);
				return { exitCode: 1, stderr: "", stdout: JSON.stringify({ results: [{ source: { path: "package-lock.json" }, packages: [{ package: { name: "vulnerable-package", version: "1.0.0" }, vulnerabilities: [{ id: "GHSA-1234-5678-9012", summary: "Unsafe parser" }] }] }] }) };
			} });
		expect(report.allFindings.join("\n")).toContain("GHSA-1234-5678-9012");
		expect(report.scanners.find(scanner => scanner.name === "osv-scanner")?.status).toBe("findings");
	});
});

describe("security review prompt", () => {
	const input = { includePerformance: false, triggers: ["auth"], patchPath: "/sealed/change.patch", changedFilesText: "src/auth.ts", specContext: "Login must reject revoked sessions", scanReport: cleanReport };
	test("bounds the scanner excerpt even with a huge report", () => {
		expect(formatSecurityScanForPrompt({ ...cleanReport, allFindings: Array(100).fill("Finding ".repeat(100)), summary: "Summary ".repeat(1000) }).length).toBeLessThanOrEqual(4000);
	});
	test("includes exploitability and untrusted-data rules and the sealed evidence", () => {
		const prompt = buildSecurityCompliancePrompt({ ...input, depth: "quick" });
		for (const text of ["OWASP ASVS 5.0", "untrusted", "Exploitability", "file:line", "/sealed/change.patch", "builtin: clean", "Login must reject revoked sessions", "ACCEPT|REJECT"]) expect(prompt).toContain(text);
		expect(prompt).toContain("changed-lines");
		expect(prompt).not.toContain("Performance");
	});
	test("deep review traces callers, boundaries, failures and cross-file transitions", () => {
		const prompt = buildSecurityCompliancePrompt({ ...input, depth: "deep", includePerformance: true });
		for (const text of ["callers", "trust boundaries", "failure paths", "cross-file state transitions", "Performance"]) expect(prompt).toContain(text);
	});
});
