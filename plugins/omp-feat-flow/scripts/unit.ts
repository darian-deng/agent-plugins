import { fileURLToPath } from "node:url";
import "../tests/support/unit-environment";

const extraArgs = process.argv.slice(2);
const hasTimeoutArg = extraArgs.some(arg => arg === "--timeout" || arg.startsWith("--timeout="));

// Bun's implicit child environment retains its startup snapshot, including Git hook selectors.
const child = Bun.spawn([
	process.execPath, "test",
	...(hasTimeoutArg ? [] : ["--timeout", "15000"]),
	"--preload", "./tests/support/unit-environment.ts", "tests/local",
	...extraArgs,
], {
	cwd: fileURLToPath(new URL("..", import.meta.url)),
	stdio: ["inherit", "inherit", "inherit"],
	env: { ...process.env },
});
process.once("SIGINT", () => child.kill("SIGINT"));
process.once("SIGTERM", () => child.kill("SIGTERM"));
process.exit(await child.exited);
