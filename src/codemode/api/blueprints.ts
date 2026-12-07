import type { Session } from "../../ha/session";
import type { Change } from "../../journal";
import { api, type ApiNamespace, type Rec } from "./types";
import { isRecord, journal, ws } from "./util";

type Domain = "automation" | "script";

export const blueprints: ApiNamespace = {
  summary: "Installed blueprints: list, import from a URL, remove, expand into an automation config.",
  fns: {
    list: api(
      "list(domain?: 'automation' | 'script'): Promise<{path, name, description, source_url, inputs}[]>",
      "Blueprints for a domain (default automation) with their input names.",
      async (s: Session, domain: Domain = "automation") => {
        const result = await ws<Rec>(s, "blueprint/list", { domain });
        return Object.entries(result).map(([path, entry]) => {
          const meta = isRecord(entry) && isRecord(entry["metadata"]) ? entry["metadata"] : {};
          return {
            path,
            name: meta["name"] ?? path,
            description: meta["description"] ?? null,
            source_url: meta["source_url"] ?? null,
            inputs: isRecord(meta["input"]) ? Object.keys(meta["input"]) : [],
            error: isRecord(entry) ? (entry["error"] ?? undefined) : undefined,
          };
        });
      },
    ),
    import: api(
      "import(url: string, opts?: { overwrite?: boolean }): Promise<{domain, path, name, change}>",
      "Fetches a blueprint from a URL (GitHub, community forum gist) and installs it; the install is journaled.",
      async (s: Session, url: string, options: { overwrite?: boolean } = {}) => {
        const preview = await ws<Rec>(s, "blueprint/import", { url });
        const errors = preview["validation_errors"];
        if (errors) throw new Error(`The blueprint at ${url} is not valid: ${JSON.stringify(errors)}`);
        const meta = (preview["blueprint"] as Rec | undefined)?.["metadata"] ?? {};
        const domain = String(meta["domain"] ?? "automation");
        const path = String(preview["suggested_filename"]);
        await ws(s, "blueprint/save", {
          domain,
          path,
          yaml: preview["raw_data"],
          source_url: url,
          allow_override: options?.overwrite === true,
        });
        const change = await journal(s, {
          kind: "blueprint",
          target: `${domain}/${path}`,
          action: "create",
          before: null,
          after: { domain, path },
          summary: `Imported blueprint "${String(meta["name"] ?? path)}" from ${url}`,
        });
        return { domain, path, name: meta["name"] ?? path, change };
      },
      true,
    ),
    remove: api(
      "remove(path: string, domain?: 'automation' | 'script'): Promise<{removed, change}>",
      "Deletes a blueprint file. Not revertible: the original YAML is not retrievable.",
      async (s: Session, path: string, domain: Domain = "automation") => {
        await ws(s, "blueprint/delete", { domain, path });
        const change = await journal(s, {
          kind: "blueprint",
          target: `${domain}/${path}`,
          action: "remove",
          summary: `Removed blueprint ${domain}/${path}`,
          revertible: false,
        });
        return { removed: `${domain}/${path}`, change };
      },
      true,
    ),
    toAutomation: api(
      "toAutomation(path: string, input?: object, domain?: 'automation' | 'script'): Promise<object>",
      "Expands a blueprint with the given inputs into a plain config, ready to read, optimise or pass to automations.save.",
      async (s: Session, path: string, input: Rec = {}, domain: Domain = "automation") => {
        const result = await ws<Rec>(s, "blueprint/substitute", { domain, path, input: input ?? {} });
        return result["substituted_config"] ?? result;
      },
    ),
  },
};

/** Undoes a blueprint import by deleting the installed file. */
export async function revertBlueprint(s: Session, change: Change): Promise<Rec> {
  const [domain, ...rest] = change.target.split("/");
  await ws(s, "blueprint/delete", { domain, path: rest.join("/") });
  return { removed: change.target };
}
