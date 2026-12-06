import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

import { ConfigError, fill, loadConfig } from "../src/config.ts";
import { footer } from "../src/launch-footer.ts";
import { withoutDoriEnv, withState } from "./fakes.ts";

const state = withState();
let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = withoutDoriEnv();
});
afterEach(() => restoreEnv());

test("the shipped example config loads, with ~ paths expanded and unset fields defaulted", async () => {
  const c = await loadConfig(join(import.meta.dir, "../../references/config.example.json"), "/home/ana");
  expect(c.stateDir).toBe("/home/ana/.dori/state");
  expect(c.defaultCwd).toBe("/home/ana/code/my-project");
  expect(c.closeAfterMin).toBe(5);
  expect(c.guard.diskFreeMinGb).toBe(50);
  expect(c.runtime).toBe("herdr");
});

test("a missing config file falls back to defaults and DORI_STATE_DIR wins over the file", async () => {
  process.env["DORI_STATE_DIR"] = state.dir;
  const c = await loadConfig("/nonexistent/config.json", "/home/ana");
  expect(c.stateDir).toBe(state.dir);
  expect(c.agentCommand).toEqual(["omo", "--model", "{model}", "{prompt}"]);
});

test("repoIdentities keys are matched as lowercase owner/repo, whatever case the file uses", async () => {
  const path = join(state.dir, "config.json");
  await Bun.write(
    path,
    JSON.stringify({ repoIdentities: { "Acme/App": { name: "Example Dev", email: "dev@example.com" } } }),
  );
  const c = await loadConfig(path, "/home/ana");
  expect(c.repoIdentities["acme/app"]).toEqual({ name: "Example Dev", email: "dev@example.com" });
});

test("malformed repoIdentities entries are dropped, so launch still writes its footer and verify-pr reports the repo as unconfigured", async () => {
  const path = join(state.dir, "config.json");
  const good = { name: "Example Dev", email: "dev@example.com" };
  await Bun.write(
    path,
    JSON.stringify({
      repoIdentities: {
        "acme/null": null,
        "acme/text": "dev@example.com",
        "acme/number": { name: 1, email: "dev@example.com" },
        "acme/blank": { name: "Example Dev", email: " " },
        "acme/app": good,
      },
    }),
  );
  const c = await loadConfig(path, "/home/ana");
  expect(c.repoIdentities).toEqual({ "acme/app": good });
  const lane = {
    key: "demo-lane",
    title: "demo",
    thread: "none",
    brief: "/b.md",
    done: "merged acme/app#1",
    openedAt: "2026-01-01T00:00:00Z",
  };
  expect(footer(lane, "w1:p1", c.repoIdentities)).toContain("  - acme/app: git -c user.name='Example Dev'");
  for (const value of [null, "acme", [good]]) {
    await Bun.write(path, JSON.stringify({ repoIdentities: value }));
    expect((await loadConfig(path, "/home/ana")).repoIdentities).toEqual({});
  }
});

test("a goalMarker that is not a string falls back to the default, so a typo never turns the goal check off", async () => {
  const path = join(state.dir, "config.json");
  for (const value of [null, false, 0, {}, ["Pursuing goal"]]) {
    await Bun.write(path, JSON.stringify({ goalMarker: value }));
    expect((await loadConfig(path, "/home/ana")).goalMarker).toBe("Pursuing goal");
  }
  // An empty string is the documented way to turn the check off, so it is kept.
  await Bun.write(path, JSON.stringify({ goalMarker: "" }));
  expect((await loadConfig(path, "/home/ana")).goalMarker).toBe("");
});

test("startupWaitSeconds is a nonnegative number of seconds; anything else falls back to 180", async () => {
  const path = join(state.dir, "config.json");
  await Bun.write(path, JSON.stringify({ startupWaitSeconds: 300 }));
  expect((await loadConfig(path, "/home/ana")).startupWaitSeconds).toBe(300);
  for (const value of [null, "300", -1, {}, [300]]) {
    await Bun.write(path, JSON.stringify({ startupWaitSeconds: value }));
    expect((await loadConfig(path, "/home/ana")).startupWaitSeconds).toBe(180);
  }
});

test("runtime is herdr, hc or absent; any other value stops the load with ConfigError", async () => {
  const path = join(state.dir, "config.json");
  for (const value of ["herdr", "hc"] as const) {
    await Bun.write(path, JSON.stringify({ runtime: value }));
    expect((await loadConfig(path, "/home/ana")).runtime).toBe(value);
  }
  await Bun.write(path, JSON.stringify({}));
  expect((await loadConfig(path, "/home/ana")).runtime).toBeUndefined();
  for (const value of ["x", "HC", "", null, 1, ["hc"]]) {
    await Bun.write(path, JSON.stringify({ runtime: value }));
    await expect(loadConfig(path, "/home/ana")).rejects.toBeInstanceOf(ConfigError);
  }
});

test("hcSpace is an id-shaped word or absent; anything else stops the load, since it rides in hc argv as a label", async () => {
  const path = join(state.dir, "config.json");
  await Bun.write(path, JSON.stringify({ hcSpace: "sp28aa8f4768907d408ee1654e64534da2" }));
  expect((await loadConfig(path, "/home/ana")).hcSpace).toBe("sp28aa8f4768907d408ee1654e64534da2");
  await Bun.write(path, JSON.stringify({}));
  expect((await loadConfig(path, "/home/ana")).hcSpace).toBeUndefined();
  for (const value of ["", "sp 1", "sp=1", "sp1\n", 7, null, ["sp1"]]) {
    await Bun.write(path, JSON.stringify({ hcSpace: value }));
    await expect(loadConfig(path, "/home/ana")).rejects.toThrow("invalid hcSpace");
  }
});

test("hcSpaces maps folders to space ids, with ~ expanded against the home", async () => {
  const path = join(state.dir, "config.json");
  await Bun.write(path, JSON.stringify({ hcSpaces: { "~/code/shop": "sp-shop", "/srv/tools": "sp.c_1-2" } }));
  expect((await loadConfig(path, "/home/ana")).hcSpaces).toEqual({
    "/home/ana/code/shop": "sp-shop",
    "/srv/tools": "sp.c_1-2",
  });
  await Bun.write(path, JSON.stringify({}));
  expect((await loadConfig(path, "/home/ana")).hcSpaces).toBeUndefined();
});

test("a hcSpaces entry that names no absolute folder or no id-shaped space stops the load and is named", async () => {
  const path = join(state.dir, "config.json");
  for (const [value, named] of [
    [null, "invalid hcSpaces:"],
    [["sp1"], "invalid hcSpaces:"],
    ["sp1", "invalid hcSpaces:"],
    [{ "": "sp1" }, 'invalid hcSpaces folder ""'],
    [{ "code/app": "sp1" }, 'invalid hcSpaces folder "code/app"'],
    [{ "/a": "" }, 'invalid hcSpaces["/a"]'],
    [{ "/a": "sp 1" }, 'invalid hcSpaces["/a"]'],
    [{ "/a": 7 }, 'invalid hcSpaces["/a"]'],
    [{ "/a": "sp1", "/b": null }, 'invalid hcSpaces["/b"]'],
  ] as const) {
    await Bun.write(path, JSON.stringify({ hcSpaces: value }));
    const load = loadConfig(path, "/home/ana");
    await expect(load).rejects.toBeInstanceOf(ConfigError);
    await expect(load).rejects.toThrow(named);
  }
});

test("slack.trustedBotUsers lists the bot user ids to trust, and is empty when unset", async () => {
  const path = join(state.dir, "config.json");
  expect((await loadConfig("/nonexistent/config.json", "/home/ana")).slack.trustedBotUsers).toEqual([]);
  await Bun.write(path, JSON.stringify({ slack: { trustedBotUsers: ["U0CPQR4F5LK"] } }));
  expect((await loadConfig(path, "/home/ana")).slack.trustedBotUsers).toEqual(["U0CPQR4F5LK"]);
});

test("a slack section or trustedBotUsers entry that is no Slack user id stops the load, since the list decides who may instruct the Dori", async () => {
  const path = join(state.dir, "config.json");
  for (const slack of [
    "U0CPQR4F5LK",
    { trustedBotUsers: "U0CPQR4F5LK" },
    { trustedBotUsers: ["@pointropay"] },
    { trustedBotUsers: [1] },
    { trustedBotUser: ["U0CPQR4F5LK"] },
  ]) {
    await Bun.write(path, JSON.stringify({ slack }));
    await expect(loadConfig(path, "/home/ana")).rejects.toBeInstanceOf(ConfigError);
  }
});

test("hook templates fill each argument separately, so text with spaces or quotes stays one argument", () => {
  const argv = fill(["notify", "--thread", "{thread}", "--text", "{text}"], {
    thread: "chat:1/2",
    text: `it's "done"; rm -rf /`,
  });
  expect(argv).toEqual(["notify", "--thread", "chat:1/2", "--text", `it's "done"; rm -rf /`]);
});

test("the old heavySlots key is read as the heavy ceiling, and heavyMaxSlots wins when both are set", async () => {
  const path = join(state.dir, "config.json");
  await Bun.write(path, JSON.stringify({ heavySlots: 3 }));
  expect(await loadConfig(path, "/home/ana")).toMatchObject({ heavyMinSlots: 1, heavyMaxSlots: 3, heavyJobMemGb: 4 });
  await Bun.write(path, JSON.stringify({ heavySlots: 3, heavyMaxSlots: 5 }));
  expect((await loadConfig(path, "/home/ana")).heavyMaxSlots).toBe(5);
  await Bun.write(path, JSON.stringify({ heavySlots: 1, heavyMinSlots: 2 }));
  await expect(loadConfig(path, "/home/ana")).rejects.toThrow("invalid heavyMinSlots");
});
