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
import type { ApiFn, ApiNamespace } from "./types";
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

export type ApiMode = "read" | "write";

function hostFn(session: Session, mode: ApiMode, label: string, def: ApiFn): HostFn {
  if (mode === "write" || !def.write) return (...args) => def.run(session, ...args);
  const guard = def.readGuard;
  if (!guard) {
    return async () => {
      throw new Error(`${label} changes Home Assistant; use execute_write.`);
    };
  }
  return async (...args) => {
    await guard(session, ...args);
    return def.run(session, ...args);
  };
}

export function buildHostApi(session: Session, mode: ApiMode): HostApi {
  const fns: Record<string, HostFn> = {};
  for (const [name, def] of Object.entries(core.fns)) fns[name] = hostFn(session, mode, name, def);
  const lines: string[] = [];
  for (const [namespace, group] of Object.entries(NAMESPACES)) {
    const members: string[] = [];
    for (const [name, def] of Object.entries(group.fns)) {
      const flat = flatName(namespace, name);
      fns[flat] = hostFn(session, mode, `${namespace}.${name}`, def);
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

export const WRITE_MARKER = "*";

export function namespaceIndex(): string {
  return Object.entries(NAMESPACES)
    .map(([namespace, group]) => {
      const names = Object.entries(group.fns).map(([name, def]) => (def.write ? `${name}${WRITE_MARKER}` : name));
      return `ha.${namespace}.{${names.join(", ")}} - ${group.summary}`;
    })
    .join("\n");
}
