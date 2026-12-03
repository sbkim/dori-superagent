import { expect, test } from "bun:test";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";

const scripts = join(import.meta.dir, "..");
const cli = join(scripts, "src", "cli.ts");

// `bun link` puts `dori` on PATH as a symlink to this file, so it runs only while git holds it as 100755 and the
// checkout keeps that bit: a00bdb6 committed it as 100644 and every `dori` call then failed with Permission denied.
test("cli.ts stays executable in the index and on disk, since the dori symlink on PATH runs it directly", () => {
  expect(() => accessSync(cli, constants.X_OK)).not.toThrow();
  const inside = Bun.spawnSync(["git", "rev-parse", "--is-inside-work-tree"], { cwd: scripts });
  if (inside.exitCode !== 0 || inside.stdout.toString().trim() !== "true") return;
  const entry = Bun.spawnSync(["git", "ls-files", "-s", "--", "cli.ts"], { cwd: join(scripts, "src") });
  expect(entry.exitCode).toBe(0);
  expect(entry.stdout.toString().split(" ")[0]).toBe("100755");
});
