import type { Session } from "../../ha/session";
import { api, type ApiNamespace, type Rec } from "./types";
import { ws } from "./util";

async function updateEntity(s: Session, ref: string): Promise<string> {
  const id = await s.core.resolve(ref);
  if (!id.startsWith("update.")) throw new Error(`${id} is not an update entity.`);
  return id;
}

export const updates: ApiNamespace = {
  summary: "Pending updates for integrations, HACS repositories and apps (never Core, OS or Supervisor).",
  fns: {
    list: api(
      "list(opts?: { all?: boolean }): Promise<{entity_id, name, installed_version, latest_version, release_url, in_progress, skipped}[]>",
      "Update entities with a newer version available; { all: true } includes the up-to-date ones.",
      async (s: Session, options: { all?: boolean } = {}) => {
        const snapshot = await s.catalog.snapshot();
        return snapshot.entities
          .filter((e) => e.domain === "update" && (options?.all || e.state === "on"))
          .map((e) => ({
            entity_id: e.entity_id,
            name: e.attributes["title"] ?? e.name,
            installed_version: e.attributes["installed_version"] ?? null,
            latest_version: e.attributes["latest_version"] ?? null,
            release_url: e.attributes["release_url"] ?? null,
            in_progress: e.attributes["in_progress"] ?? false,
            skipped: e.attributes["skipped_version"] ?? null,
          }));
      },
    ),
    releaseNotes: api(
      "releaseNotes(ref: string): Promise<string | null>",
      "The release notes Home Assistant has for a pending update.",
      async (s: Session, ref: string) => ws(s, "update/release_notes", { entity_id: await updateEntity(s, ref) }),
    ),
    install: api(
      "install(ref: string, opts?: { version?: string, backup?: boolean }): Promise<{ entity_id, installing }>",
      "Installs an update. Home Assistant Core, Operating System and Supervisor updates are refused. Not revertible through ha.changes.",
      async (s: Session, ref: string, options: { version?: string; backup?: boolean } = {}) => {
        const entity_id = await updateEntity(s, ref);
        const data: Rec = { entity_id };
        if (options?.version) data["version"] = options.version;
        if (options?.backup !== undefined) data["backup"] = options.backup;
        await s.core.callService("update", "install", data);
        return { entity_id, installing: true };
      },
      true,
    ),
    skip: api(
      "skip(ref: string): Promise<{ entity_id }>",
      "Hides the current pending version until a newer one is released.",
      async (s: Session, ref: string) => {
        const entity_id = await updateEntity(s, ref);
        await s.core.callService("update", "skip", { entity_id });
        return { entity_id };
      },
      true,
    ),
  },
};
