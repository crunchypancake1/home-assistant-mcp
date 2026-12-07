import { HaApiError } from "../../ha/errors";
import type { Session } from "../../ha/session";
import { checkConfig } from "./dev";
import { startFlow } from "./integrations";
import { supervisor } from "./supervisor";
import { api, type ApiNamespace, type Rec } from "./types";
import { isRecord, journal, ws } from "./util";

const SETTLE_TIMEOUT_NOTE = "unavailable";

async function settle(entries: [string, () => Promise<unknown>][]): Promise<Rec> {
  const results = await Promise.allSettled(entries.map(([, load]) => load()));
  return Object.fromEntries(
    entries.map(([key], i) => {
      const r = results[i]!;
      return [key, r.status === "fulfilled" ? r.value : { error: r.reason instanceof Error ? r.reason.message : SETTLE_TIMEOUT_NOTE }];
    }),
  );
}

export async function listRepairs(s: Session): Promise<Rec[]> {
  const result = await ws<Rec>(s, "repairs/list_issues");
  const issues = isRecord(result) && Array.isArray(result["issues"]) ? result["issues"] : [];
  return issues.map((i: Rec) => ({
    domain: i["domain"],
    issue_id: i["issue_id"],
    severity: i["severity"],
    fixable: i["is_fixable"] === true,
    ignored: i["ignored"] === true,
    translation_key: i["translation_key"],
    placeholders: i["translation_placeholders"] ?? undefined,
    breaks_in_ha_version: i["breaks_in_ha_version"] ?? undefined,
    learn_more_url: i["learn_more_url"] ?? undefined,
    created: i["created"],
  }));
}

export const system: ApiNamespace = {
  summary: "Instance health, repairs, safe restart, backups, recorder and statistics.",
  fns: {
    info: api(
      "info(): Promise<{ config, supervisor, core, os, host, resolution }>",
      "Core config plus Supervisor, Core, OS, host and resolution-center info (each part reports an error if unavailable).",
      async (s: Session) =>
        settle([
          ["config", () => s.catalog.config()],
          ["supervisor", () => supervisor(s, "/info")],
          ["core", () => supervisor(s, "/core/info")],
          ["os", () => supervisor(s, "/os/info")],
          ["host", () => supervisor(s, "/host/info")],
          ["resolution", () => supervisor(s, "/resolution/info")],
        ]),
    ),
    health: api(
      "health(): Promise<object>",
      "The System Health report (integration-specific checks such as cloud connection and database size).",
      async (s: Session) => {
        const events = (await s.ws.collect("system_health/info", {}, { seconds: 4 })) as Rec[];
        const merged: Rec = {};
        for (const event of events) {
          const data = isRecord(event) ? (event["data"] ?? event) : null;
          if (isRecord(data)) for (const [domain, value] of Object.entries(data)) merged[domain] = isRecord(value) && isRecord(merged[domain]) ? { ...merged[domain], ...value } : value;
        }
        return merged;
      },
    ),
    repairs: api("repairs(): Promise<{ domain, issue_id, severity, fixable, ignored, ... }[]>", "Open repair issues.", listRepairs),
    fixRepair: api(
      "fixRepair(domain: string, issueId: string): Promise<Flow>",
      "Starts the fix flow of a fixable repair; continue with integrations.step(flowId, input, { kind: 'repair' }).",
      (s: Session, domain: string, issueId: string) => startFlow(s, "repair", { handler: domain, issue_id: issueId }, domain),
      true,
    ),
    ignoreRepair: api(
      "ignoreRepair(domain: string, issueId: string, ignore?: boolean): Promise<unknown>",
      "Dismisses (default) or restores a repair issue.",
      (s: Session, domain: string, issueId: string, ignore = true) => ws(s, "repairs/ignore_issue", { domain, issue_id: issueId, ignore }),
      true,
    ),
    restart: api(
      "restart(): Promise<{ restarting: true }>",
      "Restarts Home Assistant Core after a passing check_config; refuses when the configuration has errors.",
      async (s: Session) => {
        const check = await checkConfig(s);
        if (check.result !== "valid") throw new Error(`Not restarting: the configuration is invalid. ${String(check.errors)}`);
        await journal(s, { kind: "system", target: "core", action: "update", summary: "Restarted Home Assistant", revertible: false });
        try {
          await s.client.callService("homeassistant", "restart");
        } catch (err) {
          // The connection drops while Home Assistant shuts down.
          if (err instanceof HaApiError && err.status >= 400 && err.status < 500) throw err;
        }
        s.catalog.invalidateAll();
        return { restarting: true, warnings: check.warnings };
      },
      true,
    ),
    backups: api(
      "backups(): Promise<{ backups, last_attempted_automatic_backup, ... }>",
      "Existing backups and backup status.",
      async (s: Session) => {
        const info = await ws<Rec>(s, "backup/info");
        const list = Array.isArray(info["backups"]) ? info["backups"] : [];
        return {
          ...info,
          backups: list.map((b: Rec) => ({ backup_id: b["backup_id"], name: b["name"], date: b["date"], failed_agent_ids: b["failed_agent_ids"], agents: b["agents"] ? Object.keys(b["agents"]) : undefined })),
        };
      },
    ),
    backup: api(
      "backup(): Promise<unknown>",
      "Creates a backup with the automatic-backup settings. Restoring and deleting backups is not available.",
      (s: Session) => ws(s, "backup/generate_with_automatic_settings"),
      true,
    ),
    recorder: api(
      "recorder(): Promise<{ info, issues }>",
      "Recorder status and statistics validation issues.",
      async (s: Session) => settle([["info", () => ws(s, "recorder/info")], ["issues", () => ws(s, "recorder/validate_statistics")]]),
    ),
    statistics: api(
      "statistics(ids: string | string[], opts?: { hours?: number, period?: '5minute' | 'hour' | 'day' | 'week' | 'month' }): Promise<object>",
      "Long-term statistics (mean/min/max/sum) for sensors, by period.",
      async (s: Session, ids: string | string[], options: { hours?: number; period?: string } = {}) => {
        const list = await Promise.all((Array.isArray(ids) ? ids : [ids]).map((id) => s.core.resolve(id)));
        const end = new Date();
        const start = new Date(end.getTime() - (options?.hours ?? 24) * 3_600_000);
        return ws(s, "recorder/statistics_during_period", {
          start_time: start.toISOString(),
          end_time: end.toISOString(),
          statistic_ids: list,
          period: options?.period ?? "hour",
        });
      },
    ),
  },
};

