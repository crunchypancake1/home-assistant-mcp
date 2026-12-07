import { makeItemFns, relatedFn, traceFns } from "./config-items";
import { api, type ApiNamespace } from "./types";
import type { Session } from "../../ha/session";
import type { Rec } from "./types";

const items = makeItemFns("script");

export const scripts: ApiNamespace = {
  summary: "Author, run and debug scripts.",
  fns: {
    ...items.fns,
    run: api(
      "run(ref: string, variables?: object): Promise<{entity_id}>",
      "Starts a script; variables are passed to it as its `variables`.",
      async (s: Session, ref: string, variables: Rec = {}) => {
        const { entity_id } = await items.get(s, ref);
        const entity = entity_id ?? (await s.core.resolve(ref));
        await s.core.callService("script", "turn_on", { entity_id: entity, variables: variables ?? {} });
        return { entity_id: entity };
      },
      true,
    ),
    ...traceFns("script"),
    related: relatedFn("script"),
  },
};
