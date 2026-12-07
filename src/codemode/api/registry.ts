import type { Session } from "../../ha/session";
import type { Change } from "../../journal";
import { asArray } from "./util";
import { api, type ApiNamespace, type Rec } from "./types";
import { isRecord, journal, ws } from "./util";

export interface RegistryKind {
  prefix: string;
  idKey: string;
  creatable: boolean;
  removable: boolean;
  scoped?: boolean;
}

export const KINDS: Record<string, RegistryKind> = {
  entity: { prefix: "config/entity_registry", idKey: "entity_id", creatable: false, removable: true },
  device: { prefix: "config/device_registry", idKey: "device_id", creatable: false, removable: false },
  area: { prefix: "config/area_registry", idKey: "area_id", creatable: true, removable: true },
  floor: { prefix: "config/floor_registry", idKey: "floor_id", creatable: true, removable: true },
  label: { prefix: "config/label_registry", idKey: "label_id", creatable: true, removable: true },
  category: { prefix: "config/category_registry", idKey: "category_id", creatable: true, removable: true, scoped: true },
};

function kindOf(kind: string): RegistryKind {
  const found = KINDS[kind];
  if (!found) throw new Error(`Unknown registry kind "${kind}". Use ${Object.keys(KINDS).join(", ")}.`);
  return found;
}

const scope = (k: RegistryKind, options?: { scope?: string }): Rec => (k.scoped ? { scope: options?.scope ?? "automation" } : {});

async function listAll(s: Session, kind: string, options?: { scope?: string }): Promise<Rec[]> {
  const k = kindOf(kind);
  const result = await ws<Rec[] | Rec>(s, `${k.prefix}/list`, scope(k, options));
  return Array.isArray(result) ? result : [];
}

/** Equality on every key except `search`, which substring-matches any string field. */
export function filterRecords(records: Rec[], filter: Rec = {}): Rec[] {
  const { search, scope: _scope, ...equals } = filter;
  const needle = typeof search === "string" ? search.toLowerCase() : null;
  return records.filter(
    (r) =>
      Object.entries(equals).every(([key, want]) => (Array.isArray(r[key]) ? r[key].includes(want) : r[key] === want)) &&
      (!needle || Object.values(r).some((v) => typeof v === "string" && v.toLowerCase().includes(needle))),
  );
}

async function resolveId(s: Session, kind: string, ref: string): Promise<string> {
  if (kind !== "entity") return ref;
  return /^[a-z_]+\.[a-z0-9_]+$/.test(ref) ? ref : s.core.resolve(ref);
}

async function find(s: Session, kind: string, ref: string, options?: { scope?: string }): Promise<Rec> {
  const k = kindOf(kind);
  const id = await resolveId(s, kind, ref);
  const hit = (await listAll(s, kind, options)).find((r) => r[k.idKey] === id || (kind !== "entity" && String(r["name"]).toLowerCase() === ref.toLowerCase()));
  if (!hit) throw new Error(`No ${kind} matches "${ref}".`);
  return hit;
}

async function update(s: Session, kind: string, ref: string, changes: Rec, options?: { scope?: string }) {
  const k = kindOf(kind);
  const before = await find(s, kind, ref, options);
  const id = String(before[k.idKey]);
  const inverse: Rec = Object.fromEntries(Object.keys(changes).map((key) => [key, before[key] ?? null]));
  const renamed = typeof changes["new_entity_id"] === "string" ? String(changes["new_entity_id"]) : null;
  if (renamed) {
    delete inverse["new_entity_id"];
    inverse["new_entity_id"] = id;
  }
  const result = await ws<Rec>(s, `${k.prefix}/update`, { [k.idKey]: id, ...changes, ...scope(k, options) });
  s.catalog.invalidateAll();
  const target = `${kind}:${renamed ?? id}`;
  const change = await journal(s, {
    kind: "registry",
    target,
    action: "update",
    before: inverse,
    after: changes,
    summary: `Updated ${kind} ${id}: ${Object.keys(changes).join(", ")}`,
  });
  return { [k.idKey]: renamed ?? id, change, result };
}

export async function revertRegistry(s: Session, change: Change): Promise<Rec> {
  const [kind, ...rest] = change.target.split(":");
  const id = rest.join(":");
  const k = kindOf(kind!);
  if (change.action === "create") {
    await ws(s, `${k.prefix}/delete`, { [k.idKey]: id, ...(isRecord(change.after) && k.scoped ? { scope: change.after["scope"] } : {}) });
  } else if (change.action === "remove") {
    const { [k.idKey]: _old, ...fields } = (change.before ?? {}) as Rec;
    await ws(s, `${k.prefix}/create`, fields);
  } else {
    await ws(s, `${k.prefix}/update`, { [k.idKey]: id, ...((change.before ?? {}) as Rec) });
  }
  s.catalog.invalidateAll();
  return { reverted: change.target };
}

export async function orphans(s: Session): Promise<{ entity_id: string; reason: string }[]> {
  const [registry, snapshot, entries] = await Promise.all([listAll(s, "entity"), s.catalog.snapshot(), s.catalog.configEntries()]);
  const entryIds = new Set((entries as Rec[]).map((e) => e["entry_id"]));
  const out: { entity_id: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const e of registry) {
    const id = String(e["entity_id"]);
    if (e["config_entry_id"] && !entryIds.has(e["config_entry_id"])) {
      out.push({ entity_id: id, reason: "its config entry no longer exists" });
      seen.add(id);
    } else if (!e["disabled_by"] && !snapshot.byId.has(id)) {
      out.push({ entity_id: id, reason: "registered but has no state" });
      seen.add(id);
    }
  }
  for (const e of snapshot.entities) {
    if (e.attributes["restored"] === true && !seen.has(e.entity_id)) out.push({ entity_id: e.entity_id, reason: "restored state; the integration no longer provides it" });
  }
  return out;
}

export const registry: ApiNamespace = {
  summary: "Entity, device, area, floor, label and category registries; assistant exposure; orphan finder.",
  fns: {
    list: api(
      "list(kind: 'entity' | 'device' | 'area' | 'floor' | 'label' | 'category', filter?: { search?: string, [field]: value }): Promise<object[]>",
      "Registry records; filter substring-matches `search` against text fields and equality-matches any other field (e.g. { area_id: 'kitchen' }). Category needs scope (default automation).",
      async (s: Session, kind: string, filter: Rec = {}) => filterRecords(await listAll(s, kind, filter ?? {}), filter ?? {}),
    ),
    get: api(
      "get(kind, ref: string): Promise<object>",
      "One registry record by id, entity name or (for non-entities) exact name.",
      (s: Session, kind: string, ref: string, options?: { scope?: string }) => find(s, kind, ref, options),
    ),
    create: api(
      "create(kind: 'area' | 'floor' | 'label' | 'category', fields: { name, ... }): Promise<object>",
      "Creates an area, floor, label or category.",
      async (s: Session, kind: string, fields: Rec) => {
        const k = kindOf(kind);
        if (!k.creatable) throw new Error(`${kind} records are created by their integration, not by hand.`);
        const result = await ws<Rec>(s, `${k.prefix}/create`, fields);
        s.catalog.invalidateAll();
        const id = String(result[k.idKey]);
        const change = await journal(s, {
          kind: "registry",
          target: `${kind}:${id}`,
          action: "create",
          before: null,
          after: result,
          summary: `Created ${kind} "${String(fields["name"] ?? id)}"`,
        });
        return { ...result, change };
      },
      true,
    ),
    update: api(
      "update(kind, ref: string, changes: object): Promise<{ [idKey], change }>",
      "Changes a record, e.g. entity { name, area_id, labels, disabled_by, hidden_by, new_entity_id } or device { area_id, name_by_user }. Prior values are journaled.",
      (s: Session, kind: string, ref: string, changes: Rec, options?: { scope?: string }) => update(s, kind, ref, changes, options),
      true,
    ),
    remove: api(
      "remove(kind, ref: string): Promise<{ removed, change }>",
      "Deletes a registry record. Area/floor/label/category can be re-created by revert (with a new id); entity removal is not revertible.",
      async (s: Session, kind: string, ref: string, options?: { scope?: string }) => {
        const k = kindOf(kind);
        if (!k.removable) throw new Error(`${kind} records are removed through their integration (ha.integrations.remove).`);
        const before = await find(s, kind, ref, options);
        const id = String(before[k.idKey]);
        await ws(s, `${k.prefix}/${kind === "entity" ? "remove" : "delete"}`, { [k.idKey]: id, ...scope(k, options) });
        s.catalog.invalidateAll();
        const change = await journal(s, {
          kind: "registry",
          target: `${kind}:${id}`,
          action: "remove",
          before,
          summary: `Removed ${kind} ${id}`,
          revertible: kind !== "entity",
        });
        return { removed: id, change };
      },
      true,
    ),
    expose: api(
      "expose(refs: string | string[], opts?: { assistant?: string | string[], expose?: boolean }): Promise<{ entity_ids, exposed, change }>",
      "Exposes (default) or hides entities for voice assistants: conversation (default), cloud.alexa, cloud.google_assistant.",
      async (s: Session, refs: string | string[], options: { assistant?: string | string[]; expose?: boolean } = {}) => {
        const ids = await Promise.all(asArray(refs).map((r) => s.core.resolve(r)));
        const assistants = asArray(options?.assistant ?? "conversation");
        const should = options?.expose !== false;
        const current = (await ws<Rec>(s, "homeassistant/expose_entity/list"))["exposed_entities"] as Rec | undefined;
        const before = Object.fromEntries(
          ids.map((id) => [id, Object.fromEntries(assistants.map((a) => [a, current?.[id]?.[a] === true]))]),
        );
        await ws(s, "homeassistant/expose_entity", { assistants, entity_ids: ids, should_expose: should });
        s.catalog.invalidateAll();
        const change = await journal(s, {
          kind: "expose",
          target: ids.join(","),
          action: "update",
          before,
          after: { assistants, exposed: should },
          summary: `${should ? "Exposed" : "Hid"} ${ids.length} entities for ${assistants.join(", ")}`,
        });
        return { entity_ids: ids, exposed: should, change };
      },
      true,
    ),
    orphans: api(
      "orphans(): Promise<{ entity_id, reason }[]>",
      "Registry entities that have no state, belong to a deleted config entry, or only exist as restored state.",
      orphans,
    ),
  },
};

export async function revertExpose(s: Session, change: Change): Promise<Rec> {
  const before = (change.before ?? {}) as Record<string, Record<string, boolean>>;
  const groups = new Map<string, { assistants: string[]; ids: string[]; expose: boolean }>();
  for (const [id, byAssistant] of Object.entries(before)) {
    for (const [assistant, exposed] of Object.entries(byAssistant)) {
      const key = `${assistant}:${exposed}`;
      const group = groups.get(key) ?? { assistants: [assistant], ids: [], expose: exposed };
      group.ids.push(id);
      groups.set(key, group);
    }
  }
  for (const g of groups.values()) await ws(s, "homeassistant/expose_entity", { assistants: g.assistants, entity_ids: g.ids, should_expose: g.expose });
  s.catalog.invalidateAll();
  return { restored: [...groups.keys()] };
}
