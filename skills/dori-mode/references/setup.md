# Setup

Run these once, in order. Stop and ask the owner wherever a step needs their choice or their hand.

## 1. herdr or hc

The Dori runs its sessions on one of two runtimes. herdr is a terminal multiplexer: every lane is a herdr tab, and herdr lets you read a pane, type into it and see which process runs there. hc (herdr-core) keeps each lane in its own terminal, labelled with the lane key, and learns the agent's status only from the agent's own OSC 7501 report (recent omo builds send it).

herdr:

```sh
curl -fsSL https://herdr.dev/install.sh | sh
herdr integration install pi        # or the integration for the agent you run in
herdr --skill                       # load its skill unless it is already in your context
```

hc:

```sh
curl -fsSL https://releases.herdr.dev/core/install.sh | sh
mkdir -p ~/.config/herdr-core && echo 'notes = false' >> ~/.config/herdr-core/config.toml
hc --skill                          # load its skill unless it is already in your context
```

`notes = false` stops hc from typing notes into a parent agent on its own, so the Dori's own sends are the only text that reaches a lane. With both installed, the Dori runs on hc unless `"runtime": "herdr"` is set in step 4; with only one on PATH, it uses that one.

To see the lanes in Herdr.app (the desktop app), set `hcSpace` in step 4 to the id of the app space they should open in. The app shows a terminal started with hc only when it carries the label `herdr.space=<id>`; with `hcSpace` set, `dori launch` gives each new lane that label, and no `herdr.tab`, so every lane gets a tab of its own in that space. The id differs per machine: `herdr-app ls` prints the open app's spaces with their `id`, `name` and `folder` (or read the `herdr.space` label of a terminal the app opened in that space, `hc get <t>`).

For a space per project, also set `hcSpaces`, a map of project folder to space id; `hcSpace` stays the space for everything else:

```json
"hcSpace": "<id of the Dori's own space>",
"hcSpaces": { "~/code/shop": "<id of the shop space>" }
```

A lane goes to a project's space when its repo's main checkout is that folder or lies under it, so its worktrees go there too (the rules are in `scripts.md`). A project that has no space yet gets one, with the app open:

```sh
herdr-app do space.new '{"name":"Shop","folder":"/Users/ana/code/shop","focus":false}'
```

It prints `{ "space", "tab", "terminal" }`: `space` is the id to put in `hcSpaces`, and the new space's first tab holds one shell. `dori launch` never creates a space and never calls the app.

## 2. Messenger

Install agent-messenger (github.com/agent-messenger/agent-messenger) and read which platforms it supports. Ask the owner which one to use and wait for the answer.

agent-messenger wraps part of each platform. Read the platform's current bot API changelog and call the API directly for the rest:

- Telegram: stream a reply as it grows and show "Thinking…" with message drafts, send rich messages for tables and headings, and use topics in the private chat (turn on threaded mode in BotFather's mini app; there is no API for that switch).
- Discord: edit your own messages to grow them, and use threads.

### If the owner picks Slack: user token or bot token

Ask which mode, give the trade-off as a short list, and wait for the choice:

- **User token**: the Dori acts as a real member of the workspace.
  - It needs a paid seat, which the owner pays for.
  - It reads everything that member can see.
  - It can keep a green online dot (`dori presence slack`).
- **Bot token**: the Dori is a Slack app.
  - There's no seat cost.
  - It only sees channels it is invited to, within the scopes the app was granted.
  - It shows as an app, not a person.

Record the choice. With a user token, set `DORI_SLACK_TOKEN` and `DORI_SLACK_COOKIE` (the `d` cookie from that member's browser session). With a bot token, set `DORI_SLACK_TOKEN` to the `xoxb-` token. If you run a second Dori home on the same machine, also write that home's token to `slack-token` next to its `config.json` (`chmod 600`): `dori launch` then hands its lanes the file's path, never the token (see `dori launch` in `scripts.md`).

A token kept in a file is read only when `DORI_SLACK_TOKEN_FILE` names that file, and only `dori launch` finds the `slack-token` next to its config on its own. So with a token file, put `DORI_SLACK_TOKEN_FILE=<that path>` in front of your own `dori send slack`, `dori inbound slack` and `dori boot`, in the monitors' commands too.

With a bot token, messages can be pushed instead of polled (Socket Mode, `dori inbound slack --socket`): the owner's message then arrives in seconds, not at the next minute's poll. That takes a second token, the app-level token (`xapp-`), which lives only in a file: `slack-app-token` next to `config.json` (`chmod 600`), or any file inside that home named by `DORI_SLACK_APP_TOKEN_FILE`. It is never set as a variable or pasted into a thread. Getting it takes the owner's Slack sign-in, see the Slack step in section 3.

## 3. Bot

Finish every login in the browser. Create the bot with agent-messenger and finish its setup. Then give it its avatar: the default is `assets/dori-avatar.png` in this skill, and the owner can swap in any image. On a machine with no display, no browser opens: hand the owner each step that takes one and wait.

- **Slack, bot token**: at api.slack.com/apps, **Create New App** → **From an app manifest**, pasting `assets/slack-app-manifest.yml` from this skill (it asks for the scopes `dori` and its read receipt use), then **OAuth & Permissions** → **Install to Workspace** for the `xoxb-` token. Those pages take the owner's Slack sign-in, so on any machine the owner may be the one to open them: give them the manifest and the two steps, and take the token as a `slack-token` file next to `config.json` (`chmod 600`), never as text in a thread.

  For the push (`--socket`), the owner also does these, in the same app at api.slack.com/apps:
  1. **Socket Mode** → turn on **Enable Socket Mode** (the manifest already sets `socket_mode_enabled: true`).
  2. **Event Subscriptions** → **Enable Events** on, and under **Subscribe to bot events** have `message.im`, `message.channels`, `message.groups` and `message.mpim` (the manifest lists them), then **Save Changes**.
  3. **Basic Information** → **App-Level Tokens** → **Generate Token and Scopes**: any name, the scope `connections:write`, **Generate**. Copy the `xapp-` token.
  4. An app installed before these changes asks to be reinstalled: **OAuth & Permissions** → **Reinstall to Workspace**. The bot token stays the same.
  5. Save the `xapp-` token as `slack-app-token` next to `config.json` and `chmod 600` it, never as text in a thread.

  An app made from an earlier copy of the manifest can instead take the new one under **App Manifest** (paste, **Save Changes**), then steps 3 to 5.

- **Telegram**: @BotFather → `/setuserpic` → pick the bot → send the image.
- **Discord**: Developer Portal → your application → **General Information** → App Icon, and **Bot** → Icon.
- **Slack**:
  - bot token: the app's **Basic Information** → Display Information → App icon;
  - user token: the member's profile photo (`users.setPhoto`, or the profile page).

Greet the owner through the bot before doing anything else.

## 4. Scripts

```sh
cd skills/dori-mode/scripts && bun install && bun link    # puts `dori` on PATH
mkdir -p ~/.dori && cp ../references/config.example.json ~/.dori/config.json
```

Then edit `~/.dori/config.json`: at least `runtime` (`"herdr"` or `"hc"`), `leadPane` (your own session: `herdr pane current` on herdr, `echo $HC_TERMINAL_ID` on hc), `laneWorkspace` (a herdr workspace; on hc, the `dori.group` label the lane terminals get), `defaultCwd`, and the two hooks if you want lane threads updated automatically. `references/scripts.md` explains every field.

## 5. Monitors

Arm these as persistent monitors in your own session:

| Monitor | Command | Filter |
|---|---|---|
| inbound messages | your messenger's watch command | new owner messages |
| done flow | `dori watch` | `^LANE_` |
| dead panes | `dori dead-panes --loop 3` | `^(DEAD_PANE\|UNRECOGNISED_PANE)` |
| host guard | `dori guard --loop 1` | `^HOST_GUARD` |
| freshness | `dori freshness --loop 5` | `^(NUDGED\|POSTED\|NO-REPORT\|PENDING-REPORT\|STALE-REPORT\|STALLED\|JOURNAL-ERROR\|WORKING-WHILE-PAUSED)` |
| Slack inbound (Slack only) | `dori inbound slack --loop 1`, or with an app-level token `dori inbound slack --socket --loop 1` (push, the poll as its fallback) | `^(INBOUND\|WARN)` |
| Telegram inbound (Telegram only) | `DORI_TELEGRAM_TOKEN=… DORI_TELEGRAM_OWNER_ID=… dori inbound telegram --loop 1` | `^INBOUND` |
| presence (optional) | `dori presence slack` or `dori presence discord` | `^PRESENCE_READY` |

## 6. First look around

Once the bot is live, explore the machine: running coding-agent sessions, the tools in use, recent logs. Write what you find into memory, and adopt any running lanes with `dori adopt`.
