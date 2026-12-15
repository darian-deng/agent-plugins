import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
	executePrototypeAction,
	inspectPrototype,
	prototypeActionSchema,
	prototypeReferenceSchema,
	revokePrototypeExecutionConsent,
	stopPrototype,
	verifyPrototypeReference,
	type PrototypeContext,
	type PrototypeLifecycleEvent,
} from "../../src/prototype";
import { git, gitFixture, type GitFixture } from "../support/git-fixture";

const cleanups: Array<() => Promise<void>> = [];
const originalProtoRoot = process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT;
const originalTeardownWait = process.env.OMP_FEAT_FLOW_PROTOTYPE_TEARDOWN_WAIT_MS;

afterEach(async () => {
	process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT = originalProtoRoot;
	if (originalTeardownWait === undefined) delete process.env.OMP_FEAT_FLOW_PROTOTYPE_TEARDOWN_WAIT_MS;
	else process.env.OMP_FEAT_FLOW_PROTOTYPE_TEARDOWN_WAIT_MS = originalTeardownWait;
	for (const fn of cleanups.splice(0)) {
		await fn().catch(() => {});
	}
});

interface TestEnv {
	fixture: GitFixture;
	commonDir: string;
	reqWorktree: string;
	runId: string;
	events: PrototypeLifecycleEvent[];
}

async function setupProtoTest(runId = "proto-run-1"): Promise<TestEnv> {
	const fixture = await gitFixture();
	const protoRoot = join(fixture.root, "external-prototypes");
	process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT = protoRoot;

	const reqWorktree = join(fixture.root, "req-worktree");
	await git(fixture.source, ["worktree", "add", "-b", `feat/${runId}`, "--", reqWorktree, "HEAD"]);
	const commonDir = (await git(reqWorktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();

	cleanups.push(async () => {
		await stopPrototype({ commonDir, runId }).catch(() => {});
		await fixture.cleanup();
	});

	return { fixture, commonDir, reqWorktree, runId, events: [] };
}

function makeCtx(
	env: TestEnv,
	overrides: Partial<PrototypeContext> = {},
): PrototypeContext {
	return {
		commonDir: env.commonDir,
		runId: env.runId,
		worktree: env.reqWorktree,
		executionAuthority: "test-owner-context",
		hasUI: true,
		confirm: async () => true,
		select: async (_title, options) => options[0],
		isCurrent: () => true,
		onLifecycle: event => {
			env.events.push(event);
		},
		...overrides,
	};
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}
test("prototypeActionSchema validates actions and rejects invalid shapes", () => {
	expect(prototypeActionSchema.parse({
		action: "start",
		question: "Which layout?",
		variants: [{ id: "a", name: "A", rationale: "Compact" }],
	}).action).toBe("start");
	expect(prototypeActionSchema.parse({ action: "status" }).action).toBe("status");
	expect(() => prototypeActionSchema.parse({ action: "start", question: "", variants: [] })).toThrow();
	expect(() => prototypeActionSchema.parse({ action: "run", argv: [] })).toThrow();
	expect(() => prototypeActionSchema.parse({ action: "status", extra: true })).toThrow();
	expect(() => prototypeActionSchema.parse({ action: "run", argv: ["node"], executionAuthority: "model-supplied" })).toThrow();
	expect(() => prototypeActionSchema.parse({ action: "run", argv: ["node"], approved: true })).toThrow();
});

test("status reports only in-memory host runtime facts without consent, records, or lifecycle changes", async () => {
	const env = await setupProtoTest("host-status");
	const names = ["ORCA_CLI_COMMAND", "ORCA_DEV_REPO_ROOT", "CMUX_STATUS_TEST", "PRIVATE_STATUS_TEST"];
	const saved = names.map(name => process.env[name]);
	try {
		process.env.ORCA_CLI_COMMAND = "/fixture/orca";
		process.env.ORCA_DEV_REPO_ROOT = "/fixture/repo";
		process.env.CMUX_STATUS_TEST = "do-not-expose-cmux-value";
		process.env.PRIVATE_STATUS_TEST = "do-not-expose-private-value";
		const ctx = makeCtx(env, {
			hasUI: false,
			confirm: async () => { throw new Error("status must not confirm"); },
		});
		const before = await git(env.reqWorktree, ["status", "--porcelain"]);
		const result = await executePrototypeAction(ctx, { action: "status" });
		expect(result.message).toContain("Host runtime");
		expect(result.message).toContain("not a node CLI version probe");
		expect(result.message).toContain(process.execPath);
		expect(result.message).toContain(process.version);
		expect(result.message).toContain(Bun.version);
		expect(result.message).toContain(process.platform);
		expect(result.message).toContain(process.arch);
		expect(result.message).toContain("/fixture/orca");
		expect(result.message).toContain("/fixture/repo");
		expect(result.message).not.toContain("CMUX_STATUS_TEST");
		expect(result.message).not.toContain("do-not-expose-cmux-value");
		expect(result.message).not.toContain("PRIVATE_STATUS_TEST");
		expect(result.message).not.toContain("do-not-expose-private-value");
		expect(result.hasProcess).toBe(false);
		expect(inspectPrototype(ctx)).toBeNull();
		expect(env.events).toEqual([]);
		expect(await git(env.reqWorktree, ["status", "--porcelain"])).toBe(before);
		expect(existsSync(join(process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT!, env.runId))).toBe(false);
	} finally {
		names.forEach((name, i) => {
			if (saved[i] === undefined) delete process.env[name];
			else process.env[name] = saved[i];
		});
	}
});

test("legacy activity denial never executes or caches execution consent", async () => {
	const env = await setupProtoTest("deny-every-command");
	const ctx = makeCtx(env);
	await executePrototypeAction(ctx, {
		action: "start", question: "Command consent?",
		variants: [{ id: "a", name: "A", rationale: "Inspect" }],
	});
	const before = inspectPrototype(ctx)!;
	let confirmations = 0;
	const denied = makeCtx(env, {
		executionAuthority: "legacy-new-context",
		confirm: async () => { confirmations++; return false; },
	});
	for (const argv of [
		["node", "-e", "require('fs').writeFileSync('probe-ran.txt','yes')"],
		["npm", "install", "--package-lock-only", "--ignore-scripts"],
		["node", "-e", "require('fs').writeFileSync('probe-ran.txt','again')"],
	]) {
		await expect(executePrototypeAction(denied, { action: "run", argv })).rejects.toThrow(/denied/);
	}
	expect(confirmations).toBe(3);
	expect(existsSync(join(before.prototypeWorktree, "probe-ran.txt"))).toBe(false);
	expect(existsSync(join(before.prototypeWorktree, "package-lock.json"))).toBe(false);
	expect(inspectPrototype(ctx)?.hasLiveProcess).toBe(false);
	expect((await executePrototypeAction(denied, { action: "status" })).message).toContain("Execution authorization: required");
});

test("activity execution consent covers two different real commands and stop/run without another prompt", async () => {
	const env = await setupProtoTest("activity-grant");
	const prompts: string[] = [];
	const ctx = makeCtx(env, { confirm: async (_title, message) => { prompts.push(message); return true; } });
	await executePrototypeAction(ctx, {
		action: "start", question: "One activity?",
		variants: [{ id: "a", name: "A", rationale: "Inspect" }],
	});
	const worktree = inspectPrototype(ctx)!.prototypeWorktree;
	await executePrototypeAction(ctx, {
		action: "run", argv: [process.execPath, "-e", "require('fs').writeFileSync('first.txt', 'first')"],
	});
	await executePrototypeAction(ctx, {
		action: "run", preview: true,
		argv: [process.execPath, "-e", "require('fs').writeFileSync('second.txt', 'second'); Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('second') });"],
	});
	expect(inspectPrototype(ctx)!.previewRunning).toBe(true);
	await executePrototypeAction(ctx, { action: "stop" });
	expect(inspectPrototype(ctx)!.previewRunning).toBe(false);
	await executePrototypeAction(ctx, {
		action: "run", argv: [process.execPath, "-e", "require('fs').appendFileSync('second.txt', '-after-stop')"],
	});
	expect(await readFile(join(worktree, "first.txt"), "utf8")).toBe("first");
	expect(await readFile(join(worktree, "second.txt"), "utf8")).toBe("second-after-stop");
	expect(prompts).toHaveLength(1);
	expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: active");
});

for (const field of ["authority", "status", "prototypeWorktree", "attempt", "baseHead"] as const) {
	test(`start only grants after settled activity ${field} is freshly verified`, async () => {
		const env = await setupProtoTest(`start-fresh-${field}`);
		const recordPath = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype.json");
		let activeRecord = "";
		const ctx = makeCtx(env, {
			onLifecycle: async event => {
				if (event.action !== "start" || event.stage !== "settle") return;
				activeRecord = await readFile(recordPath, "utf8");
				if (field === "authority") ctx.executionAuthority = "replaced-authority";
				else {
					const record = JSON.parse(activeRecord);
					record[field] = field === "status" ? "discarded"
						: field === "prototypeWorktree" ? env.reqWorktree
						: field === "attempt" ? record.attempt + 1
						: "f".repeat(40);
					await writeFile(recordPath, JSON.stringify(record));
				}
			},
		});
		await expect(executePrototypeAction(ctx, {
			action: "start", question: "Fresh start?",
			variants: [{ id: "a", name: "A", rationale: "Inspect" }],
		})).rejects.toThrow(/changed/);
		await writeFile(recordPath, activeRecord);
		ctx.executionAuthority = "test-owner-context";
		expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
	});
}

test("stop during start settlement prevents late execution authorization", async () => {
	const env = await setupProtoTest("stop-start-grant");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const ctx = makeCtx(env, {
		onLifecycle: async event => {
			if (event.action === "start" && event.stage === "settle") {
				entered.resolve();
				await release.promise;
			}
		},
	});
	const pending = executePrototypeAction(ctx, {
		action: "start", question: "Stop start?",
		variants: [{ id: "a", name: "A", rationale: "Inspect" }],
	});
	await entered.promise;
	const stopping = executePrototypeAction(ctx, { action: "stop" });
	release.resolve();
	await expect(pending).rejects.toThrow(/stopped/);
	await stopping;
	expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
});

test("legacy activity gets one catch-up authorization and cached consent never bypasses UI or argument validation", async () => {
	const env = await setupProtoTest("legacy-grant");
	let startMessage = "";
	const original = makeCtx(env, { confirm: async (_title, message) => { startMessage = message; return true; } });
	await executePrototypeAction(original, {
		action: "start", question: "Legacy activity?",
		variants: [{ id: "a", name: "A", rationale: "Inspect" }],
	});
	let confirmations = 0;
	let legacyMessage = "";
	const ctx = makeCtx(env, {
		executionAuthority: "new-host-context",
		confirm: async (_title, message) => { confirmations++; legacyMessage = message; return true; },
	});
	for (const name of ["one", "two"]) {
		await executePrototypeAction(ctx, {
			action: "run", argv: [process.execPath, "-e", `require('fs').writeFileSync('${name}.txt', '${name}')`],
		});
		expect(await readFile(join(inspectPrototype(ctx)!.prototypeWorktree, `${name}.txt`), "utf8")).toBe(name);
	}
	expect(confirmations).toBe(1);
	const scope = startMessage.slice(startMessage.indexOf("Authorize any subsequent"));
	expect(scope.length).toBeGreaterThan(100);
	expect(legacyMessage.endsWith(scope)).toBe(true);
	expect(legacyMessage).toContain("First command argv:");
	expect(legacyMessage).toContain("push, or publish");
	expect(legacyMessage).toContain("15-minute lease is NOT the authorization lifetime");
	const status = await executePrototypeAction(ctx, { action: "status" });
	expect(status.message).toContain("Execution authorization: active");
	expect(status.message).not.toContain(ctx.executionAuthority);
	await expect(executePrototypeAction({ ...ctx, hasUI: false }, {
		action: "run", argv: [process.execPath, "-e", "throw new Error('must not execute')"],
	})).rejects.toThrow(/hasUI=true/);
	await expect(executePrototypeAction(ctx, {
		action: "run", argv: [process.execPath, "\0"],
	})).rejects.toThrow(/NUL/);
	expect(confirmations).toBe(1);

	// Revoking an old owner must not revoke a replacement owner's grant.
	revokePrototypeExecutionConsent(ctx, original.executionAuthority);
	expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: active");
	revokePrototypeExecutionConsent(ctx, ctx.executionAuthority);
	expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
});

test("execution consent cannot cross run, owner authority, or activity attempt", async () => {
	const env = await setupProtoTest("grant-bindings");
	const ctx = makeCtx(env);
	await executePrototypeAction(ctx, {
		action: "start", question: "Binding?",
		variants: [{ id: "a", name: "A", rationale: "Inspect" }],
	});
	const recordPath = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype.json");
	const originalRecord = await readFile(recordPath, "utf8");
	const otherRunId = "copied-other-run";
	const otherRunDir = join(env.commonDir, "omp-feat-flow", "runs", otherRunId);
	await mkdir(otherRunDir, { recursive: true });
	await writeFile(join(otherRunDir, "prototype.json"), JSON.stringify({ ...JSON.parse(originalRecord), runId: otherRunId }));
	const denied = async () => false;
	for (const changed of [
		{ ...ctx, executionAuthority: "different-owner", confirm: denied },
		{ ...ctx, runId: otherRunId, confirm: denied },
	]) {
		expect((await executePrototypeAction(changed, { action: "status" })).message).toContain("Execution authorization: required");
		await expect(executePrototypeAction(changed, {
			action: "run", argv: [process.execPath, "-e", "require('fs').writeFileSync('escaped.txt','bad')"],
		})).rejects.toThrow(/denied/);
	}
	await writeFile(recordPath, JSON.stringify({ ...JSON.parse(originalRecord), attempt: 2 }));
	expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
	await expect(executePrototypeAction({ ...ctx, confirm: denied }, {
		action: "run", argv: [process.execPath, "-e", "require('fs').writeFileSync('escaped.txt','bad')"],
	})).rejects.toThrow(/denied/);
	expect(existsSync(join(inspectPrototype(ctx)!.prototypeWorktree, "escaped.txt"))).toBe(false);
});

for (const field of ["authority", "status", "prototypeWorktree", "attempt", "baseHead"] as const) {
	test(`catch-up authorization rejects ${field} changed during confirmation without executing or caching`, async () => {
		const env = await setupProtoTest(`confirm-change-${field}`);
		const original = makeCtx(env);
		await executePrototypeAction(original, {
			action: "start", question: "Fresh binding?",
			variants: [{ id: "a", name: "A", rationale: "Inspect" }],
		});
		const recordPath = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype.json");
		const raw = await readFile(recordPath, "utf8");
		const ctx = makeCtx(env, {
			executionAuthority: "catch-up-owner",
			confirm: async () => {
				if (field === "authority") ctx.executionAuthority = "changed-authority";
				else {
					const record = JSON.parse(raw);
					record[field] = field === "status" ? "discarded"
						: field === "prototypeWorktree" ? env.reqWorktree
						: field === "attempt" ? record.attempt + 1
						: "f".repeat(40);
					await writeFile(recordPath, JSON.stringify(record));
				}
				return true;
			},
		});
		const marker = join(inspectPrototype(original)!.prototypeWorktree, "stale.txt");
		await expect(executePrototypeAction(ctx, {
			action: "run", argv: [process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'bad')`],
		})).rejects.toThrow(/changed/);
		expect(existsSync(marker)).toBe(false);
		await writeFile(recordPath, raw);
		ctx.executionAuthority = "catch-up-owner";
		expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
	});
}

for (const phase of ["confirm", "prepare"] as const) {
	test(`stop preempts catch-up ${phase} without leaving late usable execution consent`, async () => {
		const env = await setupProtoTest(`stop-grant-${phase}`);
		const original = makeCtx(env);
		await executePrototypeAction(original, {
			action: "start", question: "Fence consent?",
			variants: [{ id: "a", name: "A", rationale: "Inspect" }],
		});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const ctx = makeCtx(env, {
			executionAuthority: "catch-up-owner",
			confirm: async () => {
				if (phase === "confirm") { entered.resolve(); await release.promise; }
				return true;
			},
			onLifecycle: async event => {
				if (phase === "prepare" && event.action === "run" && event.stage === "prepare") {
					entered.resolve();
					await release.promise;
				}
			},
		});
		const marker = join(inspectPrototype(original)!.prototypeWorktree, "late.txt");
		const pending = executePrototypeAction(ctx, {
			action: "run", argv: [process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'bad')`],
		});
		await entered.promise;
		const stopping = executePrototypeAction(ctx, { action: "stop" });
		release.resolve();
		await expect(pending).rejects.toThrow(/stopped/);
		await stopping;
		expect(existsSync(marker)).toBe(false);
		expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
	});
}

test("stale host currentness aborts catch-up confirmation and invalidates existing execution consent", async () => {
	const env = await setupProtoTest("stale-grant");
	const ctx = makeCtx(env);
	await executePrototypeAction(ctx, {
		action: "start", question: "Current?",
		variants: [{ id: "a", name: "A", rationale: "Inspect" }],
	});
	let current = true;
	const catchUp = makeCtx(env, {
		executionAuthority: "next-owner",
		isCurrent: () => current,
		confirm: async () => { current = false; return true; },
	});
	await expect(executePrototypeAction(catchUp, {
		action: "run", argv: [process.execPath, "-e", "require('fs').writeFileSync('stale.txt','bad')"],
	})).rejects.toThrow(/no longer current/);
	current = true;
	expect((await executePrototypeAction(catchUp, { action: "status" })).message).toContain("Execution authorization: required");
	const staleOriginal = { ...ctx, isCurrent: () => false };
	await expect(executePrototypeAction(staleOriginal, {
		action: "run", argv: [process.execPath, "-e", "require('fs').writeFileSync('stale.txt','bad')"],
	})).rejects.toThrow(/no longer current/);
	expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
	expect(existsSync(join(inspectPrototype(ctx)!.prototypeWorktree, "stale.txt"))).toBe(false);
});

for (const action of ["complete", "discard"] as const) {
	test(`${action} persisted terminal state revokes consent even if lifecycle callback fails`, async () => {
		const env = await setupProtoTest(`terminal-${action}`);
		const ctx = makeCtx(env);
		await executePrototypeAction(ctx, {
			action: "start", question: "Terminal?",
			variants: [{ id: "a", name: "A", rationale: "Inspect" }],
		});
		const recordPath = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype.json");
		const activeRecord = await readFile(recordPath, "utf8");
		const broken = makeCtx(env, {
			onLifecycle: event => { if (event.action === action && event.stage === "settle") throw new Error("terminal callback failed"); },
		});
		await expect(executePrototypeAction(broken, action === "complete"
			? { action, notes: "Inspected", componentRefs: [], states: [], assumptions: [] }
			: { action })).rejects.toThrow("terminal callback failed");
		expect(inspectPrototype(ctx)!.status).toBe(action === "complete" ? "completed" : "discarded");
		expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
		await expect(executePrototypeAction(ctx, {
			action: "run", argv: [process.execPath, "-e", "throw new Error('terminal must not execute')"],
		})).rejects.toThrow(/No active prototype/);
		// Restore the exact former binding to distinguish deletion from merely hiding a stale grant.
		await writeFile(recordPath, activeRecord);
		expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
	});
}

test("new activity attempt requires its own start authorization and does not inherit the ended activity", async () => {
	const env = await setupProtoTest("new-attempt-consent");
	let confirmations = 0;
	const ctx = makeCtx(env, { confirm: async () => { confirmations++; return true; } });
	const start = {
		action: "start" as const, question: "Another attempt?",
		variants: [{ id: "a", name: "A", rationale: "Inspect" }],
	};
	await executePrototypeAction(ctx, start);
	const firstWorktree = inspectPrototype(ctx)!.prototypeWorktree;
	await executePrototypeAction(ctx, { action: "discard" });
	expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
	await expect(executePrototypeAction({ ...ctx, confirm: async () => false }, start)).rejects.toThrow(/denied/);
	expect((await executePrototypeAction(ctx, { action: "status" })).message).toContain("Execution authorization: required");
	await executePrototypeAction(ctx, start);
	expect(inspectPrototype(ctx)!.prototypeWorktree).not.toBe(firstWorktree);
	await executePrototypeAction(ctx, {
		action: "run", argv: [process.execPath, "-e", "require('fs').writeFileSync('new-attempt.txt', 'new')"],
	});
	expect(await readFile(join(inspectPrototype(ctx)!.prototypeWorktree, "new-attempt.txt"), "utf8")).toBe("new");
	expect(confirmations).toBe(2);
});

for (const phase of ["selection", "snapshot"] as const) {
	test(`cancelled completion ${phase} preserves consent for two further commands`, async () => {
		const env = await setupProtoTest(`cancel-complete-${phase}`);
		let executionPrompts = 0;
		const ctx = makeCtx(env, { confirm: async () => { executionPrompts++; return true; } });
		await executePrototypeAction(ctx, {
			action: "start", question: "Keep activity?",
			variants: [{ id: "a", name: "A", rationale: "Inspect" }],
		});
		const cancelling = {
			...ctx,
			select: phase === "selection" ? async () => undefined : ctx.select,
			confirm: async () => false,
		};
		await expect(executePrototypeAction(cancelling, {
			action: "complete", notes: "Not final", componentRefs: [], states: [], assumptions: [],
		})).rejects.toThrow(/cancelled|denied/);
		expect(inspectPrototype(ctx)!.status).toBe("active");
		for (const text of ["one", "two"]) {
			await executePrototypeAction(ctx, {
				action: "run", argv: [process.execPath, "-e", `require('fs').appendFileSync('after-cancel.txt', '${text}')`],
			});
		}
		expect(await readFile(join(inspectPrototype(ctx)!.prototypeWorktree, "after-cancel.txt"), "utf8")).toBe("onetwo");
		expect(executionPrompts).toBe(1);
	});
}

test("denial, no-UI gate, and post-confirmation isCurrent check abort without side effects", async () => {
	const env = await setupProtoTest("deny-test");

	// hasUI: false refuses mutating actions but allows status.
	const noUiCtx = makeCtx(env, { hasUI: false });
	const statusRes = await executePrototypeAction(noUiCtx, { action: "status" });
	expect(statusRes.message).toContain("No prototype");
	await expect(executePrototypeAction(noUiCtx, {
		action: "start",
		question: "Layout?",
		variants: [{ id: "A", name: "Alpha", rationale: "Clean" }],
	})).rejects.toThrow(/hasUI=true/);
	expect(inspectPrototype(noUiCtx)).toBeNull();

	// User denial on start leaves no worktree, no record, and emits no prepare lifecycle event.
	let startWarningSeen = "";
	const denyStartCtx = makeCtx(env, {
		confirm: async (_title, msg) => {
			startWarningSeen = msg;
			return false;
		},
	});
	await expect(executePrototypeAction(denyStartCtx, {
		action: "start",
		question: "Layout?",
		variants: [{ id: "A", name: "Alpha", rationale: "Clean" }],
	})).rejects.toThrow(/denied/);
	expect(startWarningSeen).toContain("NOT an OS security sandbox");
	expect(startWarningSeen).toContain("No node_modules symlink");
	expect(inspectPrototype(denyStartCtx)).toBeNull();
	expect(env.events).toHaveLength(0);

	// isCurrent flipping false during confirm aborts cleanly.
	let current = true;
	const staleCtx = makeCtx(env, {
		isCurrent: () => current,
		confirm: async () => {
			current = false;
			return true;
		},
	});
	await expect(executePrototypeAction(staleCtx, {
		action: "start",
		question: "Layout?",
		variants: [{ id: "A", name: "Alpha", rationale: "Clean" }],
	})).rejects.toThrow(/no longer current/);
	expect(inspectPrototype(staleCtx)).toBeNull();
});

test("start creates isolated detached worktree outside repo without locator or node_modules symlink", async () => {
	const env = await setupProtoTest("isolation-test");
	await writeFile(join(env.reqWorktree, "dirty.txt"), "user dirty edit\n");
	await mkdir(join(env.reqWorktree, "node_modules"), { recursive: true });
	await writeFile(join(env.reqWorktree, "node_modules", "marker.txt"), "host pkg\n");

	const ctx = makeCtx(env);
	const res = await executePrototypeAction(ctx, {
		action: "start",
		question: "Which navigation structure?",
		variants: [
			{ id: "A", name: "Sidebar", rationale: "Deep hierarchy" },
			{ id: "B", name: "Topbar", rationale: "Shallow flat" },
		],
	});
	expect(res.message).toContain("Started isolated prototype");

	const summary = inspectPrototype(ctx);
	expect(summary).not.toBeNull();
	expect(summary!.active).toBe(true);
	expect(summary!.lifecycleState).toBe("active");
	expect(summary!.prototypeWorktree.startsWith(env.reqWorktree)).toBe(false);
	expect(summary!.prototypeWorktree.startsWith(env.commonDir)).toBe(false);
	expect(existsSync(join(summary!.prototypeWorktree, "node_modules"))).toBe(false);

	// No locator inside prototype worktree or its git dir.
	const protoGitDir = (await git(summary!.prototypeWorktree, ["rev-parse", "--absolute-git-dir"])).trim();
	expect(existsSync(join(protoGitDir, "omp-feat-flow.json"))).toBe(false);
	expect(existsSync(join(protoGitDir, "omp-feat-flow-parent.json"))).toBe(false);
	expect(existsSync(join(summary!.prototypeWorktree, "omp-feat-flow.json"))).toBe(false);

	// Requirement worktree remains untouched and prototype is detached at requirement HEAD.
	expect(await readFile(join(env.reqWorktree, "dirty.txt"), "utf8")).toBe("user dirty edit\n");
	expect((await git(summary!.prototypeWorktree, ["branch", "--show-current"])).trim()).toBe("");
	expect((await git(summary!.prototypeWorktree, ["rev-parse", "HEAD"])).trim()).toBe(summary!.baseHead);
});

test("write enforces realpath containment, symlink rejection, sensitive path rejection, and batch atomicity", async () => {
	const env = await setupProtoTest("containment-test");
	const ctx = makeCtx(env);
	await executePrototypeAction(ctx, {
		action: "start",
		question: "Form layout?",
		variants: [{ id: "A", name: "Single", rationale: "Simple" }],
	});
	const summary = inspectPrototype(ctx)!;
	const outsideDir = join(env.fixture.root, "outside-secret");
	await mkdir(outsideDir, { recursive: true });
	await writeFile(join(outsideDir, "target.txt"), "original\n");

	await symlink(outsideDir, join(summary.prototypeWorktree, "escape-link"));
	await symlink(join(outsideDir, "target.txt"), join(summary.prototypeWorktree, "file-link.txt"));

	// Traversal, absolute, backslash, symlink parent, symlink target, .git, node_modules, .env, keys.
	const badPaths = [
		"../outside.txt",
		"/tmp/abs.txt",
		"sub\\evil.txt",
		"escape-link/pwned.txt",
		"file-link.txt",
		".git/hooks/post-checkout",
		"node_modules/evil/index.js",
		".env",
		".env.local",
		"certs/dev.key",
		"certs/ca.pem",
	];
	for (const path of badPaths) {
		await expect(executePrototypeAction(ctx, {
			action: "write",
			files: [{ path, content: "bad\n" }],
		})).rejects.toThrow();
	}
	expect(await readFile(join(outsideDir, "target.txt"), "utf8")).toBe("original\n");

	// Batch containing one valid + one invalid path writes neither file.
	await expect(executePrototypeAction(ctx, {
		action: "write",
		files: [
			{ path: "src/good.ts", content: "export const ok = 1;\n" },
			{ path: "escape-link/bad.ts", content: "nope\n" },
		],
	})).rejects.toThrow();
	expect(existsSync(join(summary.prototypeWorktree, "src", "good.ts"))).toBe(false);

	// Valid nested write works.
	await executePrototypeAction(ctx, {
		action: "write",
		files: [{ path: "src/ProtoView.tsx", content: "export const ProtoView = () => 'A';\n" }],
	});
	expect(await readFile(join(summary.prototypeWorktree, "src", "ProtoView.tsx"), "utf8")).toContain("ProtoView");
});

test("activity catch-up consent displays argv/cwd/warnings, stop works without UI for owned live process, and discard stops live process", async () => {
	const env = await setupProtoTest("run-stop-discard");
	const confirmPrompts: string[] = [];
	const ctx = makeCtx(env, {
		confirm: async (title, message) => {
			confirmPrompts.push(`${title}\n${message}`);
			return true;
		},
	});
	await executePrototypeAction(ctx, {
		action: "start",
		question: "Preview test?",
		variants: [{ id: "A", name: "Alpha", rationale: "Fast" }],
	});

	// Denied run refuses execution.
	const denyRunCtx = makeCtx(env, {
		executionAuthority: "unconsented-context",
		confirm: async (_t, msg) => {
			confirmPrompts.push(msg);
			return false;
		},
	});
	await expect(executePrototypeAction(denyRunCtx, {
		action: "run",
		argv: ["bun", "-e", "require('fs').writeFileSync('ran.txt', 'yes')"],
	})).rejects.toThrow(/denied/);
	const protoWt = inspectPrototype(ctx)!.prototypeWorktree;
	expect(existsSync(join(protoWt, "ran.txt"))).toBe(false);

	// Catch-up activity authorization discloses the first argv and full subsequent execution scope.
	const runPrompt = confirmPrompts[confirmPrompts.length - 1]!;
	expect(runPrompt).toContain(protoWt);
	expect(runPrompt).toContain("inherited environment credentials");
	expect(runPrompt).toContain("full network access");
	expect(runPrompt).toContain("full local user machine rights");
	expect(runPrompt).toContain("possible writes outside the prototype worktree");

	// Consented real HTTP preview server verifies loopback listening, blocks second preview, and stops with hasUI=false.
	const previewServerArgv = [
		process.execPath,
		"-e",
		"Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('proto-ok') });",
	];
	const previewRes = await executePrototypeAction(ctx, {
		action: "run",
		argv: previewServerArgv,
		preview: true,
	});
	expect(previewRes.hasProcess).toBe(true);
	expect(previewRes.message).toContain("verified listening");
	const runningSummary = inspectPrototype(ctx)!;
	expect(runningSummary.previewRunning).toBe(true);
	expect(runningSummary.previewListeningVerified).toBe(true);
	expect(runningSummary.previewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
	const resp = await fetch(runningSummary.previewUrl!);
	expect(await resp.text()).toBe("proto-ok");
	const firstPid = runningSummary.previewPid!;
	expect(isPidAlive(firstPid)).toBe(true);

	await expect(executePrototypeAction(ctx, {
		action: "run",
		argv: previewServerArgv,
		preview: true,
	})).rejects.toThrow(/already running/);

	// Stop is permitted without UI when owned in-process.
	const noUiCtx = makeCtx(env, { hasUI: false });
	const stopRes = await executePrototypeAction(noUiCtx, { action: "stop" });
	expect(stopRes.hasProcess).toBe(false);
	expect(isPidAlive(firstPid)).toBe(false);
	expect(inspectPrototype(ctx)!.previewRunning).toBe(false);

	// Start another preview and verify discard stops it cleanly and retains worktree.
	await executePrototypeAction(ctx, {
		action: "run",
		argv: previewServerArgv,
		preview: true,
	});
	const secondPid = inspectPrototype(ctx)!.previewPid!;
	expect(isPidAlive(secondPid)).toBe(true);

	const discardRes = await executePrototypeAction(ctx, { action: "discard" });
	expect(discardRes.hasProcess).toBe(false);
	expect(isPidAlive(secondPid)).toBe(false);
	expect(existsSync(protoWt)).toBe(true);
	expect(inspectPrototype(ctx)!.status).toBe("discarded");
	expect(inspectPrototype(ctx)!.active).toBe(false);
});

test("crash recovery marks unknown without blind PID kill, blocks run/complete/discard, and resumes after stop UI confirmation", async () => {
	const env = await setupProtoTest("crash-recovery");
	const ctx = makeCtx(env);
	await executePrototypeAction(ctx, {
		action: "start",
		question: "Crash test?",
		variants: [{ id: "A", name: "Alpha", rationale: "Resilient" }],
	});
	await executePrototypeAction(ctx, {
		action: "write",
		files: [{ path: "src/app.ts", content: "export const v = 1;\n" }],
	});

	// Spawn an unrelated dummy child process to prove reload/stop/stopPrototype NEVER blindly kill raw persisted PIDs.
	const dummy: ChildProcess = spawn("sleep", ["30"], { stdio: "ignore" });
	cleanups.push(async () => {
		try { dummy.kill("SIGKILL"); } catch { /* ignore */ }
	});
	const dummyPid = dummy.pid!;
	expect(isPidAlive(dummyPid)).toBe(true);

	// Persist a simulated crashed-host activeProcess pointing to dummyPid with a foreign hostInstanceId.
	const recordPath = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype.json");
	const rec = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
	rec.activeProcess = {
		pid: dummyPid,
		pgid: dummyPid,
		hostInstanceId: "crashed-previous-host-uuid",
		processToken: "crashed-token",
		argv: ["sleep", "30"],
		preview: true,
		port: 41234,
		url: "http://127.0.0.1:41234",
		startedAt: new Date().toISOString(),
		leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
	};
	await writeFile(recordPath, JSON.stringify(rec, null, 2) + "\n");

	const summary = inspectPrototype(ctx)!;
	expect(summary.liveProcessUnknown).toBe(true);
	expect(summary.lifecycleState).toBe("unknown");
	expect(summary.active).toBe(true);
	expect(isPidAlive(dummyPid)).toBe(true);

	// stopPrototype (e.g. dispose) must NOT blindly kill raw persisted PID.
	await stopPrototype({ commonDir: env.commonDir, runId: env.runId });
	expect(isPidAlive(dummyPid)).toBe(true);

	// run, complete, discard, and no-UI stop are all refused while unknown.
	await expect(executePrototypeAction(ctx, { action: "run", argv: ["echo", "hi"] })).rejects.toThrow(/stop/);
	await expect(executePrototypeAction(ctx, {
		action: "complete",
		notes: "n",
		componentRefs: [],
		states: [],
		assumptions: [],
	})).rejects.toThrow(/stop/);
	await expect(executePrototypeAction(ctx, { action: "discard" })).rejects.toThrow(/unknown/);
	await expect(executePrototypeAction(makeCtx(env, { hasUI: false }), { action: "stop" })).rejects.toThrow(/hasUI=true/);
	expect(isPidAlive(dummyPid)).toBe(true);

	// Explicit human reconciliation via stop with UI confirmation clears unknown WITHOUT killing dummyPid and resumes state.
	let reconcileTitle = "";
	const reconcileCtx = makeCtx(env, {
		confirm: async title => {
			reconcileTitle = title;
			return true;
		},
	});
	const stopped = await executePrototypeAction(reconcileCtx, { action: "stop" });
	expect(reconcileTitle).toContain("unknown");
	expect(stopped.hasProcess).toBe(false);
	expect(isPidAlive(dummyPid)).toBe(true);

	const resumedSummary = inspectPrototype(ctx)!;
	expect(resumedSummary.liveProcessUnknown).toBe(false);
	expect(resumedSummary.lifecycleState).toBe("active");

	// State is resumable: complete now succeeds.
	const completed = await executePrototypeAction(ctx, {
		action: "complete",
		notes: "Recovered and verified",
		componentRefs: ["src/app.ts"],
		states: ["default"],
		assumptions: ["none"],
	});
	expect(completed.reference?.selectedId).toBe("A");
	await verifyPrototypeReference(ctx, completed.reference!);
});

test("complete validates sensitivity/caps before copy, captures binary+lockfile, verifies native selection, and preserves historical refs across later discard & tree drift", async () => {
	const env = await setupProtoTest("complete-and-tamper");
	const confirmMessages: string[] = [];
	const ctx = makeCtx(env, {
		select: async (_title, options) => options[1], // Select variant B
		confirm: async (_title, msg) => {
			confirmMessages.push(msg);
			return true;
		},
	});

	await executePrototypeAction(ctx, {
		action: "start",
		question: "Dashboard card density?",
		variants: [
			{ id: "A", name: "Dense", rationale: "More rows" },
			{ id: "B", name: "Airy", rationale: "Easier scanning" },
		],
	});
	const protoWt = inspectPrototype(ctx)!.prototypeWorktree;

	// Sensitive file in worktree causes complete to REFUSE before copying/sealing.
	await writeFile(join(protoWt, ".env.secret"), "TOKEN=leaked\n");
	await expect(executePrototypeAction(ctx, {
		action: "complete",
		notes: "Should fail",
		componentRefs: ["Card"],
		states: ["ready"],
		assumptions: [],
	})).rejects.toThrow(/environment secret file/);
	await rm(join(protoWt, ".env.secret"));

	// Outside symlink in worktree also causes complete to REFUSE before copying.
	const outsideTarget = join(env.fixture.root, "outside.txt");
	await writeFile(outsideTarget, "external\n");
	await symlink(outsideTarget, join(protoWt, "leak-link.txt"));
	await expect(executePrototypeAction(ctx, {
		action: "complete",
		notes: "Should fail",
		componentRefs: ["Card"],
		states: ["ready"],
		assumptions: [],
	})).rejects.toThrow(/outside the prototype worktree/);
	await rm(join(protoWt, "leak-link.txt"));

	// Write normal source, binary PNG bytes, and a lockfile change.
	await executePrototypeAction(ctx, {
		action: "write",
		files: [
			{ path: "src/Dashboard.tsx", content: "export const Dashboard = () => 'Airy';\n" },
			{ path: "bun.lock", content: "{\n  \"lockfileVersion\": 1\n}\n" },
		],
	});
	const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
	await mkdir(join(protoWt, "assets"), { recursive: true });
	await writeFile(join(protoWt, "assets", "icon.png"), pngBytes);

	// Start real HTTP preview, modify source during preview so stability warning triggers, then complete.
	await executePrototypeAction(ctx, {
		action: "run",
		argv: [process.execPath, "-e", "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('v1') });"],
		preview: true,
	});
	const previewPid = inspectPrototype(ctx)!.previewPid!;
	await executePrototypeAction(ctx, {
		action: "write",
		files: [{ path: "src/Dashboard.tsx", content: "export const Dashboard = () => 'Airy v2';\n" }],
	});

	// Cancelled select rejects completion without stopping preview or sealing.
	const cancelSelectCtx = makeCtx(env, { select: async () => undefined });
	await expect(executePrototypeAction(cancelSelectCtx, {
		action: "complete",
		notes: "Cancelled",
		componentRefs: ["src/Dashboard.tsx"],
		states: ["empty"],
		assumptions: [],
	})).rejects.toThrow(/cancelled/);
	expect(isPidAlive(previewPid)).toBe(true);

	const completed = await executePrototypeAction(ctx, {
		action: "complete",
		notes: "Airy layout improves readability",
		componentRefs: ["src/Dashboard.tsx", "assets/icon.png"],
		states: ["empty", "populated"],
		assumptions: ["Stubbed metrics"],
	});
	expect(isPidAlive(previewPid)).toBe(false);
	expect(existsSync(protoWt)).toBe(true);

	const ref = prototypeReferenceSchema.parse(completed.reference);
	expect(ref.selectedId).toBe("B");
	expect(ref.summary).toContain("lockfiles changed: bun.lock");

	// Confirm dialog showed full file list, lockfile change, inspection prompt, and stability warning.
	const finalConfirm = confirmMessages[confirmMessages.length - 1]!;
	expect(finalConfirm).toContain("assets/icon.png");
	expect(finalConfirm).toContain("src/Dashboard.tsx");
	expect(finalConfirm).toContain("personally inspected");
	expect(finalConfirm).toContain("Source files changed during or after the last preview run");

	// Verify immutable snapshot contains exact binary base64 bytes.
	const snapshotPath = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype-snapshots", `${ref.digest}.json`);
	const snapshotObj = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
		files: Array<{ path: string; encoding: string; content: string }>;
	};
	const pngEntry = snapshotObj.files.find(f => f.path === "assets/icon.png");
	expect(pngEntry?.encoding).toBe("base64");
	expect(Buffer.from(pngEntry!.content, "base64")).toEqual(pngBytes);

	// Ordinary retained-tree drift does NOT invalidate snapshot.
	await writeFile(join(protoWt, "src", "Dashboard.tsx"), "export const drifted = true;\n");
	await verifyPrototypeReference(ctx, ref);

	// Tamper snapshot or selection certificate causes verifyPrototypeReference to fail.
	const originalSnapRaw = await readFile(snapshotPath, "utf8");
	await writeFile(snapshotPath, originalSnapRaw.replace("Airy layout", "Tampered layout"));
	await expect(verifyPrototypeReference(ctx, ref)).rejects.toThrow(/tamper/i);
	await writeFile(snapshotPath, originalSnapRaw);

	const selectionPath = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype-selections", `${ref.selectionDigest}.json`);
	const originalSelRaw = await readFile(selectionPath, "utf8");
	await writeFile(selectionPath, originalSelRaw.replace('"B"', '"A"'));
	await expect(verifyPrototypeReference(ctx, ref)).rejects.toThrow(/tamper/i);
	await writeFile(selectionPath, originalSelRaw);

	// Later exploration + discard does NOT invalidate the historical immutable reference (amendments preserve old refs).
	await executePrototypeAction(ctx, {
		action: "start",
		question: "Second exploration?",
		variants: [{ id: "C", name: "Tabs", rationale: "Alt" }],
	});
	await executePrototypeAction(ctx, { action: "discard" });
	await verifyPrototypeReference(ctx, ref);
});


test("per-run lock serializes concurrent actions, one-shot run bounds output, and stopPrototype tears down live process", async () => {
	const env = await setupProtoTest("concurrency-and-stop");
	const enteredConfirm = Promise.withResolvers<void>();
	const confirmGate = Promise.withResolvers<boolean>();
	const blockingCtx = makeCtx(env, {
		confirm: async () => {
			enteredConfirm.resolve();
			return confirmGate.promise;
		},
	});
	const fastCtx = makeCtx(env);

	const p1 = executePrototypeAction(blockingCtx, {
		action: "start",
		question: "Lock test?",
		variants: [{ id: "A", name: "Alpha", rationale: "Lock" }],
	});
	await enteredConfirm.promise;
	// Second concurrent start on same run queues behind p1 and then sees active prototype and rejects.
	const p2 = executePrototypeAction(fastCtx, {
		action: "start",
		question: "Second concurrent?",
		variants: [{ id: "B", name: "Beta", rationale: "Race" }],
	});
	confirmGate.resolve(true);
	await p1;
	await expect(p2).rejects.toThrow(/already active/);
	// One-shot command output truncation and non-zero exit settling hasProcess=false.
	const bigOut = await executePrototypeAction(fastCtx, {
		action: "run",
		argv: ["bun", "-e", "process.stdout.write('x'.repeat(30000))"],
	});
	expect(bigOut.hasProcess).toBe(false);
	expect(bigOut.processExitedCleanly).toBe(true);
	expect(bigOut.message).toContain("[output truncated]");

	await expect(executePrototypeAction(fastCtx, {
		action: "run",
		argv: ["bun", "-e", "process.stderr.write('boom'); process.exit(2)"],
	})).rejects.toThrow(/exited with code 2/);
	expect(inspectPrototype(fastCtx)!.hasLiveProcess).toBe(false);

	// Oversized file rejected before copying in complete.
	const protoWt = inspectPrototype(fastCtx)!.prototypeWorktree;
	await writeFile(join(protoWt, "huge.bin"), Buffer.alloc(300 * 1024, 0x41));
	await expect(executePrototypeAction(fastCtx, {
		action: "complete",
		notes: "oversized",
		componentRefs: [],
		states: [],
		assumptions: [],
	})).rejects.toThrow(/exceeds per-file cap/);
	await rm(join(protoWt, "huge.bin"));

	// Source mutation during complete confirm triggers post-stop stability failure.
	const mutateDuringConfirmCtx = makeCtx(env, {
		confirm: async title => {
			if (title.includes("Confirm inspected prototype")) {
				await writeFile(join(protoWt, "late-edit.ts"), "export const late = true;\n");
			}
			return true;
		},
	});
	await expect(executePrototypeAction(mutateDuringConfirmCtx, {
		action: "complete",
		notes: "unstable",
		componentRefs: [],
		states: [],
		assumptions: [],
	})).rejects.toThrow(/changed while stopping/);

	// stopPrototype cleanly tears down a live preview server.
	await executePrototypeAction(fastCtx, {
		action: "run",
		argv: [process.execPath, "-e", "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('stop-me') });"],
		preview: true,
	});
	const livePid = inspectPrototype(fastCtx)!.previewPid!;
	expect(isPidAlive(livePid)).toBe(true);
	await stopPrototype(fastCtx);
	expect(isPidAlive(livePid)).toBe(false);
	expect(inspectPrototype(fastCtx)!.previewRunning).toBe(false);
});

test("group teardown kills surviving descendants on leader exit, escalates SIGTERM-ignoring descendants, and stop preempts hung one-shot run", async () => {
	const env = await setupProtoTest("group-and-preempt");
	let spawnedSignal = Promise.withResolvers<void>();
	const ctx = makeCtx(env, {
		onLifecycle: event => {
			env.events.push(event);
			if (event.action === "run" && event.stage === "prepare" && event.hasProcess) {
				spawnedSignal.resolve();
			}
		},
	});

	await executePrototypeAction(ctx, {
		action: "start",
		question: "Process group safety?",
		variants: [{ id: "A", name: "Alpha", rationale: "Clean" }],
	});
	const protoWt = inspectPrototype(ctx)!.prototypeWorktree;

	// B1: one-shot command spawns a background descendant and leader exits 0 immediately;
	// teardownProcessGroup must kill the surviving descendant before returning.
	const childPidFile = join(protoWt, "descendant.pid");
	await executePrototypeAction(ctx, {
		action: "run",
		argv: ["sh", "-c", `sleep 30 >/dev/null 2>&1 & echo $! > "${childPidFile}"; exit 0`],
	});
	const descendantPid = Number((await readFile(childPidFile, "utf8")).trim());
	expect(descendantPid).toBeGreaterThan(0);
	expect(isPidAlive(descendantPid)).toBe(false);

	// B2: preview server spawns a SIGTERM-ignoring descendant while leader exits on SIGTERM;
	// stop must probe process group and escalate to SIGKILL.
	const stubbornPidFile = join(protoWt, "stubborn.pid");
	const started = await executePrototypeAction(ctx, {
		action: "run",
		argv: [
			"sh",
			"-c",
			`trap "" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "${stubbornPidFile}"; exec bun -e "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('ok') })"`,
		],
		preview: true,
	});
	expect(started.message).toContain("verified listening");
	const stubbornPid = Number((await readFile(stubbornPidFile, "utf8")).trim());
	expect(isPidAlive(stubbornPid)).toBe(true);

	await executePrototypeAction(ctx, { action: "stop" });
	expect(isPidAlive(stubbornPid)).toBe(false);

	// B3: stop interrupts a hung one-shot run immediately (does not block behind 60s timeout).
	spawnedSignal = Promise.withResolvers<void>();
	const hungPidFile = join(protoWt, "hung.pid");
	const hungPromise = executePrototypeAction(ctx, {
		action: "run",
		argv: ["sh", "-c", `echo $$ > "${hungPidFile}"; exec sleep 30`],
	});
	await spawnedSignal.promise;
	// Wait until hung.pid exists on disk via inspectPrototype/stat loop using microtasks? No, await stop after short readiness:
	// Wait for the spawned child to write hung.pid or be registered in inspectPrototype.
	while (!inspectPrototype(ctx)?.hasLiveProcess) {
		await Promise.resolve();
	}
	const hungPid = inspectPrototype(ctx)!.previewPid ?? Number(existsSync(hungPidFile) ? (await readFile(hungPidFile, "utf8")).trim() : "0");
	const t0 = Date.now();
	const stopRes = await executePrototypeAction(ctx, { action: "stop" });
	const elapsedMs = Date.now() - t0;
	expect(stopRes.hasProcess).toBe(false);
	expect(elapsedMs).toBeLessThan(5000);
	await expect(hungPromise).rejects.toThrow(/stopped by stop action/);
	if (hungPid > 0) expect(isPidAlive(hungPid)).toBe(false);
});

test("unlistening preview reports unverified, write preserves executable mode, complete refuses moved HEAD and hidden flags, and default root is persistent outside repo", async () => {
	const env = await setupProtoTest("correctness-nonblocks");
	const ctx = makeCtx(env);

	await executePrototypeAction(ctx, {
		action: "start",
		question: "Correctness checks?",
		variants: [{ id: "A", name: "Alpha", rationale: "Exact" }],
	});
	const protoWt = inspectPrototype(ctx)!.prototypeWorktree;

	// B4: process that does not bind loopback port reports previewListeningVerified=false & UNVERIFIED.
	const unverified = await executePrototypeAction(ctx, {
		action: "run",
		argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
		preview: true,
	});
	expect(unverified.message).toContain("UNVERIFIED");
	expect(inspectPrototype(ctx)!.previewListeningVerified).toBe(false);
	await executePrototypeAction(ctx, { action: "stop" });

	// Preserve executable mode on write overwrite.
	const scriptPath = join(protoWt, "scripts", "run.sh");
	await mkdir(join(protoWt, "scripts"), { recursive: true });
	await writeFile(scriptPath, "#!/bin/sh\necho old\n");
	await chmod(scriptPath, 0o755);
	await executePrototypeAction(ctx, {
		action: "write",
		files: [{ path: "scripts/run.sh", content: "#!/bin/sh\necho new\n" }],
	});
	expect(lstatSync(scriptPath).mode & 0o111).toBe(0o111);

	// Hidden tracked index flags (--assume-unchanged / --skip-worktree) refuse completion.
	await writeFile(join(protoWt, "README.md"), "modified-hidden\n");
	await git(protoWt, ["update-index", "--assume-unchanged", "README.md"]);
	await expect(executePrototypeAction(ctx, {
		action: "complete",
		notes: "hidden",
		componentRefs: [],
		states: [],
		assumptions: [],
	})).rejects.toThrow(/hidden git index flag/);
	await git(protoWt, ["update-index", "--no-assume-unchanged", "README.md"]);

	// Moving HEAD via a commit inside prototype worktree refuses completion.
	await git(protoWt, ["add", "README.md"]);
	await git(protoWt, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "proto commit"]);
	await expect(executePrototypeAction(ctx, {
		action: "complete",
		notes: "committed",
		componentRefs: [],
		states: [],
		assumptions: [],
	})).rejects.toThrow(/differs from base HEAD/);

	await executePrototypeAction(ctx, { action: "discard" });

	// Default retained worktree root (when env override unset) is persistent under ~/.omp/feat-flow-prototypes, outside repo & tmpdir.
	delete process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT;
	const defaultEnv = await setupProtoTest("default-persistent-root");
	delete process.env.OMP_FEAT_FLOW_PROTOTYPE_ROOT;
	const defaultCtx = makeCtx(defaultEnv);
	await executePrototypeAction(defaultCtx, {
		action: "start",
		question: "Default root?",
		variants: [{ id: "A", name: "Alpha", rationale: "Persistent" }],
	});
	const defaultProtoWt = inspectPrototype(defaultCtx)!.prototypeWorktree;
	cleanups.push(async () => {
		await rm(defaultProtoWt, { recursive: true, force: true });
	});
	expect(defaultProtoWt.startsWith(join(homedir(), ".omp", "feat-flow-prototypes"))).toBe(true);
	expect(defaultProtoWt.startsWith(defaultEnv.reqWorktree)).toBe(false);
	expect(defaultProtoWt.startsWith(defaultEnv.commonDir)).toBe(false);
	await executePrototypeAction(defaultCtx, { action: "discard" });
});

test("unchanged preview emits no source-change warning on complete and wildcard 0.0.0.0 bind stays unverified", async () => {
	const env = await setupProtoTest("fingerprint-parity-and-wildcard");
	const confirmMsgs: string[] = [];
	const ctx = makeCtx(env, {
		confirm: async (_title, msg) => {
			confirmMsgs.push(msg);
			return true;
		},
	});

	await executePrototypeAction(ctx, {
		action: "start",
		question: "Unchanged preview check?",
		variants: [{ id: "A", name: "Alpha", rationale: "Clean" }],
	});
	await executePrototypeAction(ctx, {
		action: "write",
		files: [
			{ path: "src/Widget.tsx", content: "export const Widget = () => 'stable';\n" },
			{ path: "scripts/helper.sh", content: "#!/bin/sh\necho ok\n" },
		],
	});
	await chmod(join(inspectPrototype(ctx)!.prototypeWorktree, "scripts", "helper.sh"), 0o755);

	// Wildcard 0.0.0.0 bind must NOT claim loopback verified.
	const wildcardRes = await executePrototypeAction(ctx, {
		action: "run",
		argv: [process.execPath, "-e", "Bun.serve({ hostname: '0.0.0.0', port: Number(process.env.PORT), fetch: () => new Response('wild') });"],
		preview: true,
	});
	expect(wildcardRes.message).toContain("wildcard");
	expect(wildcardRes.message).toContain("UNVERIFIED");
	expect(inspectPrototype(ctx)!.previewListeningVerified).toBe(false);
	await executePrototypeAction(ctx, { action: "stop" });

	// Proper loopback preview with NO file edits afterward must NOT emit false source-change warning.
	const loopbackRes = await executePrototypeAction(ctx, {
		action: "run",
		argv: [process.execPath, "-e", "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('ok') });"],
		preview: true,
	});
	expect(loopbackRes.message).toContain("verified listening");
	expect(inspectPrototype(ctx)!.previewListeningVerified).toBe(true);

	const stopRes = await executePrototypeAction(ctx, { action: "stop" });
	expect(stopRes.message).not.toContain("source files changed during preview");

	const completed = await executePrototypeAction(ctx, {
		action: "complete",
		notes: "Unchanged since preview",
		componentRefs: ["src/Widget.tsx"],
		states: ["ready"],
		assumptions: [],
	});
	expect(completed.reference?.selectedId).toBe("A");
	const finalConfirm = confirmMsgs[confirmMsgs.length - 1]!;
	expect(finalConfirm).not.toContain("Source files changed during or after the last preview run");
});

test("early preview exit propagates failed group teardown as unknown without clearing activeProcess", async () => {
	const env = await setupProtoTest("early-exit-failed-teardown");
	process.env.OMP_FEAT_FLOW_PROTOTYPE_TEARDOWN_WAIT_MS = "50";

	const ctx = makeCtx(env);
	await executePrototypeAction(ctx, {
		action: "start",
		question: "Early exit failure?",
		variants: [{ id: "A", name: "Alpha", rationale: "Safe" }],
	});
	const protoWt = inspectPrototype(ctx)!.prototypeWorktree;
	const pidFile = join(protoWt, "early-desc.pid");

	const origKill = process.kill.bind(process);
	let simulateGroupAlive = true;
	process.kill = ((pid: number, signal?: string | number) => {
		if (simulateGroupAlive && pid < 0 && signal === 0) {
			return true;
		}
		return origKill(pid, signal);
	}) as typeof process.kill;

	try {
		await expect(executePrototypeAction(ctx, {
			action: "run",
			argv: ["sh", "-c", `sleep 30 >/dev/null 2>&1 & echo $! > "${pidFile}"; exit 1`],
			preview: true,
		})).rejects.toThrow(/descendant teardown failed; state marked unknown/);

		const descPid = Number((await readFile(pidFile, "utf8")).trim());
		cleanups.push(async () => {
			try { origKill(descPid, "SIGKILL"); } catch { /* ignore */ }
		});

		// Record MUST remain unknown with activeProcess preserved (never overwritten to clean/active).
		const summary = inspectPrototype(ctx)!;
		expect(summary.lifecycleState).toBe("unknown");
		expect(summary.liveProcessUnknown).toBe(true);
		const recordPath = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype.json");
		const rawRecord = JSON.parse(readFileSync(recordPath, "utf8")) as { activeProcess: unknown; lifecycleState: string };
		expect(rawRecord.lifecycleState).toBe("unknown");
		expect(rawRecord.activeProcess).not.toBeNull();

		// Reconcile via stop UI so cleanup succeeds cleanly.
		simulateGroupAlive = false;
		try { origKill(descPid, "SIGKILL"); } catch { /* ignore */ }
		await executePrototypeAction(ctx, { action: "stop" });
		expect(inspectPrototype(ctx)!.lifecycleState).toBe("active");
	} finally {
		process.kill = origKill;
	}
});

test("stop preempts run paused inside prepare lifecycle callback before process spawn", async () => {
	const env = await setupProtoTest("stop-preempts-prepare");
	const prepareEntered = Promise.withResolvers<void>();
	const releasePrepare = Promise.withResolvers<void>();
	let blockRunPrepare = false;

	const ctx = makeCtx(env, {
		onLifecycle: async event => {
			env.events.push(event);
			if (blockRunPrepare && event.action === "run" && event.stage === "prepare") {
				prepareEntered.resolve();
				await releasePrepare.promise;
			}
		},
	});
	await executePrototypeAction(ctx, {
		action: "start",
		question: "Preempt prepare?",
		variants: [{ id: "A", name: "Alpha", rationale: "Clean" }],
	});
	const protoWt = inspectPrototype(ctx)!.prototypeWorktree;
	const markerPath = join(protoWt, "should-not-exist.txt");

	blockRunPrepare = true;
	const runPromise = executePrototypeAction(ctx, {
		action: "run",
		argv: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(markerPath)}, "ran")`],
	});
	await prepareEntered.promise;

	const stopPromise = executePrototypeAction(ctx, { action: "stop" });
	releasePrepare.resolve();

	await expect(runPromise).rejects.toThrow(/stopped|current/);
	const stopRes = await stopPromise;
	expect(stopRes.hasProcess).toBe(false);
	expect(existsSync(markerPath)).toBe(false);
	expect(inspectPrototype(ctx)!.hasLiveProcess).toBe(false);
});

test("same-PID dual loopback+wildcard bind stays unverified and output redacts single/multiline env secrets", async () => {
	const env = await setupProtoTest("dual-bind-and-redaction");
	const ctx = makeCtx(env);
	await executePrototypeAction(ctx, {
		action: "start",
		question: "Dual bind & secrets?",
		variants: [{ id: "A", name: "Alpha", rationale: "Hardened" }],
	});

	// B3: Same process binding BOTH 127.0.0.1:PORT and :::PORT (*:PORT) must NOT verify as loopback-only.
	const dualServer = await executePrototypeAction(ctx, {
		action: "run",
		argv: [
			process.execPath,
			"-e",
			"const p = Number(process.env.PORT); Bun.serve({ hostname: '127.0.0.1', port: p, fetch: () => new Response('lo') }); Bun.serve({ hostname: '::', port: p, fetch: () => new Response('wild') });",
		],
		preview: true,
	});
	expect(dualServer.message).toContain("wildcard");
	expect(dualServer.message).toContain("UNVERIFIED");
	expect(inspectPrototype(ctx)!.previewListeningVerified).toBe(false);
	await executePrototypeAction(ctx, { action: "stop" });

	// B4: Inherited *KEY*/*TOKEN*/*SECRET*/*PASSWORD*/*CREDENTIAL*/AUTH* env values (including multiline) are redacted in stdout/stderr on both success & failure.
	const prevApiKey = process.env.DUMMY_TEST_API_KEY;
	const prevAuthToken = process.env.DUMMY_TEST_AUTH_TOKEN;
	process.env.DUMMY_TEST_API_KEY = "sk_dummy_secret_value_12345";
	process.env.DUMMY_TEST_AUTH_TOKEN = "multiline_tok_part1\nmultiline_tok_part2";
	cleanups.push(async () => {
		if (prevApiKey === undefined) delete process.env.DUMMY_TEST_API_KEY;
		else process.env.DUMMY_TEST_API_KEY = prevApiKey;
		if (prevAuthToken === undefined) delete process.env.DUMMY_TEST_AUTH_TOKEN;
		else process.env.DUMMY_TEST_AUTH_TOKEN = prevAuthToken;
	});

	const okOut = await executePrototypeAction(ctx, {
		action: "run",
		argv: [
			process.execPath,
			"-e",
			"console.log('key=' + process.env.DUMMY_TEST_API_KEY); console.error('tok=' + process.env.DUMMY_TEST_AUTH_TOKEN);",
		],
	});
	expect(okOut.message).toContain("[REDACTED]");
	expect(okOut.message).not.toContain("sk_dummy_secret_value_12345");
	expect(okOut.message).not.toContain("multiline_tok_part1");
	expect(okOut.message).not.toContain("multiline_tok_part2");

	let errMsg = "";
	try {
		await executePrototypeAction(ctx, {
			action: "run",
			argv: [
				process.execPath,
				"-e",
				"console.log(process.env.DUMMY_TEST_API_KEY); console.error(String(process.env.DUMMY_TEST_AUTH_TOKEN).split('\\n')[1]); process.exit(3);",
			],
		});
	} catch (err) {
		errMsg = err instanceof Error ? err.message : String(err);
	}
	expect(errMsg).toContain("[REDACTED]");
	expect(errMsg).not.toContain("sk_dummy_secret_value_12345");
	expect(errMsg).not.toContain("multiline_tok_part2");
});

test("rename origPath sensitivity/fingerprint coverage and recomputed alternativesDigest consistency", async () => {
	const env = await setupProtoTest("rename-orig-and-alt-digest");
	// Add tracked sensitive file and normal rename sources in base commit.
	await writeFile(join(env.reqWorktree, ".env.secret"), "BASE_SECRET=1\n");
	await writeFile(join(env.reqWorktree, "src-a.txt"), "same-bytes\n");
	await writeFile(join(env.reqWorktree, "src-b.txt"), "same-bytes\n");
	await git(env.reqWorktree, ["add", ".env.secret", "src-a.txt", "src-b.txt"]);
	await git(env.reqWorktree, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "add rename fixtures"]);

	const ctx = makeCtx(env);
	await executePrototypeAction(ctx, {
		action: "start",
		question: "Rename & digest check?",
		variants: [
			{ id: "A", name: "Alpha", rationale: "First" },
			{ id: "B", name: "Beta", rationale: "Second" },
		],
	});
	const protoWt = inspectPrototype(ctx)!.prototypeWorktree;

	// B5: renaming a tracked sensitive file to a benign name must be refused BEFORE reading diff.
	await git(protoWt, ["mv", ".env.secret", "renamed-benign.txt"]);
	await expect(executePrototypeAction(ctx, {
		action: "complete",
		notes: "Should fail on sensitive rename origin",
		componentRefs: [],
		states: [],
		assumptions: [],
	})).rejects.toThrow(/rename\/copy origin involves environment secret file/);
	await git(protoWt, ["reset", "--hard", "HEAD"]);

	// B5: two different rename origins to the same destination with identical bytes produce different preview fingerprints.
	await git(protoWt, ["mv", "src-a.txt", "dest.txt"]);
	await executePrototypeAction(ctx, {
		action: "run",
		argv: [process.execPath, "-e", "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('a') });"],
		preview: true,
	});
	await executePrototypeAction(ctx, { action: "stop" });
	const recordPath = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype.json");
	const parsedRecA: unknown = JSON.parse(readFileSync(recordPath, "utf8"));
	expect(parsedRecA && typeof parsedRecA === "object" && "lastPreviewTreeDigest" in parsedRecA).toBe(true);
	const digestA = parsedRecA && typeof parsedRecA === "object" && "lastPreviewTreeDigest" in parsedRecA ? parsedRecA.lastPreviewTreeDigest : null;

	await git(protoWt, ["reset", "--hard", "HEAD"]);
	await git(protoWt, ["mv", "src-b.txt", "dest.txt"]);
	await executePrototypeAction(ctx, {
		action: "run",
		argv: [process.execPath, "-e", "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('b') });"],
		preview: true,
	});
	await executePrototypeAction(ctx, { action: "stop" });
	const parsedRecB: unknown = JSON.parse(readFileSync(recordPath, "utf8"));
	const digestB = parsedRecB && typeof parsedRecB === "object" && "lastPreviewTreeDigest" in parsedRecB ? parsedRecB.lastPreviewTreeDigest : null;
	expect(digestA).toBeString();
	expect(digestB).toBeString();
	expect(digestA).not.toBe(digestB);

	const completed = await executePrototypeAction(ctx, {
		action: "complete",
		notes: "Renamed src-b",
		componentRefs: ["dest.txt"],
		states: ["ready"],
		assumptions: [],
	});
	const ref = completed.reference!;
	await verifyPrototypeReference(ctx, ref);

	// Non-blocking hardening: forged snapshot with matching recomputed file hash + mismatched alternativesDigest/variants is rejected.
	const snapshotsDir = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype-snapshots");
	const selectionsDir = join(env.commonDir, "omp-feat-flow", "runs", env.runId, "prototype-selections");
	const snapPath = join(snapshotsDir, `${ref.digest}.json`);
	const selPath = join(selectionsDir, `${ref.selectionDigest}.json`);
	const snapObj = JSON.parse(readFileSync(snapPath, "utf8")) as Record<string, unknown>;
	const selObj = JSON.parse(readFileSync(selPath, "utf8")) as Record<string, unknown>;
	snapObj.variants = [{ id: "A", name: "TamperedName", rationale: "First" }];
	const forgedSnapBody = JSON.stringify(snapObj);
	const forgedSnapDigest = createHash("sha256").update(forgedSnapBody).digest("hex");
	await writeFile(join(snapshotsDir, `${forgedSnapDigest}.json`), forgedSnapBody);
	selObj.snapshotDigest = forgedSnapDigest;
	const forgedSelBody = JSON.stringify(selObj);
	const forgedSelDigest = createHash("sha256").update(forgedSelBody).digest("hex");
	await writeFile(join(selectionsDir, `${forgedSelDigest}.json`), forgedSelBody);
	await expect(verifyPrototypeReference(ctx, {
		...ref,
		digest: forgedSnapDigest,
		selectionDigest: forgedSelDigest,
	})).rejects.toThrow(/alternatives digest mismatch/);
});