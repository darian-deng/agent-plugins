import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { readProject, saveProject, type UserConfigV1 } from "../../src/config";
import { createFlow, type FlowController, type NativeHost } from "../../src/flow";
import { discoverRuns, inspectRepository } from "../../src/git";
import featFlow from "../../src/index";
import { ensureProjectOnboarding } from "../../src/onboarding";
import {
	formatNoWritableGithubAccountError,
	orderPreferredGithubAccounts,
	probeWritableGithubAccounts,
} from "../../src/github-auth";
import { openRun, readRunState, RunKernel } from "../../src/run";
import { buildRecoveryBrief, buildStageWidget } from "../../src/steering";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";

const execute = promisify(execFile);

const tempDirs: string[] = [];
const fixtures: GitFixture[] = [];
const flows: FlowController[] = [];
const kernels: RunKernel[] = [];
const stoppers: Array<() => void> = [];

afterEach(async () => {
	for (const flow of flows.splice(0)) await flow.dispose();
	for (const kernel of kernels.splice(0)) await kernel.dispose();
	for (const stop of stoppers.splice(0)) stop();
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function withEnv<T>(patch: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
	const previous: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(patch)) {
		previous[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

interface FakeGhScenario {
	hosts: Record<string, Array<{ login: string; active: boolean; state?: string }>>;
	tokens: Record<string, string>; // `${host}:${login}` -> token
	usersByToken: Record<string, { login: string; status?: number }>;
	reposByToken: Record<string, Record<string, { status: number; permissions?: { pull?: boolean; push?: boolean } }>>;
}

async function createFakeGhEnv(scenario: FakeGhScenario): Promise<{
	binDir: string;
	prsPath: string;
	sshScriptHostMap: Map<string, string>;
}> {
	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-idflow-gh-"));
	tempDirs.push(binDir);
	const scenarioPath = join(binDir, "scenario.json");
	const prsPath = join(binDir, "prs.json");
	await writeFile(scenarioPath, JSON.stringify(scenario), "utf8");
	await writeFile(prsPath, "[]", "utf8");

	const ghScript = `#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const scenario = JSON.parse(readFileSync(${JSON.stringify(scenarioPath)}, "utf8"));
const prsPath = ${JSON.stringify(prsPath)};
const prsLock = prsPath + ".lock";
function withPrsLock(fn) {
  while (true) {
    try { mkdirSync(prsLock); break; } catch { Bun.sleepSync(5); }
  }
  try { return fn(); } finally { rmSync(prsLock, { recursive: true, force: true }); }
}
const args = process.argv.slice(2);

function flagVal(name, shortName) {
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === name || (shortName && args[i] === shortName)) && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
  }
  return undefined;
}

if (args[0] === "auth" && args[1] === "status") {
  const host = flagVal("--hostname", "-h");
  const hosts = {};
  if (host) {
    if (scenario.hosts[host]) hosts[host] = scenario.hosts[host];
  } else {
    Object.assign(hosts, scenario.hosts);
  }
  process.stdout.write(JSON.stringify({ hosts }) + "\\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "token") {
  const host = flagVal("--hostname", "-h") ?? "github.com";
  const user = flagVal("--user", "-u") ?? "";
  const token = scenario.tokens[host + ":" + user];
  if (!token) {
    process.stderr.write("no token for " + user + " on " + host + "\\n");
    process.exit(1);
  }
  process.stdout.write(token + "\\n");
  process.exit(0);
}

const activeHost = flagVal("--hostname", "-h") ?? process.env.GH_HOST ?? "github.com";
const token = activeHost === "github.com" || activeHost.endsWith(".ghe.com")
  ? (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "")
  : (process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN || "");

if (args[0] === "api") {
  const endpoint = args.find((a) => a.startsWith("/")) ?? "";
  const userInfo = scenario.usersByToken[token];
  if (!userInfo || (userInfo.status && userInfo.status !== 200)) {
    process.stderr.write("HTTP " + (userInfo?.status ?? 401) + ": Bad credentials\\n");
    process.exit(1);
  }
  if (endpoint === "/user") {
    process.stdout.write(JSON.stringify({ login: userInfo.login }) + "\\n");
    process.exit(0);
  }
  if (endpoint.startsWith("/repos/")) {
    const repoName = endpoint.slice("/repos/".length);
    const entry = scenario.reposByToken[token]?.[repoName];
    if (!entry || entry.status !== 200) {
      process.stderr.write("HTTP " + (entry?.status ?? 404) + ": Not Found\\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ full_name: repoName, permissions: entry.permissions ?? { pull: true, push: false } }) + "\\n");
    process.exit(0);
  }
}

if (args[0] === "pr" && args[1] === "list") {
  const userInfo = scenario.usersByToken[token];
  if (!userInfo) { process.stderr.write("401 unauthorized\\n"); process.exit(1); }
  const repo = flagVal("--repo", "-R") ?? "";
  const head = flagVal("--head") ?? "";
  const cleanRepo = repo.includes("/") && repo.split("/").length === 3 ? repo.split("/").slice(1).join("/") : repo;
  const entry = scenario.reposByToken[token]?.[cleanRepo];
  if (!entry || entry.status !== 200) { process.stderr.write("403 forbidden\\n"); process.exit(1); }
  const matching = withPrsLock(() => JSON.parse(readFileSync(prsPath, "utf8")).filter(p => p.repo === cleanRepo && (!head || p.head === head)));
  process.stdout.write(JSON.stringify(matching) + "\\n");
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "create") {
  const userInfo = scenario.usersByToken[token];
  if (!userInfo) { process.stderr.write("401 unauthorized\\n"); process.exit(1); }
  const repo = flagVal("--repo", "-R") ?? "";
  const cleanRepo = repo.includes("/") && repo.split("/").length === 3 ? repo.split("/").slice(1).join("/") : repo;
  const entry = scenario.reposByToken[token]?.[cleanRepo];
  if (!entry || entry.status !== 200 || !entry.permissions?.push) {
    process.stderr.write("403 push permission required (" + token + ")\\n");
    process.exit(1);
  }
  const head = flagVal("--head") ?? "";
  const base = flagVal("--base") ?? "";
  const body = flagVal("--body") ?? "";
  const oid = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const pr = withPrsLock(() => {
    const prs = JSON.parse(readFileSync(prsPath, "utf8"));
    const created = {
      number: prs.length + 1,
      url: \`https://\${activeHost}/\${cleanRepo}/pull/\${prs.length + 1}\`,
      headRefOid: oid,
      body,
      baseRefName: base,
      state: "OPEN",
      isCrossRepository: false,
      head,
      repo: cleanRepo,
      createdBy: userInfo.login,
    };
    prs.push(created);
    writeFileSync(prsPath, JSON.stringify(prs, null, 2));
    return created;
  });
  process.stdout.write(pr.url + "\\n");
  process.exit(0);
}

process.stderr.write("unexpected gh call: " + JSON.stringify(args) + "\\n");
process.exit(1);
`;
	const ghPath = join(binDir, "gh");
	await writeFile(ghPath, ghScript, "utf8");
	await chmod(ghPath, 0o755);

	const sshScriptHostMap = new Map<string, string>();
	const sshMapPath = join(binDir, "ssh-map.json");
	await writeFile(sshMapPath, "{}", "utf8");
	const sshScript = `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const map = JSON.parse(readFileSync(${JSON.stringify(sshMapPath)}, "utf8"));
const args = process.argv.slice(2);
const target = args[args.length - 1] ?? "";
if (map[target]) {
  process.stdout.write("host " + target + "\\nuser git\\nhostname " + map[target] + "\\nport 22\\n");
  process.exit(0);
}
process.exit(1);
`;
	const sshPath = join(binDir, "ssh");
	await writeFile(sshPath, sshScript, "utf8");
	await chmod(sshPath, 0o755);

	return { binDir, prsPath, sshScriptHostMap };
}

async function createEphemeralCaAndServerCert(rootDir: string): Promise<{ caCertPath: string; certPem: string; keyPem: string }> {
	const caKey = join(rootDir, "ca.key");
	const caCert = join(rootDir, "ca.crt");
	const leafKey = join(rootDir, "leaf.key");
	const leafCsr = join(rootDir, "leaf.csr");
	const leafCert = join(rootDir, "leaf.crt");
	const extFile = join(rootDir, "leaf.ext");

	await execute("openssl", [
		"req", "-x509", "-newkey", "rsa:2048", "-nodes",
		"-keyout", caKey, "-out", caCert, "-days", "2",
		"-subj", "/CN=OmpFeatFlowIdFlowTestCA",
	]);
	await execute("openssl", [
		"req", "-newkey", "rsa:2048", "-nodes",
		"-keyout", leafKey, "-out", leafCsr,
		"-subj", "/CN=127.0.0.1",
	]);
	await writeFile(extFile, "subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n", "utf8");
	await execute("openssl", [
		"x509", "-req", "-in", leafCsr, "-CA", caCert, "-CAkey", caKey,
		"-CAcreateserial", "-out", leafCert, "-days", "2", "-extfile", extFile,
	]);

	return {
		caCertPath: caCert,
		certPem: await readFile(leafCert, "utf8"),
		keyPem: await readFile(leafKey, "utf8"),
	};
}

function parseCgiResponse(raw: Buffer): { status: number; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> } {
	let splitIdx = raw.indexOf("\r\n\r\n");
	let sepLen = 4;
	if (splitIdx === -1) {
		splitIdx = raw.indexOf("\n\n");
		sepLen = 2;
	}
	const headerText = splitIdx >= 0 ? raw.subarray(0, splitIdx).toString("utf8") : "";
	const rawBody = splitIdx >= 0 ? raw.subarray(splitIdx + sepLen) : raw;
	const body = new Uint8Array(new ArrayBuffer(rawBody.byteLength));
	body.set(rawBody);
	let status = 200;
	const headers: Record<string, string> = {};
	for (const line of headerText.split(/\r?\n/)) {
		const colon = line.indexOf(":");
		if (colon === -1) continue;
		const key = line.slice(0, colon).trim();
		const val = line.slice(colon + 1).trim();
		if (key.toLowerCase() === "status") {
			const code = Number(val.split(/\s+/)[0]);
			if (Number.isFinite(code) && code >= 100) status = code;
		} else {
			headers[key] = val;
		}
	}
	return { status, headers, body };
}

async function startMultiRepoHttpsServer(repos: Record<string, { bareDir: string; expectedUser: string; expectedToken: string }>) {
	const root = await mkdtemp(join(tmpdir(), "omp-ff-idflow-https-"));
	tempDirs.push(root);
	const certs = await createEphemeralCaAndServerCert(root);
	const execPathOut = (await execute("git", ["--exec-path"])).stdout.trim();
	const httpBackend = join(execPathOut, "git-http-backend");
	const requests: Array<{ method: string; pathname: string; authorization: string | null }> = [];

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		tls: { cert: certs.certPem, key: certs.keyPem },
		async fetch(req) {
			const url = new URL(req.url);
			const authHeader = req.headers.get("authorization");
			requests.push({ method: req.method, pathname: url.pathname, authorization: authHeader });

			const matched = Object.entries(repos).find(([prefix]) =>
				url.pathname === prefix || url.pathname.startsWith(`${prefix}/`),
			);
			if (!matched) return new Response("Not Found", { status: 404 });
			const [, cfg] = matched;
			const expectedBasic = `Basic ${Buffer.from(`${cfg.expectedUser}:${cfg.expectedToken}`, "utf8").toString("base64")}`;
			if (!authHeader) {
				return new Response("Auth required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Git"' } });
			}
			if (authHeader !== expectedBasic) {
				return new Response("Forbidden", { status: 403 });
			}
			const reqBody = req.body ? Buffer.from(await req.arrayBuffer()) : Buffer.alloc(0);
			const child = Bun.spawn([httpBackend], {
				stdin: reqBody,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					REQUEST_METHOD: req.method,
					GIT_PROJECT_ROOT: cfg.bareDir.replace(/\/[^/]+\/[^/]+$/, ""),
					GIT_HTTP_EXPORT_ALL: "1",
					PATH_INFO: url.pathname,
					QUERY_STRING: url.search.slice(1),
					CONTENT_TYPE: req.headers.get("content-type") ?? "",
					CONTENT_LENGTH: String(reqBody.byteLength),
					REMOTE_USER: cfg.expectedUser,
				},
			});
			const [outBuf, , code] = await Promise.all([
				new Response(child.stdout).arrayBuffer(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			if (code !== 0) return new Response("git-http-backend failed", { status: 500 });
			const parsed = parseCgiResponse(Buffer.from(outBuf));
			return new Response(parsed.body, { status: parsed.status, headers: parsed.headers });
		},
	});
	stoppers.push(() => server.stop(true));
	return {
		hostPort: `127.0.0.1:${server.port}`,
		caCertPath: certs.caCertPath,
		requests,
	};
}

async function initBareAndCheckout(rootDir: string, owner: string, repoName: string): Promise<{ bareDir: string; seedDir: string; sourceDir: string }> {
	const bareDir = join(rootDir, owner, `${repoName}.git`);
	const seedDir = join(rootDir, `seed-${owner}-${repoName}`);
	const sourceDir = join(rootDir, `source-${owner}-${repoName}`);
	await mkdir(join(rootDir, owner), { recursive: true });
	await git(rootDir, ["init", "--bare", "--initial-branch=main", bareDir]);
	await git(rootDir, ["init", "--initial-branch=main", seedDir]);
	await writeFile(join(seedDir, "README.md"), `${owner}/${repoName}\n`);
	await git(seedDir, ["add", "README.md"]);
	await git(seedDir, ["-c", "user.name=Seed", "-c", "user.email=seed@example.invalid", "commit", "-m", "init"]);
	await git(seedDir, ["remote", "add", "origin", bareDir]);
	await git(seedDir, ["push", "origin", "main"]);
	await git(rootDir, ["clone", bareDir, sourceDir]);
	return { bareDir, seedDir, sourceDir };
}

function makeHost(cwd: string, overrides: Partial<NativeHost> = {}): NativeHost {
	return {
		cwd: () => cwd,
		sessionId: () => "sess-1",
		processInstanceId: "proc-1",
		buildId: "id-flow-test",
		notify: () => {},
		modelStatus: async () => ({ ready: true, reason: "ready", provider: "p", model: "m", guidance: null }),
		confirm: async () => true,
		workspace: { kind: "none" },
		installedRelease: async () => null,
		activeTools: () => [],
		helperSdk: () => ({
			SessionManager: { inMemory: () => ({}) },
			createAgentSession: async () => {
				let lastPrompt = "";
				return {
					session: {
						model: { provider: "llm-proxy-v2", id: "glm-5.4" },
						prompt: async (text: string) => { lastPrompt = text; return true; },
						waitForIdle: async () => {},
						getLastAssistantText: () => lastPrompt.includes("Architecture Maintenance Check")
							? JSON.stringify({ needsUpdate: false, targets: [], reason: "Clean." })
							: JSON.stringify({ verdict: "ACCEPT", findings: [], summary: "ok" }),
						dispose: async () => {},
					},
				};
			},
		}) as never,
		modelRegistry: () => undefined,
		model: () => ({ provider: "openai-codex", id: "gpt-6.1-sol" }) as never,
		resolveRoleModel: () => ({ model: { provider: "llm-proxy-v2", id: "glm-5.4" } as never, effort: "high" }),
		availableRoleModels: () => [{ provider: "openai-codex", id: "gpt-6.1-sol" } as never, { provider: "llm-proxy-v2", id: "glm-5.4" } as never],
		...overrides,
	};
}

const completedUserConfig: UserConfigV1 = {
	schemaVersion: 1,
	onboarding: { status: "completed", completedSteps: ["welcome", "models", "linear", "github"] },
	roles: {
		author: null,
		scout: { model: "p/fast", effort: "medium" },
		coldReader: { model: "p/fast", effort: "medium" },
		reviewer: { model: "p/strong", effort: "high" },
	},
	integrations: {
		linear: { enabled: false, credentialSource: "none" },
		githubCliChecked: true,
	},
};

test("policyDigest excludes ONLY github.account and legacy account-only repair preserves SSH host alias & custom fields without invalidating existing approvals", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-ff-compat-"));
	tempDirs.push(root);
	const { sourceDir } = await initBareAndCheckout(root, "acme", "legacy-repo");
	const loc = await inspectRepository(sourceDir);

	// Legacy project config with SSH alias host, custom startRef, custom worktreeRoot, custom knowledge, custom context, and NO github.account.
	const savedLegacy = await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: {
			prBase: "main",
			remote: "origin",
			startRef: "origin/main",
			worktreeRoot: "../custom-wts",
		},
		github: {
			host: "github-alias",
			repository: "acme/legacy-repo",
		},
		linear: null,
		knowledge: { entryPaths: ["docs/custom-adr", "GLOSSARY.md"] },
		context: { stageClearPct: 20, wrapUpPct: 50 },
	}, 0);

	// Create an existing approved run under this legacy config.
	const runWt = join(root, "custom-wts", "legacy-run");
	await git(sourceDir, ["worktree", "add", "-b", "feat/legacy-run", runWt, "main"]);
	const runLoc = await inspectRepository(runWt);
	const startSha = (await git(runWt, ["rev-parse", "HEAD"])).trim();
	const repoObj = {
		runId: "legacy-run",
		repo: runLoc.repo,
		repoIdentity: runLoc.repoIdentity,
		commonDir: runLoc.commonDir,
		worktree: runLoc.repo,
		worktreeGitDir: runLoc.worktreeGitDir,
		branch: "feat/legacy-run",
		remote: "origin",
		prBase: "main",
		privateStartRef: "refs/omp-feat-flow/start/legacy-run",
		startSha,
		currentIntegrationSha: startSha,
	};
	const binding = { processInstanceId: "p-leg", sessionId: "s-leg", contextEpoch: 0 };
	const kernel = await RunKernel.create({ repo: repoObj, runId: "legacy-run", buildId: "b1", mode: "owner", binding });
	kernels.push(kernel);
	await kernel.apply({ kind: "propose", content: "Legacy work", scope: "README.md" }, binding);
	const cand = kernel.inspect().candidate!;
	await kernel.apply({
		kind: "approve", source: "native-ui", approved: true, runId: "legacy-run",
		digest: cand.digest, candidateRevision: cand.revision, ownerEpoch: kernel.inspect().ownerEpoch,
	}, binding);
	expect(kernel.inspect().githubIdentity).toBeNull();
	expect(kernel.admit({ toolCallId: "w-before", effect: "write" }, binding).allow).toBe(true);

	// Point origin to HTTPS & simulate SSH alias resolving to same host so legacy account-only repair triggers.
	const server = await startMultiRepoHttpsServer({
		"/acme/legacy-repo.git": { bareDir: join(root, "acme", "legacy-repo.git"), expectedUser: "alice", expectedToken: "tok_alice" },
	});
	const ghEnv = await createFakeGhEnv({
		hosts: {
			[server.hostPort]: [{ login: "alice", active: true, state: "success" }],
			"github.com": [{ login: "alice", active: true, state: "success" }],
		},
		tokens: { [`${server.hostPort}:alice`]: "tok_alice", "github.com:alice": "tok_alice" },
		usersByToken: { tok_alice: { login: "alice" } },
		reposByToken: {
			tok_alice: { "acme/legacy-repo": { status: 200, permissions: { pull: true, push: true } } },
		},
	});
	// Update project.json host to server.hostPort and configure SSH alias via ssh-map to verify alias preservation!
	await writeFile(join(ghEnv.binDir, "ssh-map.json"), JSON.stringify({ "github-alias": "github.com" }), "utf8");
	await git(sourceDir, ["remote", "set-url", "origin", "https://github.com/acme/legacy-repo.git"]);

	await withEnv({ PATH: `${ghEnv.binDir}:${process.env.PATH ?? ""}`, OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1" }, async () => {
		let repairSelectCalls = 0;
		let repairConfirmCalls = 0;
		const repaired = await ensureProjectOnboarding({
			cwd: sourceDir,
			commonDir: loc.commonDir,
			userConfig: completedUserConfig,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => { repairConfirmCalls += 1; return true; },
				select: async () => { repairSelectCalls += 1; return undefined; },
				input: async () => undefined,
			},
		});
		expect(repairSelectCalls).toBe(0);
		expect(repairConfirmCalls).toBe(0);
		// Exact same policyDigest, exact raw SSH alias & custom fields preserved!
		expect(repaired.policyDigest).toBe(savedLegacy.policyDigest);
		expect(repaired.config.github).toEqual({
			host: "github-alias",
			account: "alice",
			repository: "acme/legacy-repo",
		});
		expect(repaired.config.git).toEqual(savedLegacy.config.git);
		expect(repaired.config.knowledge).toEqual({ entryPaths: ["docs/custom-adr", "GLOSSARY.md"] });
		expect(repaired.config.context).toEqual({ stageClearPct: 20, wrapUpPct: 50 });

		// Existing run still retains its approval & writable state!
		expect(kernel.inspect().approvedScope?.digest).toBe(cand.digest);
		expect(kernel.admit({ toolCallId: "w-after", effect: "write" }, binding).allow).toBe(true);
	});
});

test("dual accounts & parallel repos stay isolated under changing ambient GH_TOKEN/GITHUB_TOKEN, and project reconfigure affects only new runs", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-ff-dual-"));
	tempDirs.push(root);
	const corpRepo = await initBareAndCheckout(root, "corp", "service");
	const personalRepo = await initBareAndCheckout(root, "personal", "plugin");

	const WORK_TOKEN = "gho_SECRET_WORK_ACCOUNT_999";
	const PERSONAL_TOKEN = "gho_SECRET_PERSONAL_ACCOUNT_888";

	const server = await startMultiRepoHttpsServer({
		"/corp/service.git": { bareDir: corpRepo.bareDir, expectedUser: "work-acct", expectedToken: WORK_TOKEN },
		"/personal/plugin.git": { bareDir: personalRepo.bareDir, expectedUser: "personal-acct", expectedToken: PERSONAL_TOKEN },
	});
	const ghEnv = await createFakeGhEnv({
		hosts: {
			[server.hostPort]: [
				{ login: "work-acct", active: true, state: "success" },
				{ login: "personal-acct", active: false, state: "success" },
			],
		},
		tokens: {
			[`${server.hostPort}:work-acct`]: WORK_TOKEN,
			[`${server.hostPort}:personal-acct`]: PERSONAL_TOKEN,
		},
		usersByToken: {
			[WORK_TOKEN]: { login: "work-acct" },
			[PERSONAL_TOKEN]: { login: "personal-acct" },
		},
		reposByToken: {
			[WORK_TOKEN]: {
				"corp/service": { status: 200, permissions: { pull: true, push: true } },
				// work-acct can read personal public repo, CANNOT push!
				"personal/plugin": { status: 200, permissions: { pull: true, push: false } },
			},
			[PERSONAL_TOKEN]: {
				"personal/plugin": { status: 200, permissions: { pull: true, push: true } },
			},
		},
	});

	await git(corpRepo.sourceDir, ["remote", "set-url", "origin", `https://${server.hostPort}/corp/service.git`]);
	await git(personalRepo.sourceDir, ["remote", "set-url", "origin", `https://${server.hostPort}/personal/plugin.git`]);
	await git(corpRepo.sourceDir, ["config", "credential.helper", "!echo WRONG_AMBIENT_HELPER"]);
	await git(personalRepo.sourceDir, ["config", "credential.helper", "!echo WRONG_AMBIENT_HELPER"]);

	const corpLoc = await inspectRepository(corpRepo.sourceDir);
	const persLoc = await inspectRepository(personalRepo.sourceDir);

	await withEnv({
		PATH: `${ghEnv.binDir}:${process.env.PATH ?? ""}`,
		GIT_SSL_CAINFO: server.caCertPath,
		// Deliberately hostile ambient tokens pointing at the opposite accounts!
		GH_TOKEN: WORK_TOKEN,
		GITHUB_TOKEN: WORK_TOKEN,
		OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1",
		OMP_FEAT_FLOW_WORKSPACE_HOST: "none",
		OMP_FEAT_FLOW_SKIP_OPEN: "1",
	}, async () => {
		// 1) Explicitly submitting a pull-only account (work-acct) via formDialog for personal/plugin MUST still fail write verification!
		await expect(ensureProjectOnboarding({
			cwd: personalRepo.sourceDir,
			commonDir: persLoc.commonDir,
			userConfig: completedUserConfig,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async () => ({
					prBase: "main",
					worktreeRoot: "../wts",
					repository: "personal/plugin",
					githubAccount: "work-acct",
					linearMode: "disabled",
				}),
			},
		})).rejects.toThrow(/lacks push permission/i);
		expect(readProject(persLoc.commonDir)).toBeNull();

		// 2) Onboard both repos: each repo has only 1 writable account out of 2 registered, so GitHub account auto-binds with 0 account select/confirm prompts!
		let githubSelectPrompts = 0;
		let githubConfirmPrompts = 0;
		await ensureProjectOnboarding({
			cwd: corpRepo.sourceDir,
			commonDir: corpLoc.commonDir,
			userConfig: completedUserConfig,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => { githubConfirmPrompts += 1; return true; },
				select: async (title, choices) => {
					if (title.includes("GitHub")) githubSelectPrompts += 1;
					return choices[0];
				},
				input: async () => undefined,
			},
		});
		await ensureProjectOnboarding({
			cwd: personalRepo.sourceDir,
			commonDir: persLoc.commonDir,
			userConfig: completedUserConfig,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => { githubConfirmPrompts += 1; return true; },
				select: async (title, choices) => {
					if (title.includes("GitHub")) githubSelectPrompts += 1;
					return choices[0];
				},
				input: async () => undefined,
			},
		});
		expect(githubSelectPrompts).toBe(0);
		expect(githubConfirmPrompts).toBe(0);
		expect(readProject(corpLoc.commonDir)?.config.github?.account).toBe("work-acct");
		expect(readProject(persLoc.commonDir)?.config.github?.account).toBe("personal-acct");

		// B3: New run creation (/feat-flow-start) MUST verify WRITE permission, rejecting pull-only account before prepare/provision!
		const persCfgBefore = readProject(persLoc.commonDir)!;
		await saveProject(persLoc.commonDir, {
			...persCfgBefore.config,
			github: { ...persCfgBefore.config.github!, account: "work-acct" },
		}, persCfgBefore.revision);
		const pullOnlyLauncher = createFlow(makeHost(personalRepo.sourceDir, { sessionId: () => "lp-pull", processInstanceId: "lp-pull" }));
		flows.push(pullOnlyLauncher);
		await expect(pullOnlyLauncher.command("start", "pull-only-fail")).rejects.toThrow(/lacks push permission/i);
		expect((await discoverRuns(persLoc.commonDir, personalRepo.sourceDir)).runs).toHaveLength(0);
		await saveProject(persLoc.commonDir, {
			...persCfgBefore.config,
			github: { ...persCfgBefore.config.github!, account: "personal-acct" },
		}, readProject(persLoc.commonDir)!.revision);

		// 3) Provision both runs (prepare fetches over HTTPS with pinned identities) and verify RunState.githubIdentity!
		const corpLauncher = createFlow(makeHost(corpRepo.sourceDir, { sessionId: () => "lc", processInstanceId: "lc" }));
		const persLauncher = createFlow(makeHost(personalRepo.sourceDir, { sessionId: () => "lp", processInstanceId: "lp" }));
		flows.push(corpLauncher, persLauncher);
		await Promise.all([
			corpLauncher.command("start", "corp-feat"),
			persLauncher.command("start", "pers-feat"),
		]);

		const corpWt = (await discoverRuns(corpLoc.commonDir, corpRepo.sourceDir)).runs[0]!.worktree;
		const persWt = (await discoverRuns(persLoc.commonDir, personalRepo.sourceDir)).runs[0]!.worktree;

		const corpFlow = createFlow(makeHost(corpWt, {
			sessionId: () => "sc",
			processInstanceId: "pc",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async (_t: string, c: string[]) => c.includes("自测通过并立即交付") ? "自测通过并立即交付" : undefined, input: async () => undefined },
		}));
		const persFlow = createFlow(makeHost(persWt, {
			sessionId: () => "sp",
			processInstanceId: "pp",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async (_t: string, c: string[]) => c.includes("自测通过并立即交付") ? "自测通过并立即交付" : undefined, input: async () => undefined },
		}));
		flows.push(corpFlow, persFlow);
		await Promise.all([
			corpFlow.lifecycle({ type: "session_start" }),
			persFlow.lifecycle({ type: "session_start" }),
		]);

		expect(corpFlow.context().view?.githubIdentity).toEqual({ host: server.hostPort, login: "work-acct" });
		expect(persFlow.context().view?.githubIdentity).toEqual({ host: server.hostPort, login: "personal-acct" });

		// Approve & commit on both runs concurrently, then run controlled push + finish!
		await Promise.all([
			corpFlow.request({ kind: "propose", content: "corp", scope: "c.txt" }, "cp"),
			persFlow.request({ kind: "propose", content: "pers", scope: "p.txt" }, "pp"),
		]);
		await Promise.all([corpFlow.command("approve", ""), persFlow.command("approve", "")]);

		await writeFile(join(corpWt, "c.txt"), "corp v1\n");
		await git(corpWt, ["add", "c.txt"]);
		await git(corpWt, ["-c", "user.name=C", "-c", "user.email=c@e.invalid", "commit", "-m", "feat: corp"]);
		await writeFile(join(persWt, "p.txt"), "pers v1\n");
		await git(persWt, ["add", "p.txt"]);
		await git(persWt, ["-c", "user.name=P", "-c", "user.email=p@e.invalid", "commit", "-m", "feat: pers"]);

		// Flip ambient tokens to PERSONAL_TOKEN while corp runs push+finish, and verify corp STILL uses work-acct!
		process.env.GH_TOKEN = PERSONAL_TOKEN;
		process.env.GITHUB_TOKEN = PERSONAL_TOKEN;
		await corpFlow.request({ kind: "push" }, "corp-push-1");
		await persFlow.request({ kind: "push" }, "pers-push-1");

		await Promise.all([
			corpFlow.command("finish", ""),
			persFlow.command("finish", ""),
		]);
		expect(corpFlow.context().phase).toBe("delivered");
		expect(persFlow.context().phase).toBe("delivered");

		const createdPrs = JSON.parse(await readFile(ghEnv.prsPath, "utf8")) as Array<{ repo: string; createdBy: string }>;
		expect(createdPrs.find(p => p.repo === "corp/service")?.createdBy).toBe("work-acct");
		expect(createdPrs.find(p => p.repo === "personal/plugin")?.createdBy).toBe("personal-acct");

		// 4) Reconfiguring project.json does NOT mutate existing run's pinned githubIdentity, and affects only NEW runs!
		const persProj = readProject(persLoc.commonDir)!;
		await saveProject(persLoc.commonDir, {
			...persProj.config,
			github: { ...persProj.config.github!, account: "work-acct" },
		}, persProj.revision);
		expect(persFlow.context().view?.githubIdentity?.login).toBe("personal-acct");

		// 5) Secret redaction: tokens must never appear in state.json or recoveryBrief / widget!
		const corpStateRaw = await readFile(join(corpLoc.commonDir, "omp-feat-flow", "runs", "corp-feat", "state.json"), "utf8");
		const persStateRaw = await readFile(join(persLoc.commonDir, "omp-feat-flow", "runs", "pers-feat", "state.json"), "utf8");
		expect(corpStateRaw).not.toContain(WORK_TOKEN);
		expect(persStateRaw).not.toContain(PERSONAL_TOKEN);
		const brief = (await persFlow.recoveryBrief(false)) ?? "";
		expect(brief).toContain("GitHub Identity: personal-acct@");
		expect(brief).not.toContain(PERSONAL_TOKEN);
	});
}, 20_000);

test("legacy missing githubIdentity: readonly status/observer stay UNKNOWN without prompting, no-UI blocks, owner start binds once, and delivered observer uses bound identity", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-ff-legacy-bind-"));
	tempDirs.push(root);
	const repo = await initBareAndCheckout(root, "personal", "legacy");
	const TOKEN = "gho_LEGACY_OWNER_TOKEN_777";
	const server = await startMultiRepoHttpsServer({
		"/personal/legacy.git": { bareDir: repo.bareDir, expectedUser: "alice", expectedToken: TOKEN },
	});
	const ghEnv = await createFakeGhEnv({
		hosts: {
			[server.hostPort]: [
				{ login: "alice", active: true, state: "success" },
				{ login: "bob", active: false, state: "success" },
			],
		},
		tokens: { [`${server.hostPort}:alice`]: TOKEN, [`${server.hostPort}:bob`]: "gho_BOB" },
		usersByToken: { [TOKEN]: { login: "alice" }, gho_BOB: { login: "bob" } },
		reposByToken: {
			[TOKEN]: { "personal/legacy": { status: 200, permissions: { pull: true, push: true } } },
			gho_BOB: { "personal/legacy": { status: 200, permissions: { pull: true, push: false } } },
		},
	});
	await git(repo.sourceDir, ["remote", "set-url", "origin", `https://${server.hostPort}/personal/legacy.git`]);
	const loc = await inspectRepository(repo.sourceDir);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { remote: "origin", startRef: "origin/main", prBase: "main", worktreeRoot: "../wts" },
		github: { host: server.hostPort, repository: "personal/legacy", account: "alice" },
		linear: null,
	}, 0);

	// Provision a run directly with githubIdentity = null (simulating pre-fix delivered run).
	const wt = join(root, "wts", "old-run");
	await git(repo.sourceDir, ["worktree", "add", "-b", "feat/old-run", wt, "main"]);
	const wtLoc = await inspectRepository(wt);
	const sha = (await git(wt, ["rev-parse", "HEAD"])).trim();
	const repoObj = {
		runId: "old-run", repo: wtLoc.repo, repoIdentity: wtLoc.repoIdentity, commonDir: wtLoc.commonDir,
		worktree: wtLoc.repo, worktreeGitDir: wtLoc.worktreeGitDir, branch: "feat/old-run",
		remote: "origin", prBase: "main", privateStartRef: "refs/omp-feat-flow/start/old-run",
		startSha: sha, currentIntegrationSha: sha,
	};
	const ownerBinding = { processInstanceId: "proc-owner", sessionId: "sess-owner", contextEpoch: 0 };
	const k = await RunKernel.create({ repo: repoObj, runId: "old-run", buildId: "b1", mode: "owner", binding: ownerBinding });
	await k.apply({ kind: "propose", content: "Old", scope: "README.md" }, ownerBinding);
	const cand = k.inspect().candidate!;
	await k.apply({ kind: "approve", source: "native-ui", approved: true, runId: "old-run", digest: cand.digest, candidateRevision: cand.revision, ownerEpoch: k.inspect().ownerEpoch }, ownerBinding);
	await k.apply({ kind: "proof.record", proof: { kind: "review", name: "independent", worktree: wtLoc.repo, base: sha, head: sha, candidateDigest: cand.digest, configDigest: k.inspect().scopePolicyDigest, inputRevision: 1, detail: "ok" } }, ownerBinding);
	await k.apply({ kind: "beginDelivery" }, ownerBinding);
	await k.apply({ kind: "completeDelivery" }, ownerBinding);
	await k.dispose({ clean: true });
	// Strip githubIdentity from state.json to simulate pre-fix state without the field.
	const statePath = join(loc.commonDir, "omp-feat-flow", "runs", "old-run", "state.json");
	const rawState = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
	delete rawState.githubIdentity;
	await writeFile(statePath, JSON.stringify(rawState, null, 2) + "\n", "utf8");
	expect(readRunState(statePath)?.githubIdentity).toBeNull();

	await withEnv({
		PATH: `${ghEnv.binDir}:${process.env.PATH ?? ""}`,
		GIT_SSL_CAINFO: server.caCertPath,
		OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1",
	}, async () => {
		// Stale/invalid githubIdentity.bind attempts fail closed!
		const inspectK = await openRun({ repo: repoObj, runId: "old-run", buildId: "b1", mode: "inspect", binding: ownerBinding });
		kernels.push(inspectK);
		await expect(inspectK.apply({
			kind: "githubIdentity.bind", source: "native-ui", runId: "old-run",
			expectedRevision: inspectK.inspect().revision, ownerEpoch: inspectK.inspect().ownerEpoch,
			githubIdentity: { host: server.hostPort, login: "alice" },
		}, ownerBinding)).rejects.toThrow();

		const daBinding = { processInstanceId: "proc-da", sessionId: "sess-da", contextEpoch: 0 };
		const daK = await openRun({ repo: repoObj, runId: "old-run", buildId: "b1", mode: "delivered-action", binding: daBinding });
		kernels.push(daK);
		await expect(daK.apply({
			kind: "githubIdentity.bind", source: "native-ui", runId: "old-run",
			expectedRevision: daK.inspect().revision, ownerEpoch: daK.inspect().ownerEpoch,
			githubIdentity: { host: server.hostPort, login: "alice" },
		}, daBinding)).rejects.toThrow(/not permitted in delivered-action mode/);
		// Caller-specific binding mismatch in delivered-action fails closed!
		await expect(daK.apply({
			kind: "sync.context",
			syncContext: null,
		}, { ...daBinding, sessionId: "wrong-caller" })).rejects.toThrow();
		await daK.dispose();
		kernels.pop();
		await inspectK.dispose();
		kernels.pop();

		// 1) No-UI owner cannot silently bind; readonly status & observer never prompt or mutate!
		let confirmCalled = 0;
		const noUiOwner = createFlow(makeHost(wt, {
			processInstanceId: "proc-noui",
			sessionId: () => "sess-noui",
			confirm: async () => { confirmCalled += 1; return true; },
		}));
		flows.push(noUiOwner);
		await noUiOwner.lifecycle({ type: "session_start" });
		const statusMsgs: string[] = [];
		const statusHost = createFlow(makeHost(wt, {
			processInstanceId: "proc-obs",
			sessionId: () => "sess-obs",
			notify: (t) => statusMsgs.push(t),
		}));
		flows.push(statusHost);
		await statusHost.lifecycle({ type: "session_start" });
		await statusHost.command("status", "");
		expect(statusMsgs.some(m => m.includes("unbound (UNKNOWN"))).toBe(true);
		expect(await statusHost.inspectDeliveredPrState?.()).toMatchObject({ state: "UNKNOWN" });
		expect(confirmCalled).toBe(0);
		expect(readRunState(statePath)?.githubIdentity).toBeNull();

		// Observer cannot bind or authorize missing legacy identity via sync/finish!
		await expect(statusHost.command("sync", "")).rejects.toThrow(/run \/feat-flow-start in the owner session/i);
		await expect(statusHost.command("finish", "")).rejects.toThrow(/run \/feat-flow-start in the owner session/i);
		await expect(noUiOwner.command("sync", "")).rejects.toThrow(/has no pinned GitHub identity/i);

		// 2) Interactive owner /feat-flow-start binds once, cannot overwrite, then observer delivered-action uses bound identity!
		const revBefore = noUiOwner.context().revision!;
		await noUiOwner.dispose({ clean: true });
		flows.splice(flows.indexOf(noUiOwner), 1);

		// B3: Even a read caller (/feat-flow-sync) on a legacy null-bound run MUST verify WRITE permission before null->pin!
		const pullOnlyGhEnv = await createFakeGhEnv({
			hosts: { [server.hostPort]: [{ login: "bob", active: true, state: "success" }] },
			tokens: { [`${server.hostPort}:bob`]: "gho_BOB" },
			usersByToken: { gho_BOB: { login: "bob" } },
			reposByToken: { gho_BOB: { "personal/legacy": { status: 200, permissions: { pull: true, push: false } } } },
		});
		await withEnv({ PATH: `${pullOnlyGhEnv.binDir}:${process.env.PATH ?? ""}` }, async () => {
			const pullOnlySyncOwner = createFlow(makeHost(wt, {
				processInstanceId: "proc-pull-sync",
				sessionId: () => "sess-pull-sync",
				ui: {
					hasUI: true,
					notify: () => {},
					confirm: async () => true,
					select: async () => "bob",
					input: async () => undefined,
				},
				confirm: async () => true,
			}));
			flows.push(pullOnlySyncOwner);
			await pullOnlySyncOwner.lifecycle({ type: "session_start" });
			await expect(pullOnlySyncOwner.command("sync", "")).rejects.toThrow(/lacks push permission/i);
			expect(readRunState(statePath)?.githubIdentity).toBeNull();
			await pullOnlySyncOwner.dispose({ clean: true });
			flows.splice(flows.indexOf(pullOnlySyncOwner), 1);
		});

		// With alice (push:true) + bob (push:false), interactive owner /feat-flow-start auto-binds alice with 0 select/confirm prompts!
		const ownerNotifies: string[] = [];
		let ownerSelectCalls = 0;
		let ownerConfirmCalls = 0;
		const uiOwner = createFlow(makeHost(wt, {
			processInstanceId: "proc-ui-owner",
			sessionId: () => "sess-ui-owner",
			notify: (t) => ownerNotifies.push(t),
			ui: {
				hasUI: true,
				notify: (t) => ownerNotifies.push(t),
				confirm: async () => { ownerConfirmCalls += 1; return true; },
				select: async () => { ownerSelectCalls += 1; return "alice"; },
				input: async () => undefined,
			},
			confirm: async () => { ownerConfirmCalls += 1; return true; },
		}));
		flows.push(uiOwner);
		await uiOwner.lifecycle({ type: "session_start" });
		await uiOwner.command("start", "");
		const boundView = uiOwner.context().view!;
		expect(boundView.githubIdentity).toEqual({ host: server.hostPort, login: "alice" });
		expect(boundView.revision).toBeGreaterThan(revBefore);
		expect(ownerSelectCalls).toBe(0);
		expect(ownerConfirmCalls).toBe(0);
		expect(ownerNotifies.some(m => m.includes("已自动为 run") && m.includes("alice"))).toBe(true);

		// Cannot overwrite bound identity on same kernel!
		const directOwner = await openRun({ repo: repoObj, runId: "old-run", buildId: "b1", mode: "inspect", binding: ownerBinding });
		kernels.push(directOwner);
		await expect(directOwner.apply({
			kind: "githubIdentity.bind", source: "native-ui", runId: "old-run",
			expectedRevision: boundView.revision, ownerEpoch: boundView.ownerEpoch,
			githubIdentity: { host: server.hostPort, login: "bob" },
		}, ownerBinding)).rejects.toThrow();

		// Now observer running /feat-flow-sync in delivered-action mode uses the already-bound alice identity!
		await writeFile(join(repo.seedDir, "upstream.txt"), "u\n");
		await git(repo.seedDir, ["add", "upstream.txt"]);
		await git(repo.seedDir, ["-c", "user.name=U", "-c", "user.email=u@e.invalid", "commit", "-m", "upstream"]);
		await git(repo.seedDir, ["push", "origin", "main"]);
		await statusHost.command("sync", "");
		expect(statusHost.context().view?.githubIdentity).toEqual({ host: server.hostPort, login: "alice" });
		expect(server.requests.some(r => r.authorization?.startsWith("Basic "))).toBe(true);
	});
});

test("probe-first GitHub account resolution: auto-binds unique writable on 404/pull-only peers, prompts once on multi-writable ambiguity, and fails closed when zero writable", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-ff-probe-acct-"));
	tempDirs.push(root);
	const repo = await initBareAndCheckout(root, "Plaud-AI", "plaud-web");
	await git(repo.sourceDir, ["remote", "set-url", "origin", "https://github.com/Plaud-AI/plaud-web.git"]);
	const loc = await inspectRepository(repo.sourceDir);

	// 1) Legacy project.json without github.account + 2 gh accounts (dariandeng push:true, darian-deng 404):
	//    auto-binds dariandeng with 0 ui.select and 0 ui.confirm prompts!
	const savedLegacy = await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "main", remote: "origin", startRef: "origin/main", worktreeRoot: "../wts" },
		github: { host: "github.plaud", repository: "Plaud-AI/plaud-web" },
		linear: null,
	}, 0);
	const uniqueEnv = await createFakeGhEnv({
		hosts: {
			"github.com": [
				{ login: "dariandeng", active: true, state: "success" },
				{ login: "darian-deng", active: false, state: "success" },
			],
		},
		tokens: { "github.com:dariandeng": "tok_work", "github.com:darian-deng": "tok_pers" },
		usersByToken: { tok_work: { login: "dariandeng" }, tok_pers: { login: "darian-deng" } },
		reposByToken: {
			tok_work: { "Plaud-AI/plaud-web": { status: 200, permissions: { pull: true, push: true } } },
			tok_pers: { "Plaud-AI/plaud-web": { status: 404 } },
		},
	});
	await writeFile(join(uniqueEnv.binDir, "ssh-map.json"), JSON.stringify({ "github.plaud": "github.com" }), "utf8");
	await withEnv({ PATH: `${uniqueEnv.binDir}:${process.env.PATH ?? ""}`, OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1" }, async () => {
		let selectCalls = 0;
		let confirmCalls = 0;
		const notices: string[] = [];
		const repaired = await ensureProjectOnboarding({
			cwd: repo.sourceDir,
			commonDir: loc.commonDir,
			userConfig: completedUserConfig,
			ui: {
				hasUI: true,
				notify: (t) => notices.push(t),
				confirm: async () => { confirmCalls += 1; return true; },
				select: async () => { selectCalls += 1; return undefined; },
				input: async () => undefined,
			},
		});
		expect(selectCalls).toBe(0);
		expect(confirmCalls).toBe(0);
		expect(repaired.policyDigest).toBe(savedLegacy.policyDigest);
		expect(repaired.config.github).toEqual({
			host: "github.plaud",
			repository: "Plaud-AI/plaud-web",
			account: "dariandeng",
		});
		expect(notices.some(n => n.includes("已自动绑定仓库唯一可写 GitHub 账号") && n.includes("dariandeng"))).toBe(true);
	});

	// 2) Multi-writable ambiguity (2 writable + 1 non-writable 404):
	//    prompts ui.select ONCE with ONLY the 2 writable accounts (git user.name ordered first) and 0 ui.confirm!
	await git(repo.sourceDir, ["config", "user.name", "collab-b"]);
	const ambigEnv = await createFakeGhEnv({
		hosts: {
			"github.com": [
				{ login: "collab-a", active: true, state: "success" },
				{ login: "collab-b", active: false, state: "success" },
				{ login: "outsider", active: false, state: "success" },
			],
		},
		tokens: { "github.com:collab-a": "tok_a", "github.com:collab-b": "tok_b", "github.com:outsider": "tok_o" },
		usersByToken: { tok_a: { login: "collab-a" }, tok_b: { login: "collab-b" }, tok_o: { login: "outsider" } },
		reposByToken: {
			tok_a: { "Plaud-AI/plaud-web": { status: 200, permissions: { pull: true, push: true } } },
			tok_b: { "Plaud-AI/plaud-web": { status: 200, permissions: { pull: true, push: true } } },
			tok_o: { "Plaud-AI/plaud-web": { status: 404 } },
		},
	});
	await writeFile(join(ambigEnv.binDir, "ssh-map.json"), JSON.stringify({ "github.plaud": "github.com" }), "utf8");
	await withEnv({ PATH: `${ambigEnv.binDir}:${process.env.PATH ?? ""}`, OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1" }, async () => {
		const latestCfg = readProject(loc.commonDir)!;
		await saveProject(loc.commonDir, {
			...latestCfg.config,
			github: { host: "github.plaud", repository: "Plaud-AI/plaud-web" },
		}, latestCfg.revision);
		let offeredChoices: string[] = [];
		let selectCalls = 0;
		let confirmCalls = 0;
		const repaired = await ensureProjectOnboarding({
			cwd: repo.sourceDir,
			commonDir: loc.commonDir,
			userConfig: completedUserConfig,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => { confirmCalls += 1; return true; },
				select: async (_title, choices) => {
					selectCalls += 1;
					offeredChoices = choices;
					return "collab-b";
				},
				input: async () => undefined,
			},
		});
		expect(selectCalls).toBe(1);
		expect(confirmCalls).toBe(0);
		expect(offeredChoices).toEqual(["collab-b", "collab-a"]);
		expect(repaired.config.github?.account).toBe("collab-b");
	});

	// 3) Zero writable accounts (all pull-only or 404): fails closed BEFORE any prompt!
	const zeroEnv = await createFakeGhEnv({
		hosts: {
			"github.com": [
				{ login: "ro-user", active: true, state: "success" },
				{ login: "outsider", active: false, state: "success" },
			],
		},
		tokens: { "github.com:ro-user": "tok_ro", "github.com:outsider": "tok_o" },
		usersByToken: { tok_ro: { login: "ro-user" }, tok_o: { login: "outsider" } },
		reposByToken: {
			tok_ro: { "Plaud-AI/plaud-web": { status: 200, permissions: { pull: true, push: false } } },
			tok_o: { "Plaud-AI/plaud-web": { status: 404 } },
		},
	});
	await writeFile(join(zeroEnv.binDir, "ssh-map.json"), JSON.stringify({ "github.plaud": "github.com" }), "utf8");
	await withEnv({ PATH: `${zeroEnv.binDir}:${process.env.PATH ?? ""}`, OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1" }, async () => {
		const latestCfg = readProject(loc.commonDir)!;
		await saveProject(loc.commonDir, {
			...latestCfg.config,
			github: { host: "github.plaud", repository: "Plaud-AI/plaud-web" },
		}, latestCfg.revision);
		let selectCalls = 0;
		await expect(ensureProjectOnboarding({
			cwd: repo.sourceDir,
			commonDir: loc.commonDir,
			userConfig: completedUserConfig,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => { selectCalls += 1; return "ro-user"; },
				input: async () => undefined,
			},
		})).rejects.toThrow(/lacks push permission/i);
		expect(selectCalls).toBe(0);
	});
});

test("probeWritableGithubAccounts: explicit account list filters to registered (case-insensitive), formats per-account failures without secrets, and orders preferred writable accounts", async () => {
	const ghEnv = await createFakeGhEnv({
		hosts: {
			"github.com": [
				{ login: "Work-Acct", active: false, state: "success" },
				{ login: "git-user", active: false, state: "success" },
				{ login: "active-ro", active: true, state: "success" },
				{ login: "reader", active: false, state: "success" },
				{ login: "ghost", active: false, state: "success" },
			],
		},
		tokens: {
			"github.com:Work-Acct": "gho_WORK_SECRET",
			"github.com:git-user": "gho_GIT",
			"github.com:active-ro": "gho_RO",
			"github.com:reader": "gho_READER",
			"github.com:ghost": "gho_GHOST",
		},
		usersByToken: {
			gho_WORK_SECRET: { login: "Work-Acct" },
			gho_GIT: { login: "git-user" },
			gho_RO: { login: "active-ro" },
			gho_READER: { login: "reader" },
			gho_GHOST: { login: "someone-else" },
		},
		reposByToken: {
			gho_WORK_SECRET: { "acme/app": { status: 200, permissions: { pull: true, push: true } } },
			gho_GIT: { "acme/app": { status: 200, permissions: { pull: true, push: true } } },
			gho_RO: { "acme/app": { status: 200, permissions: { pull: true, push: true } } },
			gho_READER: { "acme/app": { status: 200, permissions: { pull: true, push: false } } },
		},
	});
	await withEnv({ PATH: `${ghEnv.binDir}:${process.env.PATH ?? ""}` }, async () => {
		// 1) Omitted `accounts`: probes every registered account; failures carry the login + reason, never the token.
		const full = await probeWritableGithubAccounts("github.com", "acme/app");
		expect(full.accounts.map(a => a.login)).toEqual(["Work-Acct", "git-user", "active-ro", "reader", "ghost"]);
		expect(full.writable.map(a => a.login)).toEqual(["Work-Acct", "git-user", "active-ro"]);
		expect(full.failures.map(f => f.login)).toEqual(["reader", "ghost"]);
		expect(full.denied.map(f => f.login)).toEqual(["reader"]);
		expect(full.indeterminate.map(f => f.login)).toEqual(["ghost"]);
		expect(full.failures[0]!.reason).toMatch(/'reader' on 'github\.com' lacks push permission on 'acme\/app'/);
		expect(full.failures[1]!.reason).toMatch(/resolved to unexpected user 'someone-else'/);
		const zero = await probeWritableGithubAccounts("github.com", "acme/app", full.accounts.filter(a => a.login === "reader"));
		const message = formatNoWritableGithubAccountError(zero);
		expect(message).toContain("No registered GitHub account on 'github.com' has write permission on 'acme/app'");
		expect(message).toContain("reader: GitHub account 'reader' on 'github.com' lacks push permission on 'acme/app'");
		expect(message).not.toContain("gho_");
		expect(formatNoWritableGithubAccountError({ ...full, registeredCount: 0, accounts: [], writable: [], denied: [], indeterminate: [], failures: [] }))
			.toBe("No registered gh accounts found for github.com. Run gh auth login -h github.com first.");
		expect(formatNoWritableGithubAccountError({ ...full, accounts: [], writable: [], denied: [], indeterminate: [], failures: [] }))
			.toBe("None of the requested GitHub accounts are registered on host 'github.com'.");

		// 2) Explicit `accounts`: unknown logins are dropped, case variants resolve to the registered spelling.
		const filtered = await probeWritableGithubAccounts("github.com", "acme/app", [
			{ host: "github.com", login: "not-registered", active: false },
			{ host: "github.com", login: "GIT-USER", active: true },
			{ host: "github.com", login: "Reader", active: false },
		]);
		expect(filtered.accounts.map(a => a.login)).toEqual(["git-user", "reader"]);
		expect(filtered.writable.map(a => a.login)).toEqual(["git-user"]);
		expect(filtered.failures.map(f => f.login)).toEqual(["reader"]);

		// 3) Ordering: preferred (case-insensitive) > git user.name > active > original order, de-duplicated.
		const ordered = orderPreferredGithubAccounts(full.writable, ["  ", "GIT-User", undefined, "active-ro"]);
		expect(ordered.map(a => a.login)).toEqual(["git-user", "active-ro", "Work-Acct"]);
		expect(orderPreferredGithubAccounts(full.writable, [null]).map(a => a.login)).toEqual(["active-ro", "Work-Acct", "git-user"]);
	});
});

test("transient/indeterminate probe failures (429/500/403) NEVER silently auto-bind another account and report retryable wording on zero-success", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-ff-transient-probe-"));
	tempDirs.push(root);
	const repo = await initBareAndCheckout(root, "Plaud-AI", "plaud-web");
	await git(repo.sourceDir, ["remote", "set-url", "origin", "https://github.com/Plaud-AI/plaud-web.git"]);
	const loc = await inspectRepository(repo.sourceDir);

	// Account A hits HTTP 429 (rate-limited); Account B returns 200 push:true.
	const partialTransientEnv = await createFakeGhEnv({
		hosts: {
			"github.com": [
				{ login: "work-a", active: true, state: "success" },
				{ login: "personal-b", active: false, state: "success" },
			],
		},
		tokens: { "github.com:work-a": "tok_a", "github.com:personal-b": "tok_b" },
		usersByToken: { tok_a: { login: "work-a" }, tok_b: { login: "personal-b" } },
		reposByToken: {
			tok_a: { "Plaud-AI/plaud-web": { status: 429 } },
			tok_b: { "Plaud-AI/plaud-web": { status: 200, permissions: { pull: true, push: true } } },
		},
	});
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { prBase: "main", remote: "origin", startRef: "origin/main", worktreeRoot: "../wts" },
		github: { host: "github.com", repository: "Plaud-AI/plaud-web" },
		linear: null,
	}, 0);

	await withEnv({ PATH: `${partialTransientEnv.binDir}:${process.env.PATH ?? ""}`, OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1" }, async () => {
		const probe = await probeWritableGithubAccounts("github.com", "Plaud-AI/plaud-web");
		expect(probe.writable.map(a => a.login)).toEqual(["personal-b"]);
		expect(probe.denied).toEqual([]);
		expect(probe.indeterminate.map(f => f.login)).toEqual(["work-a"]);

		// 1) Legacy backfill MUST NOT silently auto-bind personal-b when work-a is indeterminate!
		let selectCalls = 0;
		const warnings: string[] = [];
		await expect(ensureProjectOnboarding({
			cwd: repo.sourceDir,
			commonDir: loc.commonDir,
			userConfig: completedUserConfig,
			ui: {
				hasUI: true,
				notify: (t) => warnings.push(t),
				confirm: async () => true,
				select: async (_title, choices) => {
					selectCalls += 1;
					expect(choices).toEqual(["personal-b"]);
					return undefined; // user cancels to retry once rate limit clears
				},
				input: async () => undefined,
			},
		})).rejects.toThrow(/Cancelled project onboarding/);
		expect(selectCalls).toBe(1);
		expect(warnings.some(w => w.includes("work-a") && w.includes("探测失败"))).toBe(true);
		expect(readProject(loc.commonDir)?.config.github?.account).toBeUndefined();

		// 2) formDialog MUST require explicit choice (no silent preselected fallback) when work-a is indeterminate!
		await expect(ensureProjectOnboarding({
			cwd: repo.sourceDir,
			commonDir: loc.commonDir,
			forceReconfigure: true,
			userConfig: completedUserConfig,
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => true,
				select: async () => undefined,
				input: async () => undefined,
				formDialog: async (html) => {
					expect(html).toContain("部分账号探测失败");
					return {
						prBase: "main",
						worktreeRoot: "../wts",
						repository: "Plaud-AI/plaud-web",
						githubAccount: "",
						linearMode: "disabled",
					};
				},
			},
		})).rejects.toThrow(/one or more account probes failed/i);

		// 3) Legacy run ensureGithubIdentity MUST NOT permanently auto-bind personal-b when work-a is indeterminate!
		const wt = join(root, "wts", "transient-run");
		await git(repo.sourceDir, ["worktree", "add", "-b", "feat/transient-run", wt, "main"]);
		const wtLoc = await inspectRepository(wt);
		const sha = (await git(wt, ["rev-parse", "HEAD"])).trim();
		const repoObj = {
			runId: "transient-run", repo: wtLoc.repo, repoIdentity: wtLoc.repoIdentity, commonDir: wtLoc.commonDir,
			worktree: wtLoc.repo, worktreeGitDir: wtLoc.worktreeGitDir, branch: "feat/transient-run",
			remote: "origin", prBase: "main", privateStartRef: "refs/omp-feat-flow/start/transient-run",
			startSha: sha, currentIntegrationSha: sha,
		};
		const b = { processInstanceId: "proc-tr", sessionId: "sess-tr", contextEpoch: 0 };
		const k = await RunKernel.create({ repo: repoObj, runId: "transient-run", buildId: "b1", mode: "owner", binding: b });
		await k.dispose({ clean: true });
		const statePath = join(loc.commonDir, "omp-feat-flow", "runs", "transient-run", "state.json");
		const rawState = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
		delete rawState.githubIdentity;
		await writeFile(statePath, JSON.stringify(rawState, null, 2) + "\n", "utf8");

		let runSelectCalls = 0;
		const runNotices: string[] = [];
		const ownerFlow = createFlow(makeHost(wt, {
			processInstanceId: "proc-tr2",
			sessionId: () => "sess-tr2",
			notify: (t) => runNotices.push(t),
			ui: {
				hasUI: true,
				notify: (t) => runNotices.push(t),
				confirm: async () => true,
				select: async () => { runSelectCalls += 1; return undefined; },
				input: async () => undefined,
			},
		}));
		flows.push(ownerFlow);
		await ownerFlow.lifecycle({ type: "session_start" });
		await expect(ownerFlow.command("start", "")).rejects.toThrow(/Cancelled: GitHub identity selection was cancelled/);
		expect(runSelectCalls).toBe(1);
		expect(runNotices.some(n => n.includes("work-a") && n.includes("探测失败"))).toBe(true);
		expect(readRunState(statePath)?.githubIdentity).toBeNull();
	});

	// 4) All-transient failure (429 + 500): MUST report retryable verification failure, NOT "has write permission"!
	const allTransientEnv = await createFakeGhEnv({
		hosts: {
			"github.com": [
				{ login: "work-a", active: true, state: "success" },
				{ login: "personal-b", active: false, state: "success" },
			],
		},
		tokens: { "github.com:work-a": "tok_a", "github.com:personal-b": "tok_b" },
		usersByToken: { tok_a: { login: "work-a" }, tok_b: { login: "personal-b" } },
		reposByToken: {
			tok_a: { "Plaud-AI/plaud-web": { status: 429 } },
			tok_b: { "Plaud-AI/plaud-web": { status: 500 } },
		},
	});
	await withEnv({ PATH: `${allTransientEnv.binDir}:${process.env.PATH ?? ""}`, OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1" }, async () => {
		let errMessage = "";
		try {
			await ensureProjectOnboarding({
				cwd: repo.sourceDir,
				commonDir: loc.commonDir,
				userConfig: completedUserConfig,
				ui: {
					hasUI: true,
					notify: () => {},
					confirm: async () => true,
					select: async () => undefined,
					input: async () => undefined,
				},
			});
		} catch (error) {
			errMessage = error instanceof Error ? error.message : String(error);
		}
		expect(errMessage).toContain("Could not verify write permission");
		expect(errMessage).toMatch(/retry/i);
		expect(errMessage).not.toContain("has write permission");
	});
});

test("controlled intermediate push: repeats for new heads, reconciles same-head & crash unknown (applied/not-applied/concurrent race), blocks unrelated unknown, and blocks raw bash", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-ff-push-"));
	tempDirs.push(root);
	const repo = await initBareAndCheckout(root, "personal", "push-repo");
	const TOKEN = "gho_PUSH_TOKEN_555";
	const server = await startMultiRepoHttpsServer({
		"/personal/push-repo.git": { bareDir: repo.bareDir, expectedUser: "alice", expectedToken: TOKEN },
	});
	const ghEnv = await createFakeGhEnv({
		hosts: { [server.hostPort]: [{ login: "alice", active: true, state: "success" }] },
		tokens: { [`${server.hostPort}:alice`]: TOKEN },
		usersByToken: { [TOKEN]: { login: "alice" } },
		reposByToken: { [TOKEN]: { "personal/push-repo": { status: 200, permissions: { pull: true, push: true } } } },
	});
	await git(repo.sourceDir, ["remote", "set-url", "origin", `https://${server.hostPort}/personal/push-repo.git`]);
	const loc = await inspectRepository(repo.sourceDir);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { remote: "origin", startRef: "origin/main", prBase: "main", worktreeRoot: "../wts" },
		github: { host: server.hostPort, repository: "personal/push-repo", account: "alice" },
		linear: null,
	}, 0);

	await withEnv({
		PATH: `${ghEnv.binDir}:${process.env.PATH ?? ""}`,
		GIT_SSL_CAINFO: server.caCertPath,
		OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1",
		OMP_FEAT_FLOW_WORKSPACE_HOST: "none",
	}, async () => {
		const launcher = createFlow(makeHost(repo.sourceDir, { sessionId: () => "lp", processInstanceId: "lp" }));
		flows.push(launcher);
		await launcher.command("start", "push-feat");
		const wt = (await discoverRuns(loc.commonDir, repo.sourceDir)).runs[0]!.worktree;

		let confirmAllow = true;
		const wtFlow = createFlow(makeHost(wt, {
			sessionId: () => "sp",
			processInstanceId: "pp",
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => confirmAllow,
				select: async () => undefined,
				input: async () => undefined,
			},
		}));
		flows.push(wtFlow);
		await wtFlow.lifecycle({ type: "session_start" });

		// Cannot push in alignment!
		await expect(wtFlow.request({ kind: "push" }, "push-align")).rejects.toThrow(/implementation or delivered/);

		await wtFlow.request({ kind: "propose", content: "Push feature", scope: "f.txt" }, "prop-1");
		await wtFlow.command("approve", "");

		// Raw bash remote mutations & git aliases (even defined AFTER run start) are blocked in implementation!
		await git(wt, ["config", "alias.p", "push"]);
		await git(wt, ["config", "alias.ship", "!git push origin HEAD"]);
		expect(wtFlow.beforeTool({ toolCallId: "b1", toolName: "bash", input: { command: "git push origin feat/push-feat" } }))
			.toMatchObject({ allow: false, reason: "workflow-guard" });
		expect(wtFlow.beforeTool({ toolCallId: "b1-alias", toolName: "bash", input: { command: "git p origin feat/push-feat" } }))
			.toMatchObject({ allow: false, reason: "workflow-guard" });
		expect(wtFlow.beforeTool({ toolCallId: "b1-bang", toolName: "bash", input: { command: "git ship" } }))
			.toMatchObject({ allow: false, reason: "workflow-guard" });
		expect(wtFlow.beforeTool({ toolCallId: "b1-wrap", toolName: "bash", input: { command: "env git -C . p origin feat/push-feat" } }))
			.toMatchObject({ allow: false, reason: "workflow-guard" });
		expect(wtFlow.beforeTool({ toolCallId: "b1-exec", toolName: "bash", input: { command: "git --exec-path=/tmp status" } }))
			.toMatchObject({ allow: false, reason: "workflow-guard" });
		expect(wtFlow.beforeTool({ toolCallId: "b1-up", toolName: "bash", input: { command: "git fetch --upload-pack=evil origin" } }))
			.toMatchObject({ allow: false, reason: "workflow-guard" });
		expect(wtFlow.beforeTool({ toolCallId: "b1-c-alias", toolName: "bash", input: { command: "git -c 'alias.status=!echo HIJACK' status" } }))
			.toMatchObject({ allow: false, reason: "workflow-guard" });
		expect(wtFlow.beforeTool({ toolCallId: "b1-ok", toolName: "bash", input: { command: "git status" } }).allow).toBe(true);
		expect(wtFlow.beforeTool({ toolCallId: "b1-builtin", toolName: "bash", input: { command: "git -c commit.gpgsign=false status" } }).allow).toBe(true);

		// 1) First commit + push (confirm declined first -> no push; then confirm allowed -> succeeds)
		await writeFile(join(wt, "f.txt"), "v1\n");
		await git(wt, ["add", "f.txt"]);
		await git(wt, ["-c", "user.name=A", "-c", "user.email=a@e.invalid", "commit", "-m", "feat: v1"]);
		const head1 = (await git(wt, ["rev-parse", "HEAD"])).trim();

		confirmAllow = false;
		await expect(wtFlow.request({ kind: "push" }, "push-cancel")).rejects.toThrow(/Cancelled/);
		confirmAllow = true;
		const res1 = await wtFlow.request({ kind: "push" }, "push-1");
		expect(res1.advisory).toContain("Pushed feat/push-feat");
		expect(res1.view.pendingPush).toBeNull();
		expect((await git(repo.bareDir, ["rev-parse", "refs/heads/feat/push-feat"])).trim()).toBe(head1);

		// Same-head retry reconciles cleanly via ls-remote without pushing again.
		const res1Repeat = await wtFlow.request({ kind: "push" }, "push-1-again");
		expect(res1Repeat.advisory).toContain("already up to date");

		// 2) Second commit -> repeatable push works for new HEAD!
		await writeFile(join(wt, "f.txt"), "v2\n");
		await git(wt, ["add", "f.txt"]);
		await git(wt, ["-c", "user.name=A", "-c", "user.email=a@e.invalid", "commit", "-m", "feat: v2"]);
		const head2 = (await git(wt, ["rev-parse", "HEAD"])).trim();
		const res2 = await wtFlow.request({ kind: "push" }, "push-2");
		expect(res2.advisory).toContain(head2.slice(0, 12));
		expect((await git(repo.bareDir, ["rev-parse", "refs/heads/feat/push-feat"])).trim()).toBe(head2);

		// 3) Crash recovery: unknown push when remote ALREADY received head3 -> settles applied!
		await writeFile(join(wt, "f.txt"), "v3\n");
		await git(wt, ["add", "f.txt"]);
		await git(wt, ["-c", "user.name=A", "-c", "user.email=a@e.invalid", "commit", "-m", "feat: v3"]);
		const head3 = (await git(wt, ["rev-parse", "HEAD"])).trim();
		const origStartSha = wtFlow.context().view!.startSha;
		await wtFlow.dispose({ clean: true });
		flows.splice(flows.indexOf(wtFlow), 1);

		const crashLoc = await inspectRepository(wt);
		const crashBinding = { processInstanceId: "p-crash", sessionId: "s-crash", contextEpoch: 0 };
		const crashK = await openRun({ repo: { ...crashLoc, runId: "push-feat", branch: "feat/push-feat", remote: "origin", prBase: "main", privateStartRef: "refs/omp-feat-flow/start/push-feat", startSha: origStartSha, currentIntegrationSha: origStartSha } as never, runId: "push-feat", buildId: "b", mode: "owner", binding: crashBinding });
		const crashView0 = crashK.inspect();
		const opCrashApplied = { id: "push-crash-applied", type: "git-push" as const, target: "personal/push-repo#feat/push-feat", intentDigest: "1".repeat(64) };
		await crashK.apply({ kind: "operation.prepare", operation: opCrashApplied }, crashBinding);
		await crashK.apply({
			kind: "push.checkpoint",
			pendingPush: { operationId: opCrashApplied.id, remote: "origin", branch: "feat/push-feat", targetHead: head3, expectedRemoteTip: head2, repository: "personal/push-repo" },
		}, crashBinding);
		await crashK.apply({ kind: "operation.dispatch", operationId: opCrashApplied.id }, crashBinding);
		await crashK.apply({ kind: "operation.unknown", operationId: opCrashApplied.id, reason: "simulated crash" }, crashBinding);
		// Simulate remote ACTUALLY got head3 before crash!
		await git(repo.bareDir, ["fetch", wt, "+HEAD:refs/heads/feat/push-feat"]);
		await crashK.dispose({ clean: true });

		const recFlow1 = createFlow(makeHost(wt, {
			sessionId: () => "rec1",
			processInstanceId: "rec1",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => undefined },
		}));
		flows.push(recFlow1);
		await recFlow1.lifecycle({ type: "session_start" });
		expect(recFlow1.context().waitingReason).toBe("operation-result-unknown");
		const recOut1 = await recFlow1.request({ kind: "push" }, "rec-applied");
		expect(recOut1.view.pendingPush).toBeNull();
		expect(recOut1.view.operations.find(o => o.id === opCrashApplied.id)).toMatchObject({ status: "settled", outcome: "applied" });
		expect(recOut1.view.waitingReason).toBe("owner-authorization-required");
		await recFlow1.command("start", "");
		expect(recFlow1.context().view?.readiness).toBe("ready");

		// 4) Crash recovery: unknown push when remote stayed at expectedRemoteTip (head3) for head4 -> settles not-applied, /feat-flow-start restores owner readiness, then pushes head4!
		await writeFile(join(wt, "f.txt"), "v4\n");
		await git(wt, ["add", "f.txt"]);
		await git(wt, ["-c", "user.name=A", "-c", "user.email=a@e.invalid", "commit", "-m", "feat: v4"]);
		const head4 = (await git(wt, ["rev-parse", "HEAD"])).trim();
		await recFlow1.dispose({ clean: true });
		flows.splice(flows.indexOf(recFlow1), 1);

		const crashK2 = await openRun({ repo: { ...crashLoc, runId: "push-feat", branch: "feat/push-feat", remote: "origin", prBase: "main", privateStartRef: "refs/omp-feat-flow/start/push-feat", startSha: crashView0.startSha, currentIntegrationSha: crashView0.currentIntegrationSha } as never, runId: "push-feat", buildId: "b", mode: "owner", binding: crashBinding });
		const opCrashNotApplied = { id: "push-crash-not-applied", type: "git-push" as const, target: "personal/push-repo#feat/push-feat", intentDigest: "2".repeat(64) };
		await crashK2.apply({ kind: "operation.prepare", operation: opCrashNotApplied }, crashBinding);
		await crashK2.apply({
			kind: "push.checkpoint",
			pendingPush: { operationId: opCrashNotApplied.id, remote: "origin", branch: "feat/push-feat", targetHead: head4, expectedRemoteTip: head3, repository: "personal/push-repo" },
		}, crashBinding);
		await crashK2.apply({ kind: "operation.dispatch", operationId: opCrashNotApplied.id }, crashBinding);
		await crashK2.apply({ kind: "operation.unknown", operationId: opCrashNotApplied.id, reason: "simulated drop before remote" }, crashBinding);
		await crashK2.dispose({ clean: true });

		const recFlow2 = createFlow(makeHost(wt, {
			sessionId: () => "rec2",
			processInstanceId: "rec2",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => undefined },
		}));
		flows.push(recFlow2);
		await recFlow2.lifecycle({ type: "session_start" });
		const recOut2Settle = await recFlow2.request({ kind: "push" }, "rec-not-applied");
		expect(recOut2Settle.view.operations.find(o => o.id === opCrashNotApplied.id)).toMatchObject({ status: "settled", outcome: "not-applied" });
		expect(recOut2Settle.view.waitingReason).toBe("owner-authorization-required");
		await recFlow2.command("start", "");
		expect(recFlow2.context().view?.readiness).toBe("ready");
		const recOut2Push = await recFlow2.request({ kind: "push" }, "rec-not-applied-then-push");
		expect(recOut2Push.view.readiness).toBe("ready");
		expect((await git(repo.bareDir, ["rev-parse", "refs/heads/feat/push-feat"])).trim()).toBe(head4);

		// 5a) Concurrent remote moved, remote CONTAINS our targetHead at a newer commit -> reconciles applied, clears pendingPush, preserves owner-recovery fence!
		await writeFile(join(wt, "f.txt"), "v5\n");
		await git(wt, ["add", "f.txt"]);
		await git(wt, ["-c", "user.name=A", "-c", "user.email=a@e.invalid", "commit", "-m", "feat: v5"]);
		const head5 = (await git(wt, ["rev-parse", "HEAD"])).trim();
		await recFlow2.dispose({ clean: true });
		flows.splice(flows.indexOf(recFlow2), 1);

		const collabDir = join(root, "collab-clone");
		await git(root, ["clone", repo.bareDir, collabDir]);
		await git(collabDir, ["fetch", "origin", "feat/push-feat"]);
		await git(collabDir, ["checkout", "-B", "feat/push-feat", "origin/feat/push-feat"]);
		await git(collabDir, ["pull", "--ff-only", wt, "HEAD"]);
		await writeFile(join(collabDir, "collab.txt"), "collab ahead\n");
		await git(collabDir, ["add", "collab.txt"]);
		await git(collabDir, ["-c", "user.name=C", "-c", "user.email=c@e.invalid", "commit", "-m", "collab: ahead"]);
		const collabAhead = (await git(collabDir, ["rev-parse", "HEAD"])).trim();
		await git(collabDir, ["push", "origin", "feat/push-feat"]);

		const crashK3 = await openRun({ repo: { ...crashLoc, runId: "push-feat", branch: "feat/push-feat", remote: "origin", prBase: "main", privateStartRef: "refs/omp-feat-flow/start/push-feat", startSha: crashView0.startSha, currentIntegrationSha: crashView0.currentIntegrationSha } as never, runId: "push-feat", buildId: "b", mode: "owner", binding: crashBinding });
		const opContains = { id: "push-crash-contains", type: "git-push" as const, target: "personal/push-repo#feat/push-feat", intentDigest: "3".repeat(64) };
		await crashK3.apply({ kind: "operation.prepare", operation: opContains }, crashBinding);
		await crashK3.apply({
			kind: "push.checkpoint",
			pendingPush: { operationId: opContains.id, remote: "origin", branch: "feat/push-feat", targetHead: head5, expectedRemoteTip: head4, repository: "personal/push-repo" },
		}, crashBinding);
		await crashK3.apply({ kind: "operation.dispatch", operationId: opContains.id }, crashBinding);
		await crashK3.apply({ kind: "operation.unknown", operationId: opContains.id, reason: "crash" }, crashBinding);
		await crashK3.dispose({ clean: true });

		const recFlow3 = createFlow(makeHost(wt, {
			sessionId: () => "rec3",
			processInstanceId: "rec3",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => undefined },
		}));
		flows.push(recFlow3);
		await recFlow3.lifecycle({ type: "session_start" });
		const recContainsOut = await recFlow3.request({ kind: "push" }, "rec-contains");
		expect(recContainsOut.advisory).toContain("already contains");
		expect(recContainsOut.view.pendingPush).toBeNull();
		expect(recContainsOut.view.operations.find(o => o.id === opContains.id)).toMatchObject({
			status: "settled",
			outcome: "applied",
		});
		expect(recContainsOut.view.operations.find(o => o.id === opContains.id)?.receipt?.reference).toContain("remote-contains-");
		expect(recContainsOut.view.waitingReason).toBe("owner-authorization-required");
		await recFlow3.command("start", "");
		expect(recContainsOut.view.operations.length).toBeGreaterThan(0);
		expect(recFlow3.context().view?.readiness).toBe("ready");

		// 5b) Concurrent remote moved & DIVERGED (does NOT contain targetHead) -> settles not-applied, clears pendingPush, preserves owner-recovery fence!
		await writeFile(join(wt, "f.txt"), "v6\n");
		await git(wt, ["add", "f.txt"]);
		await git(wt, ["-c", "user.name=A", "-c", "user.email=a@e.invalid", "commit", "-m", "feat: v6"]);
		const head6 = (await git(wt, ["rev-parse", "HEAD"])).trim();
		await recFlow3.dispose({ clean: true });
		flows.splice(flows.indexOf(recFlow3), 1);

		await git(collabDir, ["checkout", "-B", "feat/push-feat", head1]);
		await writeFile(join(collabDir, "diverged.txt"), "diverged 1\n");
		await git(collabDir, ["add", "diverged.txt"]);
		await git(collabDir, ["-c", "user.name=C", "-c", "user.email=c@e.invalid", "commit", "-m", "collab: diverged 1"]);
		const divergedSha = (await git(collabDir, ["rev-parse", "HEAD"])).trim();
		await git(collabDir, ["push", "--force", "origin", "feat/push-feat"]);

		const crashK3b = await openRun({ repo: { ...crashLoc, runId: "push-feat", branch: "feat/push-feat", remote: "origin", prBase: "main", privateStartRef: "refs/omp-feat-flow/start/push-feat", startSha: crashView0.startSha, currentIntegrationSha: crashView0.currentIntegrationSha } as never, runId: "push-feat", buildId: "b", mode: "owner", binding: crashBinding });
		const opDiverged = { id: "push-crash-diverged", type: "git-push" as const, target: "personal/push-repo#feat/push-feat", intentDigest: "5".repeat(64) };
		await crashK3b.apply({ kind: "operation.prepare", operation: opDiverged }, crashBinding);
		await crashK3b.apply({
			kind: "push.checkpoint",
			pendingPush: { operationId: opDiverged.id, remote: "origin", branch: "feat/push-feat", targetHead: head6, expectedRemoteTip: collabAhead, repository: "personal/push-repo" },
		}, crashBinding);
		await crashK3b.apply({ kind: "operation.dispatch", operationId: opDiverged.id }, crashBinding);
		await crashK3b.apply({ kind: "operation.unknown", operationId: opDiverged.id, reason: "crash diverged" }, crashBinding);
		await crashK3b.dispose({ clean: true });

		const recFlow3b = createFlow(makeHost(wt, {
			sessionId: () => "rec3b",
			processInstanceId: "rec3b",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => undefined },
		}));
		flows.push(recFlow3b);
		await recFlow3b.lifecycle({ type: "session_start" });
		const recDivOut = await recFlow3b.request({ kind: "push" }, "rec-diverged");
		expect(recDivOut.advisory).toMatch(/integrate remote feature branch then retry/i);
		expect(recDivOut.view.pendingPush).toBeNull();
		expect(recDivOut.view.operations.find(o => o.id === opDiverged.id)).toMatchObject({
			status: "settled",
			outcome: "not-applied",
			receipt: { reference: `remote-moved-head-not-contained:${divergedSha.slice(0, 12)}` },
		});
		expect(recDivOut.view.waitingReason).toBe("owner-authorization-required");
		await recFlow3b.command("start", "");
		expect(recFlow3b.context().view?.readiness).toBe("ready");

		// 5c) Live concurrent non-FF rejection while confirm dialog is open does NOT wedge: settles not-applied, and after local integration /sync + push + /finish succeed!
		let collabPushed2 = false;
		const recFlow3c = createFlow(makeHost(wt, {
			sessionId: () => "rec3c",
			processInstanceId: "rec3c",
			ui: {
				hasUI: true,
				notify: () => {},
				confirm: async () => {
					if (!collabPushed2) {
						collabPushed2 = true;
						await writeFile(join(collabDir, "diverged2.txt"), "diverged 2\n");
						await git(collabDir, ["add", "diverged2.txt"]);
						await git(collabDir, ["-c", "user.name=C", "-c", "user.email=c@e.invalid", "commit", "-m", "collab: diverged 2"]);
						await git(collabDir, ["push", "origin", "feat/push-feat"]);
					}
					return true;
				},
				select: async () => undefined,
				input: async () => undefined,
			},
			confirm: async () => true,
		}));
		await recFlow3b.dispose({ clean: true });
		flows.splice(flows.indexOf(recFlow3b), 1);
		flows.push(recFlow3c);
		await recFlow3c.lifecycle({ type: "session_start" });
		await expect(recFlow3c.request({ kind: "push" }, "live-diverged")).rejects.toThrow(/Integrate remote feature branch then retry/i);
		expect(recFlow3c.context().view?.pendingPush).toBeNull();
		expect(recFlow3c.context().view?.readiness).toBe("ready");
		expect(recFlow3c.context().view?.operations.some(o => o.type === "git-push" && o.status === "settled" && o.outcome === "not-applied" && o.receipt?.reference?.startsWith("remote-moved-head-not-contained:"))).toBe(true);

		// Integrate remote feature branch locally (without any manual state.json edits), then /feat-flow-sync, push, and /feat-flow-finish all proceed!
		await git(wt, ["fetch", repo.bareDir, "feat/push-feat"]);
		await git(wt, ["-c", "user.name=A", "-c", "user.email=a@e.invalid", "merge", "-s", "ours", "--no-edit", "FETCH_HEAD"]);
		const headIntegrated = (await git(wt, ["rev-parse", "HEAD"])).trim();
		await recFlow3c.command("sync", "");
		const postIntPush = await recFlow3c.request({ kind: "push" }, "push-after-integrate");
		expect(postIntPush.view.readiness).toBe("ready");
		expect((await git(repo.bareDir, ["rev-parse", "refs/heads/feat/push-feat"])).trim()).toBe(headIntegrated);
		await recFlow3c.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-push");
		await recFlow3c.command("finish", "");
		expect(recFlow3c.context().phase).toBe("delivered");
		expect(recFlow3c.beforeTool({ toolCallId: "deliv-alias", toolName: "bash", input: { command: "git p origin feat/push-feat" } })).toMatchObject({ allow: false, reason: "delivered-remote-mutation-blocked" });
		expect(recFlow3c.beforeTool({ toolCallId: "deliv-bang", toolName: "bash", input: { command: "git ship" } })).toMatchObject({ allow: false, reason: "delivered-remote-mutation-blocked" });

		// 6) Unrelated unknown operation (e.g. github-pr) CANNOT be settled by push!
		await recFlow3c.dispose({ clean: true });
		flows.splice(flows.indexOf(recFlow3c), 1);
		const crashK4 = await openRun({ repo: { ...crashLoc, runId: "push-feat", branch: "feat/push-feat", remote: "origin", prBase: "main", privateStartRef: "refs/omp-feat-flow/start/push-feat", startSha: crashView0.startSha, currentIntegrationSha: crashView0.currentIntegrationSha } as never, runId: "push-feat", buildId: "b", mode: "owner", binding: crashBinding });
		const unrelatedPrOp = { id: "pr-unrelated", type: "github-pr" as const, target: "personal/push-repo#feat/push-feat", intentDigest: "4".repeat(64) };
		await crashK4.apply({ kind: "operation.prepare", operation: unrelatedPrOp }, crashBinding);
		await crashK4.apply({ kind: "operation.dispatch", operationId: unrelatedPrOp.id }, crashBinding);
		await crashK4.apply({ kind: "operation.unknown", operationId: unrelatedPrOp.id, reason: "pr crashed" }, crashBinding);
		await crashK4.dispose({ clean: true });

		const recFlow4 = createFlow(makeHost(wt, {
			sessionId: () => "rec4",
			processInstanceId: "rec4",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => undefined },
		}));
		flows.push(recFlow4);
		await recFlow4.lifecycle({ type: "session_start" });
		await expect(recFlow4.request({ kind: "push" }, "push-blocked-by-sync")).rejects.toThrow(/Unsettled non-push external operations/i);
		expect(buildStageWidget(recFlow4.context().view!, undefined).lines[0]).toContain("gh:alice");
		const brief = buildRecoveryBrief(recFlow4.context().view!, { head: headIntegrated, logOneline: [], dirtyFiles: [] }, null);
		expect(brief).toContain("GitHub Identity: alice@");
	});
}, 30_000);
test("orphan prepared git-push without pendingPush recovers after owner authorization without wedging push, sync, or finish", async () => {
	const root = await mkdtemp(join(tmpdir(), "omp-ff-orphan-prep-"));
	tempDirs.push(root);
	const repo = await initBareAndCheckout(root, "personal", "orphan-repo");
	const TOKEN = "gho_ORPHAN_TOKEN_999";
	const server = await startMultiRepoHttpsServer({
		"/personal/orphan-repo.git": { bareDir: repo.bareDir, expectedUser: "alice", expectedToken: TOKEN },
	});
	const ghEnv = await createFakeGhEnv({
		hosts: { [server.hostPort]: [{ login: "alice", active: true, state: "success" }] },
		tokens: { [`${server.hostPort}:alice`]: TOKEN },
		usersByToken: { [TOKEN]: { login: "alice" } },
		reposByToken: { [TOKEN]: { "personal/orphan-repo": { status: 200, permissions: { pull: true, push: true } } } },
	});
	await git(repo.sourceDir, ["remote", "set-url", "origin", `https://${server.hostPort}/personal/orphan-repo.git`]);
	const loc = await inspectRepository(repo.sourceDir);
	await saveProject(loc.commonDir, {
		schemaVersion: 2,
		git: { remote: "origin", startRef: "origin/main", prBase: "main", worktreeRoot: "../wts" },
		github: { host: server.hostPort, repository: "personal/orphan-repo", account: "alice" },
		linear: null,
	}, 0);

	await withEnv({
		PATH: `${ghEnv.binDir}:${process.env.PATH ?? ""}`,
		GIT_SSL_CAINFO: server.caCertPath,
		OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1",
		OMP_FEAT_FLOW_WORKSPACE_HOST: "none",
	}, async () => {
		const launcher = createFlow(makeHost(repo.sourceDir, { sessionId: () => "lo", processInstanceId: "lo" }));
		flows.push(launcher);
		await launcher.command("start", "orphan-run");
		const wt = (await discoverRuns(loc.commonDir, repo.sourceDir)).runs[0]!.worktree;

		const wtFlow = createFlow(makeHost(wt, {
			sessionId: () => "so",
			processInstanceId: "po",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => undefined },
		}));
		flows.push(wtFlow);
		await wtFlow.lifecycle({ type: "session_start" });
		await wtFlow.request({ kind: "propose", content: "Orphan recovery", scope: "f.txt" }, "prop-o");
		await wtFlow.command("approve", "");
		await writeFile(join(wt, "f.txt"), "v1\n");
		await git(wt, ["add", "f.txt"]);
		await git(wt, ["-c", "user.name=A", "-c", "user.email=a@e.invalid", "commit", "-m", "feat: v1"]);
		const head1 = (await git(wt, ["rev-parse", "HEAD"])).trim();
		await wtFlow.dispose({ clean: true });
		flows.splice(flows.indexOf(wtFlow), 1);

		// Simulate legacy/crash state immediately after operation.prepare with NO pendingPush and unclean shutdown!
		const wtLoc = await inspectRepository(wt);
		const crashBinding = { processInstanceId: "po-crash", sessionId: "so-crash", contextEpoch: 0 };
		const crashK = await openRun({
			repo: {
				...wtLoc,
				runId: "orphan-run",
				branch: "feat/orphan-run",
				remote: "origin",
				prBase: "main",
				privateStartRef: "refs/omp-feat-flow/start/orphan-run",
				startSha: (await git(wt, ["rev-parse", "refs/omp-feat-flow/start/orphan-run"])).trim(),
				currentIntegrationSha: (await git(wt, ["rev-parse", "refs/omp-feat-flow/start/orphan-run"])).trim(),
			} as never,
			runId: "orphan-run",
			buildId: "b",
			mode: "owner",
			binding: crashBinding,
		});
		const orphanOp = { id: "push-orphan-prepared", type: "git-push" as const, target: "personal/orphan-repo#feat/orphan-run", intentDigest: "9".repeat(64) };
		await crashK.apply({ kind: "operation.prepare", operation: orphanOp }, crashBinding);
		// Unclean dispose (no clean: true) simulates crash right after operation.prepare!
		await crashK.dispose();

		const recFlow = createFlow(makeHost(wt, {
			sessionId: () => "so-rec",
			processInstanceId: "po-rec",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => undefined },
		}));
		flows.push(recFlow);
		await recFlow.lifecycle({ type: "session_start" });
		expect(recFlow.context().view?.pendingPush).toBeNull();
		expect(recFlow.context().waitingReason).toBe("owner-authorization-required");

		// Cannot push before owner authorization (readiness/ownership fence preserved)!
		await expect(recFlow.request({ kind: "push" }, "push-before-auth")).rejects.toThrow(/Recovery is blocked/i);

		// Reopen + authorize normally via /feat-flow-start, then controlled push, /sync, and /finish all succeed!
		await recFlow.command("start", "");
		expect(recFlow.context().view?.readiness).toBe("ready");

		const pushOut = await recFlow.request({ kind: "push" }, "push-after-orphan");
		expect(pushOut.advisory).toContain("Pushed feat/orphan-run");
		expect(pushOut.view.pendingPush).toBeNull();
		expect(pushOut.view.operations.find(o => o.id === orphanOp.id)).toMatchObject({
			status: "settled",
			outcome: "not-applied",
			receipt: { reference: "cancelled-before-dispatch" },
		});
		expect((await git(repo.bareDir, ["rev-parse", "refs/heads/feat/orphan-run"])).trim()).toBe(head1);

		// Verify atomic push.prepare rejects mismatched operation/type in RunKernel directly.
		const revBeforeInvalid = recFlow.context().revision!;
		await recFlow.dispose({ clean: true });
		flows.splice(flows.indexOf(recFlow), 1);
		const checkK = await openRun({
			repo: {
				...wtLoc,
				runId: "orphan-run",
				branch: "feat/orphan-run",
				remote: "origin",
				prBase: "main",
				privateStartRef: "refs/omp-feat-flow/start/orphan-run",
				startSha: pushOut.view.startSha,
				currentIntegrationSha: pushOut.view.currentIntegrationSha,
			} as never,
			runId: "orphan-run",
			buildId: "b",
			mode: "owner",
			binding: { processInstanceId: "po-check", sessionId: "so-check", contextEpoch: 0 },
		});
		kernels.push(checkK);
		await expect(checkK.apply({
			kind: "push.prepare",
			operation: { id: "bad-push", type: "git-push", target: "personal/orphan-repo#feat/orphan-run", intentDigest: "8".repeat(64) },
			pendingPush: { operationId: "different-id", remote: "origin", branch: "feat/orphan-run", targetHead: head1, expectedRemoteTip: head1, repository: "personal/orphan-repo" },
		}, { processInstanceId: "po-check", sessionId: "so-check", contextEpoch: 0 })).rejects.toThrow(/matching git-push operation/i);
		expect(checkK.inspect().revision).toBeGreaterThanOrEqual(revBeforeInvalid);
		await checkK.dispose({ clean: true });
		kernels.pop();

		// /feat-flow-sync and /feat-flow-finish remain completely usable!
		const finishFlow = createFlow(makeHost(wt, {
			sessionId: () => "so-fin",
			processInstanceId: "po-fin",
			ui: { hasUI: true, notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => undefined },
		}));
		flows.push(finishFlow);
		await finishFlow.lifecycle({ type: "session_start" });
		await finishFlow.command("sync", "");
		await finishFlow.request({ kind: "ready_for_delivery", selfTest: "passed" }, "rfd-orphan");
		await finishFlow.command("finish", "");
		expect(finishFlow.context().phase).toBe("delivered");
	});
}, 20_000);


test("extension tool registration validates push: true without arbitrary params and tool_call closes post-delivery confirm bypass", async () => {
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

	const origCwd = process.cwd();
	process.chdir(fixture.source);
	try {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		let toolDef: { name: string; parameters: z.ZodTypeAny; execute: (id: string, params: unknown) => Promise<unknown> } | null = null;
		const pi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => { handlers.set(name, fn); },
			registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => { commands.set(name, def); },
			registerTool: (def: { name: string; parameters: z.ZodTypeAny; execute: (id: string, params: unknown) => Promise<unknown> }) => { toolDef = def; },
			getActiveTools: () => [],
			setModel: async () => true,
			setThinkingLevel: () => {},
			sendMessage: () => {},
			logger: { info: () => {} },
			zod: z,
			pi: {},
		};
		featFlow(pi as never);

		const ctx = {
			hasUI: true,
			cwd: fixture.source,
			agent: { kind: "main" as const, id: "Main", name: "main", depth: 0 },
			sessionManager: { getSessionId: () => "ext-push-sess" },
			models: { current: () => ({ provider: "p", id: "m" }), list: () => [{ provider: "p", id: "m" }, { provider: "r", id: "reviewer-m" }], resolve: () => ({ provider: "p", id: "m" }) },
			modelRegistry: { getApiKeyForProvider: async () => "sk-test" },
			getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
			isIdle: () => true,
			ui: { notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => undefined, setStatus: () => {}, setWidget: () => {} },
		};

		await withEnv({ OMP_FEAT_FLOW_WORKSPACE_HOST: "none", OMP_FEAT_FLOW_SKIP_USER_ONBOARDING: "1" }, async () => {
			await commands.get("feat-flow-start")!.handler("ext-push-run", ctx);
			const wt = join(fixture.root, "wts", "ext-push-run");
			process.chdir(wt);

			// Schema rejects push: false or arbitrary params!
			expect(() => toolDef!.parameters.parse({ push: false })).toThrow();
			expect(() => toolDef!.parameters.parse({ push: { remote: "evil" } })).toThrow();
			expect(() => toolDef!.parameters.parse({ push: true })).not.toThrow();

			const wtHandlers = new Map<string, (...args: unknown[]) => unknown>();
			const wtCommands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
			let wtToolDef: { execute: (id: string, params: unknown) => Promise<unknown> } | null = null;
			featFlow({
				on: (name: string, fn: (...args: unknown[]) => unknown) => { wtHandlers.set(name, fn); },
				registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => { wtCommands.set(name, def); },
				registerTool: (def: { execute: (id: string, params: unknown) => Promise<unknown> }) => { wtToolDef = def; },
				getActiveTools: () => [],
				setModel: async () => true,
				setThinkingLevel: () => {},
				sendMessage: () => {},
				logger: { info: () => {} },
				zod: z,
				pi: {},
			} as never);
			const wtCtx = { ...ctx, cwd: wt, sessionManager: { getSessionId: () => "wt-sess" } };
			await (wtHandlers.get("session_start") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_start" }, wtCtx);
			try {
				// Propose & approve
				await wtToolDef!.execute("p1", { proposalContent: "test", proposalScope: "a.txt" });
				await wtCommands.get("feat-flow-approve")!.handler("", wtCtx);
				await writeFile(join(wt, "a.txt"), "hello\n");
				await git(wt, ["add", "a.txt"]);
				await git(wt, ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "commit", "-m", "feat: a"]);

				// tool_call blocks raw bash git push even when hasUI=true (no confirm bypass), and hints feat_flow_request({ push: true })!
				const toolCall = wtHandlers.get("tool_call") as (e: unknown, c: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;
				const blocked = await toolCall({ toolCallId: "tc-push", toolName: "bash", input: { command: "git push origin feat/ext-push-run" } }, wtCtx);
				expect(blocked?.block).toBe(true);
				expect(blocked?.reason).toContain("feat_flow_request({ push: true })");

				// Controlled push via feat_flow_request({ push: true }) works!
				const pushRes = await wtToolDef!.execute("req-push", { push: true }) as { content: Array<{ text: string }> };
				expect(pushRes.content[0]?.text).toContain("accepted:");
				const pushedSha = (await git(fixture.origin, ["rev-parse", "refs/heads/feat/ext-push-run"])).trim();
				expect(pushedSha).toBe((await git(wt, ["rev-parse", "HEAD"])).trim());
			} finally {
				await (wtHandlers.get("session_shutdown") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_shutdown" }, wtCtx);
				await (handlers.get("session_shutdown") as (e: unknown, c: unknown) => Promise<void>)({ type: "session_shutdown" }, ctx);
			}
		});
	} finally {
		process.chdir(origCwd);
	}
});
