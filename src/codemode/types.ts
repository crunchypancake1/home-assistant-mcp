export const SPEC_TYPES = `
interface SpecField { description?: string; required: boolean; example?: unknown; selector?: Record<string, unknown> }
interface SpecService {
  name?: string; description?: string;
  fields: Record<string, SpecField>;
  target?: Record<string, unknown>;      // which targets (entity/device/area) the service accepts
  response?: { optional?: boolean };     // present when the service returns data; call with returnResponse: true
}
interface SpecEntity {
  entity_id: string; name: string; domain: string;
  area: string | null; floor: string | null;
  state: string; exposed: boolean;       // exposed = chosen in Settings > Voice assistants > Expose
  device_class?: string; unit?: string;
}
interface SpecArea { area_id: string; name: string; floor: string | null; exposed: number; total: number }
interface PhoneCommand {
  command: string; description: string;
  params: { name: string; type: "string" | "number" | "boolean"; required: boolean; description: string; example?: unknown }[];
}
interface Spec {
  services: Record<string, Record<string, SpecService>>;   // services[domain][service]
  entities: SpecEntity[];                                  // every entity, with an exposed flag
  areas: SpecArea[];
  phoneCommands: { usage: string; commands: PhoneCommand[] };
  api: { method: string; path: string; description: string }[];  // REST endpoints for ha.request
  config: { time_zone?: string; unit_system?: Record<string, string>; version?: string; location_name?: string };
  exposure: { source: "expose" | "defaults"; note: string | null };
}
declare const spec: Spec;
`;

export const HA_TYPES = `
interface EntitySummary {
  entity_id: string; name: string; state: string;
  area: string | null; floor: string | null; exposed: boolean;
  last_changed: string;                  // ISO 8601, UTC
  attributes?: Record<string, unknown>;
}
interface ServiceResult {
  changed: { entity_id: string; name: string; state: string }[];
  response?: unknown;                    // service data, present with returnResponse: true
}
interface HistorySummary {
  entity_id: string; current: string | null; changes: number;
  timeInState: { state: string; seconds: number; duration: string }[];
  transitions: { at: string; state: string }[];   // ISO 8601, UTC
}

declare const ha: {
  // Entities are matched loosely by friendly name or entity_id.
  states(opts?: {
    domain?: string | string[]; area?: string; search?: string; state?: string;
    includeUnexposed?: boolean;          // default false: only exposed entities
    attributes?: boolean | string[];     // true = all attributes, or the names to include
    limit?: number;                      // default 500
  }): Promise<EntitySummary[]>;
  state(ref: string): Promise<EntitySummary>;       // full attributes; throws if the ref is unknown or ambiguous
  resolve(ref: string): Promise<string>;            // name or entity_id -> entity_id

  // entity_id and area_id (also inside "target") accept names, room names, floor names and lists.
  callService(domain: string, service: string, data?: Record<string, unknown>,
              opts?: { returnResponse?: boolean }): Promise<ServiceResult>;
  activate(ref: string): Promise<{ activated: string; service: string }>;  // automation, script, scene, button

  history(refs: string | string[], opts?: { hours?: number; start?: string; end?: string }): Promise<HistorySummary[]>;
  template(jinja: string): Promise<string>;         // render a Home Assistant template

  request(opts: {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string;   // path starts with /api/
    query?: Record<string, string | number | boolean | undefined>; body?: unknown;
  }): Promise<unknown>;
  phoneCommand(device: string, command: string, data?: Record<string, unknown>): Promise<{ sent: string; to: string }>;
};
`;
