import { describe, it, expect } from "vitest";
import { HaApiError } from "../../src/ha/errors";
import { NAMESPACES } from "../../src/codemode/api";
import { normaliseFlow } from "../../src/codemode/api/flow";
import { stubSession } from "../fakes";

const integrations = NAMESPACES["integrations"]!.fns;
const helpers = NAMESPACES["helpers"]!.fns;

describe("normaliseFlow", () => {
  const raw = {
    type: "form",
    flow_id: "f1",
    handler: "met",
    step_id: "user",
    data_schema: [
      { name: "name", type: "string", required: true, default: "Home" },
      { name: "track", type: "select", options: [["home", "Home"], ["device", "Device"]] },
      { name: "elevation", type: "integer", optional: true },
    ],
    errors: { base: "already_configured" },
    description_placeholders: { n: "3" },
  };
  const tr = {
    "component.met.config.step.user.data.name": "Location name",
    "component.met.config.step.user.description": "Set up {n} places",
    "component.met.config.error.already_configured": "Already set up",
  };

  it("flattens fields, labels, options and errors", () => {
    const out = normaliseFlow(raw, "config", tr);
    expect(out).toMatchObject({ flowId: "f1", kind: "config", type: "form", step: "user", description: "Set up 3 places", errors: { base: "Already set up" } });
    const fields = out["fields"] as { name: string; label: string; required: boolean; default?: unknown; options?: unknown }[];
    expect(fields[0]).toMatchObject({ name: "name", label: "Location name", required: true, default: "Home" });
    expect(fields[1]!.options).toEqual([{ value: "home", label: "Home" }, { value: "device", label: "Device" }]);
    expect(fields[2]).toMatchObject({ required: false, label: "elevation" });
  });

  it("returns the url of an external step and the entry of a finished flow", () => {
    expect(normaliseFlow({ type: "external", flow_id: "f", handler: "spotify", step_id: "auth", url: "https://x/y" }, "config")).toMatchObject({ type: "external", url: "https://x/y" });
    expect(normaliseFlow({ type: "create_entry", flow_id: "f", handler: "met", title: "Home", result: "entry1" }, "config")).toMatchObject({ title: "Home", entry: "entry1" });
  });
});

describe("integrations", () => {
  it("setup starts a flow with translations, and step never journals input", async () => {
    const s = stubSession({
      ws: (type) => (type === "frontend/get_translations" ? { resources: { "component.met.config.step.user.data.name": "Location name" } } : {}),
      rest: ({ method, path }) =>
        method === "POST" && path.endsWith("/flow")
          ? { type: "form", flow_id: "f1", handler: "met", step_id: "user", data_schema: [{ name: "name", type: "string" }] }
          : { type: "create_entry", flow_id: "f1", handler: "met", title: "Home", result: "e1" },
    });
    const flow = (await integrations["setup"]!.run(s.session, "met")) as { fields: { label: string }[] };
    expect(flow.fields[0]!.label).toBe("Location name");
    expect(s.restCalls[0]).toMatchObject({ method: "POST", path: "/api/config/config_entries/flow", body: { handler: "met" } });
    const done = (await integrations["step"]!.run(s.session, "f1", { password: "secret" })) as { type: string };
    expect(done.type).toBe("create_entry");
    expect(await s.journal.list()).toHaveLength(0);
  });

  it("step falls through to the options flow on 404", async () => {
    const s = stubSession({
      rest: ({ path }) => (path.includes("/options/flow/") ? { type: "abort", flow_id: "o1", handler: "met", reason: "done" } : new HaApiError(404, path, "unknown flow")),
    });
    const out = (await integrations["step"]!.run(s.session, "o1", {})) as { kind: string };
    expect(out.kind).toBe("options");
  });

  it("search merges descriptions with flow handlers and ranks name matches first", async () => {
    const s = stubSession({
      entries: [{ entry_id: "e1", domain: "met", title: "Home", state: "loaded" }],
      ws: () => ({ core: { integration: { met: { name: "Meteorologisk institutt", config_flow: true }, metoffice: { name: "Met Office", config_flow: true } } } }),
      rest: ({ query }) => (query?.["type"] === "integration" ? ["met", "metoffice", "hue"] : []),
    });
    const out = (await integrations["search"]!.run(s.session, "met")) as { domain: string; installed: number }[];
    expect(out.map((e) => e.domain)).toEqual(["met", "metoffice"]);
    expect(out[0]!.installed).toBe(1);
  });

  it("remove is journaled as not revertible", async () => {
    const s = stubSession({ entries: [{ entry_id: "e1", domain: "met", title: "Home", state: "loaded" }], rest: () => ({ require_restart: false }) });
    await integrations["remove"]!.run(s.session, "met");
    expect((await s.journal.list())[0]).toMatchObject({ kind: "integration", revertible: false });
  });
});

describe("helpers routing", () => {
  it("creates storage helpers over their own websocket collection and journals them", async () => {
    const s = stubSession({ ws: (type) => (type === "input_boolean/create" ? { id: "guest", name: "Guest" } : {}) });
    const out = (await helpers["create"]!.run(s.session, "input_boolean", { name: "Guest" })) as { id: string };
    expect(out.id).toBe("guest");
    expect(s.wsCalls[0]).toMatchObject({ type: "input_boolean/create", payload: { name: "Guest" } });
    expect((await s.journal.list())[0]).toMatchObject({ kind: "helper", target: "input_boolean:guest" });
  });

  it("routes flow helpers to a config flow instead", async () => {
    const s = stubSession({ rest: () => ({ type: "menu", flow_id: "f", handler: "template", step_id: "user", menu_options: ["sensor", "binary_sensor"] }) });
    const out = (await helpers["create"]!.run(s.session, "template", {})) as { menu: { id: string }[] };
    expect(s.restCalls[0]).toMatchObject({ path: "/api/config/config_entries/flow", body: { handler: "template" } });
    expect(out.menu.map((m) => m.id)).toEqual(["sensor", "binary_sensor"]);
    expect(s.wsCalls.filter((c) => c.type.endsWith("/create"))).toHaveLength(0);
  });

  it("updates and removes storage helpers with the domain_id key and reverts them", async () => {
    const s = stubSession({ ws: (type) => (type === "counter/list" ? [{ id: "c1", name: "C", initial: 0 }] : {}) });
    await helpers["update"]!.run(s.session, "counter", "c1", { initial: 5 });
    expect(s.wsCalls.find((c) => c.type === "counter/update")!.payload).toEqual({ counter_id: "c1", initial: 5 });
    await helpers["remove"]!.run(s.session, "counter", "c1");
    expect(s.wsCalls.find((c) => c.type === "counter/delete")!.payload).toEqual({ counter_id: "c1" });
    const { revertChange } = await import("../../src/codemode/api/changes");
    await revertChange(s.session, 2);
    expect(s.wsCalls.at(-1)).toMatchObject({ type: "counter/create", payload: { name: "C", initial: 0 } });
  });
});
