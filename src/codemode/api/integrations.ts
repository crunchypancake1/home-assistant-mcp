import { HaApiError } from "../../ha/errors";
import type { Session } from "../../ha/session";
import { normaliseFlow, type FlowKind, type Translations } from "./flow";
import { api, type ApiNamespace, type Rec } from "./types";
import { isRecord, journal, rest, ws } from "./util";

const HOUR_MS = 3_600_000;
const SEARCH_LIMIT = 25;
const FLOW_ROOT = "/api/config/config_entries";

const FLOW_PATHS: Record<FlowKind, { start: string; step: (id: string) => string }> = {
  config: { start: `${FLOW_ROOT}/flow`, step: (id) => `${FLOW_ROOT}/flow/${id}` },
  options: { start: `${FLOW_ROOT}/options/flow`, step: (id) => `${FLOW_ROOT}/options/flow/${id}` },
  repair: { start: "/api/repairs/issues/fix", step: (id) => `/api/repairs/issues/fix/${id}` },
};

export interface IndexEntry {
  domain: string;
  name: string;
  config_flow: boolean;
  iot_class?: string;
  integration_type?: string;
}

function collectDescriptions(node: unknown, out: Map<string, IndexEntry>, depth = 0): void {
  if (!isRecord(node) || depth > 4) return;
  for (const [key, value] of Object.entries(node)) {
    if (isRecord(value) && typeof value["name"] === "string") {
      out.set(key, {
        domain: key,
        name: value["name"],
        config_flow: value["config_flow"] === true,
        ...(typeof value["iot_class"] === "string" ? { iot_class: value["iot_class"] } : {}),
        ...(typeof value["integration_type"] === "string" ? { integration_type: value["integration_type"] } : {}),
      });
    } else collectDescriptions(value, out, depth + 1);
  }
}

export async function integrationIndex(s: Session): Promise<IndexEntry[]> {
  return s.catalog.cached("integration-index", HOUR_MS, async () => {
    const [descriptions, handlers, helpers] = await Promise.all([
      ws(s, "integration/descriptions").catch(() => null),
      rest(s, "GET", `${FLOW_ROOT}/flow_handlers`, undefined, { type: "integration" }).catch(() => []),
      rest(s, "GET", `${FLOW_ROOT}/flow_handlers`, undefined, { type: "helper" }).catch(() => []),
    ]);
    const index = new Map<string, IndexEntry>();
    collectDescriptions(descriptions, index);
    for (const domain of [...asStrings(handlers), ...asStrings(helpers)]) {
      const known = index.get(domain);
      index.set(domain, known ? { ...known, config_flow: true } : { domain, name: domain, config_flow: true });
    }
    return [...index.values()];
  });
}

const asStrings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

async function translationsFor(s: Session, domain: string, kind: FlowKind): Promise<Translations> {
  if (kind === "repair" || !domain) return {};
  const category = kind === "options" ? "options" : "config";
  return s.catalog
    .cached(`translations:${domain}:${category}`, HOUR_MS, async () => {
      const result = await ws<Rec>(s, "frontend/get_translations", { language: "en", category, integration: [domain] });
      return (isRecord(result["resources"]) ? result["resources"] : {}) as Translations;
    })
    .catch(() => ({}));
}

async function present(s: Session, raw: Rec, kind: FlowKind, domain?: string): Promise<Rec> {
  const handler = domain ?? String(raw["handler"] ?? "");
  const flow = normaliseFlow(raw, kind, await translationsFor(s, handler, kind));
  if (raw["type"] === "create_entry") s.catalog.invalidateAll();
  return flow;
}

export async function startFlow(s: Session, kind: FlowKind, body: Rec, domain?: string): Promise<Rec> {
  const raw = (await rest(s, "POST", FLOW_PATHS[kind].start, body)) as Rec;
  return present(s, raw, kind, domain);
}

async function entries(s: Session): Promise<Rec[]> {
  return (await s.catalog.configEntries()) as Rec[];
}

async function entryFor(s: Session, ref: string): Promise<Rec> {
  const all = await entries(s);
  const needle = String(ref).toLowerCase();
  const hit =
    all.find((e) => e["entry_id"] === ref) ??
    all.find((e) => String(e["domain"]).toLowerCase() === needle) ??
    all.find((e) => String(e["title"]).toLowerCase() === needle);
  if (!hit) throw new Error(`No config entry matches "${ref}". List them with ha.integrations.installed().`);
  return hit;
}

const condense = (e: Rec) => ({
  entry_id: e["entry_id"],
  domain: e["domain"],
  title: e["title"],
  state: e["state"],
  ...(e["reason"] ? { reason: e["reason"] } : {}),
  ...(e["disabled_by"] ? { disabled_by: e["disabled_by"] } : {}),
  source: e["source"],
  supports_options: e["supports_options"] === true,
  supports_reconfigure: e["supports_reconfigure"] === true,
});

async function step(s: Session, flowId: string, input?: Rec, options: { kind?: FlowKind } = {}): Promise<Rec> {
  const kinds: FlowKind[] = options?.kind ? [options.kind] : ["config", "options", "repair"];
  let last: unknown;
  for (const kind of kinds) {
    try {
      const raw = (await (input === undefined
        ? rest(s, "GET", FLOW_PATHS[kind].step(flowId))
        : rest(s, "POST", FLOW_PATHS[kind].step(flowId), input))) as Rec;
      return await present(s, raw, kind);
    } catch (err) {
      last = err;
      if (!(err instanceof HaApiError && err.status === 404)) throw err;
    }
  }
  throw last instanceof Error ? last : new Error(`No open flow "${flowId}".`);
}

async function disable(s: Session, ref: string, disabledBy: "user" | null) {
  const entry = await entryFor(s, ref);
  const result = await ws<Rec>(s, "config_entries/disable", { entry_id: entry["entry_id"], disabled_by: disabledBy });
  s.catalog.invalidateAll();
  return { entry_id: entry["entry_id"], disabled: disabledBy !== null, restartRequired: result["require_restart"] === true };
}

export const integrations: ApiNamespace = {
  summary: "Find, add, configure, reload and remove integrations through Home Assistant's config flows.",
  fns: {
    installed: api(
      "installed(): Promise<{entry_id, domain, title, state, reason?, disabled_by?, supports_options}[]>",
      "Every configured integration entry with its load state (loaded, setup_error, setup_retry, not_loaded, ...).",
      async (s: Session) => (await entries(s)).map(condense),
    ),
    search: api(
      "search(query: string): Promise<{domain, name, config_flow, installed: number}[]>",
      "Integrations you can add (core and custom), matched by name or domain; config_flow=false means YAML-only.",
      async (s: Session, query: string) => {
        const needle = String(query ?? "").toLowerCase().trim();
        const [index, current] = await Promise.all([integrationIndex(s), entries(s)]);
        const rank = (e: IndexEntry) =>
          e.domain === needle || e.name.toLowerCase() === needle ? 0 : e.name.toLowerCase().startsWith(needle) || e.domain.startsWith(needle) ? 1 : 2;
        return index
          .filter((e) => !needle || e.domain.includes(needle) || e.name.toLowerCase().includes(needle))
          .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
          .slice(0, SEARCH_LIMIT)
          .map((e) => ({ ...e, installed: current.filter((c) => c["domain"] === e.domain).length }));
      },
    ),
    info: api(
      "info(domain: string): Promise<{domain, manifest, entries, config_flow}>",
      "An integration's manifest (requirements, dependencies, documentation) and its configured entries.",
      async (s: Session, domain: string) => {
        const [manifest, index, current] = await Promise.all([
          ws(s, "manifest/get", { integration: domain }),
          integrationIndex(s),
          entries(s),
        ]);
        return {
          domain,
          manifest,
          config_flow: index.find((e) => e.domain === domain)?.config_flow ?? false,
          entries: current.filter((e) => e["domain"] === domain).map(condense),
        };
      },
    ),
    discovered: api(
      "discovered(): Promise<unknown[]>",
      "Config flows already in progress, including devices Home Assistant has discovered and is waiting for you to confirm.",
      async (s: Session) => ws(s, "config_entries/flow/progress"),
    ),
    setup: api(
      "setup(domain: string): Promise<Flow>",
      "Starts adding an integration and returns the first step: { flowId, kind, type, step, fields: [{name, type, required, default, options, label}], errors, description, url? }. Continue with integrations.step; OAuth steps return a url for the user to open.",
      (s: Session, domain: string) => startFlow(s, "config", { handler: domain, show_advanced_options: false }, domain),
      true,
    ),
    step: api(
      "step(flowId: string, input?: object, opts?: { kind?: 'config' | 'options' | 'repair' }): Promise<Flow>",
      "Submits the form values (or { next_step_id } for a menu) to an open flow; without input it re-reads the current step. Input is never journaled.",
      step,
      true,
    ),
    abort: api(
      "abort(flowId: string, opts?: { kind? }): Promise<{ aborted: string }>",
      "Cancels an open flow.",
      async (s: Session, flowId: string, options: { kind?: FlowKind } = {}) => {
        const kinds: FlowKind[] = options?.kind ? [options.kind] : ["config", "options", "repair"];
        for (const kind of kinds) {
          try {
            await rest(s, "DELETE", FLOW_PATHS[kind].step(flowId));
            return { aborted: flowId };
          } catch (err) {
            if (!(err instanceof HaApiError && err.status === 404)) throw err;
          }
        }
        throw new Error(`No open flow "${flowId}".`);
      },
      true,
    ),
    ignore: api(
      "ignore(flowId: string, title?: string): Promise<unknown>",
      "Dismisses a discovered device so it stops being suggested.",
      (s: Session, flowId: string, title = "Ignored") => ws(s, "config_entries/ignore_flow", { flow_id: flowId, title }),
      true,
    ),
    options: api(
      "options(entry: string): Promise<Flow>",
      "Opens an entry's options flow (entry id, domain or title); continue with integrations.step.",
      async (s: Session, ref: string) => {
        const entry = await entryFor(s, ref);
        return startFlow(s, "options", { handler: entry["entry_id"] }, String(entry["domain"]));
      },
      true,
    ),
    reconfigure: api(
      "reconfigure(entry: string): Promise<Flow>",
      "Starts the reconfigure flow of an entry (credentials, host, ...).",
      async (s: Session, ref: string) => {
        const entry = await entryFor(s, ref);
        return startFlow(s, "config", { handler: entry["domain"], entry_id: entry["entry_id"], show_advanced_options: false }, String(entry["domain"]));
      },
      true,
    ),
    reload: api(
      "reload(entry: string): Promise<{ entry_id, state }>",
      "Reloads one config entry; use it to retry a setup_error.",
      async (s: Session, ref: string) => {
        const entry = await entryFor(s, ref);
        const result = (await rest(s, "POST", `${FLOW_ROOT}/entry/${entry["entry_id"]}/reload`)) as Rec;
        s.catalog.invalidateAll();
        return { entry_id: entry["entry_id"], result };
      },
      true,
    ),
    enable: api("enable(entry: string): Promise<{ entry_id, disabled, restartRequired }>", "Re-enables a disabled entry.", (s: Session, ref: string) => disable(s, ref, null), true),
    disable: api("disable(entry: string): Promise<{ entry_id, disabled, restartRequired }>", "Disables an entry without deleting it.", (s: Session, ref: string) => disable(s, ref, "user"), true),
    remove: api(
      "remove(entry: string): Promise<{ entry_id, removed, restartRequired }>",
      "Deletes a config entry. Journaled but not revertible; entities, devices and the entry's data are lost.",
      async (s: Session, ref: string) => {
        const entry = await entryFor(s, ref);
        const result = (await rest(s, "DELETE", `${FLOW_ROOT}/entry/${entry["entry_id"]}`)) as Rec;
        s.catalog.invalidateAll();
        const change = await journal(s, {
          kind: "integration",
          target: String(entry["entry_id"]),
          action: "remove",
          before: condense(entry),
          summary: `Removed ${String(entry["domain"])} entry "${String(entry["title"])}"`,
          revertible: false,
        });
        return { entry_id: entry["entry_id"], removed: true, restartRequired: result?.["require_restart"] === true, change };
      },
      true,
    ),
    diagnostics: api(
      "diagnostics(entry: string): Promise<unknown>",
      "The diagnostics dump of an entry (secrets are redacted by the integration).",
      async (s: Session, ref: string) => {
        const entry = await entryFor(s, ref);
        return rest(s, "GET", `/api/diagnostics/config_entry/${entry["entry_id"]}`);
      },
    ),
    setLogLevel: api(
      "setLogLevel(integration: string, level: 'debug' | 'info' | 'warning' | 'error', opts?: { persistence?: 'none' | 'once' | 'permanent' }): Promise<unknown>",
      "Sets an integration's log level; 'once' (default) lasts until the next restart. Use debug, reproduce, then read ha.logs.raw.",
      (s: Session, integration: string, level: string, options: { persistence?: string } = {}) =>
        ws(s, "logger/integration_log_level", { integration, level, persistence: options?.persistence ?? "once" }),
      true,
    ),
  },
};

