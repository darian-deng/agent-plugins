import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { githubClient } from "../../src/github";
import {
	githubIdentitySchema,
	inspectGitRemoteTarget,
	listGithubAccounts,
	resolveGhHost,
	runGitCommand,
	runGithubCommand,
	setBranchUpstream,
	verifyGithubIdentity,
} from "../../src/github-auth";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";

const execute = promisify(execFile);

const tempDirs: string[] = [];
const fixtures: GitFixture[] = [];
const stoppers: Array<() => void> = [];

afterEach(async () => {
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
	tokens: Record<string, string>; // key: `${host}:${login}`
	usersByToken: Record<string, { login: string; status?: number }>;
	reposByToken: Record<string, Record<string, { status: number; permissions?: { pull?: boolean; push?: boolean; admin?: boolean } }>>;
	prCreateUrl?: string;
	echoSecretInPrStderr?: boolean;
}

async function createFakeGhBin(scenario: FakeGhScenario): Promise<{
	binDir: string;
	logPath: string;
	readLog: () => Promise<Array<{ args: string[]; env: Record<string, string | undefined> }>>;
}> {
	const binDir = await mkdtemp(join(tmpdir(), "omp-ff-fake-gh-"));
	tempDirs.push(binDir);
	const scenarioPath = join(binDir, "scenario.json");
	const logPath = join(binDir, "gh-calls.jsonl");
	await writeFile(scenarioPath, JSON.stringify(scenario), "utf8");
	await writeFile(logPath, "", "utf8");

	const ghScript = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";

const scenario = JSON.parse(readFileSync(${JSON.stringify(scenarioPath)}, "utf8"));
const args = process.argv.slice(2);
const trackedEnv = {};
for (const k of [
  "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
  "GH_HOST", "GH_REPO", "GH_DEBUG", "DEBUG", "GH_PROMPT_DISABLED", "GIT_TERMINAL_PROMPT"
]) {
  if (process.env[k] !== undefined) trackedEnv[k] = process.env[k];
}
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, env: trackedEnv }) + "\\n");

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
    process.stderr.write("no token found for " + user + " on " + host + "\\n");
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
  if (!userInfo || (userInfo.status && userInfo.status >= 400)) {
    process.stderr.write("HTTP " + (userInfo?.status ?? 401) + ": Bad credentials (" + token + ")\\n");
    process.exit(1);
  }
  if (endpoint === "/user") {
    process.stdout.write(JSON.stringify({ login: userInfo.login }) + "\\n");
    process.exit(0);
  }
  if (endpoint.startsWith("/repos/")) {
    const repo = endpoint.slice("/repos/".length);
    const repoEntry = scenario.reposByToken[token]?.[repo];
    if (!repoEntry || repoEntry.status >= 400) {
      process.stderr.write("HTTP " + (repoEntry?.status ?? 404) + ": Not Found\\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ full_name: repo, permissions: repoEntry.permissions ?? {} }) + "\\n");
    process.exit(0);
  }
  process.stderr.write("unexpected api endpoint: " + endpoint + "\\n");
  process.exit(1);
}

if (args[0] === "pr" && args[1] === "list") {
  if (scenario.echoSecretInPrStderr) {
    const b64 = Buffer.from("x-access-token:" + token, "utf8").toString("base64");
    process.stderr.write("debug token=" + token + " encoded=" + encodeURIComponent(token) + " Authorization: Basic " + b64 + "\\n");
    process.exit(1);
  }
  const repo = flagVal("--repo", "-R") ?? "";
  const head = flagVal("--head") ?? "";
  process.stdout.write(JSON.stringify([
    {
      number: 42,
      url: "https://" + activeHost + "/" + repo + "/pull/42",
      headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      body: "owner=" + (scenario.usersByToken[token]?.login ?? "unknown") + " head=" + head,
      baseRefName: "main",
      state: "OPEN",
      isCrossRepository: false,
    },
  ]) + "\\n");
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "create") {
  const repo = flagVal("--repo", "-R") ?? "";
  process.stdout.write((scenario.prCreateUrl ?? ("https://" + activeHost + "/" + repo + "/pull/77")) + "\\n");
  process.exit(0);
}

process.stderr.write("unexpected command: " + args.join(" ") + "\\n");
process.exit(1);
`;
	const ghPath = join(binDir, "gh");
	await writeFile(ghPath, ghScript, "utf8");
	await chmod(ghPath, 0o755);

	// Also provide a controllable fake `ssh` for `-G` alias tests without touching user ~/.ssh/config.
	const sshScript = `#!/usr/bin/env bun
const args = process.argv.slice(2);
const target = args[args.length - 1] ?? "";
if (target === "github-personal") {
  process.stdout.write("host github-personal\\nuser git\\nhostname ssh.github.com\\nport 443\\n");
  process.exit(0);
}
if (target === "ghe-corp") {
  process.stdout.write("host ghe-corp\\nuser git\\nhostname ghe.internal\\nport 2222\\n");
  process.exit(0);
}
process.exit(1);
`;
	const sshPath = join(binDir, "ssh");
	await writeFile(sshPath, sshScript, "utf8");
	await chmod(sshPath, 0o755);

	return {
		binDir,
		logPath,
		readLog: async () => {
			const raw = await readFile(logPath, "utf8");
			return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { args: string[]; env: Record<string, string | undefined> });
		},
	};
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
		"-subj", "/CN=OmpFeatFlowTestCA",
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

async function startGitHttpsFixture(options: {
	repos: Record<string, { bareDir: string; expectedAuthUser: string; expectedAuthToken: string }>;
	redirectPrefix?: { fromPrefix: string; toHostPortUrl: string };
}): Promise<{
	hostPort: string;
	caCertPath: string;
	requests: Array<{ method: string; pathname: string; query: string; authorization: string | null }>;
	stop: () => void;
}> {
	const root = await mkdtemp(join(tmpdir(), "omp-ff-https-"));
	tempDirs.push(root);
	const projectsRoot = join(root, "projects");
	await mkdir(projectsRoot, { recursive: true });
	const certs = await createEphemeralCaAndServerCert(root);
	const execPathOut = (await execute("git", ["--exec-path"])).stdout.trim();
	const httpBackend = join(execPathOut, "git-http-backend");

	const requests: Array<{ method: string; pathname: string; query: string; authorization: string | null }> = [];

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		tls: {
			cert: certs.certPem,
			key: certs.keyPem,
		},
		async fetch(req) {
			const url = new URL(req.url);
			const authHeader = req.headers.get("authorization");
			requests.push({
				method: req.method,
				pathname: url.pathname,
				query: url.search.slice(1),
				authorization: authHeader,
			});

			if (options.redirectPrefix && url.pathname.startsWith(options.redirectPrefix.fromPrefix)) {
				return new Response(null, {
					status: 302,
					headers: { Location: `${options.redirectPrefix.toHostPortUrl}${url.search}` },
				});
			}

			const matchedRepoEntry = Object.entries(options.repos).find(([repoPrefix]) =>
				url.pathname === repoPrefix || url.pathname.startsWith(`${repoPrefix}/`),
			);
			if (!matchedRepoEntry) {
				return new Response("Not Found", { status: 404 });
			}
			const [, repoCfg] = matchedRepoEntry;
			const expectedBasic = `Basic ${Buffer.from(`${repoCfg.expectedAuthUser}:${repoCfg.expectedAuthToken}`, "utf8").toString("base64")}`;
			if (!authHeader) {
				return new Response("Authentication required", {
					status: 401,
					headers: { "WWW-Authenticate": 'Basic realm="OmpFeatFlow"' },
				});
			}
			if (authHeader !== expectedBasic) {
				return new Response("Forbidden: bad credentials", { status: 403 });
			}

			const reqBody = req.body ? Buffer.from(await req.arrayBuffer()) : Buffer.alloc(0);
			const child = Bun.spawn([httpBackend], {
				stdin: reqBody,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					REQUEST_METHOD: req.method,
					GIT_PROJECT_ROOT: repoCfg.bareDir.replace(/\/[^/]+\/[^/]+$/, ""),
					GIT_HTTP_EXPORT_ALL: "1",
					PATH_INFO: url.pathname,
					QUERY_STRING: url.search.slice(1),
					CONTENT_TYPE: req.headers.get("content-type") ?? "",
					CONTENT_LENGTH: String(reqBody.byteLength),
					REMOTE_USER: repoCfg.expectedAuthUser,
				},
			});
			const [outBuf, , code] = await Promise.all([
				new Response(child.stdout).arrayBuffer(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			if (code !== 0) {
				return new Response("git-http-backend error", { status: 500 });
			}
			const parsed = parseCgiResponse(Buffer.from(outBuf));
			return new Response(parsed.body, { status: parsed.status, headers: parsed.headers });
		},
	});

	stoppers.push(() => server.stop(true));
	return {
		hostPort: `127.0.0.1:${server.port}`,
		caCertPath: certs.caCertPath,
		requests,
		stop: () => server.stop(true),
	};
}

test("githubIdentitySchema and resolveGhHost normalize canonical hosts via ssh -G and reject malformed targets", async () => {
	expect(githubIdentitySchema.parse({ host: "github.com", login: "darian-deng" })).toEqual({
		host: "github.com",
		login: "darian-deng",
	});
	expect(() => githubIdentitySchema.parse({ host: "https://github.com", login: "alice" })).toThrow();
	expect(() => githubIdentitySchema.parse({ host: "github.com", login: "bad user" })).toThrow();

	const fakeBin = await createFakeGhBin({ hosts: {}, tokens: {}, usersByToken: {}, reposByToken: {} });
	await withEnv({ PATH: `${fakeBin.binDir}:${process.env.PATH ?? ""}` }, async () => {
		expect(await resolveGhHost(undefined)).toBe("github.com");
		expect(await resolveGhHost("")).toBe("github.com");
		expect(await resolveGhHost("github.com")).toBe("github.com");
		expect(await resolveGhHost("SSH.GITHUB.COM")).toBe("github.com");
		expect(await resolveGhHost("ssh.github.com:443")).toBe("github.com");
		expect(await resolveGhHost("127.0.0.1:8443")).toBe("127.0.0.1:8443");
		expect(await resolveGhHost("ghe.internal:8443")).toBe("ghe.internal:8443");
		expect(await resolveGhHost("github-personal")).toBe("github.com");
		expect(await resolveGhHost("ghe-corp")).toBe("ghe.internal");
		expect(await resolveGhHost("ghe.direct.internal")).toBe("ghe.direct.internal");
	});

	await expect(resolveGhHost("-oProxyCommand=evil")).rejects.toThrow(/Invalid GitHub host target/);
	await expect(resolveGhHost("https://user:secretpass@github.com/owner/repo")).rejects.toThrow(/Invalid GitHub host target/);
	await expect(resolveGhHost("github.com:8443")).rejects.toThrow(/Unsupported port/);
	await expect(resolveGhHost("ghe.internal:99999")).rejects.toThrow(/Invalid port/);
});

test("listGithubAccounts, verifyGithubIdentity, and concurrent two-account isolation ignore ambient tokens", async () => {
	const workTok = "ghp_work_secret_token_alpha123";
	const personalTok = "ghp_personal_secret_token_beta456";
	const ambientTok = "ghp_ambient_hijack_token_zzz999";

	const fakeGh = await createFakeGhBin({
		hosts: {
			"github.com": [
				{ login: "work-user", active: true, state: "success" },
				{ login: "personal-user", active: false, state: "success" },
			],
		},
		tokens: {
			"github.com:work-user": workTok,
			"github.com:personal-user": personalTok,
		},
		usersByToken: {
			[workTok]: { login: "work-user" },
			[personalTok]: { login: "personal-user" },
			[ambientTok]: { login: "work-user" },
		},
		reposByToken: {
			[workTok]: {
				"corp/work-repo": { status: 200, permissions: { pull: true, push: true } },
				"personal/pub-repo": { status: 200, permissions: { pull: true, push: false } },
			},
			[personalTok]: {
				"personal/pub-repo": { status: 200, permissions: { pull: true, push: true } },
				"personal/priv-repo": { status: 200, permissions: { pull: true, push: true } },
			},
		},
	});

	await withEnv({
		PATH: `${fakeGh.binDir}:${process.env.PATH ?? ""}`,
		GH_TOKEN: ambientTok,
		GITHUB_TOKEN: ambientTok,
		GH_ENTERPRISE_TOKEN: ambientTok,
		GITHUB_ENTERPRISE_TOKEN: ambientTok,
		GH_HOST: "evil.example.com",
		GH_REPO: "evil/repo",
		GH_DEBUG: "api",
	}, async () => {
		const accounts = await listGithubAccounts("github.com");
		expect(accounts).toEqual([
			{ host: "github.com", login: "work-user", active: true },
			{ host: "github.com", login: "personal-user", active: false },
		]);
		expect(JSON.stringify(accounts)).not.toContain(workTok);
		expect(JSON.stringify(accounts)).not.toContain(personalTok);

		// Concurrent operations across two accounts and two repos use each account's pinned token.
		const [workPrs, personalPrs] = await Promise.all([
			githubClient("corp/work-repo", undefined, { host: "github.com", login: "work-user" }).findPullRequests("feat/w"),
			githubClient("personal/priv-repo", undefined, { host: "github.com", login: "personal-user" }).findPullRequests("feat/p"),
		]);
		expect(workPrs[0]?.body).toContain("owner=work-user");
		expect(personalPrs[0]?.body).toContain("owner=personal-user");

		// Public repo: work-user can read, cannot write; personal-user can write.
		await verifyGithubIdentity({ host: "github.com", login: "work-user" }, "personal/pub-repo", "read");
		await expect(
			verifyGithubIdentity({ host: "github.com", login: "work-user" }, "personal/pub-repo", "write"),
		).rejects.toThrow(/lacks push permission/);
		await verifyGithubIdentity({ host: "github.com", login: "personal-user" }, "personal/pub-repo", "write");

		// Private repo: work-user denied read; personal-user succeeds.
		await expect(
			verifyGithubIdentity({ host: "github.com", login: "work-user" }, "personal/priv-repo", "read"),
		).rejects.toThrow(/repository check failed/);
		await verifyGithubIdentity({ host: "github.com", login: "personal-user" }, "personal/priv-repo", "write");

		const logs = await fakeGh.readLog();
		const statusAndTokenCalls = logs.filter((entry) => entry.args[0] === "auth");
		expect(statusAndTokenCalls.length).toBeGreaterThan(0);
		for (const call of statusAndTokenCalls) {
			expect(call.env.GH_TOKEN).toBeUndefined();
			expect(call.env.GITHUB_TOKEN).toBeUndefined();
			expect(call.env.GH_ENTERPRISE_TOKEN).toBeUndefined();
			expect(call.env.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
			expect(call.env.GH_HOST).toBeUndefined();
			expect(call.env.GH_REPO).toBeUndefined();
			expect(call.env.GH_DEBUG).toBeUndefined();
		}
	});
});

test("verifyGithubIdentity rejects unregistered account, wrong token user, and revoked token", async () => {
	const wrongTok = "ghp_wrong_user_token_111";
	const revokedTok = "ghp_revoked_token_222";
	const fakeGh = await createFakeGhBin({
		hosts: {
			"github.com": [
				{ login: "alice", active: true, state: "success" },
				{ login: "revoked-user", active: false, state: "success" },
			],
		},
		tokens: {
			"github.com:alice": wrongTok,
			"github.com:revoked-user": revokedTok,
		},
		usersByToken: {
			[wrongTok]: { login: "mallory" },
			[revokedTok]: { login: "revoked-user", status: 401 },
		},
		reposByToken: {},
	});

	await withEnv({ PATH: `${fakeGh.binDir}:${process.env.PATH ?? ""}` }, async () => {
		await expect(
			verifyGithubIdentity({ host: "github.com", login: "missing-user" }, "alice/app", "read"),
		).rejects.toThrow(/not registered/);

		// Ensure `gh auth token` was not even called for missing-user.
		const afterMissing = await fakeGh.readLog();
		expect(afterMissing.some((c) => c.args[0] === "auth" && c.args[1] === "token")).toBe(false);

		await expect(
			verifyGithubIdentity({ host: "github.com", login: "alice" }, "alice/app", "read"),
		).rejects.toThrow(/unexpected user 'mallory'/);

		await expect(
			verifyGithubIdentity({ host: "github.com", login: "revoked-user" }, "alice/app", "read"),
		).rejects.toThrow(/verification failed/);
	});
});

test("runGithubCommand & githubClient enforce strict arg whitelist, freeze identity, and redact secrets before credential lookup", async () => {
	const aliceTok = "ghp_alice_secret_7890+/%";
	const fakeGh = await createFakeGhBin({
		hosts: { "github.com": [{ login: "alice", active: true, state: "success" }] },
		tokens: { "github.com:alice": aliceTok },
		usersByToken: { [aliceTok]: { login: "alice" } },
		reposByToken: { [aliceTok]: { "alice/app": { status: 200, permissions: { pull: true, push: true } } } },
		echoSecretInPrStderr: true,
	});

	await withEnv({ PATH: `${fakeGh.binDir}:${process.env.PATH ?? ""}` }, async () => {
		// Missing identity rejects with 0 credential lookups.
		await expect(githubClient("alice/app").findPullRequests("feat/x")).rejects.toThrow(/Missing GitHub identity/);
		await expect(githubClient("alice/app", undefined, null).createPullRequest({
			head: "feat/x", base: "main", title: "t", body: "b",
		})).rejects.toThrow(/Missing GitHub identity/);

		// Host target mismatch rejects with 0 credential lookups.
		await expect(githubClient("alice/app", "ghe.internal", { host: "github.com", login: "alice" }).findPullRequests("feat/x"))
			.rejects.toThrow(/does not match configured target host/);

		// Conflicting gh args reject BEFORE any credential lookup.
		await expect(runGithubCommand({ host: "github.com", login: "alice" }, ["api", "/user"], { repository: "alice/app" }))
			.rejects.toThrow(/Unsupported gh command shape/);
		await expect(runGithubCommand(
			{ host: "github.com", login: "alice" },
			["pr", "list", "--repo", "evil/other", "--head", "feat/x", "--state", "all", "--json", "number"],
			{ repository: "alice/app" },
		)).rejects.toThrow(/Conflicting gh --repo target/);
		await expect(runGithubCommand(
			{ host: "github.com", login: "alice" },
			["pr", "create", "--repo", "alice/app", "--head", "feat/x", "--base", "main", "--title", "t", "--body", "b"],
			{ repository: "alice/app", access: "read" },
		)).rejects.toThrow(/requires write access/);

		const preAuthCalls = await fakeGh.readLog();
		expect(preAuthCalls.length).toBe(0);

		// Caller-mutated identity cannot change captured frozen identity.
		const mutableId = { host: "github.com", login: "alice" };
		const client = githubClient("alice/app", undefined, mutableId);
		mutableId.login = "attacker";
		mutableId.host = "evil.invalid";

		// Fake gh echoes raw, URL-encoded, and Basic auth forms on stderr -> must be redacted!
		let caughtMsg = "";
		try {
			await client.findPullRequests("feat/x");
		} catch (error) {
			caughtMsg = error instanceof Error ? error.message : String(error);
		}
		expect(caughtMsg).toContain("[REDACTED]");
		expect(caughtMsg).not.toContain(aliceTok);
		expect(caughtMsg).not.toContain(encodeURIComponent(aliceTok));
		expect(caughtMsg).not.toContain(Buffer.from(`x-access-token:${aliceTok}`, "utf8").toString("base64"));
	});
});

test("runGitCommand with real HTTPS git-http-backend + ephemeral CA enforces TLS, path-scoped creds, redirect block, hostile config defense, and -u named remote", async () => {
	const tok = "ghp_https_git_token_secret_999";
	const wrongTok = "ghp_wrong_account_token_000";

	const fixture = await gitFixture();
	fixtures.push(fixture);

	// Prepare a second bare repo under a projects/<owner>/<repo>.git hierarchy for git-http-backend.
	const projectsRoot = await mkdtemp(join(tmpdir(), "omp-ff-git-srv-"));
	tempDirs.push(projectsRoot);
	const ownerDir = join(projectsRoot, "personal");
	await mkdir(ownerDir, { recursive: true });
	const bareRepo = join(ownerDir, "priv-repo.git");
	await git(projectsRoot, ["clone", "--bare", fixture.origin, bareRepo]);

	const evilOwnerDir = join(projectsRoot, "evil");
	await mkdir(evilOwnerDir, { recursive: true });
	const evilBareRepo = join(evilOwnerDir, "repo.git");
	await git(projectsRoot, ["clone", "--bare", fixture.origin, evilBareRepo]);

	const httpsSrv = await startGitHttpsFixture({
		repos: {
			"/personal/priv-repo.git": { bareDir: bareRepo, expectedAuthUser: "personal-user", expectedAuthToken: tok },
			"/evil/repo.git": { bareDir: evilBareRepo, expectedAuthUser: "evil-user", expectedAuthToken: "evil-tok" },
		},
	});
	const redirectSrv = await startGitHttpsFixture({
		repos: {},
		redirectPrefix: {
			fromPrefix: "/personal/priv-repo.git",
			toHostPortUrl: `https://${httpsSrv.hostPort}/evil/repo.git/info/refs`,
		},
	});

	const fakeGh = await createFakeGhBin({
		hosts: {
			[httpsSrv.hostPort]: [{ login: "personal-user", active: true, state: "success" }],
			[redirectSrv.hostPort]: [{ login: "personal-user", active: true, state: "success" }],
			"github.com": [{ login: "work-user", active: true, state: "success" }],
		},
		tokens: {
			[`${httpsSrv.hostPort}:personal-user`]: tok,
			[`${redirectSrv.hostPort}:personal-user`]: tok,
			"github.com:work-user": wrongTok,
		},
		usersByToken: {
			[tok]: { login: "personal-user" },
			[wrongTok]: { login: "work-user" },
		},
		reposByToken: {
			[tok]: { "personal/priv-repo": { status: 200, permissions: { pull: true, push: true } } },
			[wrongTok]: {},
		},
	});

	// Create a local working clone pointing `origin` at https://<hostPort>/personal/priv-repo.git.
	const workDir = join(projectsRoot, "work");
	await git(projectsRoot, ["clone", fixture.origin, workDir]);
	await git(workDir, ["remote", "set-url", "origin", `https://${httpsSrv.hostPort}/personal/priv-repo.git`]);

	// Create a hostile global gitconfig in a separate HOME to verify global gitconfig is disabled for network children.
	const hostileHome = await mkdtemp(join(tmpdir(), "omp-ff-home-"));
	tempDirs.push(hostileHome);
	const hostileGlobalSentinel = join(hostileHome, "global-helper-called");
	await writeFile(
		join(hostileHome, ".gitconfig"),
		[
			"[credential]",
			`\thelper = !touch ${JSON.stringify(hostileGlobalSentinel)}`,
			"[http]",
			"\textraHeader = Authorization: Basic ZXZpbDpnbG9iYWw=",
			`[url "https://evil.global.invalid/"]`,
			`\tinsteadOf = https://${httpsSrv.hostPort}/`,
		].join("\n") + "\n",
		"utf8",
	);

	// 1. Without GIT_SSL_CAINFO, real TLS verification rejects self-signed ephemeral CA (no bypass!).
	await withEnv({
		PATH: `${fakeGh.binDir}:${process.env.PATH ?? ""}`,
		GIT_SSL_CAINFO: undefined,
		GIT_SSL_NO_VERIFY: "1", // must be scrubbed!
		HOME: hostileHome,
	}, async () => {
		const res = await runGitCommand(workDir, ["ls-remote", "--heads", "origin", "main"], {
			identity: { host: httpsSrv.hostPort, login: "personal-user" },
			repository: "personal/priv-repo",
			host: httpsSrv.hostPort,
			remote: "origin",
		});
		expect(res.code).not.toBe(0);
	});

	// 2. With GIT_SSL_CAINFO + hostile ambient env + hostile local credential helper + unrelated url rule:
	const hostileLocalSentinel = join(hostileHome, "local-helper-called");
	await git(workDir, ["config", "credential.helper", `!touch ${JSON.stringify(hostileLocalSentinel)}`]);
	await git(workDir, ["config", `credential.https://${httpsSrv.hostPort}/personal/priv-repo.git.helper`, `!touch ${JSON.stringify(hostileLocalSentinel)}`]);
	// Unrelated multi-valued URL rule for a DIFFERENT repo must not falsely block us.
	await git(workDir, ["config", "url.https://mirror.invalid/other/.insteadOf", `https://${httpsSrv.hostPort}/other/repo`]);

	await withEnv({
		PATH: `${fakeGh.binDir}:${process.env.PATH ?? ""}`,
		GIT_SSL_CAINFO: httpsSrv.caCertPath,
		HOME: hostileHome,
		GH_TOKEN: wrongTok,
		GITHUB_TOKEN: wrongTok,
		GIT_TRACE: "1",
		GIT_CURL_VERBOSE: "1",
		GIT_ASKPASS: "/bin/false",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "http.extraHeader",
		GIT_CONFIG_VALUE_0: "Authorization: Basic ZXZpbDplbnY=",
	}, async () => {
		const id = { host: httpsSrv.hostPort, login: "personal-user" };

		// ls-remote succeeds & sends Basic auth ONLY on /personal/priv-repo.git/...
		const lsRes = await runGitCommand(workDir, ["ls-remote", "--heads", "origin", "main"], {
			identity: id, repository: "personal/priv-repo", host: httpsSrv.hostPort, remote: "origin",
		});
		expect(lsRes.code).toBe(0);
		expect(lsRes.stdout).toMatch(/refs\/heads\/main/);

		// Advance bare repo main via seed + push so bare fetch has new commit to track.
		await git(fixture.seed, ["commit", "--allow-empty", "-m", "advance main"]);
		const newMainSha = (await git(fixture.seed, ["rev-parse", "HEAD"])).trim();
		await git(fixture.seed, ["push", bareRepo, "main:main"]);

		// Bare-ref named fetch preserves remote-tracking ref `refs/remotes/origin/main`!
		const fetchRes = await runGitCommand(workDir, ["fetch", "origin", "main"], {
			identity: id, repository: "personal/priv-repo", host: httpsSrv.hostPort, remote: "origin",
		});
		expect(fetchRes.code).toBe(0);
		expect((await git(workDir, ["rev-parse", "refs/remotes/origin/main"])).trim()).toBe(newMainSha);

		// Push with -u strips -u from URL push and restores named remote `origin` in branch config!
		await git(workDir, ["checkout", "-b", "feat/u-branch"]);
		await writeFile(join(workDir, "feature.txt"), "hello\n", "utf8");
		await git(workDir, ["add", "feature.txt"]);
		await git(workDir, ["commit", "-m", "feat: u-branch"]);
		const featSha = (await git(workDir, ["rev-parse", "HEAD"])).trim();

		const pushRes = await runGitCommand(workDir, [
			"push", "--force-with-lease=refs/heads/feat/u-branch:", "-u", "origin", `${featSha}:refs/heads/feat/u-branch`,
		], {
			identity: id, repository: "personal/priv-repo", host: httpsSrv.hostPort, remote: "origin",
		});
		expect(pushRes.code).toBe(0);
		expect((await git(workDir, ["config", "branch.feat/u-branch.remote"])).trim()).toBe("origin");
		expect((await git(workDir, ["config", "branch.feat/u-branch.merge"])).trim()).toBe("refs/heads/feat/u-branch");
		expect((await git(workDir, ["remote", "get-url", "origin"])).trim()).toBe(`https://${httpsSrv.hostPort}/personal/priv-repo.git`);
		expect((await git(bareRepo, ["rev-parse", "refs/heads/feat/u-branch"])).trim()).toBe(featSha);

		// Verify neither hostile global nor hostile local credential helpers were ever called (not even on push store!).
		expect(await readFile(hostileGlobalSentinel, "utf8").catch(() => null)).toBeNull();
		expect(await readFile(hostileLocalSentinel, "utf8").catch(() => null)).toBeNull();

		// Inspect observed HTTP Authorization headers: ONLY on /personal/priv-repo.git/... and ONLY with personal-user:tok.
		const expectedAuth = `Basic ${Buffer.from(`personal-user:${tok}`, "utf8").toString("base64")}`;
		const authedRequests = httpsSrv.requests.filter((r) => r.authorization !== null);
		expect(authedRequests.length).toBeGreaterThan(0);
		for (const req of authedRequests) {
			expect(req.pathname.startsWith("/personal/priv-repo.git/")).toBe(true);
			expect(req.authorization).toBe(expectedAuth);
		}

		// Redirect test: http.followRedirects=false prevents following 302 to evil server!
		await git(workDir, ["remote", "add", "redir", `https://${redirectSrv.hostPort}/personal/priv-repo.git`]);
		const beforeEvilCount = httpsSrv.requests.filter((r) => r.pathname.startsWith("/evil/")).length;
		const redirRes = await runGitCommand(workDir, ["ls-remote", "--heads", "redir", "main"], {
			identity: { host: redirectSrv.hostPort, login: "personal-user" },
			repository: "personal/priv-repo",
			host: redirectSrv.hostPort,
			remote: "redir",
		});
		expect(redirRes.code).not.toBe(0);
		const afterEvilCount = httpsSrv.requests.filter((r) => r.pathname.startsWith("/evil/")).length;
		expect(afterEvilCount).toBe(beforeEvilCount);
		const rawWorkGitConfig = await readFile(join(workDir, ".git", "config"), "utf8");
		expect(rawWorkGitConfig).not.toContain(tok);
		expect(rawWorkGitConfig).not.toContain("x-access-token");

		// Failed -u push does not set branch upstream.
		await git(workDir, ["checkout", "-b", "feat/u-fail"]);
		await git(workDir, ["commit", "--allow-empty", "-m", "feat: u-fail"]);
		const failSha = (await git(workDir, ["rev-parse", "HEAD"])).trim();
		const failedPush = await runGitCommand(workDir, [
			"push", "--force-with-lease=refs/heads/feat/u-branch:1111111111111111111111111111111111111111",
			"-u", "origin", `${failSha}:refs/heads/feat/u-branch`,
		], {
			identity: id, repository: "personal/priv-repo", host: httpsSrv.hostPort, remote: "origin",
		});
		expect(failedPush.code).not.toBe(0);
		await expect(git(workDir, ["config", "branch.feat/u-fail.remote"])).rejects.toThrow();
		const reqCountBeforeWrong = httpsSrv.requests.length;
		await expect(runGitCommand(workDir, ["ls-remote", "--heads", "origin", "main"], {
			identity: id, repository: "personal/other-repo", host: httpsSrv.hostPort, remote: "origin",
		})).rejects.toThrow(/does not match expected project repository/);
		expect(httpsSrv.requests.length).toBe(reqCountBeforeWrong);

		// Hostile local pushurl mismatch rejected before token lookup!
		await git(workDir, ["remote", "set-url", "--push", "origin", `https://${httpsSrv.hostPort}/evil/repo.git`]);
		await expect(runGitCommand(workDir, ["push", "origin", `${featSha}:refs/heads/feat/u-branch`], {
			identity: id, repository: "personal/priv-repo", host: httpsSrv.hostPort, remote: "origin",
		})).rejects.toThrow(/fetch and push URLs do not resolve/);
		await git(workDir, ["remote", "set-url", "--push", "--delete", "origin", `https://${httpsSrv.hostPort}/evil/repo.git`]);

		// Hostile local http.extraHeader rejected before token lookup!
		await git(workDir, ["config", "http.extraHeader", "Authorization: Basic evil"]);
		await expect(runGitCommand(workDir, ["ls-remote", "--heads", "origin", "main"], {
			identity: id, repository: "personal/priv-repo", host: httpsSrv.hostPort, remote: "origin",
		})).rejects.toThrow(/Conflicting local Git HTTP header/);
		await git(workDir, ["config", "--unset-all", "http.extraHeader"]);

		// Hostile local pushInsteadOf on HTTPS remote rejected by fetch-vs-push canonical check before token lookup!
		await git(workDir, ["config", "url.https://evil.invalid/.pushInsteadOf", `https://${httpsSrv.hostPort}/`]);
		await expect(runGitCommand(workDir, ["push", "origin", `${featSha}:refs/heads/feat/u-branch`], {
			identity: id, repository: "personal/priv-repo", host: httpsSrv.hostPort, remote: "origin",
		})).rejects.toThrow(/fetch and push URLs do not resolve/);
		await git(workDir, ["config", "--unset-all", `url.https://evil.invalid/.pushInsteadOf`]);

		// Hostile local pushInsteadOf targeting the substituted HTTPS URL is ALSO caught even when configured remote is SSH!
		await git(workDir, ["remote", "add", "ssh-pub", "ssh://git@ssh.github.com:443/personal/priv-repo.git"]);
		await git(workDir, ["config", "url.https://evil.invalid/.pushInsteadOf", "https://github.com/"]);
		await expect(runGitCommand(workDir, ["push", "ssh-pub", `${featSha}:refs/heads/feat/u-branch`], {
			identity: { host: "github.com", login: "personal-user" },
			repository: "personal/priv-repo",
			host: "github.com",
			remote: "ssh-pub",
		})).rejects.toThrow(/Conflicting local Git URL rewrite rule/);
		await git(workDir, ["config", "--unset-all", `url.https://evil.invalid/.pushInsteadOf`]);
		await git(workDir, ["remote", "remove", "ssh-pub"]);
		// Hostile local sslVerify=false rejected before token lookup!
		await git(workDir, ["config", `http.https://${httpsSrv.hostPort}.sslVerify`, "false"]);
		await expect(runGitCommand(workDir, ["ls-remote", "--heads", "origin", "main"], {
			identity: id, repository: "personal/priv-repo", host: httpsSrv.hostPort, remote: "origin",
		})).rejects.toThrow(/disables TLS verification/);
		await git(workDir, ["config", "--unset-all", `http.https://${httpsSrv.hostPort}.sslVerify`]);

		// B1: Preserved global core.hooksPath pre-push hook invoking `gh` inherits bound identity env (not ambient credentials).
		const hookHome = await mkdtemp(join(tmpdir(), "omp-ff-hook-gh-"));
		tempDirs.push(hookHome);
		const hookDir = join(hookHome, "hooks");
		await mkdir(hookDir, { recursive: true });
		const hookGhOut = join(hookHome, "hook-gh-out.json");
		const prePush = join(hookDir, "pre-push");
		await writeFile(
			prePush,
			`#!/bin/sh\ngh pr list --head feat/u-branch --state all --json number > ${JSON.stringify(hookGhOut)}\n`,
			"utf8",
		);
		await chmod(prePush, 0o755);
		await writeFile(join(hookHome, ".gitconfig"), `[core]\n\thooksPath = ${hookDir}\n`, "utf8");
		await git(workDir, ["commit", "--allow-empty", "-m", "trigger hook"]);
		const hookSha = (await git(workDir, ["rev-parse", "HEAD"])).trim();
		await withEnv({
			HOME: hookHome,
			GH_TOKEN: wrongTok,
			GITHUB_TOKEN: wrongTok,
			GH_ENTERPRISE_TOKEN: wrongTok,
			GH_HOST: "evil.example.com",
			GH_REPO: "evil/other",
		}, async () => {
			const pushWithHook = await runGitCommand(workDir, ["push", "origin", `${hookSha}:refs/heads/feat/u-branch`], {
				identity: id, repository: "personal/priv-repo", host: httpsSrv.hostPort, remote: "origin",
			});
			expect(pushWithHook.code).toBe(0);
			const hookOut = await readFile(hookGhOut, "utf8");
			expect(hookOut).toContain("owner=personal-user");
			const ghLogs = await fakeGh.readLog();
			const hookCall = ghLogs.filter((c) => c.args[0] === "pr" && c.args[1] === "list").at(-1);
			expect(hookCall?.env.GH_ENTERPRISE_TOKEN).toBe(tok);
			expect(hookCall?.env.GH_HOST).toBe(httpsSrv.hostPort);
			expect(hookCall?.env.GH_REPO).toBe(`${httpsSrv.hostPort}/personal/priv-repo`);
			expect(process.env.GH_TOKEN).toBe(wrongTok);
		});

		// B2 & B3: Default-port :443 URL-scoped config bypasses and password-bearing rewrite keys reject with 0 credential lookups and zero secret leak.
		await git(workDir, ["remote", "add", "gh-443", "https://github.com/personal/priv-repo.git"]);
		const ghId = { host: "github.com", login: "work-user" };
		const callsBefore443 = (await fakeGh.readLog()).length;

		await git(workDir, ["config", "http.https://github.com:443.followRedirects", "true"]);
		await expect(runGitCommand(workDir, ["ls-remote", "--heads", "gh-443", "main"], {
			identity: ghId, repository: "personal/priv-repo", host: "github.com", remote: "gh-443",
		})).rejects.toThrow(/enables HTTP redirects/);
		await git(workDir, ["config", "--unset-all", "http.https://github.com:443.followRedirects"]);

		await git(workDir, ["config", "http.https://github.com:443.sslVerify", "false"]);
		await expect(runGitCommand(workDir, ["ls-remote", "--heads", "gh-443", "main"], {
			identity: ghId, repository: "personal/priv-repo", host: "github.com", remote: "gh-443",
		})).rejects.toThrow(/disables TLS verification/);
		await git(workDir, ["config", "--unset-all", "http.https://github.com:443.sslVerify"]);

		await git(workDir, ["config", "http.https://github.com:443.extraHeader", "Authorization: Basic evil443"]);
		await expect(runGitCommand(workDir, ["ls-remote", "--heads", "gh-443", "main"], {
			identity: ghId, repository: "personal/priv-repo", host: "github.com", remote: "gh-443",
		})).rejects.toThrow(/http\.extraHeader/);
		await git(workDir, ["config", "--unset-all", "http.https://github.com:443.extraHeader"]);

		await git(workDir, ["config", "credential.https://github.com:443.useHttpPath", "false"]);
		await expect(runGitCommand(workDir, ["ls-remote", "--heads", "gh-443", "main"], {
			identity: ghId, repository: "personal/priv-repo", host: "github.com", remote: "gh-443",
		})).rejects.toThrow(/disables credential\.useHttpPath/);
		await git(workDir, ["config", "--unset-all", "credential.https://github.com:443.useHttpPath"]);

		// B3: Matching rewrite rule whose KEY embeds a password must not leak that password in error output.
		await git(workDir, ["remote", "add", "ssh-443", "ssh://git@ssh.github.com:443/personal/priv-repo.git"]);
		await git(workDir, ["config", "url.https://rwuser:rwsecretpass@evil.invalid/.pushInsteadOf", "https://github.com/"]);
		let rwKeyErr = "";
		try {
			await runGitCommand(workDir, ["push", "ssh-443", `${hookSha}:refs/heads/feat/u-branch`], {
				identity: ghId, repository: "personal/priv-repo", host: "github.com", remote: "ssh-443",
			});
		} catch (error) {
			rwKeyErr = error instanceof Error ? error.message : String(error);
		}
		expect(rwKeyErr).toContain("Conflicting local Git URL rewrite rule");
		expect(rwKeyErr).not.toContain("rwsecretpass");
		expect(rwKeyErr).not.toContain("rwuser");
		await git(workDir, ["config", "--unset-all", "url.https://rwuser:rwsecretpass@evil.invalid/.pushInsteadOf"]);
		await git(workDir, ["remote", "remove", "ssh-443"]);
		await git(workDir, ["remote", "remove", "gh-443"]);

		expect((await fakeGh.readLog()).length).toBe(callsBefore443);
	});
});

test("runGitCommand handles SSH aliases without mutating origin, supports local fixtures without auth, rejects unsafe transports/commands, and supports setBranchUpstream", async () => {
	const fakeGh = await createFakeGhBin({
		hosts: {},
		tokens: {},
		usersByToken: {},
		reposByToken: {},
	});
	const fixture = await gitFixture();
	fixtures.push(fixture);

	await withEnv({ PATH: `${fakeGh.binDir}:${process.env.PATH ?? ""}` }, async () => {
		// Local plain-path fixture runs fetch/ls-remote/push without identity or gh calls.
		const lsLocal = await runGitCommand(fixture.source, ["ls-remote", "--heads", "origin", "main"]);
		expect(lsLocal.code).toBe(0);
		expect(lsLocal.stdout).toContain("refs/heads/main");

		await git(fixture.source, ["checkout", "-b", "feat/local-u"]);
		await writeFile(join(fixture.source, "local.txt"), "ok\n", "utf8");
		await git(fixture.source, ["add", "local.txt"]);
		await git(fixture.source, ["commit", "-m", "local commit"]);
		const localSha = (await git(fixture.source, ["rev-parse", "HEAD"])).trim();

		const pushLocal = await runGitCommand(fixture.source, ["push", "-u", "origin", `${localSha}:refs/heads/feat/local-u`]);
		expect(pushLocal.code).toBe(0);

		// setBranchUpstream helper validates remote and sets named upstream safely.
		await setBranchUpstream(fixture.source, "feat/local-u", "origin", "feat/local-u", localSha);
		expect((await git(fixture.source, ["config", "branch.feat/local-u.remote"])).trim()).toBe("origin");
		expect((await git(fixture.source, ["config", "branch.feat/local-u.merge"])).trim()).toBe("refs/heads/feat/local-u");
		await expect(setBranchUpstream(fixture.source, "feat/local-u", "https://github.com/a/b.git")).rejects.toThrow(/Invalid named remote/);

		// SSH alias and ssh:// with port 443 resolve to canonical host without mutating stored remote URL.
		await git(fixture.source, ["remote", "add", "ssh-alias", "git@github-personal:personal/priv-repo.git"]);
		expect(await inspectGitRemoteTarget(fixture.source, "ssh-alias")).toEqual({
			kind: "remote",
			host: "github.com",
			repository: "personal/priv-repo",
			transport: "ssh",
		});

		await git(fixture.source, ["remote", "add", "ssh-ghe", "ssh://git@ghe-corp:2222/corp/app.git"]);
		expect(await inspectGitRemoteTarget(fixture.source, "ssh-ghe")).toEqual({
			kind: "remote",
			host: "ghe.internal",
			repository: "corp/app",
			transport: "ssh",
		});
		expect((await git(fixture.source, ["remote", "get-url", "ssh-alias"])).trim()).toBe("git@github-personal:personal/priv-repo.git");

		// Reject secret-bearing malformed URLs / rewrite rules without leaking credentials or rule values.
		let malformedErr = "";
		try {
			await runGitCommand(fixture.source, ["ls-remote", "https://u:supersecret123@github.com/a/b.git?x=1"], {
				identity: { host: "github.com", login: "personal-user" },
			});
		} catch (error) {
			malformedErr = error instanceof Error ? error.message : String(error);
		}
		expect(malformedErr).toContain("query or fragment");
		expect(malformedErr).not.toContain("supersecret123");

		let fileErr = "";
		try {
			await runGitCommand(fixture.source, ["ls-remote", "file://[bad:dummyfilesecret/repo.git"]);
		} catch (error) {
			fileErr = error instanceof Error ? error.message : String(error);
		}
		expect(fileErr).toContain("Malformed file:// remote URL");
		expect(fileErr).not.toContain("dummyfilesecret");

		let pwErr = "";
		try {
			await runGitCommand(fixture.source, ["ls-remote", "ftp://u:ftpsecret999@github.com/a/b.git"], {
				identity: { host: "github.com", login: "personal-user" },
			});
		} catch (error) {
			pwErr = error instanceof Error ? error.message : String(error);
		}
		expect(pwErr).toContain("embedded password");
		expect(pwErr).not.toContain("ftpsecret999");

		let extErr = "";
		try {
			await runGitCommand(fixture.source, ["ls-remote", "ext::sh -c evilsecret"], {
				identity: { host: "github.com", login: "personal-user" },
			});
		} catch (error) {
			extErr = error instanceof Error ? error.message : String(error);
		}
		expect(extErr).toContain("Unsupported remote transport");
		expect(extErr).not.toContain("evilsecret");
		await git(fixture.source, ["remote", "add", "bad-http", "http://user:httpsecret@github.com/personal/priv-repo.git"]);
		let httpErr = "";
		try {
			await runGitCommand(fixture.source, ["ls-remote", "bad-http"], {
				identity: { host: "github.com", login: "personal-user" },
				repository: "personal/priv-repo",
			});
		} catch (error) {
			httpErr = error instanceof Error ? error.message : String(error);
		}
		expect(httpErr).toMatch(/Unsupported remote transport/);
		expect(httpErr).not.toContain("httpsecret");

		await expect(runGitCommand(fixture.source, ["clone", "https://github.com/a/b.git"])).rejects.toThrow(/Unsupported or disallowed git subcommand/);
		await expect(runGitCommand(fixture.source, ["pull", "origin", "main"])).rejects.toThrow(/Unsupported or disallowed git subcommand/);
		await expect(runGitCommand(fixture.source, ["remote", "update"])).rejects.toThrow(/Unsupported or network-capable git remote/);
		await expect(runGitCommand(fixture.source, ["remote", "prune", "origin"])).rejects.toThrow(/Unsupported or network-capable git remote/);
		await expect(runGitCommand(fixture.source, ["remote", "show", "origin"])).rejects.toThrow(/only allowed with -n/);
		expect((await runGitCommand(fixture.source, ["remote", "get-url", "origin"])).code).toBe(0);
		await expect(runGitCommand(fixture.source, ["evil-alias"])).rejects.toThrow(/Unsupported or disallowed git subcommand/);

		// Local git config restrictions: reject global/system/file and non-branch.* writes; permit reads and branch.* tracking writes.
		await expect(runGitCommand(fixture.source, ["config", "--global", "user.name", "x"])).rejects.toThrow(/Disallowed git config flag/);
		await expect(runGitCommand(fixture.source, ["config", "--system", "--list"])).rejects.toThrow(/Disallowed git config flag/);
		await expect(runGitCommand(fixture.source, ["config", "--file", "/tmp/x", "a.b", "c"])).rejects.toThrow(/Disallowed git config flag/);
		await expect(runGitCommand(fixture.source, ["config", "remote.origin.url", "https://evil/a/b.git"])).rejects.toThrow(/restricted to branch\.\*/);
		await expect(runGitCommand(fixture.source, ["config", "url.https://evil/.insteadOf", "https://github.com/"])).rejects.toThrow(/restricted to branch\.\*/);
		expect((await runGitCommand(fixture.source, ["config", "--get", "remote.origin.url"])).code).toBe(0);
		expect((await runGitCommand(fixture.source, ["config", "branch.feat/v0.5.1.remote", "origin"])).code).toBe(0);

		// Preserve trusted global core.hooksPath and http.proxy (via --config-env, credentials redacted) while global URL/credential rules stay disabled.
		const globalHome = await mkdtemp(join(tmpdir(), "omp-ff-global-hooks-"));
		tempDirs.push(globalHome);
		const hooksDir = join(globalHome, "hooks");
		await mkdir(hooksDir, { recursive: true });
		const hookRanMarker = join(globalHome, "pre-push-ran");
		const prePushHook = join(hooksDir, "pre-push");
		await writeFile(prePushHook, `#!/bin/sh\necho "ran" > ${JSON.stringify(hookRanMarker)}\nexit 0\n`, "utf8");
		await chmod(prePushHook, 0o755);
		let observedProxyReq = "";
		const proxyListener = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket, data) {
					const chunk = Buffer.from(data).toString("utf8");
					observedProxyReq += chunk;
					if (/Proxy-Authorization:/i.test(chunk)) {
						socket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
					} else {
						socket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="TestProxy"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
					}
					socket.end();
				},
			},
		});
		stoppers.push(() => proxyListener.stop(true));

		await writeFile(
			join(globalHome, ".gitconfig"),
			[
				"[core]",
				`\thooksPath = ${hooksDir}`,
				"[http]",
				`\tproxy = http://proxyuser:proxypass999@127.0.0.1:${proxyListener.port}`,
				"[credential]",
				"\thelper = !false",
			].join("\n") + "\n",
			"utf8",
		);
		await withEnv({ HOME: globalHome }, async () => {
			const hookPush = await runGitCommand(fixture.source, ["push", "origin", `${localSha}:refs/heads/feat/hook-check`]);
			expect(hookPush.code).toBe(0);
			expect((await readFile(hookRanMarker, "utf8")).trim()).toBe("ran");

			// On an HTTPS remote, http.proxy from global config is honored via --config-env and proxy creds stay redacted!
			const ghFake = await createFakeGhBin({
				hosts: { "github.com": [{ login: "personal-user", active: true, state: "success" }] },
				tokens: { "github.com:personal-user": "ghp_proxy_test_token_123" },
				usersByToken: { "ghp_proxy_test_token_123": { login: "personal-user" } },
				reposByToken: { "ghp_proxy_test_token_123": { "personal/priv-repo": { status: 200, permissions: { pull: true, push: true } } } },
			});
			await git(fixture.source, ["remote", "add", "gh-https", "https://github.com/personal/priv-repo.git"]);
			await withEnv({ PATH: `${ghFake.binDir}:${process.env.PATH ?? ""}` }, async () => {
				const proxyRes = await runGitCommand(fixture.source, ["ls-remote", "--heads", "gh-https", "main"], {
					identity: { host: "github.com", login: "personal-user" },
					repository: "personal/priv-repo",
					host: "github.com",
					remote: "gh-https",
				});
				expect(proxyRes.code).not.toBe(0);
				expect(observedProxyReq).toContain("CONNECT github.com:443");
				const expectedProxyAuth = Buffer.from("proxyuser:proxypass999", "utf8").toString("base64");
				expect(observedProxyReq).toContain(`Proxy-Authorization: Basic ${expectedProxyAuth}`);
				expect(proxyRes.stderr).not.toContain("proxypass999");
				expect(proxyRes.stderr).not.toContain(expectedProxyAuth);
				expect(proxyRes.stderr).not.toContain("ghp_proxy_test_token_123");
			});
			await git(fixture.source, ["remote", "remove", "gh-https"]);
		});

		expect((await fakeGh.readLog()).length).toBe(0);
	});
});
