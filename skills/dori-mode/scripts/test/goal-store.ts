// omo's on-disk session store as launch reads it: one session file per launch, and its goal record beside it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let sessions = 0;

/**
 * A session created at `at` whose first user message is the launch prompt for `lane`. The returned function writes its
 * goal record with the given status, as omo does once the agent sets a goal.
 */
export const omoSession = (store: string, at: string, lane: string): ((status: string) => void) => {
  mkdirSync(join(store, "extensions", "goal"), { recursive: true });
  const n = ++sessions;
  const id = `01a1b6d8-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const prompt = `ulw set goal and work. Read and execute the lane brief at /briefs/${lane}.md in full. You are the ${lane} lane; report as the brief's footer says.`;
  writeFileSync(
    join(store, `${at.replace(/:/g, "-").replace(".", "-")}_${id}.jsonl`),
    [
      { type: "session", version: 3, id, timestamp: at, cwd: "/repo" },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: at,
        message: { role: "user", content: [{ type: "text", text: prompt }] },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n",
  );
  return (status) =>
    writeFileSync(
      join(store, "extensions", "goal", `${id}.json`),
      JSON.stringify({ version: 1, goal: { id: `g${n}`, threadId: id, objective: "ship it", status } }),
    );
};
