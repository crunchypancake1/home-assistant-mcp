import { describe, it, expect } from "vitest";
import { NAMESPACES, buildHostApi, core } from "../src/codemode/api";
import type { HaServiceDomain } from "../src/types";
import { st, stubSession } from "./fakes";

const READ_ONLY_FUNCTIONS = [
  "apps.info", "apps.list", "apps.logs",
  "automations.get", "automations.list", "automations.related", "automations.trace", "automations.traces",
  "blueprints.list", "blueprints.toAutomation",
  "changes.get", "changes.list",
  "core.audit", "core.find", "core.history", "core.related", "core.resolve", "core.state", "core.states", "core.template",
  "dashboards.get", "dashboards.list", "dashboards.resources",
  "dev.checkConfig", "dev.conditionsFor", "dev.servicesFor", "dev.testCondition", "dev.triggersFor", "dev.validate", "dev.watchTrigger",
  "hacs.info", "hacs.list", "hacs.releases",
  "helpers.list", "helpers.types",
  "integrations.diagnostics", "integrations.discovered", "integrations.info", "integrations.installed", "integrations.search",
  "logs.errors", "logs.levels", "logs.logbook", "logs.raw",
  "registry.get", "registry.list", "registry.orphans",
  "scenes.get", "scenes.list",
  "scripts.get", "scripts.list", "scripts.related", "scripts.trace", "scripts.traces",
  "system.backups", "system.health", "system.info", "system.recorder", "system.repairs", "system.statistics",
  "updates.list", "updates.releaseNotes",
];

const GUARDED_CORE_FUNCTIONS = ["callService", "request", "ws", "wsCollect"];

const allFunctions = () =>
  Object.entries({ core, ...NAMESPACES }).flatMap(([namespace, group]) =>
    Object.entries(group.fns).map(([name, def]) => ({ namespace, name, def, id: `${namespace}.${name}` })),
  );

const services: HaServiceDomain[] = [
  {
    domain: "weather",
    services: { get_forecasts: { response: { optional: false } } },
  },
  { domain: "assist_satellite", services: { ask_question: { response: { optional: false } } } },
  { domain: "ai_task", services: { generate_image: { response: { optional: false } } } },
  {
    domain: "light",
    services: { turn_on: {} },
  },
  {
    domain: "script",
    services: { my_script: { response: { optional: true } } },
  },
];

function readSession() {
  const stub = stubSession({ ws: () => ({}), states: [st("weather.home", "sunny")] });
  (stub.client.getServices as unknown as { mockResolvedValue(v: unknown): void }).mockResolvedValue(services);
  return { ...stub, api: buildHostApi(stub.session, "read") };
}

describe("read-only function manifest", () => {
  it("lists exactly the functions flagged as not writing", () => {
    const flagged = allFunctions().filter((f) => !f.def.write).map((f) => f.id).sort();
    expect(flagged).toEqual([...READ_ONLY_FUNCTIONS].sort());
  });

  it("only gives core escape hatches a read guard", () => {
    const guarded = allFunctions().filter((f) => f.def.readGuard).map((f) => f.id).sort();
    expect(guarded).toEqual(GUARDED_CORE_FUNCTIONS.map((name) => `core.${name}`).sort());
    for (const f of allFunctions().filter((f) => f.def.readGuard)) expect(f.def.write, f.id).toBe(true);
  });
});

describe("buildHostApi in read mode", () => {
  it("throws on every write function without a read guard, by its flat name", async () => {
    const { api } = readSession();
    for (const f of allFunctions().filter((f) => f.def.write && !f.def.readGuard)) {
      const flat = f.namespace === "core" ? f.name : `${f.namespace}_${f.name}`;
      const label = f.namespace === "core" ? f.name : f.id;
      await expect(api.fns[flat]!(), f.id).rejects.toThrow(`${label} changes Home Assistant; use execute_write.`);
    }
  });

  it("registers the same function names as write mode", () => {
    const { session } = stubSession();
    expect(Object.keys(buildHostApi(session, "read").fns).sort()).toEqual(Object.keys(buildHostApi(session, "write").fns).sort());
    expect(buildHostApi(session, "read").prelude).toBe(buildHostApi(session, "write").prelude);
  });

  it("runs read functions", async () => {
    const stub = stubSession({ ws: () => [] });
    const api = buildHostApi(stub.session, "read");
    await expect(api.fns["logs_errors"]!()).resolves.toEqual([]);
    expect(stub.wsCalls.map((c) => c.type)).toEqual(["system_log/list"]);
  });

  it("does not run a write function's body in read mode", async () => {
    const { api, callService, wsCalls, restCalls } = readSession();
    await expect(api.fns["automations_remove"]!("x")).rejects.toThrow(/execute_write/);
    await expect(api.fns["activate"]!("script.x")).rejects.toThrow(/execute_write/);
    expect(callService).not.toHaveBeenCalled();
    expect(wsCalls).toEqual([]);
    expect(restCalls).toEqual([]);
  });

  it("runs the write functions in write mode", async () => {
    const stub = stubSession({ ws: () => ({}) });
    const api = buildHostApi(stub.session, "write");
    await api.fns["ws"]!("config/area_registry/create", { name: "Loft" });
    expect(stub.wsCalls).toEqual([{ type: "config/area_registry/create", payload: { name: "Loft" } }]);
  });
});

describe("read-mode core escape hatches", () => {
  it("lets callService through only for response-only services with returnResponse", async () => {
    const { api, callService } = readSession();
    await api.fns["callService"]!("weather", "get_forecasts", { entity_id: "weather.home" }, { returnResponse: true });
    expect(callService).toHaveBeenCalledTimes(1);
    await expect(api.fns["callService"]!("weather", "get_forecasts", {})).rejects.toThrow(/returnResponse/);
    await expect(api.fns["callService"]!("light", "turn_on", {}, { returnResponse: true })).rejects.toThrow(/execute_write/);
    await expect(api.fns["callService"]!("script", "my_script", {}, { returnResponse: true })).rejects.toThrow(/execute_write/);
    await expect(api.fns["callService"]!("nothing", "here", {}, { returnResponse: true })).rejects.toThrow(/execute_write/);
    expect(callService).toHaveBeenCalledTimes(1);
  });

  it("allows GET requests and refuses the rest", async () => {
    const { api, restCalls } = readSession();
    await api.fns["request"]!({ method: "GET", path: "/api/config" });
    expect(restCalls).toHaveLength(1);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      await expect(api.fns["request"]!({ method, path: "/api/template" }), method).rejects.toThrow(/execute_write/);
    }
    expect(restCalls).toHaveLength(1);
  });

  it("allows read-only WebSocket commands and refuses the rest", async () => {
    const { api, wsCalls, session } = readSession();
    await api.fns["ws"]!("config/area_registry/list");
    await api.fns["ws"]!("trace/get", { domain: "automation", item_id: "a", run_id: "1" });
    await api.fns["wsCollect"]!("subscribe_trigger", { trigger: {} });
    expect(wsCalls.map((c) => c.type)).toEqual(["config/area_registry/list", "trace/get"]);
    expect(session.ws.collect).toHaveBeenCalledTimes(1);
    for (const type of ["config/area_registry/create", "call_service", "execute_script", "config_entries/disable", "homeassistant/expose_entity"]) {
      await expect(api.fns["ws"]!(type, {}), type).rejects.toThrow(/execute_write/);
      await expect(api.fns["wsCollect"]!(type, {}), type).rejects.toThrow(/execute_write/);
    }
    expect(wsCalls).toHaveLength(2);
  });

  it("limits supervisor/api to the read endpoints", async () => {
    const { api, wsCalls } = readSession();
    await api.fns["ws"]!("supervisor/api", { endpoint: "/core/info", method: "get" });
    await expect(api.fns["ws"]!("supervisor/api", { endpoint: "/addons/core_ssh/restart", method: "post" })).rejects.toThrow(/execute_write/);
    await expect(api.fns["ws"]!("supervisor/api", { endpoint: "/host/reboot", method: "get" })).rejects.toThrow(/^Blocked:/);
    expect(wsCalls).toHaveLength(1);
  });

  it("reports what is blocked in every mode as blocked, not as a write", async () => {
    const { api } = readSession();
    await expect(api.fns["ws"]!("auth/current_user_token")).rejects.toThrow(/^Blocked:/);
    await expect(api.fns["ws"]!("backup/delete")).rejects.toThrow(/^Blocked:/);
    await expect(api.fns["wsCollect"]!("fire_event")).rejects.toThrow(/^Blocked:/);
    await expect(api.fns["request"]!({ method: "GET", path: "/api/websocket" })).rejects.toThrow(/^Blocked:/);
    await expect(api.fns["request"]!({ method: "POST", path: "/api/hassio/host/reboot" })).rejects.toThrow(/^Blocked:/);
    await expect(api.fns["callService"]!("homeassistant", "restart", {}, { returnResponse: true })).rejects.toThrow(/^Blocked:/);
  });

  it("refuses response-only services with side effects in the house", async () => {
    const { api, callService } = readSession();
    for (const [domain, service] of [["assist_satellite", "ask_question"], ["ai_task", "generate_image"]] as [string, string][]) {
      await expect(api.fns["callService"]!(domain, service, {}, { returnResponse: true }), `${domain}.${service}`).rejects.toThrow(/execute_write/);
    }
    expect(callService).not.toHaveBeenCalled();
  });

  it("lets template through", async () => {
    const { api, restCalls } = readSession();
    await api.fns["template"]!("{{ 1 + 1 }}");
    expect(restCalls[0]).toMatchObject({ method: "POST", path: "/api/template" });
  });
});
