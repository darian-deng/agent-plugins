import { fileURLToPath } from "node:url";
import "../tests/support/unit-environment";

// Bun's implicit child environment retains its startup snapshot, including Git hook selectors.
const child = Bun.spawn([
	process.execPath, "test", "--preload", "./tests/support/unit-environment.ts", "tests/local",
	...process.argv.slice(2),
], {
	cwd: fileURLToPath(new URL("..", import.meta.url)),
	stdio: ["inherit", "inherit", "inherit"],
	env: { ...process.env },
});
process.once("SIGINT", () => child.kill("SIGINT"));
process.once("SIGTERM", () => child.kill("SIGTERM"));
process.exit(await child.exited);
