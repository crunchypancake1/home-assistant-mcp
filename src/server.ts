import { env } from "cloudflare:workers";
import { DynamicWorkerExecutor, normalizeCode, truncateResult, type ExecuteResult } from "@cloudflare/codemode";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildHostApi, namespaceIndex } from "./codemode/api";
import { buildSpec } from "./codemode/spec";
import { HA_TYPES, SPEC_TYPES } from "./codemode/types";
import { wrapSearchCode } from "./codemode/wrap";
import { getContext } from "./ha/context";
import { createSession, type Session } from "./ha/session";

const MAX_RESPONSE_CHARS = 24_000;
const EXECUTION_TIMEOUT_MS = 60_000;

const INSTRUCTIONS = `Home Assistant control and administration through two code tools.

1. search: run JavaScript against \`spec\` to discover what exists: services with their
   fields, entities (with area, state and an "exposed" flag), areas, an inventory of
   integrations/automations/scripts/scenes, the signatures of every ha.* function
   (spec.docs), step-by-step recipes (spec.guides), REST endpoints and the instance
   time zone.
2. execute: run JavaScript against \`ha\` to read, act and administer: automations,
   scripts, scenes, integrations, HACS, logs, registries, helpers, dashboards, updates,
   apps and system health. Resolve, call, read back and summarise in one execution.

Entity and area arguments accept friendly names as well as IDs. Times returned by ha.*
are ISO 8601 in UTC; spec.config.time_zone is the house's zone. Do not guess service
fields or function signatures: look them up in spec.services and spec.docs first.
Configuration writes are journaled; ha.changes.revert(id) undoes them.`;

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

const EXECUTE_DESCRIPTION = `Read and control Home Assistant by running JavaScript against \`ha\`. Use search first to find service names, fields and entities.

Write an async arrow function that returns its result. Outbound network access is not available inside the code; everything goes through \`ha\`.

Types:
${HA_TYPES}

Namespaces (signatures in spec.docs.<namespace>, recipes in spec.guides):
${namespaceIndex()}

Configuration writes (automations, scripts, scenes, blueprints, dashboards, helpers, registry, exposure, HACS) are journaled and return a change id; ha.changes.revert(id) undoes them. Config-flow input (passwords) is never journaled.

Blocked: homeassistant.stop, hassio services other than app start/stop/restart, Core/OS/Supervisor updates, host power, backup restore/delete, auth commands; restart only through ha.system.restart() (it checks the config first). request() only reaches /api/ (not /api/websocket or /api/hassio*), is GET-only under /api/config, /api/states and /api/events, and cannot reach blocked services.

Examples:

// Turn off every light upstairs and report what changed
async () => {
  const r = await ha.callService("light", "turn_off", { area_id: "upstairs" });
  return r.changed;
}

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

const codeInput = (what: string) => z.object({ code: z.string().describe(`JavaScript async arrow function ${what}`) });

export function createServer(): McpServer {
  const server = new McpServer({ name: "Home Assistant", version: "4.0.0" }, { instructions: INSTRUCTIONS });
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

  server.registerTool(
    "execute",
    {
      title: "Execute against Home Assistant",
      description: EXECUTE_DESCRIPTION,
      inputSchema: codeInput("that calls `ha`"),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ code }) => {
      let session: Session | undefined;
      try {
        session = await createSession(env);
        const { fns, prelude } = buildHostApi(session);
        return render(await executor().execute(normalizeCode(code), [{ name: "ha", fns, prelude }]));
      } catch (err) {
        return failure(err);
      } finally {
        session?.close();
      }
    },
  );

  return server;
}
