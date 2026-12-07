import type { EntityCatalog } from "../ha/catalog";
import { PHONE_COMMANDS, type PhoneCommand } from "../ha/phone-commands";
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

export interface Spec {
  services: Record<string, Record<string, SpecService>>;
  entities: SpecEntity[];
  areas: SpecArea[];
  phoneCommands: { usage: string; commands: PhoneCommand[] };
  api: SpecApiEndpoint[];
  config: Pick<HaConfig, "time_zone" | "unit_system" | "version" | "location_name">;
  exposure: { source: "expose" | "defaults"; note: string | null };
}

export const API_ENDPOINTS: SpecApiEndpoint[] = [
  { method: "GET", path: "/api/history/period/<ISO start>", description: "State history; query: filter_entity_id, end_time, minimal_response, no_attributes, significant_changes_only. Prefer ha.history for summaries." },
  { method: "GET", path: "/api/logbook/<ISO start>", description: "Logbook events; query: entity, end_time." },
  { method: "GET", path: "/api/calendars", description: "List calendar entities." },
  { method: "GET", path: "/api/calendars/<calendar entity_id>", description: "Calendar events; query: start, end (both required, ISO)." },
  { method: "POST", path: "/api/template", description: "Render a Jinja template; body { template }. Same as ha.template." },
  { method: "GET", path: "/api/config", description: "Instance configuration (time zone, units, version)." },
  { method: "GET", path: "/api/error_log", description: "Plain-text Home Assistant log." },
  { method: "GET", path: "/api/camera_proxy/<camera entity_id>", description: "Camera snapshot (binary; not useful as text)." },
  { method: "GET", path: "/api/events", description: "List event types with listener counts." },
];

export async function buildSpec(catalog: EntityCatalog): Promise<Spec> {
  const [domains, config, snapshot] = await Promise.all([catalog.services(), catalog.config(), catalog.snapshot()]);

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
    phoneCommands: {
      usage: 'await ha.phoneCommand("<device name as in the companion app>", "<command>", { ...params })',
      commands: PHONE_COMMANDS,
    },
    api: API_ENDPOINTS,
    config: {
      time_zone: config.time_zone,
      unit_system: config.unit_system,
      version: config.version,
      location_name: config.location_name,
    },
    exposure: { source: snapshot.exposure.source, note: snapshot.exposure.note },
  };
}
