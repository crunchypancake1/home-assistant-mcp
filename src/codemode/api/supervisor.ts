import type { Session } from "../../ha/session";
import type { Rec } from "./types";
import { isRecord, ws } from "./util";

/** Calls the Supervisor through HA's `supervisor/api` command and unwraps its `{result, data}` envelope. */
export async function supervisor(s: Session, endpoint: string, method: "get" | "post" = "get"): Promise<unknown> {
  const out = await ws<unknown>(s, "supervisor/api", { endpoint, method });
  return isRecord(out) && "data" in out && ("result" in out || Object.keys(out).length === 1) ? (out as Rec)["data"] : out;
}

/** Add-ons were renamed to apps; tries both endpoint spellings. */
export async function supervisorApps(s: Session, suffix: string, method: "get" | "post" = "get"): Promise<unknown> {
  try {
    return await supervisor(s, `/addons${suffix}`, method);
  } catch (first) {
    try {
      return await supervisor(s, `/apps${suffix}`, method);
    } catch {
      throw first;
    }
  }
}
