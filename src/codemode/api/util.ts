import { HaApiError } from "../../ha/errors";
import type { Session } from "../../ha/session";
import type { NewChange } from "../../journal";
import type { Rec } from "./types";

export const ws = <T = Rec>(s: Session, type: string, payload: Rec = {}) => s.ws.command<T>(type, payload);

export const rest = (s: Session, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, query?: Rec) =>
  s.client.raw({ method, path, body, query });

export const isNotFound = (err: unknown) => err instanceof HaApiError && err.status === 404;

export const isRecord = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);

export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "item";
}

/** Shrinks long values for responses; strings and JSON are cut, short values pass through. */
export function trim(value: unknown, max = 300): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") return value.length > max ? `${value.slice(0, max)}…` : value;
  const json = JSON.stringify(value);
  return json.length > max ? `${json.slice(0, max)}…` : value;
}

export function asArray<T>(value: T | T[] | undefined | null): T[] {
  return value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
}

export function isoSince(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

export async function journal(s: Session, change: NewChange): Promise<number> {
  return s.journal.record(change);
}

/** Collects every string under `entity_id`-like keys and `states[...]`-style references in a config. */
export function referencedEntities(node: unknown, out = new Set<string>()): Set<string> {
  if (typeof node === "string") {
    for (const match of node.matchAll(/\b([a-z_]+)\.([a-z0-9_]+)\b/g)) {
      if (ENTITY_DOMAINS.has(match[1]!)) out.add(match[0]);
    }
  } else if (Array.isArray(node)) {
    for (const item of node) referencedEntities(item, out);
  } else if (isRecord(node)) {
    for (const [key, value] of Object.entries(node)) {
      if (NON_REFERENCE_KEYS.has(key) && typeof value === "string") continue;
      if (key === "entity_id" || key === "entities") {
        for (const id of asArray(isRecord(value) ? Object.keys(value) : (value as unknown))) {
          if (typeof id === "string" && /^[a-z_]+\.[a-z0-9_]+$/.test(id)) out.add(id);
        }
      }
      referencedEntities(value, out);
    }
  }
  return out;
}

const NON_REFERENCE_KEYS = new Set(["action", "service", "alias", "description", "trigger", "platform", "condition", "id", "mode"]);

const ENTITY_DOMAINS = new Set([
  "light", "switch", "sensor", "binary_sensor", "climate", "cover", "fan", "lock", "media_player", "camera",
  "alarm_control_panel", "vacuum", "humidifier", "water_heater", "weather", "person", "device_tracker", "sun",
  "input_boolean", "input_number", "input_text", "input_select", "input_datetime", "input_button", "counter",
  "timer", "scene", "script", "automation", "group", "number", "select", "button", "update", "zone", "calendar",
  "event", "text", "valve", "lawn_mower", "siren", "remote", "notify", "tts", "todo", "schedule",
]);
