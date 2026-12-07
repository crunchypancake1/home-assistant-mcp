import { makeItemFns } from "./config-items";
import { api, type ApiNamespace, type Rec } from "./types";
import type { Session } from "../../ha/session";
import { isRecord } from "./util";

const items = makeItemFns("scene");

export const scenes: ApiNamespace = {
  summary: "Author scenes and preview them without saving.",
  fns: {
    ...items.fns,
    preview: api(
      "preview(refOrConfig: string | { entities: object }): Promise<{applied: string[]}>",
      "Applies a scene's entity states now (a saved scene by ref, or an unsaved config) via scene.apply.",
      async (s: Session, refOrConfig: string | Rec) => {
        const entities = isRecord(refOrConfig) ? refOrConfig["entities"] : (await items.get(s, refOrConfig)).config["entities"];
        if (!isRecord(entities)) throw new Error("preview needs a scene with an `entities` object.");
        await s.core.callService("scene", "apply", { entities });
        return { applied: Object.keys(entities) };
      },
      true,
    ),
  },
};
