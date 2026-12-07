import { makeItemFns, relatedFn, traceFns } from "./config-items";
import { api, type ApiNamespace } from "./types";
import type { Session } from "../../ha/session";

const items = makeItemFns("automation");
const entityOf = async (s: Session, ref: string) => (await items.get(s, ref)).entity_id ?? (await s.core.resolve(ref));

const toggle = (service: "turn_on" | "turn_off") => async (s: Session, ref: string) => {
  const entity = await entityOf(s, ref);
  await s.core.callService("automation", service, { entity_id: entity });
  return { entity_id: entity, state: service === "turn_on" ? "on" : "off" };
};

export const automations: ApiNamespace = {
  summary: "Author, debug and tidy automations (config editor, validation, traces).",
  fns: {
    ...items.fns,
    enable: api("enable(ref: string): Promise<{entity_id, state}>", "Turns an automation on.", toggle("turn_on"), true),
    disable: api("disable(ref: string): Promise<{entity_id, state}>", "Turns an automation off (it keeps its config).", toggle("turn_off"), true),
    trigger: api(
      "trigger(ref: string, opts?: { skipCondition?: boolean }): Promise<{entity_id}>",
      "Runs an automation's actions now; conditions are skipped unless skipCondition is false.",
      async (s: Session, ref: string, options: { skipCondition?: boolean } = {}) => {
        const entity = await entityOf(s, ref);
        await s.core.callService("automation", "trigger", { entity_id: entity, skip_condition: options?.skipCondition !== false });
        return { entity_id: entity };
      },
      true,
    ),
    ...traceFns("automation"),
    related: relatedFn("automation"),
  },
};
