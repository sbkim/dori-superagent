import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { APP_TOKEN_FILE_NAME, slackAppToken } from "../src/slack-app-token.ts";
import { TokenFileError } from "../src/slack-token.ts";
import { withState } from "./fakes.ts";

// The app-level token Socket Mode connects with is read from an owner-only file in the home, never from a variable.
let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const home = (): string => {
  const dir = join(realpathSync(state.dir), "home");
  mkdirSync(dir, { recursive: true });
  return dir;
};
const write = (path: string, text: string, mode = 0o600): string => {
  writeFileSync(path, text);
  chmodSync(path, mode);
  return path;
};
const read = (env: Record<string, string | undefined> = {}, uid = process.getuid?.()): string =>
  slackAppToken(env, "linux", uid, join(home(), "config.json"));

test("the home's own slack-app-token is read, trimmed, with no variable set", () => {
  write(join(home(), APP_TOKEN_FILE_NAME), "  xapp-1-own\n");
  expect(read()).toBe("xapp-1-own");
});

test("DORI_SLACK_APP_TOKEN_FILE names another file inside the home", () => {
  write(join(home(), APP_TOKEN_FILE_NAME), "xapp-1-own\n");
  const named = write(join(home(), "socket-token"), "xapp-1-named\n");
  expect(read({ DORI_SLACK_APP_TOKEN_FILE: named })).toBe("xapp-1-named");
});

test("no app token file is NO_SLACK_APP_TOKEN, and a token in a variable is never read", () => {
  expect(() => read({ DORI_SLACK_APP_TOKEN: "xapp-1-env" })).toThrow(TokenFileError);
  expect(() => read({ DORI_SLACK_APP_TOKEN: "xapp-1-env" })).toThrow(/^NO_SLACK_APP_TOKEN: .*slack-app-token/);
});

test("a file open to group or others, or owned by another user, is refused", () => {
  const file = write(join(home(), APP_TOKEN_FILE_NAME), "xapp-1-open\n", 0o640);
  expect(() => read()).toThrow(/DORI_SLACK_APP_TOKEN_FILE .* is open to group or others \(mode 640\); chmod 600 it/);
  chmodSync(file, 0o600);
  const other = (process.getuid?.() ?? 0) + 1;
  expect(() => read({}, other)).toThrow(/is owned by uid \d+, not by this user/);
  expect(read()).toBe("xapp-1-open");
});

test("a file outside the home is refused, also when a link inside the home leads there", () => {
  const outside = join(realpathSync(state.dir), "elsewhere");
  mkdirSync(outside, { recursive: true });
  const far = write(join(outside, "token"), "xapp-1-far\n");
  expect(() => read({ DORI_SLACK_APP_TOKEN_FILE: far })).toThrow(/is outside this home/);
  symlinkSync(far, join(home(), APP_TOKEN_FILE_NAME));
  expect(() => read()).toThrow(/is outside this home/);
});

test("a file holding a bot or user token instead of an app-level one is refused", () => {
  write(join(home(), APP_TOKEN_FILE_NAME), "xoxb-bot\n");
  expect(() => read()).toThrow(/does not hold an app-level token \(xapp-\.\.\.\)/);
});
