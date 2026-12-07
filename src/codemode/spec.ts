import type { EntityCatalog } from "../ha/catalog";
import { apiDocs, type ApiDocs } from "./api";
import { GUIDES, WS_COMMANDS, type WsCommand } from "./guides";
import type { HaConfig } from "../types";

export interface SpecField {
  description?: string;
  required: boolean;
  example?: unknown;
  selector?: Record<string, unknown>;
}

export interface SpecService {
  name?: string;
  description?: string;
  fields: Record<string, SpecField>;
  target?: Record<string, unknown>;
  response?: { optional?: boolean };
}

export interface SpecEntity {
  entity_id: string;
  name: string;
  domain: string;
  area: string | null;
  floor: string | null;
  state: string;
  exposed: boolean;
  device_class?: string;
  unit?: string;
}

export interface SpecArea {
  area_id: string;
  name: string;
  floor: string | null;
  exposed: number;
  total: number;
}

export interface SpecApiEndpoint {
  method: string;
  path: string;
  description: string;
}

export interface SpecInventory {
  integrations: { entry_id: string; domain: string; title: string; state: string }[];
  automations: SpecItem[];
  scripts: SpecItem[];
  scenes: SpecItem[];
}

export interface SpecItem {
  entity_id: string;
  id: string | null;
  alias: string;
  state: string;
  last_triggered: string | null;
}

export interface Spec {
  services: Record<string, Record<string, SpecService>>;
  entities: SpecEntity[];
  areas: SpecArea[];
  docs: ApiDocs;
  guides: Record<string, string>;
  ws: WsCommand[];
  inventory: SpecInventory;
  api: SpecApiEndpoint[];
  config: Pick<HaConfig, "time_zone" | "unit_system" | "version" | "location_name" | "state" | "safe_mode" | "recovery_mode">;
  exposure: { source: "expose" | "defaults"; note: string | null };
}

export const API_ENDPOINTS: SpecApiEndpoint[] = [
  { method: "GET", path: "/api/history/period/<ISO start>", description: "State history; query: filter_entity_id, end_time, minimal_response, no_attributes, significant_changes_only. Prefer ha.history for summaries." },
  { method: "GET", path: "/api/logbook/<ISO start>", description: "Logbook events; query: entity, end_time." },
  { method: "GET", path: "/api/calendars", description: "List calendar entities." },
  { method: "GET", path: "/api/calendars/<calendar entity_id>", description: "Calendar events; query: start, end (both required, ISO)." },
  { method: "POST", path: "/api/template", description: "Render a Jinja template; body { template }. Same as ha.template." },
  { method: "GET", path: "/api/config", description: "Instance configuration (time zone, units, version, state, safe_mode)." },
  { method: "GET", path: "/api/config/automation/config/<id>", description: "Automation config (also script, scene). Writes go through ha.automations.save, not request." },
  { method: "GET", path: "/api/config/config_entries/entry", description: "Config entries with state; ha.integrations.installed condenses it." },
  { method: "GET", path: "/api/config/config_entries/flow_handlers?type=integration", description: "Domains that can be added through a config flow." },
  { method: "GET", path: "/api/diagnostics/config_entry/<entry_id>", description: "Integration diagnostics dump." },
  { method: "GET", path: "/api/repairs/issues", description: "Open repair issues; ha.system.repairs condenses it." },
  { method: "GET", path: "/api/camera_proxy/<camera entity_id>", description: "Camera snapshot (binary; not useful as text)." },
  { method: "GET", path: "/api/events", description: "List event types with listener counts." },
];

function inventoryItems(snapshot: Awaited<ReturnType<EntityCatalog["snapshot"]>>, domain: string): SpecItem[] {
  return snapshot.entities
    .filter((e) => e.domain === domain)
    .map((e) => ({
      entity_id: e.entity_id,
      id: domain === "script" ? e.entity_id.slice("script.".length) : typeof e.attributes["id"] === "string" ? e.attributes["id"] : null,
      alias: e.name,
      state: e.state,
      last_triggered: typeof e.attributes["last_triggered"] === "string" ? e.attributes["last_triggered"] : null,
    }));
}

export async function buildSpec(catalog: EntityCatalog): Promise<Spec> {
  const [domains, config, snapshot, entries] = await Promise.all([
    catalog.services(),
    catalog.config(),
    catalog.snapshot(),
    catalog.configEntries().catch(() => [] as unknown[]),
  ]);

  const services: Spec["services"] = {};
  for (const { domain, services: byName } of domains) {
    const out: Record<string, SpecService> = {};
    for (const [name, service] of Object.entries(byName ?? {})) {
      const fields: Record<string, SpecField> = {};
      for (const [field, def] of Object.entries(service.fields ?? {})) {
        fields[field] = {
          ...(def.description ? { description: def.description } : {}),
          required: def.required === true,
          ...(def.example !== undefined ? { example: def.example } : {}),
          ...(def.selector ? { selector: def.selector } : {}),
        };
      }
      out[name] = {
        ...(service.name ? { name: service.name } : {}),
        ...(service.description ? { description: service.description } : {}),
        fields,
        ...(service.target ? { target: service.target } : {}),
        ...(service.response ? { response: service.response } : {}),
      };
    }
    services[domain] = out;
  }

  const entities = snapshot.entities.map((entity): SpecEntity => {
    const deviceClass = entity.attributes["device_class"];
    const unit = entity.attributes["unit_of_measurement"];
    return {
      entity_id: entity.entity_id,
      name: entity.name,
      domain: entity.domain,
      area: entity.area,
      floor: entity.floor,
      state: entity.state,
      exposed: entity.exposed,
      ...(typeof deviceClass === "string" ? { device_class: deviceClass } : {}),
      ...(typeof unit === "string" ? { unit } : {}),
    };
  });

  return {
    services,
    entities,
    areas: snapshot.areas,
    docs: apiDocs(),
    guides: GUIDES,
    ws: WS_COMMANDS,
    inventory: {
      integrations: (entries as Record<string, string>[]).map((e) => ({
        entry_id: e["entry_id"]!,
        domain: e["domain"]!,
        title: e["title"]!,
        state: e["state"]!,
      })),
      automations: inventoryItems(snapshot, "automation"),
      scripts: inventoryItems(snapshot, "script"),
      scenes: inventoryItems(snapshot, "scene"),
    },
    api: API_ENDPOINTS,
    config: {
      time_zone: config.time_zone,
      unit_system: config.unit_system,
      version: config.version,
      location_name: config.location_name,
      state: config.state,
      safe_mode: config.safe_mode,
      recovery_mode: config.recovery_mode,
    },
    exposure: { source: snapshot.exposure.source, note: snapshot.exposure.note },
  };
}
