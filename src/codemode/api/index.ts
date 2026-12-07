import type { Session } from "../../ha/session";
import { apps } from "./apps";
import { automations } from "./automations";
import { blueprints } from "./blueprints";
import { changes } from "./changes";
import { core } from "./core";
import { dashboards } from "./dashboards";
import { dev } from "./dev";
import { hacs } from "./hacs";
import { helpers } from "./helpers";
import { integrations } from "./integrations";
import { logs } from "./logs";
import { registry } from "./registry";
import { scenes } from "./scenes";
import { scripts } from "./scripts";
import { system } from "./system";
import type { ApiNamespace } from "./types";
import { updates } from "./updates";

/** Namespaces exposed as `ha.<name>.<fn>`; `core` functions are top-level on `ha`. */
export const NAMESPACES: Record<string, ApiNamespace> = {
  automations, scripts, scenes, blueprints, dev, integrations, hacs, updates, logs, registry, helpers, dashboards, system, apps, changes,
};

export { core };

type HostFn = (...args: unknown[]) => Promise<unknown>;

export interface HostApi {
  fns: Record<string, HostFn>;
  prelude: string;
}

export const flatName = (namespace: string, fn: string) => `${namespace}_${fn}`;

/** The flat functions registered with the sandbox plus the prelude that assembles `ha.<namespace>.<fn>`. */
export function buildHostApi(session: Session): HostApi {
  const fns: Record<string, HostFn> = {};
  for (const [name, def] of Object.entries(core.fns)) fns[name] = (...args) => def.run(session, ...args);
  const lines: string[] = [];
  for (const [namespace, group] of Object.entries(NAMESPACES)) {
    const members: string[] = [];
    for (const [name, def] of Object.entries(group.fns)) {
      const flat = flatName(namespace, name);
      fns[flat] = (...args) => def.run(session, ...args);
      members.push(`${name}: (...a) => ha.${flat}(...a)`);
    }
    lines.push(`ha.${namespace} = { ${members.join(", ")} };`);
  }
  return { fns, prelude: lines.join("\n") };
}

export interface DocEntry {
  signature: string;
  doc: string;
  write: boolean;
}

export type ApiDocs = Record<string, { summary: string; fns: Record<string, DocEntry> }>;

/** `spec.docs`: every function's signature and description, generated from the manifest. */
export function apiDocs(): ApiDocs {
  const docs: ApiDocs = {};
  for (const [namespace, group] of Object.entries({ core, ...NAMESPACES })) {
    docs[namespace] = {
      summary: group.summary,
      fns: Object.fromEntries(Object.entries(group.fns).map(([name, def]) => [name, { signature: def.signature, doc: def.doc, write: def.write }])),
    };
  }
  return docs;
}

/** One line per namespace for the execute tool description. */
export function namespaceIndex(): string {
  return Object.entries(NAMESPACES)
    .map(([namespace, group]) => `ha.${namespace}.{${Object.keys(group.fns).join(", ")}} - ${group.summary}`)
    .join("\n");
}
