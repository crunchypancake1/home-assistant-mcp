import type { Session } from "../../ha/session";
import type { Change } from "../../journal";
import { startFlow } from "./integrations";
import { api, type ApiNamespace, type Rec } from "./types";
import { isRecord, journal, rest, ws } from "./util";

const STORAGE = [
  "input_boolean", "input_number", "input_text", "input_select", "input_datetime", "input_button",
  "counter", "timer", "schedule", "zone", "person", "tag",
];
const FLOW = [
  "template", "group", "utility_meter", "derivative", "threshold", "statistics", "min_max", "integration",
  "trend", "switch_as_x", "generic_hygrostat", "generic_thermostat", "random", "history_stats", "filter",
  "mold_indicator", "compensation",
];

const isStorage = (domain: string) => STORAGE.includes(domain);

function checkDomain(domain: string): void {
  if (!isStorage(domain) && !FLOW.includes(domain)) {
    throw new Error(`"${domain}" is not a known helper type. See ha.helpers.types().`);
  }
}

async function listStorage(s: Session, domain: string): Promise<Rec[]> {
  const result = await ws<Rec[] | Rec>(s, `${domain}/list`);
  if (Array.isArray(result)) return result;
  return isRecord(result) && Array.isArray(result["storage"]) ? result["storage"] : [];
}

export const helpers: ApiNamespace = {
  summary: "Helpers: input_*, counter, timer, schedule, zone, person, tag and config-flow helpers (template, group, ...).",
  fns: {
    types: api(
      "types(): Promise<{ domain, via: 'storage' | 'flow' }[]>",
      "Helper types you can create. 'storage' ones take a plain config object; 'flow' ones start an integration flow to step through.",
      async () => [
        ...STORAGE.map((domain) => ({ domain, via: "storage" })),
        ...FLOW.map((domain) => ({ domain, via: "flow" })),
      ],
    ),
    list: api(
      "list(domain: string): Promise<object[]>",
      "Existing helpers of one type (storage items, or the config entries of a flow helper).",
      async (s: Session, domain: string) => {
        checkDomain(domain);
        if (isStorage(domain)) return listStorage(s, domain);
        const entries = (await s.catalog.configEntries()) as Rec[];
        return entries.filter((e) => e["domain"] === domain).map((e) => ({ entry_id: e["entry_id"], title: e["title"], state: e["state"] }));
      },
    ),
    create: api(
      "create(domain: string, config: object): Promise<object>",
      "Creates a storage helper from its config (e.g. input_boolean { name, icon }), or starts the flow of a flow helper and returns its first step for integrations.step.",
      async (s: Session, domain: string, config: Rec = {}) => {
        checkDomain(domain);
        if (!isStorage(domain)) return startFlow(s, "config", { handler: domain, show_advanced_options: false }, domain);
        const result = await ws<Rec>(s, `${domain}/create`, config ?? {});
        s.catalog.invalidateAll();
        const id = String(result["id"]);
        const change = await journal(s, {
          kind: "helper",
          target: `${domain}:${id}`,
          action: "create",
          before: null,
          after: result,
          summary: `Created ${domain} "${String(result["name"] ?? id)}"`,
        });
        return { ...result, change };
      },
      true,
    ),
    update: api(
      "update(domain: string, id: string, changes: object): Promise<object>",
      "Updates a storage helper by its id; for flow helpers id is the entry and an options flow is returned.",
      async (s: Session, domain: string, id: string, changes: Rec = {}) => {
        checkDomain(domain);
        if (!isStorage(domain)) return startFlow(s, "options", { handler: id }, domain);
        const before = (await listStorage(s, domain)).find((r) => r["id"] === id);
        if (!before) throw new Error(`No ${domain} helper with id "${id}".`);
        const result = await ws<Rec>(s, `${domain}/update`, { [`${domain}_id`]: id, ...changes });
        s.catalog.invalidateAll();
        const change = await journal(s, {
          kind: "helper",
          target: `${domain}:${id}`,
          action: "update",
          before,
          after: result,
          summary: `Updated ${domain} ${id}`,
        });
        return { ...result, change };
      },
      true,
    ),
    remove: api(
      "remove(domain: string, id: string): Promise<{ removed, change? }>",
      "Deletes a storage helper (revertible) or a flow helper's config entry (not revertible).",
      async (s: Session, domain: string, id: string) => {
        checkDomain(domain);
        if (!isStorage(domain)) {
          await rest(s, "DELETE", `/api/config/config_entries/entry/${id}`);
          s.catalog.invalidateAll();
          const change = await journal(s, { kind: "helper", target: `${domain}:${id}`, action: "remove", summary: `Removed ${domain} entry ${id}`, revertible: false });
          return { removed: id, change };
        }
        const before = (await listStorage(s, domain)).find((r) => r["id"] === id);
        if (!before) throw new Error(`No ${domain} helper with id "${id}".`);
        await ws(s, `${domain}/delete`, { [`${domain}_id`]: id });
        s.catalog.invalidateAll();
        const change = await journal(s, { kind: "helper", target: `${domain}:${id}`, action: "remove", before, summary: `Removed ${domain} "${String(before["name"] ?? id)}"` });
        return { removed: id, change };
      },
      true,
    ),
  },
};

export async function revertHelper(s: Session, change: Change): Promise<Rec> {
  const [domain, ...rest] = change.target.split(":");
  const id = rest.join(":");
  if (change.action === "create") {
    await ws(s, `${domain}/delete`, { [`${domain}_id`]: id });
  } else if (change.action === "remove") {
    const { id: _id, ...fields } = (change.before ?? {}) as Rec;
    await ws(s, `${domain}/create`, fields);
  } else {
    const { id: _id, ...fields } = (change.before ?? {}) as Rec;
    await ws(s, `${domain}/update`, { [`${domain}_id`]: id, ...fields });
  }
  s.catalog.invalidateAll();
  return { reverted: change.target };
}
