# Sessions (lanes)

A lane is one agent session doing one job in its own herdr tab or hc terminal. You launch it, track it in the registry, answer it when it is stuck, and close it when its work is proven done.

## Launching

```sh
dori launch fix-login --title "Fix the login redirect loop" \
  --brief ~/briefs/fix-login.md --done "merged acme/app#412; closed acme/app#398" \
  --thread "telegram:<chat>/<topic>" --model anthropic/claude-opus-5-5
```

`launch` checks the key and the `Done =` line, appends a footer to the brief, opens a tab in `laneWorkspace`, starts the agent, and after 20 seconds checks the start: `STARTUP_ERROR` on a known failure (missing module, no API key, rate limit, quota), also when one shows on an idle agent during the goal wait, `STARTUP_OK` only when the runtime reports the agent idle or working and it shows a goal (checked again every 10 seconds until `startupWaitSeconds`, 180 by default, after the start; an agent that has not reported a status yet is waited for too), `STARTUP_GOAL_PENDING` (exit 0) when it is still working with no goal after that (`dori watch` then reports `LANE_GOAL_SEEN`, or `LANE_NO_GOAL` if it stops without one), `STARTUP_NO_GOAL` when it is no longer working and shows no goal, `STARTUP_DONE <key>` when the session is gone and the lane already finished (closed, verified-done or reported done; exit 0, nothing to do), `STARTUP_UNCONFIRMED` otherwise. On `STARTUP_ERROR`, relaunch on another model; on `STARTUP_NO_GOAL`, tell the lane to set its goal, since a lane without one stops after its first turn; on `STARTUP_UNCONFIRMED`, look at the pane before doing anything else. A lane on a checkout omo has not seen before may stop at omo's `init-deep` question (`Run now / Skip this time / ...`): answer `Skip this time` (on hc, `hc keys <t> down enter` while `Run now` is highlighted) and the lane goes on; `Run now` would write AGENTS.md files into the repo.

Write the brief like a careful prompt:

- open with the keywords you would type yourself (for example `ulw set goal and work`);
- where the code is and what has been learned so far;
- the ideal end state, from the point of view of whoever uses the result;
- what not to touch;
- how and when to report.

**Pick the lane's model by the weight of the job.** `--model provider/model:level` chooses it for one lane, and omo in a herdr or hc lane reads the `:level` suffix as the reasoning effort (for `omo-host` lanes, `omo host session open` documents only `provider/model`). The names below are examples. The provider prefix follows how omo is signed in (`anthropic/` with an API key, `anthropic-subscription/` with a Claude subscription), and `omo --list-models` shows the exact names the machine has.

| The work | Model | Example |
|---|---|---|
| money, safety, or a design that spans several modules | the top model, high | `anthropic/claude-opus-5-5:high` |
| an ordinary feature, docs, tests | an upper-middle model, high | `anthropic/claude-sonnet-5-5:high` |
| simple or repetitive work | a small model | `anthropic/claude-haiku-5-5:low` |

The top model for every lane is waste: a lane does most of its work itself, on its main model, and most jobs do not need the best one. That same model also judges the scope, checks its own diff and builds the evidence for its done claim, so go up a tier when that judgement is heavy. Keep `defaultModel` in the config on the middle tier (the built-in default is a top model). The models of the lane's own subtasks are not chosen here: omo's category routing sets them.

**Why the `Done =` line has to be checkable:** the watcher closes lanes on its own, so it can only trust what it can read back itself. `launch` and `adopt` refuse any signal outside this list. Signals are joined with `;`, and every one has to pass.

| Signal | Passes when |
|---|---|
| `merged <owner/repo>#N` | the PR is merged and has a merge commit |
| `closed <owner/repo>#N` | the issue is closed |
| `published <pkg>@<version>` | npm has that exact version |
| `command ["argv","as","json"] [stdout~"regex"]` | the command exits 0 when the watcher runs it, and stdout matches if a regex is given |
| `file <path> [sha256=<hex>] [json:.a.b=<json value>]` | the file exists, its sha256 matches, and the JSON field equals the value |
| `url <http(s) url> [status=200] [body~"regex"]` | a GET returns that status, and the body matches if a regex is given |

The last three are for work that never lands as a PR: a local setup, a QA pass, a running service. Write the check so that it can fail. `command ["bun","test"]` is a real check: it exits 0 only when every test passes. A `stdout~"…"` regex is for a command that prints its result to stdout; `bun test` prints its report on stderr, so `command ["bun","test"] stdout~" 0 fail"` can never pass. `command ["true"]` checks nothing. The watcher runs commands itself, in the lane's directory, as a plain argv with no shell. They have a 2-minute limit. It never trusts the lane's own report that something passed. Relative file paths resolve from the lane's directory, and `~` is your home. JSON values compare as JSON, so `json:.n=3` and `json:.n="3"` are different checks.

Example for a QA-only lane:

```
Done = command ["bun","test"]; file qa/report.json json:.passed=true; url http://localhost:3000/health body~"ready"
```

Work no script can check (a design review, a judgement call) stays in the lane's own plan. You judge it yourself before the claim.

## The registry

One JSON file per lane under `<stateDir>/lanes/`, written atomically (temp file + rename), so two writers never leave a half-written file. Each lane records:

| Field | Meaning |
|---|---|
| `thread` | where its updates go, as `platform:thread` (or `none`) |
| `sessionRef` | its session: the runtime (`herdr` or `hc`) and the id; `pane` and `tab` mirror the id and the herdr tab (none on hc). A record from before runtimes existed is read as herdr |
| `session` | the agent's own session id, so a closed job can be reopened later |
| `status` | `working`, `done-claimed`, `verified-done`, `not-done`, `closed` |
| `claim`, `objection`, `history` | what was claimed, what was objected, every status change |

`dori sync` compares the registry with live panes and prints drift (a pane that is gone, a session id that changed, an empty `Done =` line). It never deletes anything. With `--write` it stores the session ids it found.

How the session id is found for a pane, in order:

1. the agent process's `--session <id>` argument;
2. `PI_SESSION_ID` in the environment of one of its child processes;
3. the session file whose timestamp falls within three minutes after the agent process started.

The id from step 1 is the session the agent was launched with. If someone switches sessions inside the agent, only steps 2 and 3 notice.

For usage (`dori close`, `dori usage`), a lane's own logs are found in the session dir of its `cwd` (`defaultCwd` when it has none):

1. the `session` id above, or an omo-host lane's own session id, when that file exists;
2. otherwise every session started between the lane's launch and its close whose first user message is the launch prompt naming the lane (`You are the <key> lane`), the same rule `launch` uses to find the lane's goal. A lane launched in the same cwd at the same time never matches, which a pane label or the launch time alone would.

Task children (omo `task`) keep their own logs under `<agent dir>/projects/*/senpi-task/children/<task>/sessions/<task>/`, the agent dir being the parent of `sessionsDir`. The first line of each names its root session (`spawnedBy.rootSessionId`), so a lane counts every child it spawned, nested ones included. A lane whose logs cannot be found is `unavailable` with the reason, never zero.

Two gaps are known. An adopted lane's `openedAt` is when it was adopted, so without a `session` id its launch session is not found (unavailable), and with one its own log counts calls from before the adoption. Child logs written before omo recorded `spawnedBy` (before December 2026) cannot be linked, so older lanes count only their own session.

When the owner writes in a closed lane's thread, reopen its recorded session in a new tab, set its monitors again, and keep replying there.

## Messaging a session

Before you type into a pane:

1. check it runs a live agent (`herdr pane process-info --pane <id>` / `hc get <t>`), not a shell, a stopped agent or a startup screen;
2. read it (`herdr pane read <id> --source recent-unwrapped --lines 40` / `hc read <t> --lines 40`) and confirm the input line is empty and no approval or question prompt is open;
3. send once, as one argument (the scripts' `sendVerified` does this);
4. confirm delivery from a state change: the agent's status moving to working (herdr's `agent_status`, or the status the agent reports on hc), or the message showing up in the session record. Never press Enter again because of what the screen shows; if no change shows up, treat the send as unconfirmed.

Exit code 0 and echoed input are not proof the agent got the message. A reply from the session, or its record of handling the message, is.

## Watching

- Sessions that turn blocked or ask a question: answer them or bring them to the owner.
- Sessions that report a bug: reproduce it before it counts, then give it its own thread.
- `dori dead-panes` reports agent panes that stopped; restart the session in place (`<agent> --session <id>`) unless its work is finished.
