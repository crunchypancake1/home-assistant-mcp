declare global {
  namespace Cloudflare {
    interface Env {
      /** Assistant key whose Expose list defines the visible entity set. */
      HA_ASSISTANT?: string;
    }
  }
}

export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
  last_updated: string;
}

export interface HaArea {
  area_id: string;
  name: string;
  floor: string | null;
  entities: string[];
}

/** Registry facts that `/api/states` doesn't carry, fetched in one template call. */
export interface HaRegistry {
  areas: HaArea[];
  hidden: string[];
}

export interface HaHistoryEntry {
  entity_id?: string;
  state: string;
  last_changed?: string;
  last_updated?: string;
}

export interface HaServiceField {
  name?: string;
  description?: string;
  required?: boolean;
  example?: unknown;
  default?: unknown;
  selector?: Record<string, unknown>;
}

export interface HaService {
  name?: string;
  description?: string;
  fields?: Record<string, HaServiceField>;
  target?: Record<string, unknown>;
  response?: { optional?: boolean };
}

export interface HaServiceDomain {
  domain: string;
  services: Record<string, HaService>;
}

export interface HaConfig {
  time_zone?: string;
  unit_system?: Record<string, string>;
  version?: string;
  location_name?: string;
  state?: string;
  safe_mode?: boolean;
  recovery_mode?: boolean;
}
