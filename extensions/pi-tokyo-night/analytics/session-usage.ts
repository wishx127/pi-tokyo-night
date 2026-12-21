/** Only Pi's own usage fields count. Tool arguments and nested results are not usage reports. */
export function usageSource(entry: unknown): Record<string, unknown> | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as Record<string, unknown>;
  if (record.type === "message") {
    const message = record.message as Record<string, unknown> | undefined;
    if (message?.role === "assistant" || message?.role === "toolResult") return message;
  }
  if (record.type === "usage" || record.type === "compaction" || record.type === "branch_summary") {
    return record;
  }
  return undefined;
}

export function isUsageCount(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

export function sessionUsage(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as Record<string, unknown>;
  const cost = usage.cost as { total?: unknown } | undefined;
  // Older imports may omit a count. A malformed count cannot confirm a saved reply.
  const { input, output } = usage;
  if (input !== undefined && !isUsageCount(input)) return undefined;
  if (output !== undefined && !isUsageCount(output)) return undefined;
  if (input === undefined && output === undefined && !isUsageCount(usage.cacheWrite)) return undefined;
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: isUsageCount(usage.cacheRead) ? usage.cacheRead : 0,
    cacheWrite: isUsageCount(usage.cacheWrite) ? usage.cacheWrite : 0,
    cost: isUsageCount(cost?.total) ? cost.total : 0,
  };
}
