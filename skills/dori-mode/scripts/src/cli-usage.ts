/** dori usage: read-only lane usage from omo session logs, one lane or every lane active in a period. */
import { type Command, die } from "./cli-context.ts";
import { type LaneUsage, measureLane, usageReport } from "./lane-usage.ts";
import { type Lane, statusOf } from "./registry.ts";
import { dollars, kilo, mergeUsage, type UsageSummary } from "./usage-log.ts";

const NOTE = "※ 환산 비용은 세션 로그의 정가 기준이며 구독 청구액이 아닙니다.";
const PERIOD = /^(\d+(?:\.\d+)?)(m|h|d)$/;
const UNIT_MS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

const count = (n: number): string => n.toLocaleString("en-US");

/** Rows padded to each column's widest cell; `align` has one l or r per column. */
const table = (align: string, rows: readonly (readonly string[])[]): string[] => {
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((row) => (row[i] ?? "").length)));
  return rows.map((row) =>
    row
      .map((cell, i) => (align[i] === "r" ? cell.padStart(widths[i] ?? 0) : cell.padEnd(widths[i] ?? 0)))
      .join("  ")
      .trimEnd(),
  );
};

const byModel = (usage: UsageSummary): string[] =>
  table("lrrrrrrr", [
    ["model", "calls", "input", "output", "cacheRead", "cacheWrite", "avgCacheRead", "cost"],
    ...Object.entries(usage.byModel)
      .sort(([, a], [, b]) => b.costUsd - a.costUsd)
      .map(([name, m]) => [
        name,
        count(m.calls),
        count(m.input),
        count(m.output),
        count(m.cacheRead),
        count(m.cacheWrite),
        kilo(m.calls ? m.cacheRead / m.calls : 0),
        dollars(m.costUsd),
      ]),
  ]);

const sessionRow = (name: string, calls: number, cacheRead: number, costUsd: number): string[] => [
  name,
  count(calls),
  kilo(calls ? cacheRead / calls : 0),
  dollars(costUsd),
];

const measure = (lane: Lane, cli: Parameters<Command>[0]): LaneUsage =>
  measureLane(cli.config.sessionsDir, lane, cli.config.defaultCwd);

const oneLane = (lane: Lane, usage: LaneUsage): string[] => {
  if (!usage.ok) return [`${lane.key} (${statusOf(lane)})`, usageReport(usage)];
  const { main, total } = usage;
  return [
    `${lane.key} (${statusOf(lane)}) via ${usage.via}: session ${usage.sessions.join(", ")}, ${usage.children} child tasks`,
    usageReport(usage),
    "",
    ...byModel(total),
    "",
    ...table("lrrr", [
      ["session", "calls", "avgCacheRead", "cost"],
      sessionRow("main", main.calls, main.cacheRead, main.costUsd),
      sessionRow(
        `child tasks (${usage.children})`,
        total.calls - main.calls,
        total.cacheRead - main.cacheRead,
        total.costUsd - main.costUsd,
      ),
    ]),
    "",
    `기간: ${total.startedAt ?? "-"} → ${total.endedAt ?? "-"}, 최대 컨텍스트 ${kilo(total.maxContext)}`,
  ];
};

const sinceMs = (value: string, now: number): number => {
  const period = PERIOD.exec(value);
  const at = period ? now - Number(period[1]) * (UNIT_MS[period[2] ?? ""] ?? 0) : Date.parse(value);
  return Number.isNaN(at) ? die(`--since must be a period such as 90m, 24h or 7d, or a date: ${value}`) : at;
};

const lanesSince = async (cli: Parameters<Command>[0], since: string): Promise<string[]> => {
  const now = cli.deps.clock.now();
  const cutoff = sinceMs(since, now);
  const lanes = (await cli.deps.registry.list())
    .filter((lane) => !lane.closedAt || Date.parse(lane.closedAt) >= cutoff)
    .sort((a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt));
  const measured = lanes.map((lane) => ({ lane, usage: measure(lane, cli) }));
  const known = measured.flatMap(({ usage }) => (usage.ok ? [usage.total] : []));
  const total = mergeUsage(known);
  return [
    `lanes active since ${new Date(cutoff).toISOString()} (${since}): ${lanes.length}, ${known.length} measured`,
    "",
    ...table("llrrrl", [
      ["lane", "status", "calls", "avgCacheRead", "cost", "models"],
      ...measured.map(({ lane, usage }) =>
        usage.ok
          ? [
              lane.key,
              statusOf(lane),
              count(usage.total.calls),
              kilo(usage.total.avgCacheRead),
              dollars(usage.total.costUsd),
              Object.keys(usage.total.byModel).join(", "),
            ]
          : [lane.key, statusOf(lane), "-", "-", "-", `unavailable: ${usage.unavailable}`],
      ),
      ["total", "", count(total.calls), kilo(total.avgCacheRead), dollars(total.costUsd), ""],
    ]),
    "",
    ...byModel(total),
  ];
};

export const usageCommands: Readonly<Record<string, Command>> = {
  usage: async (cli) => {
    const since = cli.opt("since");
    if (cli.key && since !== undefined) die("dori usage takes a lane key or --since, not both");
    let lines: string[];
    if (since !== undefined) lines = await lanesSince(cli, since);
    else if (cli.key) {
      const lane = (await cli.deps.registry.read(cli.key)) ?? die(`no registered lane "${cli.key}"`);
      lines = oneLane(lane, measure(lane, cli));
    } else return die("usage: dori usage <key> | dori usage --since <90m|24h|7d|date>");
    console.log([...lines, "", NOTE].join("\n"));
  },
};
