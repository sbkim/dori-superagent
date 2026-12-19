import { expect, test } from "bun:test";
import { join } from "node:path";

import { launchLane } from "../src/launch.ts";
import { depsFor, fakeClock, newWorld, withState } from "./fakes.ts";

test("a bare override is rejected before writing the brief, registering or opening a session", async () => {
  const state = withState();
  try {
    const world = newWorld();
    const deps = depsFor(world, fakeClock(0), state.dir, { runtime: "hc" });
    const brief = join(state.dir, "brief.md");
    const content = "Do the work.\n";
    await Bun.write(brief, content);
    await expect(
      launchLane(deps, {
        key: "bare-model",
        title: "t",
        brief,
        done: "closed acme/app#3",
        model: "gpt-6.3-astra:high",
      }),
    ).rejects.toThrow("--model must include a provider");
    expect(world.calls).toEqual([]);
    expect(await deps.registry.read("bare-model")).toBeNull();
    expect(await Bun.file(brief).text()).toBe(content);
  } finally {
    state.done();
  }
});

test("a qualified override reaches the terminal intact and is named if the provider has no API key", async () => {
  const state = withState();
  try {
    const world = newWorld();
    const deps = depsFor(world, fakeClock(0), state.dir, { runtime: "hc" });
    const brief = join(state.dir, "brief.md");
    await Bun.write(brief, "Do the work.\n");
    const model = "codex/gpt-6.3-astra:high";
    const run: typeof deps.run = async (args, opts) => {
      const result = await deps.run(args, opts);
      const term = args[2] === "send" ? world.terminals[args[3] ?? ""] : undefined;
      if (term) term.screen = "No API key found for provider codex";
      return result;
    };
    const result = await launchLane(
      { ...deps, run },
      { key: "explicit", title: "t", brief, done: "closed acme/app#3", model },
    );
    expect(result.lane.model).toBe(model);
    const sent = world.calls.find((args) => args[2] === "send");
    expect(sent?.join(" ")).toContain(`--model ${model}`);
    expect(result.startup).toContain(`No API key (model: ${model})`);
  } finally {
    state.done();
  }
});
