import { readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export interface ResolveSessionArtifactsInput {
	sourceSessionId: string;
	ownerSessionId: string;
	currentSessionId: string;
	artifactsDir: string | null;
	sessionFile: string | undefined;
}

function projectArtifactRoot(path: string, project: string): string | null {
	const root = realpathSync(path);
	return dirname(root) === project && statSync(root).isDirectory() ? root : null;
}

/** Derives a host-only material capability from names, never from session JSONL contents. */
export function resolveSessionArtifacts(input: ResolveSessionArtifactsInput): string | null {
	if (!input.currentSessionId || input.currentSessionId !== input.ownerSessionId || !input.sessionFile) return null;
	const current = input.sourceSessionId === input.currentSessionId;
	if (current ? !input.artifactsDir : !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.sourceSessionId)) return null;
	try {
		const currentFile = realpathSync(input.sessionFile);
		if (!statSync(currentFile).isFile()) return null;
		const project = dirname(currentFile);
		if (current) {
			if (!currentFile.endsWith(".jsonl")) return null;
			const root = projectArtifactRoot(input.artifactsDir!, project);
			return root !== null && root === realpathSync(currentFile.slice(0, -".jsonl".length)) ? root : null;
		}
		const suffix = `_${input.sourceSessionId}.jsonl`;
		let match: string | undefined;
		for (const name of readdirSync(project)) {
			if (!name.endsWith(suffix)) continue;
			if (match !== undefined) return null;
			match = name;
		}
		if (match === undefined) return null;
		const sourceFile = realpathSync(join(project, match));
		if (dirname(sourceFile) !== project || !sourceFile.endsWith(".jsonl") || !statSync(sourceFile).isFile()) return null;
		return projectArtifactRoot(sourceFile.slice(0, -".jsonl".length), project);
	} catch (error) {
		if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}
