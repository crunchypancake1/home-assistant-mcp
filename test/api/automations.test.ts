import { describe, it, expect } from "vitest";
import { HaApiError } from "../../src/ha/errors";
import { NAMESPACES } from "../../src/codemode/api";
import { condenseTrace } from "../../src/codemode/api/config-items";
import { normaliseAutomation, usesLegacySyntax } from "../../src/codemode/api/normalize";
import { revertChange } from "../../src/codemode/api/changes";
import { st, stubSession } from "../fakes";

const automations = NAMESPACES["automations"]!.fns;
const scripts = NAMESPACES["scripts"]!.fns;
const run = <T = unknown>(fn: (typeof automations)[string], s: ReturnType<typeof stubSession>, ...args: unknown[]) =>
  fn.run(s.session, ...args) as Promise<T>;

const valid = { triggers: { valid: true, error: null }, actions: { valid: true, error: null } };

function setup(options: { stored?: Record<string, unknown>; validation?: unknown } = {}) {
  const store = new Map<string, unknown>(Object.entries(options.stored ?? {}));
  return stubSession({
    states: [st("automation.morning", "on", { id: "123", friendly_name: "Morning", last_triggered: null })],
    ws: (type) => {
      if (type === "validate_config") return options.validation ?? valid;
      if (type === "config/entity_registry/list") return [{ entity_id: "automation.morning", unique_id: "123" }];
      return {};
    },
    rest: ({ method, path, body }) => {
      const id = path.split("/").pop()!;
      if (method === "GET") return store.has(id) ? store.get(id) : new HaApiError(404, path, "not found");
      if (method === "POST") {
        store.set(id, body);
        return { result: "ok" };
      }
      store.delete(id);
      return { result: "ok" };
    },
  });
}

describe("normaliseAutomation", () => {
  it("rewrites legacy keys at every level", () => {
    const out = normaliseAutomation({
      alias: "x",
      trigger: [{ platform: "state", entity_id: "light.a" }],
      condition: [],
      action: [{ service: "light.turn_on" }, { choose: [{ conditions: [], sequence: [{ service: "light.turn_off" }] }] }],
    });
    expect(out).toEqual({
      alias: "x",
      triggers: [{ trigger: "state", entity_id: "light.a" }],
      conditions: [],
      actions: [{ action: "light.turn_on" }, { choose: [{ conditions: [], sequence: [{ action: "light.turn_off" }] }] }],
    });
    expect(usesLegacySyntax({ trigger: [] })).toBe(true);
    expect(usesLegacySyntax(out)).toBe(false);
  });
});

describe("automations.save", () => {
  it("rejects invalid config before writing anything", async () => {
    const s = setup({ validation: { triggers: { valid: false, error: "bad trigger" }, actions: { valid: true, error: null } } });
    await expect(run(automations["save"]!, s, { alias: "x", triggers: [], actions: [] })).rejects.toThrow(/bad trigger/);
    expect(s.restCalls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(await s.journal.list()).toHaveLength(0);
  });

  it("normalises, writes with a generated id, journals and resolves the entity id", async () => {
    const s = setup();
    const out = await run<{ id: string; entity_id: string | null; created: boolean }>(automations["save"]!, s, {
      alias: "Morning",
      id: "123",
      trigger: [{ platform: "time", at: "07:00" }],
      action: [{ service: "light.turn_on", target: { entity_id: "light.a" } }],
    });
    expect(out).toMatchObject({ id: "123", entity_id: "automation.morning", created: true });
    const post = s.restCalls.find((c) => c.method === "POST")!;
    expect(post.body).toMatchObject({ triggers: [{ trigger: "time", at: "07:00" }], actions: [{ action: "light.turn_on", target: { entity_id: "light.a" } }] });
    expect(s.wsCalls.find((c) => c.type === "validate_config")!.payload).toHaveProperty("triggers");
    expect((await s.journal.list())[0]).toMatchObject({ kind: "automation", target: "123", action: "create" });
  });

  it("refuses actions that call a denied service", async () => {
    const s = setup();
    await expect(run(automations["save"]!, s, { alias: "x", triggers: [{ trigger: "time", at: "1:00" }], actions: [{ action: "homeassistant.restart" }] })).rejects.toThrow(/Blocked/);
    expect(s.restCalls.filter((c) => c.method === "POST")).toHaveLength(0);
  });
});

describe("changes.revert", () => {
  it("removes a created automation and journals the revert", async () => {
    const s = setup();
    await run(automations["save"]!, s, { alias: "Morning", id: "123", triggers: [], actions: [] });
    const out = await revertChange(s.session, 1);
    expect(out["reverted"]).toBe(1);
    expect(s.restCalls.at(-1)).toMatchObject({ method: "DELETE" });
    expect((await s.journal.list())[0]).toMatchObject({ action: "revert", revertible: false });
    await expect(revertChange(s.session, 2)).rejects.toThrow(/cannot be reverted/);
  });

  it("restores the previous config of an update and re-creates a removed one", async () => {
    const original = { id: "123", alias: "Old", triggers: [], actions: [] };
    const s = setup({ stored: { "123": original } });
    await run(automations["save"]!, s, { alias: "New", id: "123", triggers: [], actions: [] });
    await revertChange(s.session, 1);
    expect(s.restCalls.at(-1)).toMatchObject({ method: "POST", body: original });

    await run(automations["remove"]!, s, "123");
    expect(s.restCalls.at(-1)).toMatchObject({ method: "DELETE" });
    await revertChange(s.session, 3);
    expect(s.restCalls.at(-1)).toMatchObject({ method: "POST", body: original });
  });
});

describe("scripts.save", () => {
  it("derives the key from the alias and validates the sequence", async () => {
    const s = stubSession({ ws: (t) => (t === "validate_config" ? { actions: { valid: true, error: null } } : []), rest: ({ method }) => (method === "GET" ? new HaApiError(404, "x", "no") : {}) });
    const out = await run<{ id: string }>(scripts["save"]!, s, { alias: "Movie Night", sequence: [{ service: "light.turn_off" }] });
    expect(out.id).toBe("movie_night");
    expect(s.wsCalls[0]).toMatchObject({ type: "validate_config", payload: { actions: [{ action: "light.turn_off" }] } });
    expect(s.restCalls.find((c) => c.method === "POST")!.path).toBe("/api/config/script/config/movie_night");
  });
});

describe("trace condensation", () => {
  it("orders steps by time and trims large values", () => {
    const out = condenseTrace({
      run_id: "r1",
      state: "stopped",
      script_execution: "finished",
      trigger: "state of light.a",
      timestamp: { start: "t0", finish: "t3" },
      trace: {
        "action/0": [{ path: "action/0", timestamp: "t2", result: { enabled: true }, changed_variables: { big: "x".repeat(1000) } }],
        "trigger/0": [{ path: "trigger/0", timestamp: "t1", changed_variables: { trigger: { platform: "state" } } }],
        "condition/0": [{ path: "condition/0", timestamp: "t1b", result: { result: false }, error: "boom" }],
      },
    });
    expect((out["steps"] as { path: string }[]).map((x) => x.path)).toEqual(["trigger/0", "condition/0", "action/0"]);
    expect(String((out["steps"] as { changed_variables: string }[])[2]!.changed_variables).length).toBeLessThan(410);
    expect(out).toMatchObject({ run_id: "r1", started: "t0", finished: "t3", stepCount: 3, trigger: "state of light.a" });
    expect((out["steps"] as { error?: string }[])[1]!.error).toBe("boom");
  });

  it("traces() lists newest first and trace() defaults to the latest run", async () => {
    const s = stubSession({
      states: [st("automation.morning", "on", { id: "123" })],
      ws: (type, payload) =>
        type === "trace/list"
          ? [{ run_id: "a", timestamp: { start: "2026-01-01" }, state: "stopped" }, { run_id: "b", timestamp: { start: "2026-01-02" }, state: "stopped" }]
          : { trace: { "trigger/0": [{ path: "trigger/0", timestamp: "t" }] }, run_id: payload["run_id"] },
    });
    const list = (await automations["traces"]!.run(s.session, "morning")) as { run_id: string }[];
    expect(list.map((r) => r.run_id)).toEqual(["b", "a"]);
    const trace = (await automations["trace"]!.run(s.session, "morning")) as { run_id: string };
    expect(trace.run_id).toBe("b");
    expect(s.wsCalls.at(-1)!.payload).toMatchObject({ domain: "automation", item_id: "123", run_id: "b" });
  });
});
