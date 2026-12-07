import type { HaHistoryEntry } from "../types";

export function domainOf(entityId: string): string {
  const dot = entityId.indexOf(".");
  return dot === -1 ? entityId : entityId.slice(0, dot);
}

/** `21.4 °C` rather than `21.4` — the unit is what makes a sensor reading answerable. */
export function stateWithUnit(state: string, attributes: Record<string, unknown>): string {
  const unit = attributes["unit_of_measurement"];
  return typeof unit === "string" && unit && state !== "unknown" && state !== "unavailable"
    ? `${state} ${unit}`
    : state;
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${total}s`;
}

export interface HistorySummary {
  entity_id: string;
  changes: number;
  totals: { state: string; ms: number }[];
  transitions: { at: string; state: string }[];
  current: string | null;
}

/**
 * Turns a raw history series into durations per state plus the transition list.
 * "How long has the light been on today" is then answerable without the caller
 * doing date arithmetic over hundreds of raw samples.
 */
export function summarizeHistory(
  entityId: string,
  entries: HaHistoryEntry[],
  windowEndMs: number,
): HistorySummary {
  const points = entries
    .map((entry) => ({
      state: entry.state,
      at: Date.parse(entry.last_changed ?? entry.last_updated ?? ""),
    }))
    .filter((point) => !Number.isNaN(point.at))
    .sort((a, b) => a.at - b.at);

  const totals = new Map<string, number>();
  const transitions: { at: string; state: string }[] = [];
  for (let i = 0; i < points.length; i++) {
    const point = points[i]!;
    const until = points[i + 1]?.at ?? windowEndMs;
    totals.set(point.state, (totals.get(point.state) ?? 0) + Math.max(0, until - point.at));
    // The first sample is the state on entering the window, not a change within it.
    if (i > 0) transitions.push({ at: new Date(point.at).toISOString(), state: point.state });
  }

  return {
    entity_id: entityId,
    changes: transitions.length,
    totals: [...totals.entries()]
      .map(([state, ms]) => ({ state, ms }))
      .sort((a, b) => b.ms - a.ms),
    transitions,
    current: points.at(-1)?.state ?? null,
  };
}
