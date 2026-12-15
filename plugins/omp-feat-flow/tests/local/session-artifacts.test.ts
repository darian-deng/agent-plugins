import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSessionArtifacts } from "../../src/session-artifacts";

const current = "22222222-2222-4222-8222-222222222222";
const previous = "11111111-1111-4111-8111-111111111111";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "session-artifacts-")));
	roots.push(root);
	const project = join(root, "project"), otherProject = join(root, "other-project");
	mkdirSync(project); mkdirSync(otherProject);
	const sessionFile = join(project, `now_${current}.jsonl`);
	const artifactsDir = join(project, `now_${current}`);
	writeFileSync(sessionFile, ""); mkdirSync(artifactsDir);
	return {
		project, otherProject, artifactsDir,
		input: { sourceSessionId: current, ownerSessionId: current, currentSessionId: current, artifactsDir: artifactsDir as string | null, sessionFile: sessionFile as string | undefined },
	};
}
function historical(project: string, name = `before_${previous}`) {
	const sessionFile = join(project, `${name}.jsonl`), artifactsDir = join(project, name);
	writeFileSync(sessionFile, ""); mkdirSync(artifactsDir);
	return { sessionFile, artifactsDir };
}

test("the current owner receives the canonical host-provided current artifact root", () => {
	const f = fixture();
	expect(resolveSessionArtifacts({ ...f.input, artifactsDir: join(f.artifactsDir, "..", f.artifactsDir.split("/").at(-1)!) })).toBe(f.artifactsDir);
	expect(resolveSessionArtifacts({ ...f.input, artifactsDir: null })).toBeNull();
});

test("historical artifacts are found only by the unique UUID-suffixed filename in the current project", () => {
	const f = fixture(); const old = historical(f.project);
	// Empty session files are sufficient: resolving material capability never needs JSONL contents.
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toBe(old.artifactsDir);
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous, artifactsDir: null })).toBe(old.artifactsDir);
});

test("a changed owner loses all artifact capability before any filesystem access", () => {
	const f = fixture();
	for (const sourceSessionId of [current, previous]) {
		expect(resolveSessionArtifacts({ ...f.input, sourceSessionId, ownerSessionId: "former-owner", sessionFile: "\0" })).toBeNull();
	}
});

test("non-UUID historical IDs cannot select files or traverse to another project", () => {
	const f = fixture(); historical(f.project);
	for (const sourceSessionId of ["", "not-a-session", `../other-project/before_${previous}`, `${previous}/..`, `${previous}.jsonl`, previous.replaceAll("-", "")]) {
		expect(resolveSessionArtifacts({ ...f.input, sourceSessionId, sessionFile: "\0" })).toBeNull();
	}
});

test("ambiguous matching filenames never choose one historical session", () => {
	const f = fixture(); historical(f.project); historical(f.project, `another_${previous}`);
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toBeNull();
});

test("missing source material yields no capability instead of looking in sibling projects", () => {
	const f = fixture(); historical(f.otherProject);
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toBeNull();
	expect(resolveSessionArtifacts({ ...f.input, sessionFile: undefined })).toBeNull();
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous, sessionFile: join(f.project, "missing.jsonl") })).toBeNull();
	expect(resolveSessionArtifacts({ ...f.input, artifactsDir: join(f.project, "missing-root") })).toBeNull();
	writeFileSync(join(f.project, `old_${previous}.jsonl`), "");
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toBeNull();
});

test("same-project session-file symlinks resolve to the canonical material root", () => {
	const f = fixture(); const old = historical(f.project, "canonical-old");
	symlinkSync(old.sessionFile, join(f.project, `alias_${previous}.jsonl`));
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toBe(old.artifactsDir);
	const alias = join(f.project, "current-session-alias.jsonl");
	symlinkSync(f.input.sessionFile!, alias);
	expect(resolveSessionArtifacts({ ...f.input, sessionFile: alias })).toBe(f.artifactsDir);
});

test("cross-project historical session symlinks never confer artifact capability", () => {
	const f = fixture(); const old = historical(f.otherProject);
	symlinkSync(old.sessionFile, join(f.project, `alias_${previous}.jsonl`));
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toBeNull();
});

test("current artifact roots cannot escape the canonical session project through paths or symlinks", () => {
	const f = fixture(); const foreignRoot = join(f.otherProject, "artifacts"); mkdirSync(foreignRoot);
	expect(resolveSessionArtifacts({ ...f.input, artifactsDir: foreignRoot })).toBeNull();
	const alias = join(f.project, "foreign-artifacts"); symlinkSync(foreignRoot, alias);
	expect(resolveSessionArtifacts({ ...f.input, artifactsDir: alias })).toBeNull();
	const localAlias = join(f.project, "local-artifacts"); symlinkSync(f.artifactsDir, localAlias);
	expect(resolveSessionArtifacts({ ...f.input, artifactsDir: localAlias })).toBe(f.artifactsDir);
});

test("a same-project artifact root belonging to another session is not the current capability", () => {
	const f = fixture(); const otherSession = historical(f.project);
	expect(resolveSessionArtifacts({ ...f.input, artifactsDir: otherSession.artifactsDir })).toBeNull();
	const alias = join(f.project, "wrong-current-artifacts");
	symlinkSync(otherSession.artifactsDir, alias);
	expect(resolveSessionArtifacts({ ...f.input, artifactsDir: alias })).toBeNull();
});

test("historical artifact-root symlinks cannot escape the current project", () => {
	const f = fixture(); const foreignRoot = join(f.otherProject, "artifacts"); mkdirSync(foreignRoot);
	const name = `old_${previous}`;
	writeFileSync(join(f.project, `${name}.jsonl`), ""); symlinkSync(foreignRoot, join(f.project, name));
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toBeNull();
});

test("matching directories and non-jsonl symlink targets do not become session artifact roots", () => {
	const f = fixture(); const name = `old_${previous}`;
	mkdirSync(join(f.project, `${name}.jsonl`));
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toBeNull();
	rmSync(join(f.project, `${name}.jsonl`), { recursive: true });
	const target = join(f.project, "not-jsonl"); writeFileSync(target, "");
	symlinkSync(target, join(f.project, `${name}.jsonl`));
	expect(resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toBeNull();
});

test("non-ENOENT filesystem failures remain visible to the kernel recovery boundary", () => {
	const f = fixture(); const loop = join(f.project, `loop_${previous}.jsonl`); symlinkSync(loop, loop);
	expect(() => resolveSessionArtifacts({ ...f.input, sourceSessionId: previous })).toThrow();
	expect(() => resolveSessionArtifacts({ ...f.input, sessionFile: join(f.input.sessionFile!, "not-a-directory") })).toThrow();
});
