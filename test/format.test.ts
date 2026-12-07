import { describe, it, expect } from "vitest";
import {
  domainOf,
  formatDuration,
  stateWithUnit,
  summarizeHistory,
} from "../src/ha/format";

describe("domainOf", () => {
  it("splits on the first dot", () => {
    expect(domainOf("light.kitchen")).toBe("light");
    expect(domainOf("weird")).toBe("weird");
  });
});

describe("stateWithUnit", () => {
  it("appends the unit", () => {
    expect(stateWithUnit("21.4", { unit_of_measurement: "°C" })).toBe("21.4 °C");
  });

  it("leaves unavailable states alone", () => {
    expect(stateWithUnit("unavailable", { unit_of_measurement: "°C" })).toBe("unavailable");
    expect(stateWithUnit("on", {})).toBe("on");
  });
});

describe("formatDuration", () => {
  it("scales the unit to the magnitude", () => {
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(90_000)).toBe("1m");
    expect(formatDuration(3 * 3600_000 + 12 * 60_000)).toBe("3h 12m");
    expect(formatDuration(50 * 3600_000)).toBe("2d 2h");
  });
});

describe("summarizeHistory", () => {
  const t = (h: number) => new Date(Date.UTC(2026, 7, 25, h)).toISOString();
  const windowEnd = Date.UTC(2026, 7, 25, 12);

  it("totals time per state and counts only in-window changes", () => {
    const summary = summarizeHistory("light.a", [
      { state: "off", last_changed: t(0) },
      { state: "on", last_changed: t(8) },
      { state: "off", last_changed: t(9) },
    ], windowEnd);

    // The first sample is the state on entering the window, not a change within it.
    expect(summary.changes).toBe(2);
    expect(summary.current).toBe("off");
    expect(summary.totals).toEqual([
      { state: "off", ms: 11 * 3600_000 },
      { state: "on", ms: 1 * 3600_000 },
    ]);
  });

  it("falls back to last_updated and drops unparseable samples", () => {
    const summary = summarizeHistory("light.a", [
      { state: "on", last_updated: t(6) },
      { state: "off", last_changed: "garbage" },
    ], windowEnd);
    expect(summary.totals).toEqual([{ state: "on", ms: 6 * 3600_000 }]);
  });

  it("handles an entity with no recorded history", () => {
    expect(summarizeHistory("light.a", [], windowEnd)).toMatchObject({ changes: 0, current: null, totals: [] });
  });
});
