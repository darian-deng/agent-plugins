import type { PullRequestHandle } from "./delivery";
import { resolveGhHost, runGithubCommand, type GithubIdentity } from "./github-auth";

export interface GithubClient {
	findPullRequests(headBranch: string): Promise<PullRequestHandle[]>;
	createPullRequest(input: { head: string; base: string; title: string; body: string }): Promise<PullRequestHandle>;
}

const REPOSITORY_PATTERN = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;

/**
 * Real GitHub client bound to an explicit verified `identity`.
 * Captures and freezes `identity` at construction time; missing or mismatched identity rejects before auth use.
 */
export function githubClient(
	repository: string,
	host?: string,
	identity?: GithubIdentity | null,
): GithubClient {
	const capturedIdentity: GithubIdentity | null = identity
		? Object.freeze({ host: String(identity.host), login: String(identity.login) })
		: null;

	async function validateBinding(): Promise<GithubIdentity> {
		const cleanRepo = repository.trim();
		if (!cleanRepo || cleanRepo.includes("..") || !REPOSITORY_PATTERN.test(cleanRepo)) {
			throw new Error(`Invalid GitHub repository target: ${JSON.stringify(repository)}`);
		}
		if (!capturedIdentity) {
			throw new Error("Missing GitHub identity for githubClient; refusing to use ambient credentials.");
		}
		const identityHost = await resolveGhHost(capturedIdentity.host);
		if (host !== undefined && host.trim() !== "") {
			const targetHost = await resolveGhHost(host);
			if (targetHost !== identityHost) {
				throw new Error(`GitHub identity host '${identityHost}' does not match configured target host '${targetHost}'.`);
			}
		}
		return capturedIdentity;
	}

	return {
		async findPullRequests(headBranch) {
			const boundIdentity = await validateBinding();
			const res = await runGithubCommand(
				boundIdentity,
				[
					"pr", "list", "--repo", repository, "--head", headBranch, "--state", "all",
					"--json", "number,url,headRefOid,body,baseRefName,state,isCrossRepository",
				],
				{ repository, access: "read" },
			);
			if (res.code !== 0) {
				throw new Error(`gh pr list failed: ${res.stderr.slice(-400)}`);
			}
			return (JSON.parse(res.stdout) as Array<{
				number: number; url: string; headRefOid: string; body: string; baseRefName: string; state: string; isCrossRepository?: boolean;
			}>).map((pr) => ({
				number: pr.number,
				url: pr.url,
				headRefOid: pr.headRefOid,
				body: pr.body,
				base: pr.baseRefName,
				state: pr.state,
				...(pr.isCrossRepository !== undefined ? { isCrossRepository: pr.isCrossRepository } : {}),
			}));
		},
		async createPullRequest(input) {
			const boundIdentity = await validateBinding();
			const res = await runGithubCommand(
				boundIdentity,
				[
					"pr", "create", "--repo", repository, "--head", input.head, "--base", input.base, "--title", input.title, "--body", input.body,
				],
				{ repository, access: "write" },
			);
			if (res.code !== 0) {
				throw new Error(`gh pr create failed: ${res.stderr.slice(-400)}`);
			}
			const url = res.stdout.trim();
			const number = Number(/(\d+)\s*$/.exec(url)?.[1] ?? 0);
			if (!number) throw new Error(`gh pr create returned no pull request number: ${url.slice(0, 200)}`);
			return { number, url, headRefOid: "", body: input.body, base: input.base, state: "OPEN", isCrossRepository: false };
		},
	};
}
