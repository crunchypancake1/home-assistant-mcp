import type { Session } from "../../ha/session";
import type { Change } from "../../journal";
import { api, type ApiNamespace, type Rec } from "./types";
import { journal, ws } from "./util";

const urlArg = (urlPath?: string | null) => (urlPath ? { url_path: urlPath } : {});

async function readConfig(s: Session, urlPath?: string | null): Promise<Rec | null> {
  try {
    return await ws<Rec>(s, "lovelace/config", { ...urlArg(urlPath), force: true });
  } catch (err) {
    if (err instanceof Error && /config_not_found|No config found/i.test(err.message)) return null;
    throw err;
  }
}

async function dashboardList(s: Session): Promise<Rec[]> {
  const result = await ws<Rec[]>(s, "lovelace/dashboards/list");
  return Array.isArray(result) ? result : [];
}

export const dashboards: ApiNamespace = {
  summary: "Lovelace dashboards: list, read, save, create, remove; frontend resources.",
  fns: {
    list: api("list(): Promise<{ id, url_path, title, mode, ... }[]>", "Dashboards besides the default one.", dashboardList),
    get: api(
      "get(urlPath?: string): Promise<object>",
      "A dashboard's config (the default dashboard when urlPath is omitted).",
      async (s: Session, urlPath?: string) => {
        const config = await readConfig(s, urlPath);
        if (!config) throw new Error(`Dashboard "${urlPath ?? "default"}" has no stored config (it may be auto-generated).`);
        return config;
      },
    ),
    save: api(
      "save(config: object, opts?: { urlPath?: string }): Promise<{ saved, change }>",
      "Replaces a dashboard's config; the previous config is journaled.",
      async (s: Session, config: Rec, options: { urlPath?: string } = {}) => {
        const urlPath = options?.urlPath ?? null;
        const before = await readConfig(s, urlPath);
        await ws(s, "lovelace/config/save", { ...urlArg(urlPath), config });
        const change = await journal(s, {
          kind: "dashboard",
          target: urlPath ?? "default",
          action: before ? "update" : "create",
          before,
          after: config,
          summary: `Saved dashboard ${urlPath ?? "default"}`,
        });
        return { saved: urlPath ?? "default", change };
      },
      true,
    ),
    create: api(
      "create(opts: { urlPath: string, title: string, icon?, requireAdmin?, showInSidebar? }): Promise<object>",
      "Creates an empty dashboard; urlPath needs a hyphen (e.g. 'energy-view').",
      async (s: Session, o: Rec) => {
        const result = await ws<Rec>(s, "lovelace/dashboards/create", {
          url_path: o["urlPath"],
          title: o["title"],
          ...(o["icon"] ? { icon: o["icon"] } : {}),
          require_admin: o["requireAdmin"] === true,
          show_in_sidebar: o["showInSidebar"] !== false,
        });
        const change = await journal(s, {
          kind: "dashboard-meta",
          target: String(o["urlPath"]),
          action: "create",
          before: null,
          after: result,
          summary: `Created dashboard "${String(o["title"])}"`,
        });
        return { ...result, change };
      },
      true,
    ),
    remove: api(
      "remove(urlPath: string): Promise<{ removed, change }>",
      "Deletes a dashboard; its metadata and config are journaled and re-created by revert.",
      async (s: Session, urlPath: string) => {
        const meta = (await dashboardList(s)).find((d) => d["url_path"] === urlPath);
        if (!meta) throw new Error(`No dashboard with url_path "${urlPath}".`);
        const config = await readConfig(s, urlPath);
        await ws(s, "lovelace/dashboards/delete", { dashboard_id: meta["id"] });
        const change = await journal(s, {
          kind: "dashboard-meta",
          target: urlPath,
          action: "remove",
          before: { meta, config },
          summary: `Removed dashboard "${String(meta["title"] ?? urlPath)}"`,
        });
        return { removed: urlPath, change };
      },
      true,
    ),
    resources: api("resources(): Promise<{ id, type, url }[]>", "Custom cards and modules registered with the frontend.", (s: Session) => ws(s, "lovelace/resources")),
  },
};

export async function revertDashboard(s: Session, change: Change): Promise<Rec> {
  const urlPath = change.target === "default" ? null : change.target;
  if (change.before === null || change.before === undefined) {
    await ws(s, "lovelace/config/delete", urlArg(urlPath));
  } else {
    await ws(s, "lovelace/config/save", { ...urlArg(urlPath), config: change.before });
  }
  return { reverted: change.target };
}

export async function revertDashboardMeta(s: Session, change: Change): Promise<Rec> {
  if (change.action === "create") {
    const meta = (await dashboardList(s)).find((d) => d["url_path"] === change.target);
    if (meta) await ws(s, "lovelace/dashboards/delete", { dashboard_id: meta["id"] });
  } else {
    const { meta, config } = (change.before ?? {}) as { meta: Rec; config: Rec | null };
    const { id: _id, ...fields } = meta;
    await ws(s, "lovelace/dashboards/create", fields);
    if (config) await ws(s, "lovelace/config/save", { url_path: change.target, config });
  }
  return { reverted: change.target };
}
