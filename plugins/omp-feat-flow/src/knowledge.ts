import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

export interface KnowledgeCandidate {
	/** Path relative to the project root. */
	path: string;
	/** The full intended content of the file. */
	proposed: string;
	/** Why this correction is warranted by a recurring, observed failure. */
	reason: string;
}

export interface KnowledgeRequest {
	root: string;
	candidates: KnowledgeCandidate[];
}

export interface KnowledgeChange {
	path: string;
	status: "modified" | "created";
	diff: string[];
}

export interface KnowledgeProposal {
	change: boolean;
	reason: string;
	changes: KnowledgeChange[];
}

/** A trailing newline is one empty tail element on both sides; it is not a content change. */
function lines(text: string): string[] {
	const parts = text.split("\n");
	if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	return parts;
}

function lineDiff(before: string[], after: string[]): string[] {
	let prefix = 0;
	while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
	let suffix = 0;
	while (
		suffix < before.length - prefix
		&& suffix < after.length - prefix
		&& before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
	) {
		suffix += 1;
	}
	const bMid = before.slice(prefix, before.length - suffix);
	const aMid = after.slice(prefix, after.length - suffix);
	if (bMid.length === 0 && aMid.length === 0) return [];
	if (bMid.length * aMid.length > 250_000) {
		return [...bMid.map(line => `-${line}`), ...aMid.map(line => `+${line}`)];
	}
	const m = bMid.length;
	const n = aMid.length;
	const dp: number[] = new Array((m + 1) * (n + 1)).fill(0);
	for (let i = m - 1; i >= 0; i -= 1) {
		const row = i * (n + 1);
		const nextRow = (i + 1) * (n + 1);
		for (let j = n - 1; j >= 0; j -= 1) {
			dp[row + j] = bMid[i] === aMid[j]
				? 1 + dp[nextRow + j + 1]!
				: Math.max(dp[nextRow + j]!, dp[row + j + 1]!);
		}
	}
	const diff: string[] = [];
	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (bMid[i] === aMid[j]) {
			i += 1;
			j += 1;
		} else if (dp[(i + 1) * (n + 1) + j]! >= dp[i * (n + 1) + j + 1]!) {
			diff.push(`-${bMid[i]!}`);
			i += 1;
		} else {
			diff.push(`+${aMid[j]!}`);
			j += 1;
		}
	}
	while (i < m) { diff.push(`-${bMid[i]!}`); i += 1; }
	while (j < n) { diff.push(`+${aMid[j]!}`); j += 1; }
	return diff;
}

/**
 * A correction is proposed only when a real file would actually change and the caller names a concrete
 * recurring failure. Empty requests produce no documentation, no glossary and no new rules.
 */
export async function proposeKnowledge(request: KnowledgeRequest): Promise<KnowledgeProposal> {
	if (request.candidates.length === 0) {
		return { change: false, reason: "Nothing in the current project knowledge is contradicted by observed evidence.", changes: [] };
	}
	const root = await realpath(resolve(request.root));
	const changes: KnowledgeChange[] = [];
	for (const candidate of request.candidates) {
		if (!candidate.reason.trim()) throw new Error(`${candidate.path}: a knowledge correction needs its concrete reason.`);
		const target = resolve(join(root, candidate.path));
		if (!target.startsWith(root + sep)) throw new Error(`${candidate.path} escapes the project root.`);
		// Resolve the nearest existing ancestor (and the file itself if present) to block symlink escapes.
		let probe = target;
		while (probe !== root && probe !== dirname(probe)) {
			const stat = await lstat(probe).catch(() => null);
			if (stat) {
				const realTarget = await realpath(probe);
				if (realTarget !== root && !realTarget.startsWith(root + sep)) {
					throw new Error(`${candidate.path} escapes the project root via symlink.`);
				}
				break;
			}
			probe = dirname(probe);
		}
		const existing = await readFile(target, "utf8").catch(() => null);
		if (existing === candidate.proposed) continue;
		const diff = existing === null ? lines(candidate.proposed).map(line => `+${line}`)
			: lineDiff(lines(existing), lines(candidate.proposed));
		if (diff.length === 0) continue;
		changes.push({ path: relative(root, target), status: existing === null ? "created" : "modified", diff });
	}
	if (changes.length === 0) {
		return { change: false, reason: "The proposed content already matches the existing files; no correction is warranted.", changes: [] };
	}
	return { change: true, reason: `${changes.length} file(s) would change; the diff needs explicit approval.`, changes };
}
