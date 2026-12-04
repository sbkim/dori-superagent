import type { Probe, SessionRef, TerminalKind } from "../../../../src/runtime/types.ts";
import type { ChosenRuntimes, Runner } from "./run.ts";
import { descendants, PS_ARGV, type Proc, parseProcs } from "./session-id.ts";

/** A string is why the table could not be read. */
type Snapshot = readonly Proc[] | string;

const readTable = async (run: Runner): Promise<Snapshot> => {
  const r = await run(PS_ARGV);
  return r.code === 0 ? parseProcs(r.out) : r.err || `ps exited ${r.code}`;
};

/** The variable each runtime sets to the session's own id in the environment of the session's processes. */
const SESSION_VAR: Readonly<Record<TerminalKind, string>> = { herdr: "HERDR_PANE_ID", hc: "HC_TERMINAL_ID" };

/** The words of a process's command line and environment as this host shows them; undefined when it cannot be read. */
const shownBy = async (run: Runner, pid: number): Promise<readonly string[] | undefined> => {
  const r = await run(["ps", "eww", "-o", "command=", "-p", String(pid)]);
  return r.code === 0 && r.out.trim() ? r.out.split(/\s+/) : undefined;
};

/**
 * The root process and every process under it, once they are proven to be this session's on this host. The pids come
 * from the runtime, which may run the session on another host, while `ps` reads this one. Proof is a process carrying
 * the session's own id: the root, or on hc the foreground process hc names, found under that root here. macOS shows no
 * environment for its own binaries, so the `/bin/zsh` dori starts an hc lane in proves nothing by itself. No other
 * descendant counts: under a pid that merely coincides, one could be another terminal's. Only the lane's own runtime
 * variable counts, since a process can inherit the other runtime's id.
 */
const ownedTree = async (run: Runner, ref: SessionRef, root: number, probe: Probe): Promise<Snapshot> => {
  const rootShows = await shownBy(run, root);
  if (!rootShows) return `session root ${root} could not be read on this host`;
  // An omo-host session runs inside the shared engine host: no process there belongs to this lane alone.
  if (ref.runtime === "omo-host")
    return "an omo-host session shares the engine host's processes; none is the lane's own";
  const marker = `${SESSION_VAR[ref.runtime]}=${ref.id}`;
  const doubt = `session root ${root} on this host does not carry ${marker} (the session may run on another host)`;
  const byRoot = rootShows.includes(marker);
  if (!byRoot && ref.runtime !== "hc") return doubt;
  const table = await readTable(run);
  if (typeof table === "string") return table;
  const tree = [...table.filter((p) => p.pid === root), ...descendants(table, root)];
  if (byRoot) return tree;
  for (const { pid } of probe.foreground ?? [])
    if (pid !== undefined && tree.some((p) => p.pid === pid) && (await shownBy(run, pid))?.includes(marker))
      return tree;
  return doubt;
};

/**
 * The lane pane's root process and every process under it, read while the pane is still open. Watches an agent starts
 * in the background (a `tail -F | grep` pipeline, a background shell) are in this tree until the pane closes; after
 * that they are re-parented to init and nothing else ties them to the lane.
 */
export const laneProcesses = async (rts: ChosenRuntimes, run: Runner, ref: SessionRef): Promise<Snapshot> => {
  const probe = await rts
    .for(ref)
    .probe(ref)
    .catch(() => undefined);
  if (probe?.rootPid === undefined) return "the session reported no root process";
  return ownedTree(run, ref, probe.rootPid, probe);
};

/**
 * After the pane is closed: SIGTERM to each recorded process that is still running with the same command line, by
 * exact pid. A pid that now runs another command was reused and is left alone. Never throws; the result is one receipt line.
 */
export const stopLeftovers = async (run: Runner, before: Snapshot): Promise<string> => {
  if (typeof before === "string") return `lane processes not checked: ${before}`;
  const after = before.length ? await readTable(run) : [];
  if (typeof after === "string") return `lane processes not checked: ${after}`;
  const alive = before.filter((p) => after.some((a) => a.pid === p.pid && a.cmd === p.cmd)).map((p) => String(p.pid));
  if (!alive.length) return "no lane process outlived the pane";
  const r = await run(["kill", "-TERM", ...alive]);
  const what = `${alive.length} lane processes outlived the pane`;
  return r.code === 0
    ? `${what}, stopped: ${alive.join(" ")}`
    : `${what}, stop incomplete (${r.err.slice(0, 120)}): ${alive.join(" ")}`;
};
