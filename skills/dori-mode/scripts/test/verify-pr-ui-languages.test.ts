import { expect, test } from "bun:test";

import { formatVerifyPr, verifyPr } from "../src/verify-pr.ts";
import { commit, recordedRunner, snapshot, withIdentity } from "./verify-pr-setup.ts";

const watchdog = {
  filename: "cmd/cotobot/watchdog_operator_stop_test.go",
  status: "added",
  patch: "+// Check that the next watchdog window leaves the operator's stop in place.",
};

test("the Go watchdog test meets fix coverage but produces no Bun UI rerun", async () => {
  const files = [{ filename: "cmd/cotobot/watchdog.go", status: "modified" }, watchdog];
  const pr = snapshot([commit(files, "fix(watchdog): respect operator stop")]);
  const result = await verifyPr(pr.repo, pr.number, recordedRunner(pr).run, withIdentity);
  expect(result.ok).toBe(true);
  expect(result.warnings).toEqual([]);
  expect(formatVerifyPr(result)).toContain("No changed async UI test candidates found; no loop executed.");
});

test("mixed-language changes only put JS and TS UI tests in the Bun command", async () => {
  const paths = ["src/dialog.test.tsx", "test/browser/flow.spec.mts", "test/ui/dialog.test.js"];
  const files = [
    watchdog,
    { filename: "ui/dialog_test.py", status: "added" },
    { filename: "src/worker.test.ts", status: "added" },
    ...paths.map((filename) => ({ filename, status: "added" })),
  ];
  const pr = snapshot([commit(files, "test: exercise the dialog")]);
  const result = await verifyPr(pr.repo, pr.number, recordedRunner(pr).run, withIdentity);
  expect(result.asyncUiTests).toEqual(paths);
  expect(result.loopCommand).toContain(paths.map((filename) => `'./${filename}'`).join(" "));
});
