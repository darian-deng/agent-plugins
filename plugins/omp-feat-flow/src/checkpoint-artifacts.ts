import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface CheckpointText {
	currentState: string;
	remainingInSlice?: string | null | undefined;
	discoveries?: string[] | undefined;
	pendingQuestions?: string[] | undefined;
	lastVerification?: string | null | undefined;
}

export const CHECKPOINT_ARTIFACT_LIMITS = {
	files: 32, fileBytes: 256 * 1024, totalBytes: 2 * 1024 * 1024,
	uniqueReferences: 128, occurrencesPerText: 1024,
} as const;
// Non-ASCII characters (including CJK punctuation \u3000-\u303f/\uff00-\uffef and CJK ideographs) end a
// reference because ownedPath permits only ASCII [A-Za-z0-9_.-]+ segments; trailing ASCII . , ; : ! ? may
// belong to a file name, so they are trimmed instead.
const references = /\b(local|agent):\/\/(?:(?![,;](?:local|agent):\/\/)[^\s<>"'`\[\](){}\u0080-\uffff])+/g;
const referenceBudgetWarning = "UNSAVED: reference budget exceeded; additional references were not preserved";
const referenceBudgetMarker = "[UNSAVED: reference budget exceeded]";
const ephemeralSpillLogName = /^\d+\.log$/;
interface Reference { uri: string; kind: "local" | "agent"; name: string; dynamic: boolean; unsupportedSelector?: string }
interface ParsedReferenceToken { baseUri: string; queueKey: string; selector: string; trailing: string; unsupportedSelector: boolean }

function isEphemeralSpillLog(kind: string, name: string): boolean {
	return kind === "local" && ephemeralSpillLogName.test(name);
}

function isSafePositiveInt(raw: string): boolean {
	return /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw));
}

function isKnownLocalRangeList(raw: string): boolean {
	if (!raw) return false;
	for (const part of raw.split(",")) {
		if (!part) return false;
		if (part.startsWith("-")) {
			if (!isSafePositiveInt(part.slice(1))) return false;
			continue;
		}
		const plusIdx = part.indexOf("+");
		if (plusIdx > 0) {
			if (!isSafePositiveInt(part.slice(0, plusIdx)) || !isSafePositiveInt(part.slice(plusIdx + 1))) return false;
			continue;
		}
		const dashIdx = part.indexOf("-");
		if (dashIdx > 0) {
			const startStr = part.slice(0, dashIdx);
			const endStr = part.slice(dashIdx + 1);
			if (!isSafePositiveInt(startStr)) return false;
			if (endStr === "") continue;
			if (!isSafePositiveInt(endStr) || Number(endStr) < Number(startStr)) return false;
			continue;
		}
		if (!isSafePositiveInt(part)) return false;
	}
	return true;
}

function isKnownLocalReadSelector(selector: string): boolean {
	if (!selector.startsWith(":")) return false;
	const parts = selector.slice(1).split(":");
	if (parts.length === 1) return parts[0] === "raw" || isKnownLocalRangeList(parts[0]!);
	if (parts.length === 2) {
		if (parts[0] === "raw") return isKnownLocalRangeList(parts[1]!);
		if (parts[1] === "raw") return isKnownLocalRangeList(parts[0]!);
	}
	return false;
}

function parseReferenceToken(raw: string): ParsedReferenceToken {
	const trimmed = raw.replace(/[.,;:!?]+$/, "");
	const trailing = raw.slice(trimmed.length);
	const schemeEnd = trimmed.indexOf("://");
	if (schemeEnd > 0) {
		const kind = trimmed.slice(0, schemeEnd);
		const rest = trimmed.slice(schemeEnd + 3);
		const sepIdx = rest.search(/[:?]/);
		if (sepIdx > 0) {
			const basePart = rest.slice(0, sepIdx);
			const selectorPart = rest.slice(sepIdx);
			// Never strip selectors containing path separators, null bytes, or traversal — let base validation throw.
			if (!selectorPart.includes("/") && !selectorPart.includes("\\") && !selectorPart.includes("\0") && !selectorPart.includes("..")) {
				const baseUri = `${kind}://${basePart}`;
				if (kind === "local" && isKnownLocalReadSelector(selectorPart)) {
					return { baseUri, queueKey: baseUri, selector: selectorPart, trailing, unsupportedSelector: false };
				}
				return { baseUri, queueKey: trimmed, selector: selectorPart, trailing, unsupportedSelector: true };
			}
		}
	}
	return { baseUri: trimmed, queueKey: trimmed, selector: "", trailing, unsupportedSelector: false };
}
interface Collected { reference: Reference; text: string }
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
function transform<T extends CheckpointText>(checkpoint: T, rewrite: (text: string) => string): T {
	return {
		...checkpoint,
		currentState: rewrite(checkpoint.currentState),
		...(checkpoint.remainingInSlice != null ? { remainingInSlice: rewrite(checkpoint.remainingInSlice) } : {}),
		...(checkpoint.discoveries ? { discoveries: checkpoint.discoveries.map(rewrite) } : {}),
		...(checkpoint.pendingQuestions ? { pendingQuestions: checkpoint.pendingQuestions.map(rewrite) } : {}),
		...(checkpoint.lastVerification != null ? { lastVerification: rewrite(checkpoint.lastVerification) } : {}),
	};
}

// Canonicalize trusted-root ancestors (including macOS /var aliases), not artifact children.
async function canonicalRoot(path: string): Promise<string> {
	const absolute = resolve(path);
	const before = await lstat(absolute);
	if (before.isSymbolicLink() || !before.isDirectory()) throw new Error(`Unsafe checkpoint artifact root: ${absolute}`);
	const canonical = await realpath(absolute);
	const after = await lstat(canonical);
	if (!after.isDirectory() || after.isSymbolicLink() || before.ino !== after.ino || before.dev !== after.dev) throw new Error(`Checkpoint artifact root changed: ${absolute}`);
	return canonical;
}

// O_NOFOLLOW protects only the final component; check all children of the trusted root.
async function assertDirectories(path: string, root: string, create: boolean): Promise<void> {
	const rel = relative(root, path);
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error("Checkpoint artifact directory escaped its root");
	let cursor = root;
	const rootStat = await lstat(root);
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`Unsafe checkpoint artifact root: ${root}`);
	for (const part of rel.split(sep).filter(Boolean)) {
		cursor = join(cursor, part);
		if (create) {
			try { await mkdir(cursor, { mode: 0o700 }); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		}
		const stat = await lstat(cursor);
		if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Unsafe checkpoint artifact directory: ${cursor}`);
	}
}
async function readRegular(path: string, root: string, maxBytes: number): Promise<string | null> {
	await assertDirectories(dirname(path), root, false);
	const stat = await lstat(path);
	if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Checkpoint artifact is not a regular file: ${path}`);
	if (stat.size > maxBytes) return null;
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = await file.stat();
		if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error(`Checkpoint artifact changed while reading: ${path}`);
		const bytes = Buffer.alloc(Math.min(maxBytes + 1, opened.size + 1));
		let used = 0;
		while (used < bytes.length) {
			const { bytesRead } = await file.read(bytes, used, bytes.length - used, null);
			if (!bytesRead) break;
			used += bytesRead;
		}
		if (used > maxBytes || used !== opened.size) throw new Error(`Checkpoint artifact changed while reading: ${path}`);
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
	} finally { await file.close(); }
}
function ownedPath(root: string, ref: Reference): string {
	const path = join(root, ref.kind, ref.kind === "agent" ? `${ref.name}.md` : ref.name);
	const rel = relative(root, path);
	if (isAbsolute(rel) || rel.startsWith(`..${sep}`)) throw new Error("Checkpoint artifact escaped snapshot root");
	return path;
}

/** Recovery-only fallback when an old checkpoint's source cannot safely be recovered. */
export function markUnsavedCheckpointReferences<T extends CheckpointText>(checkpoint: T, reason: string): { checkpoint: T; warnings: string[] } {
	const warnings = new Map<string, string>();
	let exceeded = false;
	const rewritten = transform(checkpoint, text => {
		let occurrences = 0;
		return text.replace(references, raw => {
			const { baseUri, selector, trailing } = parseReferenceToken(raw);
			const suffix = selector + trailing;
			if (++occurrences > CHECKPOINT_ARTIFACT_LIMITS.occurrencesPerText) {
				exceeded = true;
				return referenceBudgetMarker + suffix;
			}
			if (baseUri.startsWith("local://") && isEphemeralSpillLog("local", baseUri.slice("local://".length))) {
				return `[ephemeral spill log ${baseUri.slice("local://".length)} omitted]${trailing}`;
			}
			if (!warnings.has(baseUri) && warnings.size >= CHECKPOINT_ARTIFACT_LIMITS.uniqueReferences) {
				exceeded = true;
				return referenceBudgetMarker + suffix;
			}
			const warning = `UNSAVED ${baseUri.replace("://", " artifact ").slice(0, 160)}: ${reason.replace(/(local|agent):\/\//g, "$1 artifact ").slice(0, 240)}`;
			warnings.set(baseUri, warning);
			return `[${warning}]${suffix}`;
		});
	});
	return { checkpoint: rewritten, warnings: [...warnings.values(), ...(exceeded ? [referenceBudgetWarning] : [])] };
}

/** Snapshot report text only; never reads session transcripts or mutates source artifacts. */
export async function persistCheckpointReferences<T extends CheckpointText>({ runDir, artifactsDir, checkpoint }: {
	runDir: string; artifactsDir: string | null; checkpoint: T;
}): Promise<{ checkpoint: T; warnings: string[] }> {
	const queued = new Map<string, Reference>();
	let exceeded = false;
	const collectReferences = (text: string) => {
		let occurrences = 0;
		for (const match of text.matchAll(references)) {
			if (++occurrences > CHECKPOINT_ARTIFACT_LIMITS.occurrencesPerText) { exceeded = true; break; }
			const { baseUri, queueKey, selector, unsupportedSelector } = parseReferenceToken(match[0]);
			if (queued.has(queueKey)) continue;
			if (queued.size >= CHECKPOINT_ARTIFACT_LIMITS.uniqueReferences) { exceeded = true; break; }
			const kind = match[1] as Reference["kind"];
			const name = baseUri.slice(kind.length + 3);
			const segments = name.split("/");
			if (segments.some(s => !s || s === "." || s === ".." || !/^[A-Za-z0-9_.-]+$/.test(s))) throw new Error(`Unsafe checkpoint artifact reference: ${kind} ${name}`);
			if (kind === "local" && segments.length !== 1) throw new Error(`Unsafe checkpoint local artifact path: ${name}`);
			queued.set(queueKey, {
				uri: queueKey,
				kind,
				name,
				dynamic: kind === "agent" && segments.length !== 1,
				...(unsupportedSelector ? { unsupportedSelector: selector } : {}),
			});
		}
		return text;
	};
	transform(checkpoint, collectReferences);
	if (!queued.size) return { checkpoint, warnings: [] };
	const runRoot = await canonicalRoot(runDir);
	let sourceRoot: string | null = null;
	let sourceMissing = false;
	if (artifactsDir) {
		try { sourceRoot = await canonicalRoot(artifactsDir); }
		catch (error) { if (missing(error)) sourceMissing = true; else throw error; }
	}
	const collected = new Map<string, Collected>();
	const omitted = new Map<string, string>();
	const unsaved = new Map<string, string>();
	let totalBytes = 0;
	for (const ref of queued.values()) {
		if (isEphemeralSpillLog(ref.kind, ref.name)) {
			omitted.set(ref.uri, `[ephemeral spill log ${ref.name} omitted]`);
			continue;
		}
		let reason: string | null = null;
		let text: string | null = null;
		if (ref.unsupportedSelector) reason = "unsupported selector or query";
		else if (ref.name.toLowerCase().endsWith(".jsonl")) reason = "session transcripts are not checkpoint report text";
		else if (ref.dynamic) reason = "dynamic agent path is not a completed report";
		else if (sourceMissing) reason = "source file missing";
		else if (!sourceRoot) reason = "source artifact capability unavailable";
		else if (collected.size >= CHECKPOINT_ARTIFACT_LIMITS.files) reason = "file-count budget exceeded";
		else {
			const source = ref.kind === "local" ? join(sourceRoot, "local", ref.name) : join(sourceRoot, `${ref.name}.md`);
			try { text = await readRegular(source, sourceRoot, CHECKPOINT_ARTIFACT_LIMITS.fileBytes); }
			catch (error) { if (missing(error)) reason = "source file missing"; else throw error; }
			if (!reason && text === null) reason = "per-file size budget exceeded";
			if (text !== null && totalBytes + Buffer.byteLength(text) > CHECKPOINT_ARTIFACT_LIMITS.totalBytes) reason = "total size budget exceeded";
		}
		if (reason) {
			const label = ref.unsupportedSelector ? `${ref.name}${ref.unsupportedSelector}` : ref.name;
			unsaved.set(ref.uri, `UNSAVED ${ref.kind} artifact ${label}: ${reason}`);
			continue;
		}
		totalBytes += Buffer.byteLength(text!);
		collected.set(ref.uri, { reference: ref, text: text! });
		collectReferences(text!);
	}
	const hash = createHash("sha256").update(JSON.stringify({
		files: [...collected].map(([uri, value]) => [uri, value.text]).sort(([a], [b]) => a!.localeCompare(b!)),
		unsaved: [...unsaved].sort(([a], [b]) => a.localeCompare(b)),
		exceeded,
	})).digest("hex");
	const snapshotDir = join(runRoot, "materials", "checkpoints", hash);
	const rewrite = (text: string) => {
		let occurrences = 0;
		return text.replace(references, raw => {
			const { queueKey, selector, trailing, unsupportedSelector } = parseReferenceToken(raw);
			const suffix = unsupportedSelector ? trailing : selector + trailing;
			if (++occurrences > CHECKPOINT_ARTIFACT_LIMITS.occurrencesPerText || !queued.has(queueKey)) { exceeded = true; return referenceBudgetMarker + selector + trailing; }
			const omittedText = omitted.get(queueKey);
			if (omittedText) return omittedText + trailing;
			const file = collected.get(queueKey);
			return (file ? ownedPath(snapshotDir, file.reference) : `[${unsaved.get(queueKey)!}]`) + suffix;
		});
	};
	// Validate the complete graph and every existing destination before any writes.
	const outputs = [...collected.values()].map(file => ({ path: ownedPath(snapshotDir, file.reference), text: rewrite(file.text) }));
	const rewritten = transform(checkpoint, rewrite);
	for (const output of outputs) {
		try {
			const existing = await readRegular(output.path, runRoot, CHECKPOINT_ARTIFACT_LIMITS.totalBytes * 4);
			if (existing !== output.text) throw new Error(`Immutable checkpoint artifact has different content: ${output.path}`);
		} catch (error) { if (!missing(error)) throw error; }
	}
	for (const output of outputs) {
		await assertDirectories(dirname(output.path), runRoot, true);
		let file;
		try { file = await open(output.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (await readRegular(output.path, runRoot, CHECKPOINT_ARTIFACT_LIMITS.totalBytes * 4) !== output.text) throw new Error(`Immutable checkpoint artifact has different content: ${output.path}`);
			continue;
		}
		try { await file.writeFile(output.text, "utf8"); } finally { await file.close(); }
	}
	return { checkpoint: rewritten, warnings: [...unsaved.values(), ...(exceeded ? [referenceBudgetWarning] : [])] };
}
