import type { Rec } from "./types";
import { asArray, isRecord } from "./util";

export type FlowKind = "config" | "options" | "repair";
export type Translations = Record<string, string>;

export interface FlowField {
  name: string;
  type: string;
  required: boolean;
  default?: unknown;
  options?: { value: string; label: string }[];
  label: string;
  description?: string;
  fields?: FlowField[];
}

function fill(text: string, placeholders: Rec): string {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => (placeholders[key] === undefined ? whole : String(placeholders[key])));
}

function normaliseOptions(options: unknown): FlowField["options"] {
  if (Array.isArray(options)) {
    return options.map((o) =>
      Array.isArray(o)
        ? { value: String(o[0]), label: String(o[1] ?? o[0]) }
        : isRecord(o)
          ? { value: String(o["value"]), label: String(o["label"] ?? o["value"]) }
          : { value: String(o), label: String(o) },
    );
  }
  if (isRecord(options)) return Object.entries(options).map(([value, label]) => ({ value, label: String(label) }));
  return undefined;
}

function field(raw: Rec, prefix: string, tr: Translations): FlowField {
  const name = String(raw["name"]);
  const selector = isRecord(raw["selector"]) ? raw["selector"] : null;
  const selectorKind = selector ? Object.keys(selector)[0] : undefined;
  const selectorOptions = selectorKind && isRecord(selector![selectorKind]) ? selector![selectorKind]["options"] : undefined;
  const out: FlowField = {
    name,
    type: String(raw["type"] ?? selectorKind ?? "string"),
    required: raw["required"] === true,
    label: tr[`${prefix}.data.${name}`] ?? name,
  };
  if (raw["default"] !== undefined) out.default = raw["default"];
  const options = normaliseOptions(raw["options"] ?? selectorOptions);
  if (options) out.options = options;
  const description = tr[`${prefix}.data_description.${name}`];
  if (description) out.description = description;
  if (Array.isArray(raw["schema"])) out.fields = raw["schema"].map((f: Rec) => field(f, prefix, tr));
  return out;
}

/** Flattens a Home Assistant flow step into one shape for config, options and repair flows. */
export function normaliseFlow(raw: Rec, kind: FlowKind, tr: Translations = {}): Rec {
  const handler = String(raw["handler"] ?? "");
  const section = kind === "options" ? "options" : "config";
  const base = `component.${handler}.${section}`;
  const step = raw["step_id"] === undefined ? undefined : String(raw["step_id"]);
  const prefix = `${base}.step.${step}`;
  const placeholders = isRecord(raw["description_placeholders"]) ? raw["description_placeholders"] : {};
  const type = String(raw["type"]);

  const out: Rec = { flowId: raw["flow_id"], kind, type, handler, step };
  if (type === "form") {
    out["fields"] = asArray(raw["data_schema"] as Rec[]).map((f) => field(f, prefix, tr));
    const title = tr[`${prefix}.title`];
    if (title) out["title"] = title;
  }
  const description = tr[`${prefix}.description`];
  if (description) out["description"] = fill(description, placeholders);
  else if (typeof placeholders["message"] === "string") out["description"] = placeholders["message"];
  if (isRecord(raw["errors"]) && Object.keys(raw["errors"]).length > 0) {
    out["errors"] = Object.fromEntries(
      Object.entries(raw["errors"]).map(([name, key]) => [name, fill(tr[`${base}.error.${String(key)}`] ?? String(key), placeholders)]),
    );
  }
  if (raw["url"]) out["url"] = raw["url"];
  if (raw["menu_options"]) {
    out["menu"] = (Array.isArray(raw["menu_options"]) ? raw["menu_options"] : Object.keys(raw["menu_options"])).map((id: string) => ({
      id,
      label: tr[`${prefix}.menu_options.${id}`] ?? id,
    }));
  }
  if (raw["progress_action"]) out["progress"] = raw["progress_action"];
  if (raw["reason"]) out["reason"] = tr[`${base}.abort.${String(raw["reason"])}`] ? fill(tr[`${base}.abort.${String(raw["reason"])}`]!, placeholders) : raw["reason"];
  if (type === "create_entry") {
    out["title"] = raw["title"];
    out["entry"] = raw["result"] ?? null;
  }
  if (raw["last_step"] === false || raw["last_step"] === true) out["lastStep"] = raw["last_step"];
  return out;
}
