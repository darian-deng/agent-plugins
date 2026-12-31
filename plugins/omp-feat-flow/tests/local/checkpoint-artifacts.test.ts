import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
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

test.each([",", ";"])("recovers mixed references joined by %s at checkpoint and transitive report boundaries", async (separator) => {
 const f = await fixture();
 await writeFile(join(f.artifactsDir, "local", "a.md"), `FULL A\nlocal://b.md:1-2${separator}agent://second`);
 await writeFile(join(f.artifactsDir, "local", "b.md"), "FULL B\nline two");
 await writeFile(join(f.artifactsDir, "review.md"), `FULL REVIEW\nagent://second${separator}local://b.md:2`);
 await writeFile(join(f.artifactsDir, "second.md"), "FULL SECOND");
 const currentState = `local://a.md:1${separator}agent://review.`;
 const result = await persistCheckpointReferences({ ...f, checkpoint: { currentState } });
 expect(result.warnings).toEqual([]);
 const [a, review] = paths(result.checkpoint.currentState);
 expect(result.checkpoint.currentState).toBe(`${a}:1${separator}${review}.`);
 await rm(f.artifactsDir, { recursive: true });
 const aText = await readFile(a!, "utf8");
 const [b, second] = paths(aText);
 expect(aText).toBe(`FULL A\n${b}:1-2${separator}${second}`);
 expect(await readFile(review!, "utf8")).toBe(`FULL REVIEW\n${second}${separator}${b}:2`);
 expect(await readFile(b!, "utf8")).toBe("FULL B\nline two");
 expect(await readFile(second!, "utf8")).toBe("FULL SECOND");
 const fallback = markUnsavedCheckpointReferences({ currentState }, "source unavailable");
 expect(fallback.warnings).toHaveLength(2);
 expect(fallback.checkpoint.currentState).toBe(`[UNSAVED local artifact a.md: source unavailable]:1${separator}[UNSAVED agent artifact review: source unavailable].`);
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

test("accepts narrow local:// :N and :N-M line selectors transitively, deduplicates by base URI, preserves suffixes, and never writes selector paths", async () => {
 const f = await fixture();
 await writeFile(join(f.artifactsDir, "local", "s11-design.md"), "line1\nline2\nline3\n");
 await writeFile(
  join(f.artifactsDir, "ServiceControlDeltaKimi.md"),
  "Findings cite local://s11-design.md:115-119, local://s11-design.md:12, local://s11-design.md:20-25中文 and missing local://missing.md:4-8.",
 );
 const result = await persistCheckpointReferences({
  ...f,
  checkpoint: {
   currentState: "See agent://ServiceControlDeltaKimi and local://s11-design.md:1-3.",
   discoveries: ["Also local://s11-design.md:9 and local://missing.md:1-2 and local://trace.jsonl:1-5"],
  },
 });

 // Same-base missing references deduplicate to one warning; jsonl transcripts remain excluded even with selectors.
 expect(result.warnings).toHaveLength(2);
 expect(result.warnings.some(w => w.includes("UNSAVED local artifact missing.md: source file missing"))).toBe(true);
 expect(result.warnings.some(w => w.includes("UNSAVED local artifact trace.jsonl: session transcripts are not checkpoint report text"))).toBe(true);

 // Rewritten checkpoint preserves exact :N / :N-M selectors + punctuation for both saved and UNSAVED paths.
 expect(result.checkpoint.currentState).toMatch(/\/materials\/checkpoints\/[a-f0-9]+\/local\/s11-design\.md:1-3\.$/);
 expect(result.checkpoint.discoveries?.[0]).toMatch(/\/local\/s11-design\.md:9 and \[UNSAVED local artifact missing\.md: source file missing\]:1-2 and \[UNSAVED local artifact trace\.jsonl: session transcripts are not checkpoint report text\]:1-5$/);

 // Transitive report snapshot rewrites every occurrence while preserving suffixes, and destination dir has only selector-free filenames.
 const agentSnapshot = paths(result.checkpoint.currentState).find(p => p.endsWith("/agent/ServiceControlDeltaKimi.md"))!;
 const agentText = await readFile(agentSnapshot, "utf8");
 expect(agentText).toMatch(/\/local\/s11-design\.md:115-119, .*\/local\/s11-design\.md:12, .*\/local\/s11-design\.md:20-25中文 and missing \[UNSAVED local artifact missing\.md: source file missing\]:4-8\.$/);
 const localSnapshot = paths(result.checkpoint.currentState).find(p => p.endsWith("/local/s11-design.md"))!;
 expect(await readFile(localSnapshot, "utf8")).toBe("line1\nline2\nline3\n");
 expect(await readdir(dirname(localSnapshot))).toEqual(["s11-design.md"]);

 // Recovery-only fallback deduplicates same-base selectors and preserves selector suffixes outside the UNSAVED marker.
 const recovery = markUnsavedCheckpointReferences(
  { currentState: "local://s11-design.md:10 and local://s11-design.md:20-30." },
  "recovery unavailable",
 );
 expect(recovery.warnings).toHaveLength(1);
 expect(recovery.warnings[0]).toContain("UNSAVED local artifact s11-design.md:");
 expect(recovery.checkpoint.currentState).toContain("]:10 and [");
 expect(recovery.checkpoint.currentState).toContain("]:20-30.");
});

test("snapshots legal OMP local read selectors and degrades unsupported safe-base selectors/queries to UNSAVED warnings", async () => {
 const f = await fixture();
 await writeFile(join(f.artifactsDir, "good.md"), "safe");
 await writeFile(join(f.artifactsDir, "local", "s11-design.md"), "line1\nline2\nline3\n");

 const legalSelectors = [
  "local://s11-design.md:raw",
  "local://s11-design.md:raw:1-5",
  "local://s11-design.md:1-5:raw",
  "local://s11-design.md:1-5,10-12",
  "local://s11-design.md:-5",
  "local://s11-design.md:5-",
  "local://s11-design.md:5+10",
 ];
 const legalRes = await persistCheckpointReferences({
  ...f,
  checkpoint: { currentState: legalSelectors.join(" ") },
 });
 expect(legalRes.warnings).toEqual([]);
 expect(legalRes.checkpoint.currentState).not.toContain("local://");
 for (const suffix of [":raw", ":raw:1-5", ":1-5:raw", ":1-5,10-12", ":-5", ":5-", ":5+10"]) {
  expect(legalRes.checkpoint.currentState).toContain(`/local/s11-design.md${suffix}`);
 }
 const snap = paths(legalRes.checkpoint.currentState)[0]!;
 expect(await readdir(dirname(snap))).toEqual(["s11-design.md"]);

 // Unsupported selectors or query strings on safe bases degrade to UNSAVED warnings without deadlocking checkpoint.
 const unsupportedUris = [
  "local://s11-design.md:0",
  "local://s11-design.md:0-5",
  "local://s11-design.md:119-115",
  "local://s11-design.md:1:2",
  "local://s11-design.md:foo",
  "local://s11-design.md:99999999999999999999",
  "agent://ServiceControlDeltaKimi:1-5",
  "agent://peers?all",
 ];
 for (const uri of unsupportedUris) {
  const fx = await fixture();
  await writeFile(join(fx.artifactsDir, "good.md"), "safe");
  await writeFile(join(fx.artifactsDir, "local", "s11-design.md"), "safe");
  const res = await persistCheckpointReferences({ ...fx, checkpoint: { currentState: `agent://good ${uri}` } });
  expect(res.warnings).toHaveLength(1);
  expect(res.warnings[0]).toContain("UNSAVED");
  expect(res.warnings[0]).toContain("unsupported selector or query");
  expect(res.checkpoint.currentState).not.toContain("local://");
  expect(res.checkpoint.currentState).not.toContain("agent://");
 }
});

test("rejects traversal, subpaths, and nested schemes even with selectors before writing any snapshot", async () => {
 const invalidUris = [
  "local://..:1-5",
  "local://.:1",
  "local://../secret.md:1-5",
  "local:///etc/passwd",
  "local://sub/file.md:1-5",
  "agent://../x",
  "agent://../x?all",
  "local://s11-design.md:local://good.md",
  "agent://good:agent://good",
  "local://local://good.md",
  "local://weird-agent://good",
  "local://s11-design.md:5local://good.md",
  "local://s11-design.md,local://../secret.md",
  "local://s11-design.md;local://sub/file.md",
 ];
 for (const uri of invalidUris) {
  const f = await fixture();
  await writeFile(join(f.artifactsDir, "good.md"), "safe");
  await writeFile(join(f.artifactsDir, "local", "s11-design.md"), "safe");
  await expect(persistCheckpointReferences({ ...f, checkpoint: { currentState: `agent://good ${uri}` } })).rejects.toThrow();
  await expect(readdir(join(f.runDir, "materials"))).rejects.toThrow();
 }
});

test("deduplicates >uniqueReferences selector variants of one base URI and enforces MAX_SAFE_INTEGER bounds", async () => {
 const f = await fixture();
 await writeFile(join(f.artifactsDir, "local", "shared.md"), "shared body");
 const refs = Array.from({ length: CHECKPOINT_ARTIFACT_LIMITS.uniqueReferences + 20 }, (_, i) => `local://shared.md:${i + 1}-${i + 2}`).join(" ");
 const res = await persistCheckpointReferences({ ...f, checkpoint: { currentState: refs } });
 expect(res.warnings).toEqual([]);
 expect(res.checkpoint.currentState).not.toContain("local://");
 const snap = paths(res.checkpoint.currentState)[0]!;
 expect(await readdir(dirname(snap))).toEqual(["shared.md"]);

 // MAX_SAFE_INTEGER (9007199254740991) snapshots cleanly; MAX_SAFE_INTEGER + 1 (9007199254740992) degrades to UNSAVED warning.
 const maxOk = await persistCheckpointReferences({ ...f, checkpoint: { currentState: "local://shared.md:9007199254740991" } });
 expect(maxOk.warnings).toEqual([]);
 expect(maxOk.checkpoint.currentState).toMatch(/\/local\/shared\.md:9007199254740991$/);
 const maxOver = await persistCheckpointReferences({ ...f, checkpoint: { currentState: "local://shared.md:9007199254740992" } });
 expect(maxOver.warnings).toHaveLength(1);
 expect(maxOver.warnings[0]).toContain("UNSAVED local artifact shared.md:9007199254740992");
});

test("omits OMP ephemeral spill logs (local://<N>.log) without UNSAVED warnings while preserving security checks", async () => {
 // 1. Spill-only checkpoint (including id 0, legal and unsupported selectors, and oversize spill file): zero warnings, no materials/ dir created.
 const f1 = await fixture();
 await writeFile(join(f1.artifactsDir, "local", "8.log"), "x".repeat(CHECKPOINT_ARTIFACT_LIMITS.fileBytes + 64));
 const spillOnly = await persistCheckpointReferences({
  ...f1,
  checkpoint: {
   currentState: "Inspected local://8.log, local://0.log:raw:1-5, and local://8.log:foo.",
  },
 });
 expect(spillOnly.warnings).toEqual([]);
 expect(spillOnly.checkpoint.currentState).toBe(
  "Inspected [ephemeral spill log 8.log omitted], [ephemeral spill log 0.log omitted], and [ephemeral spill log 8.log omitted].",
 );
 await expect(readdir(join(f1.runDir, "materials"))).rejects.toThrow();

 // 2. Spill referenced transitively inside an archived .md handoff doc (plus oversize + traversal content inside the spill file is never parsed).
 const f2 = await fixture();
 await writeFile(join(f2.artifactsDir, "local", "8.log"), `Escape local://../secret.md\n${"y".repeat(CHECKPOINT_ARTIFACT_LIMITS.fileBytes + 64)}`);
 await writeFile(
  join(f2.artifactsDir, "local", "handoff.md"),
  "Summary cites local://8.log:raw:1-10 and local://8.log:bad and keeps real notes.",
 );
 const transitive = await persistCheckpointReferences({
  ...f2,
  checkpoint: { currentState: "Resume from local://handoff.md." },
 });
 expect(transitive.warnings).toEqual([]);
 expect(transitive.checkpoint.currentState).not.toContain("local://");
 const archivedMd = paths(transitive.checkpoint.currentState)[0]!;
 expect(await readFile(archivedMd, "utf8")).toBe(
  "Summary cites [ephemeral spill log 8.log omitted] and [ephemeral spill log 8.log omitted] and keeps real notes.",
 );
 expect(await readdir(dirname(archivedMd))).toEqual(["handoff.md"]);

 // 3. artifactsDir: null + spill log produces zero warnings, and a symlink at local/8.log is never opened or followed.
 const f3 = await fixture();
 await symlink(join(f3.root, "nonexistent-target"), join(f3.artifactsDir, "local", "8.log"));
 const nullDirRes = await persistCheckpointReferences({
  runDir: f3.runDir,
  artifactsDir: null,
  checkpoint: { currentState: "See local://8.log." },
 });
 expect(nullDirRes.warnings).toEqual([]);
 expect(nullDirRes.checkpoint.currentState).toBe("See [ephemeral spill log 8.log omitted].");
 const symlinkRes = await persistCheckpointReferences({
  ...f3,
  checkpoint: { currentState: "See local://8.log." },
 });
 expect(symlinkRes.warnings).toEqual([]);
 expect(symlinkRes.checkpoint.currentState).toBe("See [ephemeral spill log 8.log omitted].");

 // 4. Traversal on a numeric .log path still throws fail-closed; non-numeric .log still warns when missing.
 const f4 = await fixture();
 await expect(persistCheckpointReferences({ ...f4, checkpoint: { currentState: "local://../8.log" } })).rejects.toThrow(/Unsafe checkpoint artifact reference/);
 const nonNumeric = await persistCheckpointReferences({ ...f4, checkpoint: { currentState: "local://build.log" } });
 expect(nonNumeric.warnings).toEqual(["UNSAVED local artifact build.log: source file missing"]);

 // 5. Recovery-only fallback omits ephemeral spill logs without adding UNSAVED warnings, while preserving warnings for real artifacts.
 const fallback = markUnsavedCheckpointReferences(
  { currentState: "Checked local://0.log:1-5, local://8.log, and local://real.md:10." },
  "recovery unavailable",
 );
 expect(fallback.warnings).toEqual(["UNSAVED local artifact real.md: recovery unavailable"]);
 expect(fallback.checkpoint.currentState).toBe(
  "Checked [ephemeral spill log 0.log omitted], [ephemeral spill log 8.log omitted], and [UNSAVED local artifact real.md: recovery unavailable]:10.",
 );
});
