import type { Session } from "../../ha/session";
import { usesLegacySyntax } from "./normalize";
import { listRepairs } from "./system";
import { orphans } from "./registry";
import { condenseLogEntries } from "./logs";
import { supervisor } from "./supervisor";
import { updates } from "./updates";
import type { Rec } from "./types";
import { isRecord, referencedEntities, rest, ws } from "./util";

export interface Finding {
  severity: "error" | "warning" | "info";
  kind: string;
  target: string;
  message: string;
  hint: string;
}

const DAY_MS = 86_400_000;
const STALE_AUTOMATION_DAYS = 30;
const UNAVAILABLE_HOURS = 24;
const MAX_AUTOMATIONS_INSPECTED = 60;
const TOP_LOGGERS = 8;

const BAD_ENTRY_STATES: Record<string, Finding["severity"]> = {
  setup_error: "error",
  migration_error: "error",
  setup_retry: "warning",
  not_loaded: "warning",
};

function integrationOf(logger: string): string {
  return /(?:custom_components|components)\.([a-z0-9_]+)/.exec(logger)?.[1] ?? logger.split(".")[0] ?? logger;
}

async function entryFindings(s: Session): Promise<Finding[]> {
  const entries = (await s.catalog.configEntries()) as Rec[];
  return entries
    .filter((e) => e["state"] in BAD_ENTRY_STATES && !e["disabled_by"])
    .map((e) => ({
      severity: BAD_ENTRY_STATES[String(e["state"])]!,
      kind: "config_entry",
      target: `${String(e["domain"])}:${String(e["entry_id"])}`,
      message: `${String(e["title"])} is ${String(e["state"])}${e["reason"] ? `: ${String(e["reason"])}` : ""}`,
      hint: "Read ha.logs.errors({ integration }), then ha.integrations.reload(entry) or reconfigure(entry).",
    }));
}

async function repairFindings(s: Session): Promise<Finding[]> {
  const repairs = (await listRepairs(s)).filter((r) => !r["ignored"]);
  const out: Finding[] = repairs.map((r) => ({
    severity: r["severity"] === "critical" || r["severity"] === "error" ? "error" : "warning",
    kind: "repair",
    target: `${String(r["domain"])}/${String(r["issue_id"])}`,
    message: `Repair issue ${String(r["translation_key"] ?? r["issue_id"])} (${String(r["severity"])})`,
    hint: r["fixable"] ? "ha.system.fixRepair(domain, issueId) starts the fix flow." : "Not fixable here; open the repair for its instructions.",
  }));
  const resolution = (await supervisor(s, "/resolution/info").catch(() => null)) as Rec | null;
  if (resolution) {
    for (const key of ["unhealthy", "unsupported"] as const) {
      for (const reason of Array.isArray(resolution[key]) ? resolution[key] : []) {
        out.push({ severity: "warning", kind: `supervisor_${key}`, target: String(reason), message: `Supervisor reports the system as ${key}: ${String(reason)}`, hint: "See ha.system.info().resolution." });
      }
    }
    for (const issue of Array.isArray(resolution["issues"]) ? resolution["issues"] : []) {
      out.push({ severity: "warning", kind: "supervisor_issue", target: String(issue["type"] ?? issue), message: `Supervisor issue: ${String(issue["type"])} (${String(issue["reference"] ?? "")})`, hint: "ha.system.info() lists suggestions." });
    }
  }
  return out;
}

async function logFindings(s: Session): Promise<Finding[]> {
  const entries = condenseLogEntries(await ws<Rec[]>(s, "system_log/list"), { limit: 500 });
  const byIntegration = new Map<string, { count: number; sample: string; level: string }>();
  for (const e of entries) {
    const key = integrationOf(String(e["logger"]));
    const prev = byIntegration.get(key);
    byIntegration.set(key, { count: (prev?.count ?? 0) + Number(e["count"] ?? 1), sample: prev?.sample ?? String(e["message"]), level: prev?.level === "ERROR" ? "ERROR" : String(e["level"]) });
  }
  return [...byIntegration.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, TOP_LOGGERS)
    .map(([key, v]) => ({
      severity: v.level === "ERROR" || v.level === "CRITICAL" ? "error" : "warning",
      kind: "log_errors",
      target: key,
      message: `${v.count} logged ${v.level.toLowerCase()}s from ${key}: ${v.sample}`,
      hint: `ha.logs.errors({ integration: "${key}" }) for details.`,
    }));
}

async function automationFindings(s: Session): Promise<Finding[]> {
  const snapshot = await s.catalog.snapshot();
  const automations = snapshot.entities.filter((e) => e.domain === "automation").slice(0, MAX_AUTOMATIONS_INSPECTED);
  const now = Date.now();
  const out: Finding[] = [];
  await Promise.all(
    automations.map(async (a) => {
      const target = a.entity_id;
      if (a.state === "unavailable") {
        out.push({ severity: "error", kind: "automation_unavailable", target, message: `${a.name} is unavailable (its config failed to load)`, hint: "ha.automations.get(ref), then fix and save." });
      }
      const last = a.attributes["last_triggered"];
      const stale = typeof last !== "string" ? true : now - new Date(last).getTime() > STALE_AUTOMATION_DAYS * DAY_MS;
      if (a.state === "on" && stale) {
        out.push({ severity: "info", kind: "automation_idle", target, message: `${a.name} has not triggered in ${STALE_AUTOMATION_DAYS} days`, hint: "Check its trigger with ha.automations.trace, or remove it." });
      }
      const id = a.attributes["id"];
      if (typeof id !== "string") return;
      const [config, traces] = await Promise.all([
        rest(s, "GET", `/api/config/automation/config/${encodeURIComponent(id)}`).catch(() => null) as Promise<Rec | null>,
        ws<Rec[]>(s, "trace/list", { domain: "automation", item_id: id }).catch(() => []),
      ]);
      const newest = [...traces].sort((x, y) => String(y["timestamp"]?.["start"]).localeCompare(String(x["timestamp"]?.["start"])))[0];
      if (newest && (newest["error"] || newest["script_execution"] === "error")) {
        out.push({ severity: "warning", kind: "automation_error", target, message: `${a.name}: last run failed${newest["error"] ? ` (${String(newest["error"])})` : ""}`, hint: "ha.automations.trace(ref) shows the failing step." });
      }
      if (isRecord(config)) {
        const real = [...referencedEntities(config)].filter((ref) => !snapshot.byId.has(ref) && !/^(notify|tts)\./.test(ref));
        if (real.length > 0) {
          out.push({ severity: "warning", kind: "automation_missing_entity", target, message: `${a.name} references entities that do not exist: ${real.slice(0, 6).join(", ")}`, hint: "Rename the references or clean up with ha.registry.orphans()." });
        }
        if (usesLegacySyntax(config)) {
          out.push({ severity: "info", kind: "automation_legacy_syntax", target, message: `${a.name} uses legacy syntax (trigger/platform/service keys)`, hint: "Re-save it with ha.automations.save(config); keys are normalised." });
        }
      }
    }),
  );
  return out;
}

async function unavailableFindings(s: Session): Promise<Finding[]> {
  const [snapshot, registry] = await Promise.all([s.catalog.snapshot(), ws<Rec[]>(s, "config/entity_registry/list").catch(() => [])]);
  const platform = new Map(registry.map((e) => [String(e["entity_id"]), String(e["platform"])]));
  const cutoff = Date.now() - UNAVAILABLE_HOURS * 3_600_000;
  const groups = new Map<string, string[]>();
  for (const e of snapshot.entities) {
    if (e.state !== "unavailable" || e.domain === "automation") continue;
    if (new Date(e.last_changed).getTime() > cutoff) continue;
    const key = platform.get(e.entity_id) ?? e.domain;
    groups.set(key, [...(groups.get(key) ?? []), e.entity_id]);
  }
  return [...groups.entries()].map(([key, ids]) => ({
    severity: "warning" as const,
    kind: "unavailable_entities",
    target: key,
    message: `${ids.length} ${key} entities unavailable for over ${UNAVAILABLE_HOURS}h: ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", ..." : ""}`,
    hint: "Reload or reconfigure the integration, or remove the entities if the device is gone.",
  }));
}

async function orphanFindings(s: Session): Promise<Finding[]> {
  const list = await orphans(s);
  return list.length === 0
    ? []
    : [{ severity: "info", kind: "orphaned_entities", target: "registry", message: `${list.length} orphaned entities, e.g. ${list.slice(0, 5).map((o) => o.entity_id).join(", ")}`, hint: "ha.registry.orphans() lists them; ha.registry.remove('entity', id) deletes one." }];
}

async function updateFindings(s: Session): Promise<Finding[]> {
  const pending = (await updates.fns["list"]!.run(s)) as Rec[];
  return pending.map((u) => ({
    severity: "info" as const,
    kind: "update_available",
    target: String(u["entity_id"]),
    message: `${String(u["name"])}: ${String(u["installed_version"])} -> ${String(u["latest_version"])}`,
    hint: "ha.updates.releaseNotes(ref), then ha.updates.install(ref).",
  }));
}

const BENIGN_STATISTIC_ISSUES = new Set(["no_state", "entity_not_recorded"]);

async function recorderFindings(s: Session): Promise<Finding[]> {
  const issues = await ws<Rec>(s, "recorder/validate_statistics");
  const byType = new Map<string, string[]>();
  for (const [id, list] of Object.entries(isRecord(issues) ? issues : {})) {
    for (const issue of Array.isArray(list) ? (list as Rec[]) : []) {
      const type = String(issue["type"]);
      byType.set(type, [...(byType.get(type) ?? []), id]);
    }
  }
  return [...byType.entries()].map(([type, ids]) => ({
    severity: BENIGN_STATISTIC_ISSUES.has(type) ? ("info" as const) : ("warning" as const),
    kind: "statistics_issue",
    target: type,
    message: `${ids.length} statistics have issue "${type}", e.g. ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", ..." : ""}`,
    hint: "Developer Tools > Statistics offers fixes; clearing statistics is not available through this server, so ask the user.",
  }));
}

/** One report of what needs attention; each check is isolated so a failing one only adds an info finding. */
export async function audit(s: Session): Promise<{ generated: string; summary: Record<string, number>; findings: Finding[] }> {
  const checks: [string, (s: Session) => Promise<Finding[]>][] = [
    ["config entries", entryFindings],
    ["repairs", repairFindings],
    ["logs", logFindings],
    ["automations", automationFindings],
    ["unavailable entities", unavailableFindings],
    ["orphans", orphanFindings],
    ["updates", updateFindings],
    ["recorder", recorderFindings],
  ];
  const results = await Promise.allSettled(checks.map(([, check]) => check(s)));
  const findings: Finding[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") findings.push(...r.value);
    else {
      findings.push({
        severity: "info",
        kind: "audit_check_failed",
        target: checks[i]![0],
        message: `The ${checks[i]![0]} check could not run: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
        hint: "Run it by hand with the matching ha.* function.",
      });
    }
  });
  const rank = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
  const summary = { error: 0, warning: 0, info: 0 };
  for (const f of findings) summary[f.severity]++;
  return { generated: new Date().toISOString(), summary, findings };
}
