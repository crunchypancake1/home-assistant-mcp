import { describe, it, expect } from "vitest";
import { audit } from "../../src/codemode/api/audit";
import { HaApiError } from "../../src/ha/errors";
import { st, stubSession } from "../fakes";

const old = "2025-01-01T00:00:00+00:00";

describe("audit", () => {
  it("combines findings from every source and isolates failing checks", async () => {
    const s = stubSession({
      entries: [{ entry_id: "e1", domain: "zha", title: "ZHA", state: "setup_retry", reason: "No radio" }, { entry_id: "e2", domain: "met", title: "Met", state: "loaded" }],
      states: [
        st("automation.legacy", "on", { id: "a1", friendly_name: "Legacy", last_triggered: old }),
        st("light.x", "unavailable", { friendly_name: "X" }),
        st("update.hacs_update", "on", { title: "HACS", installed_version: "1", latest_version: "2" }),
      ],
      ws: (type) => {
        switch (type) {
          case "repairs/list_issues":
            return { issues: [{ domain: "zha", issue_id: "i1", severity: "error", is_fixable: true, translation_key: "deprecated" }] };
          case "system_log/list":
            return [{ name: "homeassistant.components.zha", message: ["boom"], level: "ERROR", count: 4, source: [] }];
          case "trace/list":
            return [{ run_id: "r", timestamp: { start: "2026-01-01" }, state: "stopped", error: "Template error" }];
          case "config/entity_registry/list":
            return [{ entity_id: "light.x", platform: "zha" }, { entity_id: "sensor.ghost", platform: "zha" }];
          case "recorder/validate_statistics":
            return { "sensor.energy": [{ type: "units_changed" }] };
          case "supervisor/api":
            return new HaApiError(0, "x", "no supervisor");
          default:
            return {};
        }
      },
      rest: () => ({ id: "a1", alias: "Legacy", trigger: [{ platform: "state", entity_id: "light.gone" }], action: [{ service: "light.turn_on" }] }),
    });
    const report = await audit(s.session);
    const kinds = report.findings.map((f) => f.kind);
    expect(kinds).toEqual(expect.arrayContaining([
      "config_entry", "repair", "log_errors", "automation_idle", "automation_error",
      "automation_missing_entity", "automation_legacy_syntax", "unavailable_entities",
      "orphaned_entities", "update_available", "statistics_issue",
    ]));
    expect(report.findings[0]!.severity).toBe("error");
    expect(report.summary.error).toBeGreaterThan(0);
  });

  it("groups statistics issues by type instead of one finding per entity", async () => {
    const s = stubSession({
      ws: (type) =>
        type === "recorder/validate_statistics"
          ? { "sensor.a": [{ type: "no_state" }], "sensor.b": [{ type: "no_state" }], "sensor.c": [{ type: "units_changed" }] }
          : {},
    });
    const stats = (await audit(s.session)).findings.filter((f) => f.kind === "statistics_issue");
    expect(stats).toHaveLength(2);
    expect(stats.find((f) => f.target === "no_state")).toMatchObject({ severity: "info", message: expect.stringContaining("2 statistics") });
    expect(stats.find((f) => f.target === "units_changed")!.severity).toBe("warning");
  });

  it("reports a failing check instead of failing the audit", async () => {
    const s = stubSession({ ws: (type) => (type === "repairs/list_issues" ? new HaApiError(0, "x", "not admin") : {}) });
    const report = await audit(s.session);
    expect(report.findings.find((f) => f.kind === "audit_check_failed")).toMatchObject({ target: "repairs" });
  });
});
