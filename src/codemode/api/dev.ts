import { scanActions } from "../../ha/guard";
import type { Session } from "../../ha/session";
import { api, type ApiNamespace, type Rec } from "./types";
import { rest, ws } from "./util";

async function targetFor(s: Session, target: string | Rec): Promise<Rec> {
  if (typeof target !== "string") return target;
  return { entity_id: [await s.core.resolve(target)] };
}

export interface CheckResult {
  result: string;
  errors: string | null;
  warnings: string | null;
}

export async function checkConfig(s: Session): Promise<CheckResult> {
  const out = (await rest(s, "POST", "/api/config/core/check_config")) as Rec;
  return { result: String(out["result"]), errors: out["errors"] ?? null, warnings: out["warnings"] ?? null };
}

const forTarget = (name: string, type: string, summary: string) =>
  api(`${name}(target: string | { entity_id?, device_id?, area_id?, floor_id?, label_id? }): Promise<unknown>`, summary, async (s: Session, target: string | Rec) =>
    ws(s, type, { target: await targetFor(s, target) }),
  );

export const dev: ApiNamespace = {
  summary: "Validate and test automation building blocks, check config, reload domains.",
  fns: {
    validate: api(
      "validate(parts: { triggers?, conditions?, actions? }): Promise<{ [part]: { valid: boolean, error: string | null } }>",
      "Runs Home Assistant's own validation on automation parts without saving.",
      (s: Session, parts: Rec) => ws(s, "validate_config", parts),
    ),
    testCondition: api(
      "testCondition(condition: object, variables?: object): Promise<{ result: boolean }>",
      "Evaluates one condition against the current state.",
      (s: Session, condition: Rec, variables: Rec = {}) => ws(s, "test_condition", { condition, variables: variables ?? {} }),
    ),
    runActions: api(
      "runActions(sequence: object[], variables?: object): Promise<unknown>",
      "Runs an action sequence now, once, without saving it. Denied services are rejected.",
      (s: Session, sequence: Rec[], variables: Rec = {}) => {
        scanActions(sequence);
        return ws(s, "execute_script", { sequence, variables: variables ?? {} });
      },
      true,
    ),
    watchTrigger: api(
      "watchTrigger(trigger: object, opts?: { seconds?: number }): Promise<{ fired: number, events: unknown[] }>",
      "Subscribes to a trigger for a few seconds (default 10) and reports each firing.",
      async (s: Session, trigger: Rec, options: { seconds?: number } = {}) => {
        const events = await s.ws.collect("subscribe_trigger", { trigger }, { seconds: options?.seconds ?? 10 });
        return { fired: events.length, events };
      },
    ),
    checkConfig: api(
      "checkConfig(): Promise<{ result: 'valid' | 'invalid', errors, warnings }>",
      "Validates the YAML configuration files without applying anything.",
      checkConfig,
    ),
    reload: api(
      "reload(domain?: string): Promise<{ reloaded: string }>",
      "Reloads one domain's YAML (automation, script, scene, template, ...) or everything when omitted.",
      async (s: Session, domain?: string) => {
        if (domain) await s.core.callService(domain, "reload");
        else await s.core.callService("homeassistant", "reload_all");
        return { reloaded: domain ?? "all" };
      },
      true,
    ),
    triggersFor: forTarget("triggersFor", "get_triggers_for_target", "Trigger types that apply to an entity, device, area or floor."),
    conditionsFor: forTarget("conditionsFor", "get_conditions_for_target", "Condition types that apply to the target."),
    servicesFor: forTarget("servicesFor", "get_services_for_target", "Services that apply to the target."),
  },
};

