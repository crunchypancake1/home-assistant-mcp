import { env } from "cloudflare:workers";
import { DynamicWorkerExecutor, normalizeCode, truncateResult, type ExecuteResult } from "@cloudflare/codemode";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildHostApi, namespaceIndex, WRITE_MARKER, type ApiMode } from "./codemode/api";
import { buildSpec } from "./codemode/spec";
import { HA_TYPES, SPEC_TYPES } from "./codemode/types";
import { wrapSearchCode } from "./codemode/wrap";
import { getContext } from "./ha/context";
import { createSession, type Session } from "./ha/session";

const MAX_RESPONSE_CHARS = 24_000;
const EXECUTION_TIMEOUT_MS = 60_000;

const INSTRUCTIONS = `Home Assistant control and administration through three code tools.

1. search: run JavaScript against \`spec\` to discover what exists: services with their
   fields, entities (with area, state and an "exposed" flag), areas, an inventory of
   integrations/automations/scripts/scenes, the signatures of every ha.* function
   (spec.docs), step-by-step recipes (spec.guides), REST endpoints and the instance
   time zone.
2. execute: run JavaScript against \`ha\` to read: entity states, history, templates,
   traces, logs, registries, integrations, updates and system health. It cannot change
   anything.
3. execute_write: the same \`ha\` API, but allowed to change Home Assistant. Use it only for
   the step that changes something; do the reading with execute.

Entity and area arguments accept friendly names as well as IDs. Times returned by ha.*
are ISO 8601 in UTC; spec.config.time_zone is the house's zone. Do not guess service
fields or function signatures: look them up in spec.services and spec.docs first.
Configuration writes are journaled; ha.changes.revert(id) undoes them (execute_write).`;

const SEARCH_DESCRIPTION = `Search Home Assistant's services, entities, areas, integrations, ha.* function docs, guides and API endpoints.

\`spec\` is a plain object, already loaded. Write an async arrow function that returns what you need.

Types:
${SPEC_TYPES}

Examples:

// Fields of the climate services
async () => Object.fromEntries(
  Object.entries(spec.services.climate).map(([name, s]) => [name, { description: s.description, fields: s.fields }])
)

// Exposed lights upstairs
async () => spec.entities
  .filter(e => e.domain === "light" && e.exposed && e.floor?.toLowerCase() === "upstairs")
  .map(e => ({ entity_id: e.entity_id, name: e.name, area: e.area, state: e.state }))

// How do I create an automation, and what does ha.automations.save take?
async () => ({ guide: spec.guides.createAutomation, save: spec.docs.automations.fns.save })

// Which integrations are failing?
async () => spec.inventory.integrations.filter(i => i.state !== "loaded")`;

const EXECUTE_DESCRIPTION = `Read Home Assistant by running JavaScript against \`ha\`. Nothing here can change Home Assistant; use execute_write for that. Use search first to find service names, fields and entities.

Write an async arrow function that returns its result. Outbound network access is not available inside the code; everything goes through \`ha\`.

Types:
${HA_TYPES}

Namespaces (signatures in spec.docs.<namespace>, recipes in spec.guides). A ${WRITE_MARKER} marks a function that changes Home Assistant and only works in execute_write:
${namespaceIndex()}

In this tool activate() and every ${WRITE_MARKER} function throw. callService() only accepts services that just return data, with { returnResponse: true }. request() is GET-only. ws() and wsCollect() only accept read-only commands (list/get commands, registries, traces, recorder, logbook and similar).

Examples:

// Weather forecast (services that return data need returnResponse)
async () => {
  const r = await ha.callService("weather", "get_forecasts", { entity_id: "weather.home", type: "daily" }, { returnResponse: true });
  return r.response;
}

// How long was the heating on today?
async () => ha.history("heating", { hours: 24 })

// Why did an automation not do its job?
async () => ha.automations.trace("Morning lights")

// What needs attention?
async () => ha.audit()`;

const EXECUTE_WRITE_DESCRIPTION = `Change Home Assistant by running JavaScript against \`ha\`: service calls, automations, scripts, scenes, integrations, HACS, helpers, registries, dashboards, updates, apps and restarts. Types, namespaces and examples are in the execute tool description; ${WRITE_MARKER} marks the functions that need this tool. Read and verify with execute.

Write an async arrow function that returns its result. Look up service names and fields with search first.

Configuration writes (automations, scripts, scenes, blueprints, dashboards, helpers, registry, exposure, HACS) are journaled and return a change id; ha.changes.revert(id) undoes them. Config-flow input (passwords) is never journaled.

Blocked: homeassistant.stop, hassio services other than app start/stop/restart, Core/OS/Supervisor updates, host power, backup restore/delete, auth commands; restart only through ha.system.restart() (it checks the config first). request() only reaches /api/ (not /api/websocket or /api/hassio*), is GET-only under /api/config, /api/states and /api/events, and cannot reach blocked services.

Example:

// Turn off every light upstairs and report what changed
async () => {
  const r = await ha.callService("light", "turn_off", { area_id: "upstairs" });
  return r.changed;
}`;

function render(result: ExecuteResult) {
  const shaped = truncateResult(result.result, { maxChars: MAX_RESPONSE_CHARS });
  let body: string;
  if (typeof shaped === "string") body = shaped;
  else {
    const pretty = JSON.stringify(shaped, null, 2) ?? "undefined";
    body = pretty.length <= MAX_RESPONSE_CHARS ? pretty : (JSON.stringify(shaped) ?? "undefined");
  }
  const logs = result.logs?.length ? `\n\nLogs:\n${result.logs.join("\n")}` : "";
  if (result.error) {
    return { content: [{ type: "text" as const, text: `Error: ${result.error}${logs}` }], isError: true };
  }
  return { content: [{ type: "text" as const, text: `${body}${logs}` }] };
}

function failure(err: unknown) {
  return {
    content: [{ type: "text" as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
    isError: true,
  };
}

type ToolAnnotations = NonNullable<Parameters<McpServer["registerTool"]>[1]["annotations"]>;

const codeInput = (what: string) => z.object({ code: z.string().describe(`JavaScript async arrow function ${what}`) });

export function createServer(): McpServer {
  const server = new McpServer({ name: "Home Assistant", version: "5.0.0" }, { instructions: INSTRUCTIONS });
  const executor = () => new DynamicWorkerExecutor({ loader: env.LOADER, timeout: EXECUTION_TIMEOUT_MS });

  server.registerTool(
    "search",
    {
      title: "Search Home Assistant",
      description: SEARCH_DESCRIPTION,
      inputSchema: codeInput("that searches `spec`"),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ code }) => {
      try {
        const { catalog } = await getContext(env);
        const spec = await buildSpec(catalog);
        return render(await executor().execute(wrapSearchCode(normalizeCode(code), spec), []));
      } catch (err) {
        return failure(err);
      }
    },
  );

  const registerExecute = (name: string, title: string, description: string, mode: ApiMode, annotations: ToolAnnotations) =>
    server.registerTool(
      name,
      { title, description, inputSchema: codeInput("that calls `ha`"), annotations },
      async ({ code }) => {
        let session: Session | undefined;
        try {
          session = await createSession(env);
          const { fns, prelude } = buildHostApi(session, mode);
          return render(await executor().execute(normalizeCode(code), [{ name: "ha", fns, prelude }]));
        } catch (err) {
          return failure(err);
        } finally {
          session?.close();
        }
      },
    );

  registerExecute("execute", "Read Home Assistant", EXECUTE_DESCRIPTION, "read", {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  });
  registerExecute("execute_write", "Change Home Assistant", EXECUTE_WRITE_DESCRIPTION, "write", {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  });

  return server;
}
