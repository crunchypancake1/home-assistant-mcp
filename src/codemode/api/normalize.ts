import { asArray, isRecord } from "./util";
import type { Rec } from "./types";

const ACTION_CONTAINERS = ["then", "else", "sequence", "default", "actions", "parallel"];

function normaliseActions(actions: unknown): unknown {
  return asArray(actions as Rec | Rec[]).map((node) => normaliseAction(node));
}

function normaliseAction(node: unknown): unknown {
  if (!isRecord(node)) return node;
  const out: Rec = { ...node };
  if (typeof out["service"] === "string" && out["action"] === undefined) {
    out["action"] = out["service"];
    delete out["service"];
  }
  if (out["service_template"] !== undefined && out["action"] === undefined) {
    out["action"] = out["service_template"];
    delete out["service_template"];
  }
  for (const key of ACTION_CONTAINERS) if (out[key] !== undefined) out[key] = normaliseActions(out[key]);
  if (Array.isArray(out["choose"])) {
    out["choose"] = out["choose"].map((option: Rec) =>
      isRecord(option) ? { ...option, ...(option["sequence"] ? { sequence: normaliseActions(option["sequence"]) } : {}) } : option,
    );
  }
  if (isRecord(out["repeat"]) && out["repeat"]["sequence"] !== undefined) {
    out["repeat"] = { ...out["repeat"], sequence: normaliseActions(out["repeat"]["sequence"]) };
  }
  return out;
}

function normaliseTriggers(triggers: unknown): unknown {
  return asArray(triggers as Rec | Rec[]).map((t) => {
    if (!isRecord(t)) return t;
    const { platform, ...rest } = t;
    return platform !== undefined && rest["trigger"] === undefined ? { trigger: platform, ...rest } : t;
  });
}

/** Rewrites legacy automation keys (`trigger:`, `platform:`, `service:`) to the current schema. */
export function normaliseAutomation(config: Rec): Rec {
  const out: Rec = { ...config };
  for (const [legacy, current] of [["trigger", "triggers"], ["condition", "conditions"], ["action", "actions"]] as const) {
    if (out[legacy] !== undefined && out[current] === undefined) {
      out[current] = out[legacy];
      delete out[legacy];
    }
  }
  if (out["triggers"] !== undefined) out["triggers"] = normaliseTriggers(out["triggers"]);
  if (out["conditions"] !== undefined) out["conditions"] = asArray(out["conditions"]);
  if (out["actions"] !== undefined) out["actions"] = normaliseActions(out["actions"]);
  return out;
}

export function normaliseScript(config: Rec): Rec {
  const out: Rec = { ...config };
  if (out["sequence"] !== undefined) out["sequence"] = normaliseActions(out["sequence"]);
  return out;
}

const LEGACY_KEYS = ["trigger", "condition", "action"];

/** True when an automation config still uses pre-2024.10 syntax. */
export function usesLegacySyntax(config: Rec): boolean {
  if (LEGACY_KEYS.some((k) => config[k] !== undefined)) return true;
  return JSON.stringify(normaliseAutomation(config)) !== JSON.stringify(config);
}
