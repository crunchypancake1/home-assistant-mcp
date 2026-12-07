import type { Session } from "../../ha/session";
import { rawLogs } from "./logs";
import { supervisorApps } from "./supervisor";
import { api, type ApiNamespace, type Rec } from "./types";
import { isRecord, ws } from "./util";

const SLUG = /^[a-z0-9_]+$/;

function slugOf(slug: string): string {
  if (typeof slug !== "string" || !SLUG.test(slug)) throw new Error(`"${slug}" is not an app slug; list them with ha.apps.list().`);
  return slug;
}

const control = (action: "start" | "stop" | "restart") => async (s: Session, slug: string) => {
  await supervisorApps(s, `/${slugOf(slug)}/${action}`, "post");
  return { slug, action };
};

export const apps: ApiNamespace = {
  summary: "Supervisor apps (add-ons): list, inspect, logs, start/stop/restart, update. No install or uninstall.",
  fns: {
    list: api(
      "list(): Promise<{ slug, name, state, version, update_available }[]>",
      "Installed apps with their state.",
      async (s: Session) => {
        const result = await supervisorApps(s, "");
        const list = isRecord(result) ? (result["addons"] ?? result["apps"]) : null;
        return (Array.isArray(list) ? list : []).map((a: Rec) => ({
          slug: a["slug"],
          name: a["name"],
          state: a["state"],
          version: a["version"],
          update_available: a["update_available"] === true,
          version_latest: a["version_latest"],
        }));
      },
    ),
    info: api("info(slug: string): Promise<object>", "Details of one app: options, ports, version, boot mode.", (s: Session, slug: string) => supervisorApps(s, `/${slugOf(slug)}/info`)),
    logs: api(
      "logs(slug: string, opts?: { lines?: number, grep?: string }): Promise<{ source, lines, text }>",
      "Recent log lines of an app.",
      async (s: Session, slug: string, options: { lines?: number; grep?: string } = {}) => {
        const text = await rawLogs(s, `addons/${slugOf(slug)}`, options?.lines ?? 100);
        const needle = options?.grep?.toLowerCase();
        const kept = text.split("\n").filter((line) => !needle || line.toLowerCase().includes(needle));
        return { source: `addons/${slug}`, lines: kept.length, text: kept.join("\n") };
      },
    ),
    start: api("start(slug: string): Promise<{ slug, action }>", "Starts an app.", control("start"), true),
    stop: api("stop(slug: string): Promise<{ slug, action }>", "Stops an app.", control("stop"), true),
    restart: api("restart(slug: string): Promise<{ slug, action }>", "Restarts an app.", control("restart"), true),
    update: api(
      "update(slug: string, opts?: { backup?: boolean }): Promise<{ slug, updating }>",
      "Updates an app to its latest version (a backup is taken first by default).",
      async (s: Session, slug: string, options: { backup?: boolean } = {}) => {
        await ws(s, "hassio/update/addon", { addon: slugOf(slug), backup: options?.backup !== false });
        return { slug, updating: true };
      },
      true,
    ),
  },
};
