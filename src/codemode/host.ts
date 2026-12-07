import type { HomeAssistantClient, RawRequest } from "../ha/api";
import type { EntityCatalog, EntityInfo, Resolution } from "../ha/catalog";
import { formatDuration, summarizeHistory } from "../ha/format";
import { assertAllowed } from "../ha/guard";
import { PHONE_COMMANDS } from "../ha/phone-commands";

const DEFAULT_STATES_LIMIT = 500;
const MAX_HISTORY_ENTITIES = 20;
const MAX_CANDIDATES_SHOWN = 8;

const ACTIVATE: Record<string, { service: string; data?: Record<string, unknown> }> = {
  automation: { service: "trigger", data: { skip_condition: true } },
  script: { service: "turn_on" },
  scene: { service: "turn_on" },
  button: { service: "press" },
  input_button: { service: "press" },
};

export interface StatesOptions {
  domain?: string | string[];
  area?: string;
  search?: string;
  state?: string;
  includeUnexposed?: boolean;
  /** `true` for every attribute, or the attribute names to include. */
  attributes?: boolean | string[];
  limit?: number;
}

export interface EntitySummary {
  entity_id: string;
  name: string;
  state: string;
  area: string | null;
  floor: string | null;
  exposed: boolean;
  last_changed: string;
  attributes?: Record<string, unknown>;
}

export interface HistoryOptions {
  hours?: number;
  start?: string | number;
  end?: string | number;
}

function describeFailure(ref: string, resolution: Resolution): string {
  if (resolution.kind === "ambiguous") {
    const options = resolution.candidates
      .slice(0, MAX_CANDIDATES_SHOWN)
      .map((c) => `${c.entity_id} (${c.name})`)
      .join(", ");
    return `"${ref}" matches several entities: ${options}. Use one of these entity_ids.`;
  }
  return `No entity matches "${ref}". Search the spec's entities list, or call ha.states({ search }).`;
}

function summarise(entity: EntityInfo, attributes: StatesOptions["attributes"]): EntitySummary {
  const base: EntitySummary = {
    entity_id: entity.entity_id,
    name: entity.name,
    state: entity.state,
    area: entity.area,
    floor: entity.floor,
    exposed: entity.exposed,
    last_changed: entity.last_changed,
  };
  if (attributes === true) return { ...base, attributes: entity.attributes };
  if (Array.isArray(attributes)) {
    const picked: Record<string, unknown> = {};
    for (const key of attributes) if (key in entity.attributes) picked[key] = entity.attributes[key];
    return { ...base, attributes: picked };
  }
  return base;
}

function toDate(value: string | number | undefined, label: string): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`${label} is not a valid date: ${String(value)}`);
  return date;
}

/** The `ha.*` functions the sandbox can call; each runs on the host with the HA token. */
export function createHostFns(catalog: EntityCatalog, client: HomeAssistantClient) {
  async function entityId(ref: string): Promise<string> {
    if (typeof ref !== "string" || !ref.trim()) throw new Error("An entity reference must be a non-empty string.");
    const resolution = await catalog.resolve(ref);
    if (resolution.kind !== "one") throw new Error(describeFailure(ref, resolution));
    return resolution.entity.entity_id;
  }

  async function callService(
    domain: string,
    service: string,
    data: Record<string, unknown> = {},
    options: { returnResponse?: boolean } = {},
  ) {
    assertAllowed({ kind: "service", domain, service });
    const targeted = await catalog.resolveServiceData(data ?? {});
    if (targeted.kind === "entity") throw new Error(describeFailure(targeted.ref, targeted.resolution));
    if (targeted.kind === "area") {
      throw new Error(`No area matches "${targeted.ref}". Check spec.areas for the names that exist.`);
    }
    try {
      const result = await client.callService(domain, service, targeted.data, {
        returnResponse: options?.returnResponse,
      });
      return {
        changed: result.changed.map((s) => ({
          entity_id: s.entity_id,
          name: (s.attributes["friendly_name"] as string | undefined) ?? s.entity_id,
          state: s.state,
        })),
        ...(result.response === undefined ? {} : { response: result.response }),
      };
    } finally {
      catalog.invalidateStates();
    }
  }

  const fns = {
    async states(options: StatesOptions = {}) {
      const domains =
        options.domain === undefined ? undefined : Array.isArray(options.domain) ? options.domain : [options.domain];
      const result = await catalog.query({
        domains,
        area: options.area,
        search: options.search,
        state: options.state,
        includeUnexposed: options.includeUnexposed,
        limit: options.limit ?? DEFAULT_STATES_LIMIT,
      });
      return result.matches.map((entity) => summarise(entity, options.attributes));
    },

    async state(ref: string) {
      const id = await entityId(ref);
      const snapshot = await catalog.snapshot();
      const entity = snapshot.byId.get(id)!;
      return summarise(entity, true);
    },

    resolve: entityId,

    callService,

    async activate(ref: string) {
      const id = await entityId(ref);
      const domain = id.slice(0, id.indexOf("."));
      const action = ACTIVATE[domain];
      if (!action) {
        throw new Error(`${id} is a '${domain}' entity, which has nothing to activate. Use ha.callService instead.`);
      }
      await callService(domain, action.service, { entity_id: id, ...(action.data ?? {}) });
      return { activated: id, service: `${domain}.${action.service}` };
    },

    async history(refs: string | string[], options: HistoryOptions = {}) {
      const list = Array.isArray(refs) ? refs : [refs];
      if (list.length === 0) throw new Error("history needs at least one entity.");
      if (list.length > MAX_HISTORY_ENTITIES) throw new Error(`history accepts at most ${MAX_HISTORY_ENTITIES} entities.`);
      const ids = await Promise.all(list.map(entityId));
      const end = toDate(options.end, "end") ?? new Date();
      const start = toDate(options.start, "start");
      const series = await client.getHistory(ids, { hours: options.hours, start, end });
      const byId = new Map(
        series.filter((entries) => entries.length > 0).map((entries) => [entries[0]!.entity_id ?? "", entries] as const),
      );
      return ids.map((id) => {
        const summary = summarizeHistory(id, byId.get(id) ?? [], end.getTime());
        return {
          entity_id: id,
          current: summary.current,
          changes: summary.changes,
          timeInState: summary.totals.map((t) => ({
            state: t.state,
            seconds: Math.round(t.ms / 1000),
            duration: formatDuration(t.ms),
          })),
          transitions: summary.transitions,
        };
      });
    },

    async template(template: string) {
      if (typeof template !== "string") throw new Error("template must be a string.");
      return client.raw({ method: "POST", path: "/api/template", body: { template } });
    },

    async request(options: RawRequest) {
      if (!options || typeof options.path !== "string" || typeof options.method !== "string") {
        throw new Error("request needs { method, path }.");
      }
      assertAllowed({ kind: "request", method: options.method, path: options.path });
      try {
        return await client.raw({ ...options, method: options.method.toUpperCase() as RawRequest["method"] });
      } finally {
        if (options.method.toUpperCase() !== "GET") catalog.invalidateStates();
      }
    },

    async phoneCommand(device: string, command: string, data: Record<string, unknown> = {}) {
      const spec = PHONE_COMMANDS.find((c) => c.command === command);
      if (!spec) {
        throw new Error(`Unknown phone command "${command}". Known: ${PHONE_COMMANDS.map((c) => c.command).join(", ")}.`);
      }
      const missing = spec.params.filter((p) => p.required && (data ?? {})[p.name] === undefined).map((p) => p.name);
      if (missing.length > 0) throw new Error(`${command} needs: ${missing.join(", ")}.`);
      const name = String(device).trim().replace(/^notify\./, "").replace(/^mobile_app_/, "");
      if (!/^[a-z0-9_]+$/.test(name)) {
        throw new Error(`"${device}" is not a valid device name; use the name shown in the companion app, e.g. "pixel_8".`);
      }
      await client.callService("notify", `mobile_app_${name}`, { message: command, data: data ?? {} });
      return { sent: command, to: `notify.mobile_app_${name}` };
    },
  };

  return fns;
}
