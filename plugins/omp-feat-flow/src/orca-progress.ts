import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { OrcaClient, type OrcaTarget } from "./orca-client";
import type { RunView } from "./run";
import type { Run } from "./workspace";

const nativeStatuses: Record<string, true> = { todo: true, "in-progress": true, "in-review": true, completed: true };

function canonical(path: string): string {
	if (!isAbsolute(path)) throw new Error("Expected an absolute Git/workspace path.");
	try { return realpathSync(path); } catch { return resolve(path); }
}

function httpsUrl(value: string): URL | null {
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url : null;
	} catch { return null; }
}

function linearUrl(value: string, identifier: string): string | null {
	const url = httpsUrl(value);
	const match = url?.pathname.match(/^\/[^/]+\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\/[^/]+)?\/?$/);
	return url?.host === "linear.app" && match?.[1]?.toUpperCase() === identifier.toUpperCase() ? url.href : null;
}

function settledIssueUrl(view: RunView): string | null {
	if (!view.issue) return null;
	for (const operation of view.operations) {
		if ((operation.type !== "linear-issue" && operation.type !== "linear-state") || operation.status !== "settled" || operation.outcome !== "applied" || !operation.receipt) continue;
		const reference = operation.receipt.reference;
		const direct = linearUrl(reference, view.issue);
		if (direct) return direct;
		try {
			const parsed: unknown = JSON.parse(reference);
			if (parsed && typeof parsed === "object" && "url" in parsed && typeof parsed.url === "string") {
				const url = linearUrl(parsed.url, view.issue);
				if (url) return url;
			}
		} catch { /* A receipt may be an identifier rather than a URL/JSON receipt. */ }
	}
	return null;
}

function prUrls(view: RunView): string[] {
	const github = view.project?.config.github;
	const receipt = view.deliveryReceipt;
	if (!github || !receipt || receipt.steps.pr !== "settled" || receipt.repository.toLowerCase() !== github.repository.toLowerCase()) return [];
	const configuredHost = httpsUrl(`https://${github.host ?? "github.com"}`);
	if (!configuredHost || configuredHost.pathname !== "/") return [];
	const candidates = receipt.pr ? [receipt.pr] : [];
	if (receipt.metadataVerified) candidates.push(...(receipt.pendingLinearFollowUps ?? []));
	const urls: string[] = [];
	for (const candidate of candidates) {
		const url = httpsUrl(candidate.url);
		if (!url || url.host !== configuredHost.host || !Number.isSafeInteger(candidate.number) || candidate.number <= 0) continue;
		if (url.pathname.toLowerCase() !== `/${github.repository}/pull/${candidate.number}`.toLowerCase()) continue;
		urls.push(url.href);
	}
	return [...new Set(urls)];
}

function summary(view: RunView): string {
	const slices = view.plan?.slices.map(slice => `${slice.id.replace(/[\x00-\x1f\x7f]/g, " ")}:${slice.status ?? "pending"}`) ?? [];
	return `${view.phase}; ${view.readiness}${view.pendingGate ? `; gate=${view.pendingGate.kind}` : ""}${slices.length ? `; slices=${slices.join(", ")}` : ""}`;
}

function mergeComment(comment: string, runId: string, status: string): string {
	const marker = `[omp-feat-flow:${runId}]`;
	const replacement = `${marker} ${status}`;
	let replaced = false;
	const lines = comment.split("\n").filter(line => {
		if (line !== marker && !(line.startsWith(marker) && /^\s/.test(line.slice(marker.length)))) return true;
		if (replaced) return false;
		replaced = true;
		return true;
	}).map(line => {
		if (line === marker || (line.startsWith(marker) && /^\s/.test(line.slice(marker.length)))) return replacement;
		return line;
	});
	if (replaced) return lines.join("\n");
	return `${comment}${comment && !comment.endsWith("\n") ? "\n" : ""}${replacement}`;
}

function warning(error: unknown, action: string): string {
	const detail = error instanceof Error ? error.message : "Unknown metadata failure";
	return `Orca progress ${action}: ${detail}`.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 400);
}

/** Best-effort native metadata projection; run/kernel state remains the source of truth. */
export class OrcaProgress {
	private readonly client: OrcaClient;
	private readonly metadata = new Map<string, string>();
	private readonly references = new Set<string>();
	private readonly successfulSources = new Map<string, string>();
	private readonly issueUrls = new Map<string, string>();

	constructor(private readonly run: Run, private readonly resolveIssueUrl?: (identifier: string) => Promise<string | null>) {
		this.client = new OrcaClient(run);
	}

	async sync(view: RunView, isOwner: boolean): Promise<string[]> {
		if (!isOwner || view.workspace?.host !== "orca") return [];
		const warnings: string[] = [];
		const report = (error: unknown, action: string) => { if (warnings.length < 3) warnings.push(warning(error, action)); };
		try {
			const workspace = view.workspace.orca;
			const receiptIssueUrl = settledIssueUrl(view);
			const pullRequests = prUrls(view);
			const source = JSON.stringify([
				view.worktree, view.commonDir, workspace.workspaceId, workspace.address?.environment, workspace.address?.worktree,
				workspace.identity, view.phase, view.readiness,
				view.pendingGate ? [view.pendingGate.kind, view.pendingGate.candidateDigest, view.pendingGate.afterSliceId] : null,
				view.plan?.slices.map(slice => [slice.id, slice.status ?? "pending"]), view.issue, receiptIssueUrl, pullRequests,
				view.deliveryReceipt?.steps.pr === "settled" ? [
					view.project?.config.github?.host, view.project?.config.github?.repository, view.deliveryReceipt.repository,
					view.deliveryReceipt.pr, view.deliveryReceipt.metadataVerified ? view.deliveryReceipt.pendingLinearFollowUps?.map(pr => [pr.number, pr.url]) : null,
				] : null,
			]);
			if (this.successfulSources.get(view.runId) === source) return [];
			// A failed newer projection may have partially changed metadata; never reuse an older success.
			this.successfulSources.delete(view.runId);
			const target = await this.client.show(view.worktree, workspace.address);
			if (target.id !== workspace.workspaceId || (workspace.identity !== undefined && target.identity !== workspace.identity)) {
				throw new Error("Saved workspace identity does not match the native route.");
			}
			await this.verifyGit(target, view.commonDir);
			const route = JSON.stringify([target.address, target.identity ?? null]);
			const metadataKey = JSON.stringify([route, view.runId]);
			const status = summary(view);
			const desiredStatus = view.phase === "delivered" ? "completed" : view.pendingGate ? "in-review" : "in-progress";
			const projection = JSON.stringify([status, desiredStatus]);
			const needsMetadata = this.metadata.get(metadataKey) !== projection;
			const urls: string[] = [];
			if (view.issue) {
				const issueKey = JSON.stringify([view.commonDir, view.runId, view.issue]);
				let issueUrl = receiptIssueUrl ?? this.issueUrls.get(issueKey) ?? null;
				if (!issueUrl) {
					try {
						const resolved = this.resolveIssueUrl ? await this.resolveIssueUrl(view.issue) : null;
						issueUrl = resolved ? linearUrl(resolved, view.issue) : null;
						if (issueUrl) this.issueUrls.set(issueKey, issueUrl);
						else report(new Error("No exact Linear issue URL is available; no reference was guessed."), "issue URL lookup");
					} catch (error) { report(error, "issue URL lookup"); }
				}
				if (issueUrl) urls.push(issueUrl);
			}
			urls.push(...pullRequests);
			const receipt = view.deliveryReceipt;
			if (receipt?.steps.pr === "settled") {
				const candidates = receipt.pr ? [receipt.pr] : [];
				if (receipt.metadataVerified) candidates.push(...(receipt.pendingLinearFollowUps ?? []));
				if (!receipt.pr || candidates.some(pr => !pullRequests.includes(httpsUrl(pr.url)?.href ?? ""))) {
					report(new Error("No verified project/host-matching URL is available for a settled PR reference."), "PR URL validation");
				}
			}
			const pendingUrls = urls.filter(url => !this.references.has(JSON.stringify([route, url])));
			if (!needsMetadata && pendingUrls.length === 0) {
				if (warnings.length === 0) this.successfulSources.set(view.runId, source);
				return warnings;
			}
			await this.client.preflight();
			if (needsMetadata) {
				const comment = mergeComment(target.comment ?? "", view.runId, status);
				const args = ["worktree", "set", "--worktree", target.address.worktree];
				if (comment !== (target.comment ?? "")) args.push("--comment", comment);
				if (target.workspaceStatus && Object.hasOwn(nativeStatuses, target.workspaceStatus) && target.workspaceStatus !== desiredStatus) {
					args.push("--workspace-status", desiredStatus);
				}
				try {
					if (args.length > 4) await this.client.call(args);
					this.metadata.set(metadataKey, projection);
				} catch (error) { report(error, "workspace update"); }
			}
			for (const url of pendingUrls) {
				try {
					await this.client.call(["reference", "add", url, "--worktree", target.address.worktree]);
					this.references.add(JSON.stringify([route, url]));
				} catch (error) { report(error, "reference update"); }
			}
			if (warnings.length === 0) this.successfulSources.set(view.runId, source);
		} catch (error) { report(error, "synchronization"); }
		return warnings;
	}

	private async verifyGit(target: OrcaTarget, expected: string): Promise<void> {
		const result = await this.run("git", ["-C", target.path, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
		if (result.code !== 0) throw new Error("Cannot verify the native workspace Git common directory.");
		if (canonical(result.stdout.trim()) !== canonical(expected)) throw new Error("Native workspace belongs to a different Git common directory.");
	}
}
