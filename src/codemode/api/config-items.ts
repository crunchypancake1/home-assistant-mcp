import type { EntityInfo } from "../../ha/catalog";
import { scanActions } from "../../ha/guard";
import type { Session } from "../../ha/session";
import type { Change } from "../../journal";
import { normaliseAutomation, normaliseScript } from "./normalize";
import { api, type ApiFn, type Rec } from "./types";
import { isNotFound, isRecord, journal, rest, slugify, trim, ws } from "./util";

export type ItemDomain = "automation" | "script" | "scene";

const TRACE_STEP_MAX = 400;
const DEFAULT_TRACES = 10;

const editorPath = (domain: ItemDomain, id: string) => `/api/config/${domain}/config/${encodeURIComponent(id)}`;

async function entityFor(s: Session, domain: ItemDomain, ref: string): Promise<EntityInfo | null> {
  const snapshot = await s.catalog.snapshot();
  const direct = snapshot.byId.get(ref.includes(".") ? ref : `${domain}.${ref}`);
  if (direct?.domain === domain) return direct;
  const byId = snapshot.entities.find((e) => e.domain === domain && e.attributes["id"] === ref);
  if (byId) return byId;
  const resolution = await s.catalog.resolve(ref);
  return resolution.kind === "one" && resolution.entity.domain === domain ? resolution.entity : null;
}

/** The config-editor id behind an entity id, a friendly name, or the id itself. */
export async function configId(s: Session, domain: ItemDomain, ref: string): Promise<string> {
  if (typeof ref !== "string" || !ref.trim()) throw new Error(`A ${domain} reference must be a non-empty string.`);
  const entity = await entityFor(s, domain, ref.trim());
  if (!entity) return ref.trim();
  if (domain === "script") return entity.entity_id.slice("script.".length);
  const id = entity.attributes["id"];
  if (typeof id !== "string" || !id) {
    throw new Error(`${entity.entity_id} has no id; it is defined in YAML and cannot be edited through the config editor.`);
  }
  return id;
}

async function readConfig(s: Session, domain: ItemDomain, id: string): Promise<Rec | null> {
  try {
    return (await rest(s, "GET", editorPath(domain, id))) as Rec;
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

async function writeConfig(s: Session, domain: ItemDomain, id: string, config: Rec): Promise<void> {
  await rest(s, "POST", editorPath(domain, id), config);
  s.catalog.invalidateStates();
}

async function deleteConfig(s: Session, domain: ItemDomain, id: string): Promise<void> {
  await rest(s, "DELETE", editorPath(domain, id));
  s.catalog.invalidateStates();
}

const ENTITY_LOOKUP_ATTEMPTS = 4;
const ENTITY_LOOKUP_DELAY_MS = 400;

// The registry entry appears shortly after the config is written, so a new item needs a few tries.
async function entityIdOf(s: Session, domain: ItemDomain, id: string): Promise<string | null> {
  for (let attempt = 0; attempt < ENTITY_LOOKUP_ATTEMPTS; attempt++) {
    try {
      const entries = await ws<Rec[]>(s, "config/entity_registry/list");
      const hit = entries.find((e) => e["unique_id"] === id && String(e["entity_id"]).startsWith(`${domain}.`));
      if (hit) return String(hit["entity_id"]);
    } catch {
      return null;
    }
    if (attempt < ENTITY_LOOKUP_ATTEMPTS - 1) await new Promise((resolve) => setTimeout(resolve, ENTITY_LOOKUP_DELAY_MS));
  }
  return null;
}

async function validate(s: Session, domain: ItemDomain, config: Rec): Promise<void> {
  if (domain === "scene") {
    if (!isRecord(config["entities"])) throw new Error("A scene needs an `entities` object mapping entity ids to their states.");
    return;
  }
  const payload: Rec =
    domain === "automation"
      ? { triggers: config["triggers"], conditions: config["conditions"], actions: config["actions"] }
      : { actions: config["sequence"] };
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  if (Object.keys(payload).length === 0) throw new Error(`The ${domain} has nothing to validate; it needs ${domain === "automation" ? "triggers and actions" : "a sequence"}.`);
  const result = await ws<Rec>(s, "validate_config", payload);
  const problems = Object.entries(result)
    .filter(([, v]) => isRecord(v) && v["valid"] === false)
    .map(([key, v]) => `${key}: ${String(v["error"])}`);
  if (problems.length > 0) throw new Error(`Invalid ${domain} config, nothing was saved. ${problems.join("; ")}`);
}

function prepare(domain: ItemDomain, config: Rec, id: string): Rec {
  if (domain === "automation") return { ...normaliseAutomation(config), id };
  if (domain === "script") {
    const { id: _ignored, ...rest } = normaliseScript(config);
    return rest;
  }
  return { ...config, id };
}

export function makeItemFns(domain: ItemDomain) {
  const label = domain;
  const plural = `${domain}s`;

  async function list(s: Session) {
    const snapshot = await s.catalog.snapshot();
    return snapshot.entities
      .filter((e) => e.domain === domain)
      .map((e) => ({
        id: domain === "script" ? e.entity_id.slice("script.".length) : (e.attributes["id"] ?? null),
        entity_id: e.entity_id,
        name: e.name,
        state: e.state,
        last_triggered: e.attributes["last_triggered"] ?? null,
        mode: e.attributes["mode"] ?? null,
        running: e.attributes["current"] ?? undefined,
      }));
  }

  async function get(s: Session, ref: string) {
    const id = await configId(s, domain, ref);
    const config = await readConfig(s, domain, id);
    if (!config) throw new Error(`No ${label} config with id "${id}".`);
    const entity = (await entityFor(s, domain, id)) ?? (await entityFor(s, domain, ref));
    return { id, entity_id: entity?.entity_id ?? null, state: entity?.state ?? null, config };
  }

  async function save(s: Session, input: Rec, options: { id?: string } = {}) {
    if (!isRecord(input)) throw new Error(`save needs a ${label} config object.`);
    const config0 = input;
    const rawId = options?.id ?? (config0["id"] === undefined ? undefined : String(config0["id"]));
    const id =
      rawId ??
      (domain === "script" ? slugify(String(config0["alias"] ?? "script")) : String(Date.now()));
    const config = prepare(domain, config0, id);
    await validate(s, domain, config);
    scanActions(domain === "script" ? config["sequence"] : domain === "automation" ? config["actions"] : undefined);
    const before = await readConfig(s, domain, id);
    await writeConfig(s, domain, id, config);
    const change = await journal(s, {
      kind: domain,
      target: id,
      action: before ? "update" : "create",
      before,
      after: config,
      summary: `${before ? "Updated" : "Created"} ${label} "${String(config["alias"] ?? config["name"] ?? id)}"`,
    });
    return { id, entity_id: await entityIdOf(s, domain, id), created: before === null, change };
  }

  async function remove(s: Session, ref: string) {
    const id = await configId(s, domain, ref);
    const before = await readConfig(s, domain, id);
    if (!before) throw new Error(`No ${label} config with id "${id}".`);
    await deleteConfig(s, domain, id);
    const change = await journal(s, {
      kind: domain,
      target: id,
      action: "remove",
      before,
      summary: `Removed ${label} "${String(before["alias"] ?? before["name"] ?? id)}"`,
    });
    return { id, removed: true, change };
  }

  const fns: Record<string, ApiFn> = {
    list: api(`list(): Promise<{id, entity_id, name, state, last_triggered, mode}[]>`, `Every ${label} with its config id, state and last trigger.`, list),
    get: api(`get(ref: string): Promise<{id, entity_id, state, config}>`, `The stored config of a ${label}; ref is an entity_id, name or config id.`, get),
    save: api(
      `save(config: object, opts?: { id?: string }): Promise<{id, entity_id, created, change}>`,
      `Validates (HA's own validation, errors are thrown before anything is written), normalises legacy keys, journals the prior config and writes the ${label}. A missing id is generated; an existing id updates.`,
      save,
      true,
    ),
    remove: api(`remove(ref: string): Promise<{id, removed, change}>`, `Deletes a ${label} config; the prior config is journaled and revertible.`, remove, true),
  };
  return { fns, list, get, save, remove, plural };
}

/** Replays a journaled automation/script/scene change in the opposite direction. */
export async function revertItem(s: Session, domain: ItemDomain, change: Change): Promise<Rec> {
  const id = change.target;
  const current = await readConfig(s, domain, id);
  if (change.before === null || change.before === undefined) {
    if (current) await deleteConfig(s, domain, id);
  } else {
    await writeConfig(s, domain, id, change.before as Rec);
  }
  return { before: current, after: change.before ?? null };
}

const stepCount = (trace: Rec) => Object.values(trace).reduce((n: number, nodes) => n + (Array.isArray(nodes) ? nodes.length : 0), 0);

/** Orders a raw `trace/get` payload into steps with trimmed values. */
export function condenseTrace(raw: Rec): Rec {
  const trace = isRecord(raw["trace"]) ? raw["trace"] : {};
  const steps = Object.entries(trace)
    .flatMap(([path, nodes]) =>
      (Array.isArray(nodes) ? nodes : []).map((node: Rec) => ({
        path: node["path"] ?? path,
        at: node["timestamp"],
        result: trim(node["result"], TRACE_STEP_MAX),
        error: node["error"],
        changed_variables: trim(node["changed_variables"], TRACE_STEP_MAX),
      })),
    )
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .map(({ at: _at, ...step }) => Object.fromEntries(Object.entries(step).filter(([, v]) => v !== undefined)));
  const timestamp = isRecord(raw["timestamp"]) ? raw["timestamp"] : {};
  return {
    run_id: raw["run_id"],
    trigger: raw["trigger"] ?? null,
    state: raw["state"],
    script_execution: raw["script_execution"],
    error: raw["error"] ?? null,
    last_step: raw["last_step"] ?? null,
    started: timestamp["start"],
    finished: timestamp["finish"],
    stepCount: stepCount(trace),
    steps,
  };
}

export function traceFns(domain: "automation" | "script") {
  async function runs(s: Session, ref: string) {
    const id = await configId(s, domain, ref);
    const list = await ws<Rec[]>(s, "trace/list", { domain, item_id: id });
    const sorted = [...list].sort((a, b) => String(b["timestamp"]?.["start"]).localeCompare(String(a["timestamp"]?.["start"])));
    return { id, sorted };
  }

  return {
    traces: api(
      `traces(ref: string, opts?: { limit?: number }): Promise<{run_id, started, finished, state, script_execution, error, last_step, trigger}[]>`,
      `Recent runs of a ${domain}, newest first: why it fired, whether it finished, where it stopped.`,
      async (s: Session, ref: string, options: { limit?: number } = {}) => {
        const { sorted } = await runs(s, ref);
        return sorted.slice(0, options?.limit ?? DEFAULT_TRACES).map((r) => ({
          run_id: r["run_id"],
          started: r["timestamp"]?.["start"],
          finished: r["timestamp"]?.["finish"],
          state: r["state"],
          script_execution: r["script_execution"],
          error: r["error"] ?? null,
          last_step: r["last_step"] ?? null,
          trigger: r["trigger"] ?? null,
        }));
      },
    ),
    trace: api(
      `trace(ref: string, runId?: string, opts?: { full?: boolean }): Promise<{run_id, trigger, state, error, last_step, steps}>`,
      `One run condensed to ordered steps {path, result, error, changed_variables}; the latest run when runId is omitted; { full: true } returns the raw trace.`,
      async (s: Session, ref: string, runId?: string, options: { full?: boolean } = {}) => {
        const { id, sorted } = await runs(s, ref);
        const run = runId ?? (sorted[0]?.["run_id"] as string | undefined);
        if (!run) throw new Error(`${domain} "${ref}" has no stored traces.`);
        const raw = await ws<Rec>(s, "trace/get", { domain, item_id: id, run_id: run });
        return options?.full ? raw : condenseTrace({ run_id: run, ...raw });
      },
    ),
  };
}

export function relatedFn(domain: ItemDomain) {
  return api(
    `related(ref: string): Promise<Record<string, string[]>>`,
    `Entities, devices, areas and other items connected to this ${domain}.`,
    async (s: Session, ref: string) => {
      const entity = await entityFor(s, domain, (await configId(s, domain, ref)) as string);
      if (!entity) throw new Error(`No ${domain} entity matches "${ref}".`);
      return ws(s, "search/related", { item_type: domain, item_id: entity.entity_id });
    },
  );
}
