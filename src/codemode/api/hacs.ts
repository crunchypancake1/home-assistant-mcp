import type { Session } from "../../ha/session";
import type { Change } from "../../journal";
import { api, type ApiNamespace, type Rec } from "./types";
import { journal, ws } from "./util";

const LIST_LIMIT = 100;

const condense = (r: Rec) => ({
  id: String(r["id"]),
  full_name: r["full_name"],
  name: r["name"],
  description: r["description"],
  category: r["category"],
  installed: r["installed"] === true,
  installed_version: r["installed_version"] ?? null,
  available_version: r["available_version"] ?? null,
  pending_upgrade: r["pending_upgrade"] === true,
  stars: r["stars"],
  authors: r["authors"],
});

async function all(s: Session, categories?: string[]): Promise<Rec[]> {
  const result = await ws<Rec[] | Rec>(s, "hacs/repositories/list", categories ? { categories } : {});
  return Array.isArray(result) ? result : [];
}

async function repo(s: Session, ref: string | number): Promise<Rec> {
  const needle = String(ref).toLowerCase();
  const hit = (await all(s)).find((r) => String(r["id"]) === needle || String(r["full_name"]).toLowerCase() === needle);
  if (!hit) throw new Error(`No HACS repository matches "${ref}". Add it first with ha.hacs.add(url, category), or search with ha.hacs.list({ search }).`);
  return hit;
}

function fullName(input: string): string {
  return input.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/+$/, "");
}

async function download(s: Session, id: string, version?: string): Promise<void> {
  await ws(s, "hacs/repository/download", { repository: id, ...(version ? { version } : {}) });
}

export const hacs: ApiNamespace = {
  summary: "Browse, add, install and remove HACS repositories (custom integrations, themes, cards).",
  fns: {
    list: api(
      "list(opts?: { category?: string, installed?: boolean, search?: string, limit?: number }): Promise<{id, full_name, category, installed, installed_version, available_version, pending_upgrade}[]>",
      "HACS repositories; category is integration, plugin, theme, appdaemon, python_script or template.",
      async (s: Session, options: { category?: string; installed?: boolean; search?: string; limit?: number } = {}) => {
        const o = options ?? {};
        const needle = o.search?.toLowerCase();
        return (await all(s, o.category ? [o.category] : undefined))
          .filter((r) => o.installed === undefined || (r["installed"] === true) === o.installed)
          .filter((r) => !needle || `${r["full_name"]} ${r["name"]} ${r["description"]}`.toLowerCase().includes(needle))
          .slice(0, o.limit ?? LIST_LIMIT)
          .map(condense);
      },
    ),
    info: api(
      "info(repo: string): Promise<object>",
      "Details of one repository (readme, versions, authors); repo is the full name or id.",
      async (s: Session, ref: string) => ws(s, "hacs/repository/info", { repository_id: String((await repo(s, ref))["id"]) }),
    ),
    download: api(
      "download(repo: string, opts?: { version?: string }): Promise<{ repository, version, restartRequired, change }>",
      "Installs or updates a repository (a specific version if given). Integrations need ha.system.restart() afterwards. The previous version is journaled; revert re-installs it.",
      async (s: Session, ref: string, options: { version?: string } = {}) => {
        const found = await repo(s, ref);
        const id = String(found["id"]);
        const before = { installed: found["installed"] === true, version: found["installed_version"] ?? null };
        await download(s, id, options?.version);
        const refreshed = await repo(s, id);
        const change = await journal(s, {
          kind: "hacs",
          target: String(found["full_name"]),
          action: before.installed ? "update" : "create",
          before,
          after: { installed: true, version: refreshed["installed_version"] ?? options?.version ?? null },
          summary: `Installed ${String(found["full_name"])} ${String(refreshed["installed_version"] ?? "")}`.trim(),
        });
        s.catalog.invalidateAll();
        return {
          repository: found["full_name"],
          version: refreshed["installed_version"] ?? null,
          restartRequired: found["category"] === "integration",
          change,
        };
      },
      true,
    ),
    add: api(
      "add(url: string, category: string): Promise<{ repository }>",
      "Adds a custom repository (GitHub URL or owner/name) to HACS so it can be downloaded.",
      async (s: Session, url: string, category: string) => {
        await ws(s, "hacs/repositories/add", { repository: fullName(url), category });
        return { repository: fullName(url), category };
      },
      true,
    ),
    remove: api(
      "remove(repo: string): Promise<{ removed }>",
      "Uninstalls a repository's files from this instance.",
      async (s: Session, ref: string) => {
        const found = await repo(s, ref);
        await ws(s, "hacs/repository/remove", { repository: String(found["id"]) });
        await journal(s, {
          kind: "hacs",
          target: String(found["full_name"]),
          action: "remove",
          before: { installed: true, version: found["installed_version"] ?? null },
          after: { installed: false, version: null },
          summary: `Removed ${String(found["full_name"])}`,
        });
        return { removed: found["full_name"] };
      },
      true,
    ),
    releases: api(
      "releases(repo: string): Promise<unknown[]>",
      "Available versions of a repository.",
      async (s: Session, ref: string) => ws(s, "hacs/repository/releases", { repository_id: String((await repo(s, ref))["id"]) }),
    ),
  },
};

/** Restores the version a HACS repository had before a journaled download. */
export async function revertHacs(s: Session, change: Change): Promise<Rec> {
  const before = (change.before ?? {}) as Rec;
  const found = await repo(s, change.target);
  if (before["installed"] === true && before["version"]) {
    await download(s, String(found["id"]), String(before["version"]));
  } else if (before["installed"] !== true) {
    await ws(s, "hacs/repository/remove", { repository: String(found["id"]) });
  } else {
    throw new Error(`The previous version of ${change.target} is unknown, so it cannot be restored.`);
  }
  s.catalog.invalidateAll();
  return { restored: before };
}
