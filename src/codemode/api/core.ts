import { assertAllowed, assertReadAllowed } from "../../ha/guard";
import type { Session } from "../../ha/session";
import { audit } from "./audit";
import { api, type ApiNamespace, type Rec } from "./types";
import { ws } from "./util";

const FIND_LIMIT = 15;
const ENTITY_KINDS = new Set(["entity", "automation", "script", "scene"]);

async function find(s: Session, query: string) {
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) throw new Error("find needs a search string.");
  const [entities, snapshot, services, entries] = await Promise.all([
    s.core.states({ search: needle, includeUnexposed: true, limit: FIND_LIMIT }),
    s.catalog.snapshot(),
    s.catalog.services(),
    s.catalog.configEntries() as Promise<Rec[]>,
  ]);
  return {
    entities: entities.map((e) => ({ entity_id: e.entity_id, name: e.name, state: e.state, area: e.area })),
    areas: snapshot.areas.filter((a) => a.name.toLowerCase().includes(needle)).map((a) => ({ area_id: a.area_id, name: a.name, floor: a.floor })),
    services: services
      .flatMap((d) => Object.entries(d.services ?? {}).map(([name, svc]) => ({ id: `${d.domain}.${name}`, description: svc.description ?? svc.name ?? "" })))
      .filter((svc) => svc.id.includes(needle) || svc.description.toLowerCase().includes(needle))
      .slice(0, FIND_LIMIT),
    integrations: entries
      .filter((e) => String(e["domain"]).includes(needle) || String(e["title"]).toLowerCase().includes(needle))
      .map((e) => ({ entry_id: e["entry_id"], domain: e["domain"], title: e["title"], state: e["state"] })),
  };
}

async function guardServiceRead(s: Session, domain: string, service: string, data?: Rec, options?: { returnResponse?: boolean }) {
  const catalogue = await s.catalog.services();
  const response = catalogue.find((d) => d.domain === domain.trim().toLowerCase())?.services?.[service.trim().toLowerCase()]?.response;
  assertReadAllowed({ kind: "service", domain, service, data, returnResponse: options?.returnResponse === true, response });
}

const guardRequestRead = (_s: Session, options?: { method?: string; path?: string }) =>
  assertReadAllowed({ kind: "request", method: String(options?.method ?? ""), path: String(options?.path ?? "") });

const guardWsRead = (_s: Session, type: string, payload?: Rec) => assertReadAllowed({ kind: "ws", type: String(type), payload: payload ?? {} });

export const core: ApiNamespace = {
  summary: "Entities, service calls, history, templates, raw REST and WebSocket access.",
  fns: {
    states: api(
      "states(opts?: { domain?, area?, search?, state?, includeUnexposed?, attributes?, limit? }): Promise<EntitySummary[]>",
      "Entities matching the filters; by default only exposed ones (widens automatically when nothing matches).",
      (s: Session, options?: Rec) => s.core.states(options),
    ),
    state: api("state(ref: string): Promise<EntitySummary>", "One entity with all attributes; ref is a name or entity_id.", (s: Session, ref: string) => s.core.state(ref)),
    resolve: api("resolve(ref: string): Promise<string>", "Name or entity_id to entity_id; throws when unknown or ambiguous.", (s: Session, ref: string) => s.core.resolve(ref)),
    callService: api(
      "callService(domain, service, data?, opts?: { returnResponse? }): Promise<{ changed, response? }>",
      "Calls a service; entity_id/area_id (also inside target) accept names.",
      (s: Session, domain: string, service: string, data?: Rec, options?: { returnResponse?: boolean }) => s.core.callService(domain, service, data, options),
      true,
      guardServiceRead,
    ),
    activate: api("activate(ref: string): Promise<{ activated, service }>", "Runs an automation, script or scene, or presses a button.", (s: Session, ref: string) => s.core.activate(ref), true),
    history: api(
      "history(refs: string | string[], opts?: { hours?, start?, end? }): Promise<HistorySummary[]>",
      "Time-in-state summary and transitions.",
      (s: Session, refs: string | string[], options?: Rec) => s.core.history(refs, options),
    ),
    template: api("template(jinja: string): Promise<string>", "Renders a Home Assistant template.", (s: Session, jinja: string) => s.core.template(jinja)),
    request: api(
      "request(opts: { method, path, query?, body? }): Promise<unknown>",
      "Guarded raw REST call under /api/ (GET-only for /api/config, /api/states, /api/events).",
      (s: Session, options: Parameters<Session["core"]["request"]>[0]) => s.core.request(options),
      true,
      guardRequestRead,
    ),
    find: api(
      "find(query: string): Promise<{ entities, areas, services, integrations }>",
      "Searches entities (exposed or not), areas, service names and configured integrations at once.",
      find,
    ),
    related: api(
      "related(kind: string, id: string): Promise<Record<string, string[]>>",
      "Items connected to one item; kind is area, automation, automation_blueprint, config_entry, device, entity, floor, group, integration, label, person, scene, script or script_blueprint.",
      async (s: Session, kind: string, id: string) => {
        const itemId = ENTITY_KINDS.has(kind) && !id.includes(".") ? await s.core.resolve(id) : id;
        return ws(s, "search/related", { item_type: kind, item_id: itemId });
      },
    ),
    audit: api(
      "audit(): Promise<{ generated, summary: { error, warning, info }, findings: { severity, kind, target, message, hint }[] }>",
      "One report of problems and cleanups: failing integrations, repairs, logged errors, broken or idle automations, unavailable and orphaned entities, pending updates. Start here to optimise a setup.",
      audit,
    ),
    ws: api(
      "ws(type: string, payload?: object): Promise<unknown>",
      "Raw WebSocket command (see spec.ws). Auth, backup restore/delete, fire_event, core updates and arbitrary Supervisor calls are blocked.",
      (s: Session, type: string, payload: Rec = {}) => {
        assertAllowed({ kind: "ws", type, payload: payload ?? {} });
        return ws(s, type, payload ?? {});
      },
      true,
      guardWsRead,
    ),
    wsCollect: api(
      "wsCollect(type: string, payload?: object, opts?: { seconds?: number, max?: number }): Promise<unknown[]>",
      "Subscribes with a WebSocket command, gathers its events for a few seconds, then unsubscribes.",
      (s: Session, type: string, payload: Rec = {}, options: { seconds?: number; max?: number } = {}) => {
        assertAllowed({ kind: "ws", type, payload: payload ?? {} });
        return s.ws.collect(type, payload ?? {}, options ?? {});
      },
      true,
      guardWsRead,
    ),
  },
};
