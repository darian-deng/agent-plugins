import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Hook selectors override git -C. The unit launcher also creates a clean Bun startup snapshot;
// deleting process.env alone cannot sanitize Bun.spawn calls that omit an explicit env.
for (const key of Object.keys(process.env)) {
	if (/^(?:ORCA_|CMUX_|GIT_)/i.test(key)) delete process.env[key];
}
Object.assign(process.env, {
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
	GIT_AUTHOR_NAME: "Feat Flow Fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "Feat Flow Fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});
const configRoot = mkdtempSync(join(tmpdir(), "omp-unit-config-"));
process.env.OMP_FEAT_FLOW_USER_CONFIG = join(configRoot, "user.json");
process.once("exit", () => rmSync(configRoot, { recursive: true, force: true }));
delete process.env.LINEAR_API_KEY;
delete process.env.OMP_FEAT_FLOW_WORKSPACE_HOST;
delete process.env.OMP_FEAT_FLOW_CMUX;
