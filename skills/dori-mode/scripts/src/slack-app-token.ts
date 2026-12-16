/** The Slack app-level token Socket Mode connects with, read only from an owner-only file in this home. */
import { existsSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { configPath } from "./config.ts";
import { type Env, homeOf, inside, readTokenFile, real, TokenFileError, type Uid } from "./slack-token.ts";

/** The app-level token file Socket Mode reads next to the config when DORI_SLACK_APP_TOKEN_FILE is not set. */
export const APP_TOKEN_FILE_NAME = "slack-app-token";
export const APP_TOKEN_FILE_VAR = "DORI_SLACK_APP_TOKEN_FILE";
/** The first word of the error when there is no app-level token file at all. */
export const NO_SLACK_APP_TOKEN = "NO_SLACK_APP_TOKEN";

/**
 * The app-level token (`xapp-`) that opens a Socket Mode connection, read only from a file: the one
 * DORI_SLACK_APP_TOKEN_FILE names, else this home's slack-app-token. There is no variable holding the token itself, since
 * hc puts a session's env on its command line (#200). The file must resolve inside this home (no flag lets one outside
 * in: no lane is ever handed this token) and pass the same checks as the bot token's file. No file is a TokenFileError
 * starting NO_SLACK_APP_TOKEN, never read as no push.
 */
export const slackAppToken = (
  env: Env = process.env,
  platform: string = process.platform,
  uid: Uid = process.getuid?.(),
  configFile: string = configPath(),
): string => {
  const home = homeOf(configFile);
  const named = env[APP_TOKEN_FILE_VAR];
  const own = join(home, APP_TOKEN_FILE_NAME);
  if (!named && !existsSync(own))
    throw new TokenFileError(
      `${NO_SLACK_APP_TOKEN}: write the app-level token (xapp-...) to ${own} (chmod 600), or name its file in ${APP_TOKEN_FILE_VAR}`,
    );
  const file = real(named ? (isAbsolute(named) ? named : `${process.cwd()}${sep}${named}`) : own);
  if (!inside(home, file))
    throw new TokenFileError(
      `${APP_TOKEN_FILE_VAR} ${file} is outside this home (${home}), so it may be another home's`,
    );
  const token = readTokenFile(file, platform, uid, APP_TOKEN_FILE_VAR);
  if (!token.startsWith("xapp-"))
    throw new TokenFileError(`${APP_TOKEN_FILE_VAR} ${file} does not hold an app-level token (xapp-...)`);
  return token;
};
