// Usage read from an omo session log (one JSON entry per line). Every assistant message carries message.usage
// { input, output, cacheRead, cacheWrite, cost: { total }, contextUsage? } and message.model; nothing else is read, and
// only numbers and model names come out: the conversation itself is never returned or stored.

export type ModelUsage = {
  readonly calls: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** The list-price conversion omo records (cost.total), not what a subscription bills. */
  readonly costUsd: number;
};

export type UsageSummary = ModelUsage & {
  readonly totalTokens: number;
  /** Cache read per call: the conversation each call re-reads, which with the call count sets the cost. */
  readonly avgCacheRead: number;
  /** The largest prompt: contextUsage.input when the log has it, else input + cacheRead + cacheWrite. */
  readonly maxContext: number;
  readonly byModel: Readonly<Record<string, ModelUsage>>;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
};

type Entry = {
  readonly type?: unknown;
  readonly timestamp?: unknown;
  readonly modelId?: unknown;
  readonly message?: { readonly model?: unknown; readonly usage?: Record<string, unknown> };
};

const ZERO: ModelUsage = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

const add = (a: ModelUsage, b: ModelUsage): ModelUsage => ({
  calls: a.calls + b.calls,
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  costUsd: a.costUsd + b.costUsd,
});

const summary = (
  byModel: Readonly<Record<string, ModelUsage>>,
  maxContext: number,
  startedAt: string | null,
  endedAt: string | null,
): UsageSummary => {
  const total = Object.values(byModel).reduce(add, ZERO);
  return {
    ...total,
    totalTokens: total.input + total.output + total.cacheRead + total.cacheWrite,
    avgCacheRead: total.calls ? Math.round(total.cacheRead / total.calls) : 0,
    maxContext,
    byModel,
    startedAt,
    endedAt,
  };
};

/** `since` (ms) counts only the entries written at or after it: the usage of a period, not of the whole session. */
export const summarizeSession = (jsonl: string, since = Number.NEGATIVE_INFINITY): UsageSummary => {
  const byModel: Record<string, ModelUsage> = {};
  let model = "unknown";
  let maxContext = 0;
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  for (const line of jsonl.split("\n")) {
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue; // a blank line, or the last line while omo is still writing it
    }
    if (typeof entry !== "object" || entry === null) continue;
    if (entry.type === "model_change" && typeof entry.modelId === "string") model = entry.modelId;
    if (typeof entry.timestamp === "string") {
      if (Date.parse(entry.timestamp) < since) continue;
      startedAt ??= entry.timestamp;
      endedAt = entry.timestamp;
    }
    const usage = entry.type === "message" ? entry.message?.usage : undefined;
    if (typeof usage !== "object" || usage === null) continue;
    const name = typeof entry.message?.model === "string" ? entry.message.model : model;
    const call: ModelUsage = {
      calls: 1,
      input: count(usage["input"]),
      output: count(usage["output"]),
      cacheRead: count(usage["cacheRead"]),
      cacheWrite: count(usage["cacheWrite"]),
      costUsd: count((usage["cost"] as { total?: unknown } | undefined)?.total),
    };
    // An aborted or failed request is logged with all zeros; it re-read nothing and costs nothing.
    if (!(call.input || call.output || call.cacheRead || call.cacheWrite || call.costUsd)) continue;
    byModel[name] = add(byModel[name] ?? ZERO, call);
    const context = count((usage["contextUsage"] as { input?: unknown } | undefined)?.input);
    maxContext = Math.max(maxContext, context || call.input + call.cacheRead + call.cacheWrite);
  }
  return summary(byModel, maxContext, startedAt, endedAt);
};

export const mergeUsage = (parts: readonly UsageSummary[]): UsageSummary => {
  const byModel: Record<string, ModelUsage> = {};
  for (const part of parts)
    for (const [name, usage] of Object.entries(part.byModel)) byModel[name] = add(byModel[name] ?? ZERO, usage);
  const times = (pick: (u: UsageSummary) => string | null) =>
    parts.flatMap((u) => (pick(u) === null ? [] : [pick(u) as string])).sort();
  return summary(
    byModel,
    Math.max(0, ...parts.map((u) => u.maxContext)),
    times((u) => u.startedAt)[0] ?? null,
    times((u) => u.endedAt).at(-1) ?? null,
  );
};

export const kilo = (tokens: number): string => `${Math.round(tokens / 1000).toLocaleString("en-US")}K`;

export const dollars = (usd: number): string => `$${usd.toFixed(2)}`;

export const usageLine = (usage: UsageSummary): string => {
  const models = Object.entries(usage.byModel)
    .sort(([, a], [, b]) => b.costUsd - a.costUsd)
    .map(([name, m]) => `${name} ${m.calls}호출 ${dollars(m.costUsd)}`)
    .join(", ");
  return `사용량: ${usage.calls}호출, 평균 대화 ${kilo(usage.avgCacheRead)}, 환산 ${dollars(usage.costUsd)}${models ? ` (${models})` : ""}`;
};
