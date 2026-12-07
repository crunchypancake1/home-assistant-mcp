import type { Session } from "../../ha/session";
import { api, type ApiNamespace, type Rec } from "./types";
import { isoSince, rest, trim, ws } from "./util";

const SOURCE = /^(core|supervisor|host|dns|audio|multicast|observer|addons\/[a-z0-9_]+|apps\/[a-z0-9_]+)$/;
const MAX_RAW_CHARS = 60_000;

export interface ErrorOptions {
  integration?: string;
  level?: string;
  search?: string;
  limit?: number;
}

export function condenseLogEntries(entries: Rec[], options: ErrorOptions = {}): Rec[] {
  const integration = options.integration?.toLowerCase();
  const search = options.search?.toLowerCase();
  const level = options.level?.toUpperCase();
  return entries
    .filter((e) => !level || String(e["level"]).toUpperCase() === level)
    .filter((e) => {
      if (!integration) return true;
      const hay = `${e["name"]} ${(e["source"] ?? []).join?.(":") ?? ""}`.toLowerCase();
      return hay.includes(`components.${integration}`) || hay.includes(`custom_components.${integration}`) || hay.includes(`/${integration}/`);
    })
    .filter((e) => !search || `${(e["message"] ?? []).join?.("\n") ?? e["message"]} ${e["exception"] ?? ""}`.toLowerCase().includes(search))
    .slice(0, options.limit ?? 30)
    .map((e) => ({
      level: e["level"],
      logger: e["name"],
      message: trim(Array.isArray(e["message"]) ? e["message"][0] : e["message"], 400),
      count: e["count"],
      first_occurred: e["first_occurred"],
      last: e["timestamp"],
      source: Array.isArray(e["source"]) ? e["source"].join(":") : e["source"],
      exception: e["exception"] ? trim(String(e["exception"]).split("\n").slice(-4).join("\n"), 500) : undefined,
    }));
}

export async function rawLogs(s: Session, source = "core", lines = 100): Promise<string> {
  if (!SOURCE.test(source)) throw new Error(`Unknown log source "${source}". Use core, supervisor, host, dns, audio, multicast, observer or addons/<slug>.`);
  const text = await rest(s, "GET", `/api/hassio/${source}/logs`, undefined, { lines });
  return typeof text === "string" ? text : JSON.stringify(text);
}

export const logs: ApiNamespace = {
  summary: "Read Home Assistant's error log and the Supervisor's raw logs; change log levels.",
  fns: {
    errors: api(
      "errors(opts?: { integration?, level?, search?, limit? }): Promise<{level, logger, message, count, first_occurred, last, source}[]>",
      "Logged warnings and errors Home Assistant keeps in memory (system_log), de-duplicated with counts.",
      async (s: Session, options: ErrorOptions = {}) => condenseLogEntries(await ws<Rec[]>(s, "system_log/list"), options ?? {}),
    ),
    raw: api(
      "raw(opts?: { source?: string, lines?: number, grep?: string }): Promise<{source, lines, text}>",
      "Raw log text from the Supervisor: source is core (default), supervisor, host or addons/<slug>. grep keeps only matching lines.",
      async (s: Session, options: { source?: string; lines?: number; grep?: string } = {}) => {
        const o = options ?? {};
        const source = o.source ?? "core";
        const text = await rawLogs(s, source, o.lines ?? 100);
        const needle = o.grep?.toLowerCase();
        const kept = text.split("\n").filter((line) => !needle || line.toLowerCase().includes(needle));
        const joined = kept.join("\n");
        return {
          source,
          lines: kept.length,
          text: joined.length > MAX_RAW_CHARS ? `…${joined.slice(-MAX_RAW_CHARS)}` : joined,
        };
      },
    ),
    clear: api("clear(): Promise<{ cleared: true }>", "Empties the in-memory error list.", async (s: Session) => {
      await s.core.callService("system_log", "clear");
      return { cleared: true };
    }, true),
    levels: api("levels(): Promise<{ domain, level }[]>", "Current log level per logger.", async (s: Session) => ws(s, "logger/log_info")),
    logbook: api(
      "logbook(opts?: { entity?: string, hours?: number, limit?: number }): Promise<{when, name, message, entity_id}[]>",
      "Logbook entries (state changes, automation runs) for the last N hours (default 6).",
      async (s: Session, options: { entity?: string; hours?: number; limit?: number } = {}) => {
        const o = options ?? {};
        const entity = o.entity ? await s.core.resolve(o.entity) : undefined;
        const entries = (await rest(s, "GET", `/api/logbook/${encodeURIComponent(isoSince(o.hours ?? 6))}`, undefined, { entity })) as Rec[];
        return (Array.isArray(entries) ? entries : []).slice(-(o.limit ?? 100)).map((e) => ({
          when: e["when"],
          name: e["name"],
          message: e["message"] ?? e["state"],
          entity_id: e["entity_id"],
          source: e["context_entity_id_name"] ?? e["source"],
        }));
      },
    ),
  },
};
