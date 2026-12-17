import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CHECKPOINT_ARTIFACT_LIMITS, markUnsavedCheckpointReferences, persistCheckpointReferences } from "../../src/checkpoint-artifacts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
 const root = await realpath(await mkdtemp(join(tmpdir(), "checkpoint-artifacts-"))); roots.push(root);
 const artifactsDir = join(root, "old-session"), runDir = join(root, "run");
 await mkdir(join(artifactsDir, "local"), { recursive: true }); await mkdir(runDir);
 return { root, artifactsDir, runDir };
}
function paths(text: string): string[] { return [...text.matchAll(/\/[^\s)\]>,;]+\/materials\/checkpoints\/[a-f0-9]+\/(?:agent|local)\/[A-Za-z0-9_.-]+/g)].map(m => m[0]!.replace(/[.,;]+$/, "")); }

test("snapshots two reports and local text with cycles, deduplicated edges and sentence punctuation across session roots", async () => {
 const f = await fixture();
 await writeFile(join(f.artifactsDir, "review.md"), "FULL REVIEW\nagent://second; local://notes.md.\nagent://second");
 await writeFile(join(f.artifactsDir, "second.md"), "FULL SECOND\nagent://review");
 await writeFile(join(f.artifactsDir, "local/notes.md"), "FULL NOTES\nagent://review");
 const checkpoint = { currentState: "Read [review](agent://review), then local://notes.md.", discoveries: ["agent://second"], custom: 42 };
 const result = await persistCheckpointReferences({ ...f, checkpoint });
 expect(result.warnings).toEqual([]); expect(result.checkpoint.custom).toBe(42);
 expect(result.checkpoint.currentState.endsWith("notes.md.")).toBe(true);
 await rm(f.artifactsDir, { recursive: true });
 const [review, notes] = paths(result.checkpoint.currentState);
 const reviewText = await readFile(review!, "utf8");
 expect(reviewText).toContain("FULL REVIEW"); expect(reviewText).not.toContain("://");
 expect(await readFile(notes!, "utf8")).toContain("FULL NOTES");
 const second = paths(result.checkpoint.discoveries![0]!)[0]!;
 expect(await readFile(second, "utf8")).toContain(review!);
 expect(paths(reviewText).filter(p => p === second)).toHaveLength(2);
});

test("adjacent agent reports separated only by CJK prose punctuation are each recovered with their full text", async () => {
 const f = await fixture();
 await writeFile(join(f.artifactsDir, "BusinessRetentionAudit.md"), "FULL BUSINESS AUDIT\nverdict: REVISE");
 await writeFile(join(f.artifactsDir, "RecoveryRetentionAudit.md"), "FULL RECOVERY AUDIT\nverdict: REVISE, not approval");
 const currentState = "...agent://BusinessRetentionAudit、agent://RecoveryRetentionAudit；均REVISE、非Gate1批准。";
 const remainingInSlice = "复核agent://RecoveryRetentionAudit，再继续local://triage.md：不得实施。";
 await writeFile(join(f.artifactsDir, "local", "triage.md"), "FULL TRIAGE\nagent://BusinessRetentionAudit。");
 const result = await persistCheckpointReferences({ ...f, checkpoint: { currentState, remainingInSlice } });
 expect(result.warnings).toEqual([]);
 const owned = (text: string) => [...text.matchAll(/\/[^\s、，。；：！？]+\/materials\/checkpoints\/[a-f0-9]+\/(?:agent|local)\/[A-Za-z0-9_.-]+/g)].map(m => m[0]!);
 expect(owned(result.checkpoint.currentState)).toHaveLength(2);
 const [business, recovery] = owned(result.checkpoint.currentState);
 const [recoveryAgain, triage] = owned(result.checkpoint.remainingInSlice!);
 expect(recoveryAgain).toBe(recovery);
 expect(result.checkpoint.currentState).toBe(`...${business}、${recovery}；均REVISE、非Gate1批准。`);
 expect(result.checkpoint.remainingInSlice).toBe(`复核${recovery}，再继续${triage}：不得实施。`);
 expect(await readFile(business!, "utf8")).toBe("FULL BUSINESS AUDIT\nverdict: REVISE");
 expect(await readFile(recovery!, "utf8")).toBe("FULL RECOVERY AUDIT\nverdict: REVISE, not approval");
 expect(await readFile(triage!, "utf8")).toBe(`FULL TRIAGE\n${business}。`);
 const fallback = markUnsavedCheckpointReferences({ currentState }, "source recovery failed");
 expect(fallback.warnings).toHaveLength(2);
 expect(fallback.checkpoint.currentState).toContain("、[UNSAVED agent artifact RecoveryRetentionAudit");
});

test("same content retries are immutable and tampered destinations cannot be overwritten", async () => {
 const f = await fixture(); await writeFile(join(f.artifactsDir, "a.md"), "report");
 const args = { ...f, checkpoint: { currentState: "agent://a" } };
 const first = await persistCheckpointReferences(args);
 expect(await persistCheckpointReferences(args)).toEqual(first);
 const target = first.checkpoint.currentState;
 await writeFile(target, "tampered");
 await expect(persistCheckpointReferences(args)).rejects.toThrow();
 expect(await readFile(target, "utf8")).toBe("tampered");
});

test("missing sources, unavailable capability, dynamic agents and oversize files retain checkpoint text with distinct warnings", async () => {
 const f = await fixture(); await writeFile(join(f.artifactsDir, "large.md"), "x".repeat(CHECKPOINT_ARTIFACT_LIMITS.fileBytes + 1));
 const result = await persistCheckpointReferences({ ...f, checkpoint: { currentState: "Keep words: agent://missing agent://large agent://live/model agent://missing" } });
 expect(result.warnings).toHaveLength(3); expect(result.checkpoint.currentState).toContain("Keep words:");
 expect(result.checkpoint.currentState).toContain("UNSAVED"); expect(result.checkpoint.currentState).not.toContain("agent://");
 const unavailable = await persistCheckpointReferences({ runDir: f.runDir, artifactsDir: null, checkpoint: { currentState: "local://a.md" } });
 expect(unavailable.warnings).toHaveLength(1); expect(unavailable.checkpoint.currentState).not.toContain("local://");
});

test("recovery-only fallback strips unsafe and dynamic clickable URIs while preserving checkpoint prose", () => {
 const result = markUnsavedCheckpointReferences({ currentState: "Keep local://../secret and agent://worker/model.", discoveries: ["local://../secret"] }, "source recovery failed");
 expect(result.warnings).toHaveLength(2);
 expect(result.checkpoint.currentState).toContain("Keep");
 expect(result.checkpoint.currentState).toContain("UNSAVED");
 expect(result.checkpoint.currentState).not.toContain("://");
 expect(result.checkpoint.discoveries).toEqual(["[UNSAVED local artifact ../secret: source recovery failed]"]);
});

test("file-count and total-byte budgets downgrade excluded references without dropping successful materials", async () => {
 const f = await fixture();
 for (let i = 0; i < 34; i++) await writeFile(join(f.artifactsDir, `r${i}.md`), "report");
 const count = await persistCheckpointReferences({ ...f, checkpoint: { currentState: Array.from({ length: 34 }, (_, i) => `agent://r${i}`).join(" ") } });
 expect(count.warnings).toHaveLength(2);
 expect(count.checkpoint.currentState).not.toContain("agent://");
 const payload = "x".repeat(CHECKPOINT_ARTIFACT_LIMITS.fileBytes);
 for (let i = 0; i < 9; i++) await writeFile(join(f.artifactsDir, `large${i}.md`), payload);
 const bytes = await persistCheckpointReferences({ ...f, checkpoint: { currentState: Array.from({ length: 9 }, (_, i) => `agent://large${i}`).join(" ") } });
 expect(bytes.warnings).toHaveLength(1);
 expect(bytes.warnings[0]).toContain("total size budget exceeded");
});

test("session JSONL references are never read or copied as report text", async () => {
 const f = await fixture(); await writeFile(join(f.artifactsDir, "local/session.jsonl"), "private transcript");
 const result = await persistCheckpointReferences({ ...f, checkpoint: { currentState: "local://session.jsonl" } });
 expect(result.warnings).toHaveLength(1);
 expect(result.checkpoint.currentState).toContain("UNSAVED");
 expect(result.checkpoint.currentState).not.toContain("private transcript");
 expect(result.checkpoint.currentState).not.toContain("local://");
});

test("canonicalizes trusted ancestor aliases while rejecting links inside the artifact root", async () => {
 const f = await fixture();
 await symlink(f.root, join(f.root, "system-alias"));
 await writeFile(join(f.artifactsDir, "a.md"), "report through alias");
 const result = await persistCheckpointReferences({
  runDir: join(f.root, "system-alias/run"), artifactsDir: join(f.root, "system-alias/old-session"),
  checkpoint: { currentState: "agent://a" },
 });
 expect(result.warnings).toEqual([]);
 expect(await readFile(result.checkpoint.currentState, "utf8")).toBe("report through alias");
 expect(result.checkpoint.currentState).toStartWith(f.runDir);
 await symlink(join(f.artifactsDir, "a.md"), join(f.artifactsDir, "local/linked.md"));
 await expect(persistCheckpointReferences({
  ...f, checkpoint: { currentState: "local://linked.md" },
 })).rejects.toThrow();
});

test("unique-reference budget bounds missing-source work and warnings without reading excess destinations", async () => {
 const f = await fixture();
 await symlink(f.root, join(f.artifactsDir, "must-not-read.md"));
 const refs = Array.from({ length: 10_000 }, (_, i) => `agent://missing${i}`).join(" ");
 const result = await persistCheckpointReferences({ ...f, checkpoint: { currentState: `Keep checkpoint text ${refs} agent://must-not-read` } });
 expect(result.warnings).toHaveLength(CHECKPOINT_ARTIFACT_LIMITS.uniqueReferences + 1);
 expect(result.warnings.at(-1)).toContain("reference budget exceeded");
 expect(result.checkpoint.currentState).toContain("Keep checkpoint text");
 expect(result.checkpoint.currentState).not.toContain("agent://");
 expect(result.checkpoint.currentState).not.toContain("[undefined]");
});

test("repeated references inside report text cannot cause unbounded absolute-path expansion", async () => {
 const f = await fixture();
 await writeFile(join(f.artifactsDir, "a.md"), "agent://a ".repeat(20_000));
 const result = await persistCheckpointReferences({ ...f, checkpoint: { currentState: "agent://a" } });
 const text = await readFile(result.checkpoint.currentState, "utf8");
 expect(result.warnings).toHaveLength(1);
 expect(result.warnings[0]).toContain("reference budget exceeded");
 expect(text).toContain("[UNSAVED: reference budget exceeded]");
 expect(text).not.toContain("agent://");
 expect(text).not.toContain("[undefined]");
 expect(text.split(result.checkpoint.currentState).length - 1).toBe(CHECKPOINT_ARTIFACT_LIMITS.occurrencesPerText);
});

test("rejects traversal and malicious subpaths before writing any snapshot", async () => {
 for (const uri of ["local://../secret", "local://ok.md/../../secret", "local://%2e%2e/secret", "agent://../secret"]) {
  const f = await fixture();
  await writeFile(join(f.artifactsDir, "good.md"), "safe");
  await expect(persistCheckpointReferences({ ...f, checkpoint: { currentState: `agent://good ${uri}` } })).rejects.toThrow();
 }
});

test("rejects source file, source directory and target directory symlinks", async () => {
 for (const kind of ["file", "source", "target"]) {
  const f = await fixture(); await writeFile(join(f.root, "outside.md"), "outside");
  if (kind === "file") await symlink(join(f.root, "outside.md"), join(f.artifactsDir, "a.md"));
  if (kind === "source") { await rm(join(f.artifactsDir, "local"), { recursive: true }); await symlink(f.root, join(f.artifactsDir, "local")); }
  if (kind === "target") { await writeFile(join(f.artifactsDir, "a.md"), "safe"); await symlink(f.root, join(f.runDir, "materials")); }
  await expect(persistCheckpointReferences({ ...f, checkpoint: { currentState: kind === "source" ? "local://outside.md" : "agent://a" } })).rejects.toThrow();
 }
});

test("real I/O failures are not downgraded to missing-source warnings", async () => {
 const f = await fixture(); await writeFile(join(f.root, "not-directory"), "file");
 await expect(persistCheckpointReferences({ runDir: f.runDir, artifactsDir: join(f.root, "not-directory/child"), checkpoint: { currentState: "agent://a" } })).rejects.toThrow();
 await mkdir(join(f.artifactsDir, "directory.md"));
 await expect(persistCheckpointReferences({ ...f, checkpoint: { currentState: "agent://directory" } })).rejects.toThrow();
});

test("rejects an existing destination symlink rather than reading its referent", async () => {
 const f = await fixture(); await writeFile(join(f.artifactsDir, "a.md"), "safe");
 const args = { ...f, checkpoint: { currentState: "agent://a" } };
 const result = await persistCheckpointReferences(args); const target = result.checkpoint.currentState;
 await rm(target); await writeFile(join(f.root, "outside.md"), "safe"); await symlink(join(f.root, "outside.md"), target);
 await expect(persistCheckpointReferences(args)).rejects.toThrow();
 expect(dirname(target)).toContain("/agent");
});

test("stops local:// and agent:// references before adjacent CJK ideographs without rejecting the checkpoint", async () => {
 const f = await fixture();
 await writeFile(join(f.artifactsDir, "local", "s10-continuation.md"), "参考agent://review结论即可");
 await writeFile(join(f.artifactsDir, "review.md"), "reviewed ok");
 const result = await persistCheckpointReferences({
  ...f,
  checkpoint: {
   currentState: "最新全文local://s10-continuation.md须随checkpoint保全并恢复全文读；另见agent://review结果",
  },
 });
 expect(result.warnings).toEqual([]);
 expect(result.checkpoint.currentState).not.toContain("local://");
 expect(result.checkpoint.currentState).not.toContain("agent://");
 expect(result.checkpoint.currentState).toContain("s10-continuation.md须随checkpoint保全并恢复全文读");
 expect(result.checkpoint.currentState).toContain("review.md结果");
});
